import { randomUUID } from 'node:crypto';
import {
  ApiError,
  fromOpenAI,
  toWire,
  FrameParser,
  decodeFrame,
  geminiChunk,
  openAIUsage,
  finishOpenAI,
  assertSuccessfulFinish,
} from './protocol.mjs';
import { effortConfig, thinkingOptions, wireThinkingLevel } from './thinking.mjs';
import {
  modelMode,
  nextTurn,
  NativeContinuation,
  joinContinuation,
  continuationBudget,
} from './continuation.mjs';
import { modelCapability, supportsNativeContinuation } from './capabilities.mjs';
import { RequestDeadlines } from './deadlines.mjs';
import { envelopePayload, AnswerEnvelope } from './anti-truncation.mjs';
import { AttemptTrace, generationSummary, phaseFields } from './metrics.mjs';
import { json, jsonHeartbeat } from './json-response.mjs';
import { EXPERIMENT_DEFAULTS } from '../shared/experiments.js';
import { InputRead } from './input-read.mjs';
import { externalToolPolicy, ExternalToolCalls, openAIToolCall } from './external-tools.mjs';
import { prepareImages } from './images.mjs';
import { bodyJSON, fail } from './http-helpers.mjs';

function applyEffortToGeminiBody(body, model, effort) {
  if (!effort) return;
  const gen = body.generationConfig ?? body.generation_config ?? {};
  const previous = gen.thinkingConfig ?? gen.thinking_config;
  body.generationConfig = {
    ...gen,
    thinkingConfig: {
      includeThoughts: previous?.includeThoughts ?? previous?.include_thoughts,
      ...effortConfig(model, effort),
    },
  };
  delete body.generation_config;
}

function assertExecutorReady(executor, capability, { externalTools, inputRead, wrapped }) {
  if (!executor) {
    throw new ApiError(
      503,
      '浏览器执行器未连接，请打开 AI Studio 并点击 Meow 激活',
      'executor_offline'
    );
  }
  if (executor.pageLiveness?.snapshot().state === 'unresponsive') {
    throw new ApiError(
      503,
      'AI Studio 页面暂未响应，可能已被浏览器暂停。请切回该页面，并检查后台保活状态后重试。',
      'executor_unresponsive'
    );
  }
  if (executor.probeActive) {
    throw new ApiError(409, '当前页面正在验证能力，请结束后重试。', 'executor_busy');
  }
  if (externalTools && capability && !capability.functionDeclarations) {
    throw new ApiError(400, '所选模型不支持函数工具', 'external_tools_unsupported');
  }
  if (inputRead && capability && !capability.functionDeclarations) {
    throw new ApiError(
      400,
      '所选模型不支持函数工具，不能读取输入',
      'input_read_unsupported'
    );
  }
  if (wrapped && capability && !capability.functionDeclarations) {
    throw new ApiError(
      400,
      '所选模型不支持函数工具，不能封装结果',
      'output_envelope_unsupported'
    );
  }
}

export async function handleGenerationRequest({
  req,
  res,
  native,
  openai,
  config,
  state,
  audit,
  auditContext,
  auditFinish,
  history,
  send,
  sendExperiments,
  addRequestCounts,
  requestTotals,
}) {
  const { pending, preparing, headless } = state;
  let admission;

  try {
    if (pending.size + preparing.size >= 8) {
      throw new ApiError(429, '本机队列已满，请稍后再试', 'queue_full');
    }
    admission = {};
    preparing.add(admission);

    const body = await bodyJSON(req);
    if (openai && body.stream !== undefined && typeof body.stream !== 'boolean') {
      throw new ApiError(400, 'stream 必须为布尔值');
    }

    const {
      model,
      extended: requestedExtended,
      requestedModel,
      effort,
    } = modelMode(openai ? body.model : decodeURIComponent(native[1]));

    const preparation = new AbortController();
    const cancelPreparation = () => {
      if (!res.writableEnded) preparation.abort();
    };
    res.once('close', cancelPreparation);
    let images;
    try {
      images = await prepareImages(body, { openai, signal: preparation.signal });
    } finally {
      res.off('close', cancelPreparation);
    }
    if (res.destroyed) {
      throw new ApiError(499, '调用方已断开', 'client_disconnected');
    }

    const originalBody = openai ? fromOpenAI(body, model, effort) : body;
    if (!openai) applyEffortToGeminiBody(originalBody, model, effort);

    const toolPolicy = externalToolPolicy(originalBody);
    const externalTools = toolPolicy.active;
    const extended = requestedExtended && !externalTools;
    const outputEnvelope = externalTools
      ? 'off'
      : extended
        ? 'required'
        : config.outputEnvelope ?? 'off';
    const wrapped = outputEnvelope !== 'off';
    const requireTool = outputEnvelope === 'required';
    // Result wrappers commit atomically by default. Explicitly disabling full
    // delivery retains the incremental anti-truncation transport.
    const completeOutput =
      wrapped &&
      (!extended || (config.completeToolOutput ?? EXPERIMENT_DEFAULTS.completeToolOutput));

    if (headless && extended && config.nativeContinuation === true) {
      throw new ApiError(
        400,
        '独立运行时暂不支持 PG 原生续写；请关闭 nativeContinuation 后使用提示词续写',
        'headless_native_continuation_unsupported'
      );
    }

    const externalCalls = externalTools
      ? new ExternalToolCalls(toolPolicy, {
          parallel: !openai || body.parallel_tool_calls !== false,
        })
      : null;

    const encodeText = request =>
      wrapped
        ? envelopePayload(model, request, { style: config.toolPromptStyle ?? 'legacy' })
        : toWire(model, request);

    // Validate the entire original request before replacing any input parts.
    let basePayload = encodeText(originalBody);
    const level = wireThinkingLevel(basePayload.wire[3][16]?.[3]);
    const currentExecutor = state.getExecutor();
    const supported = thinkingOptions(
      model,
      modelCapability(currentExecutor, model),
      !!headless
    );
    if (level && ((supported && !supported.includes(level)) || (headless && level === 'xhigh'))) {
      throw new ApiError(400, `当前执行模式下 ${model} 不支持思考强度 ${level}`);
    }

    const inputRead =
      config.inputRead === true && !externalTools
        ? new InputRead(originalBody, {
            synthetic: config.inputReadSynthetic === true,
            scope: config.inputReadScope ?? EXPERIMENT_DEFAULTS.inputReadScope,
          })
        : null;
    const encodePayload = request =>
      inputRead ? inputRead.answerPayload(request, encodeText) : encodeText(request);

    const owner = state.getExecutor();
    const capability = modelCapability(owner, model);
    assertExecutorReady(owner, capability, { externalTools, inputRead, wrapped });

    const useNative =
      extended &&
      config.nativeContinuation === true &&
      owner.protocolVersion === 2 &&
      supportsNativeContinuation(capability);
    if (inputRead?.ready) basePayload = encodePayload(originalBody);
    const readingInput = inputRead && !inputRead.ready;
    let nativeContinuation =
      !readingInput && useNative ? new NativeContinuation(basePayload, capability) : null;
    const payload = readingInput
      ? inputRead.initialPayload(model)
      : nativeContinuation
        ? nativeContinuation.payload()
        : basePayload;

    // This private PG wire has no verified response-model mapping. Never
    // present the selected model, generated self-description or an unknown
    // array slot as proof of the model that actually served the request.
    const modelIdentity = {
      requested: requestedModel,
      sent: payload.wire[0],
      reported: null,
      verification: 'unavailable',
    };
    const streaming = openai ? body.stream === true : native[2] === 'streamGenerateContent';
    const id = auditContext?.requestId ?? randomUUID();
    const created = Math.floor(Date.now() / 1000);
    const started = auditContext?.at ?? Date.now();
    const parts = [];

    let reason;
    let responseId;
    let roleSent = false;
    let ended = false;
    let round = 0;
    let currentId = id;
    let currentPartsStart = 0;
    let envelope = new AnswerEnvelope();
    let toolCallsObserved = false;
    let plainObserved = false;
    let roundHasData = false;
    let roundHasContent = false;
    let attemptIndex = 0;
    let continuationBuffer = '';
    let previousRoundText = '';

    const externalToolWait = toolPolicy.allowed.size > 0;
    const deadlines = new RequestDeadlines(config, {
      extended: wrapped || externalToolWait,
      queued: owner.protocolVersion === 2,
    });
    const firstByteWaitMs = deadlines.firstMs;
    const timing = {
      networkRetries: 0,
      ...(headless ? { requestCountScope: 'runtime-dispatch' } : {}),
      streamRequested: streaming,
      clientKeepAlives: 0,
      upstreamChunks: 0,
      upstreamBytes: 0,
      frames: 0,
      bodyChunks: 0,
      bodyChars: 0,
      plainTextChunks: 0,
      plainTextChars: 0,
      thoughtChunks: 0,
      thoughtChars: 0,
      phase: 'dispatched',
      phaseAtMs: 0,
      firstByteWaitMs,
    };

    const sinceStart = () => Date.now() - started;
    const trace = new AttemptTrace({ nativeContinuation: !!nativeContinuation });
    trace.begin(0, 0, readingInput ? 'input-read' : 'initial');

    let counted = { total: 0, inputRead: 0, answer: 0, continuation: 0, retry: 0 };
    const observeRequests = () => {
      const { requestCounts } = trace.snapshot();
      if (requestCounts.total === counted.total) return;
      addRequestCounts(
        Object.fromEntries(
          Object.keys(counted).map(key => [key, requestCounts[key] - counted[key]])
        )
      );
      counted = requestCounts;
      if (owner.protocolVersion === 2) {
        send(owner, {
          type: 'request-counts',
          connectionId: owner.connectionId,
          logicalRequestId: id,
          requestCounts,
          requestTotals,
        });
      }
    };

    const inputReadMode = externalTools ? 'external' : inputRead?.mode ?? 'off';
    const externalMetadata = externalTools
      ? {
          externalTools: true,
          inputReadSkipped: config.inputRead === true,
          antiTruncationSkipped: requestedExtended,
          outputEnvelopeSkipped: (config.outputEnvelope ?? 'off') !== 'off',
        }
      : {};
    const envelopeMetadata = () => ({
      outputEnvelope,
      outputDelivery: wrapped ? (completeOutput ? 'complete' : 'incremental') : 'plain',
      ...(wrapped
        ? { outputKind: toolCallsObserved ? 'tool' : plainObserved ? 'plain' : 'none' }
        : {}),
      ...(inputRead
        ? { inputReadScope: inputRead.scope, inputReadTurns: inputRead.turns }
        : {}),
    });
    const generation = {
      ...generationSummary(basePayload),
      ...(nativeContinuation ? { nativeOutputBudget: nativeContinuation.total } : {}),
    };

    if (auditContext) {
      audit.record('request-configured', {
        ...auditContext,
        model,
        requestedModel,
        generation,
        images,
        stream: streaming,
        inputReadMode,
        continuationMode: nativeContinuation ? 'native' : extended ? 'prompt' : 'none',
      });
    }

    const diagnostics = () => ({
      id: id.slice(0, 8),
      model: requestedModel,
      modelIdentity,
      startedAt: new Date(started).toISOString(),
      elapsedMs: sinceStart(),
      rounds: round,
      ...timing,
      generation,
      ...trace.snapshot(),
      ...envelopeMetadata(),
      inputReadEnabled: !!inputRead,
      inputReadCompleted: inputRead?.mode === 'real' && inputRead.ready === true,
      inputReadMode,
      inputReadCalls: inputRead?.calls ?? 0,
      continuationMode: nativeContinuation ? 'native' : extended ? 'prompt' : 'none',
      ...(wrapped
        ? {
            transport: 'tool-envelope',
            toolObserved: toolCallsObserved,
            toolGuard: 'tail-user-v1',
            toolPromptStyle: config.toolPromptStyle ?? 'legacy',
            assistantTail: originalBody.contents.at(-1)?.role === 'model',
          }
        : {}),
      ...(reason ? { finishReason: reason } : {}),
    });

    const maxContinuations = extended ? config.maxContinuations ?? 2 : 0;
    const sendTask = message =>
      send(owner, {
        ...message,
        ...(message.type === 'request'
          ? {
              modelIdentity,
              ...(owner.panelVersion === 1 ? { maxContinuations } : {}),
              ...(headless
                ? { diagnosticStage: trace.current.reason, diagnosticRound: round }
                : {}),
              requestCounts: trace.snapshot().requestCounts,
            }
          : {}),
        requestId: currentId,
        logicalRequestId: id,
        connectionId: owner.connectionId,
        attemptIndex,
      });

    // Throttle metadata only. Complete delivery must never leak buffered text to the panel.
    let progressTimer;
    let lastReport = -250;
    const reportProgress = () => {
      clearTimeout(progressTimer);
      progressTimer = undefined;
      if (ended || owner.panelVersion !== 1 || timing.lastUpstreamMs === undefined) return;
      lastReport = sinceStart();
      sendTask({
        type: 'generation-progress',
        bodyChars: timing.bodyChars + continuationBuffer.length,
        thoughtChars: timing.thoughtChars,
        round, maxContinuations, elapsedMs: lastReport, lastUpstreamMs: timing.lastUpstreamMs,
      });
    };

    const ensureSSE = () => {
      if (res.destroyed) {
        throw new ApiError(499, '调用方已断开', 'client_disconnected');
      }
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.writeHead(200, {
          'Cache-Control': 'no-cache',
          'X-Accel-Buffering': 'no',
        });
      }
      if (res.writableLength > 2 * 1024 * 1024) {
        throw new ApiError(502, '调用方读取过慢', 'slow_client');
      }
    };

    const streamWrite = data => {
      ensureSSE();
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const oaChunk = (delta, finish_reason = null, extra = {}) => ({
      id: `chatcmpl-${id}`,
      object: 'chat.completion.chunk',
      created,
      model: `pg-${requestedModel}`,
      choices: [{ index: 0, delta, finish_reason }],
      ...extra,
    });

    const publishParts = clean => {
      if (!streaming || !clean.length) return;
      if (openai) {
        if (!roleSent) {
          streamWrite(oaChunk({ role: 'assistant' }));
          roleSent = true;
        }
        for (const part of clean) {
          if (typeof part.text === 'string') {
            if (!part.thought && part.text) timing.firstClientTextMs ??= sinceStart();
            streamWrite(oaChunk({ [part.thought ? 'reasoning_content' : 'content']: part.text }));
          }
        }
        return;
      }
      if (clean.some(part => !part.thought && part.text)) {
        timing.firstClientTextMs ??= sinceStart();
      }
      streamWrite(geminiChunk({ parts: clean }));
    };

    const forwardParts = incoming => {
      const clean = incoming.map(({ text, thought, thoughtSignature }) => ({
        ...(typeof text === 'string' ? { text } : {}),
        ...(thought ? { thought: true } : {}),
        ...(thoughtSignature ? { thoughtSignature } : {}),
      }));
      parts.push(...clean);
      if (
        timing.firstBodyMs === undefined &&
        owner.mmdb &&
        clean.some(part => !part.thought && part.text)
      ) {
        sendTask({ type: 'body-start' });
      }
      for (const part of clean) {
        if (!part.thought && part.text) {
          trace.body(part.text.length, sinceStart());
          timing.bodyChunks++;
          timing.bodyChars += part.text.length;
          timing.firstBodyMs ??= sinceStart();
          timing.lastBodyMs = sinceStart();
        }
      }
      if (!completeOutput) publishParts(clean);
    };

    const makeParser = () =>
      new FrameParser(frame => {
        timing.frames++;
        timing.firstFrameMs ??= sinceStart();
        const reading = inputRead && !inputRead.ready;
        const event = decodeFrame(frame, {
          allowMultipleFunctionCalls: externalTools,
          decodeFunctionCall: externalCalls
            ? (call, meta) => externalCalls.decode(call, meta)
            : reading
              ? (call, meta) => inputRead.decode(call, meta)
              : wrapped
                ? call => {
                    const part = envelope.decode(call);
                    return part ? { ...part, fromTool: true } : null;
                  }
                : undefined,
        });

        if (reason && (event.functionCallCount || event.parts.some(part => part.text))) {
          throw new ApiError(
            502,
            '完成状态后仍收到生成内容，未将异常响应标为成功',
            'invalid_upstream'
          );
        }
        if (completeOutput && reason && event.finishReason) {
          throw new ApiError(502, '同一回复出现多个完成状态', 'invalid_upstream');
        }

        trace.frame(event.usageMetadata, event.finishReason);
        if (reading) {
          inputRead.observe(frame, event);
          reason = event.finishReason ?? reason;
          roundHasContent ||= inputRead.calls > 0;
          return;
        }

        nativeContinuation?.observe(event);
        if (externalToolWait) {
          // Tool names and reasoning can precede buffered arguments by minutes.
          roundHasContent ||=
            externalCalls.calls.some(call => call.args !== undefined) ||
            (toolPolicy.mode === 'AUTO' &&
              event.parts.some(part => !part.thought && part.text?.trim()));
        } else {
          roundHasContent ||= event.parts.some(
            part =>
              part.text?.trim() &&
              (!wrapped || (!part.thought && (!requireTool || part.fromTool)))
          );
        }

        toolCallsObserved ||= envelope.observed;
        reason = event.finishReason ?? reason;
        responseId = event.responseId ?? responseId;

        for (const part of event.parts) {
          if (part.text) {
            if (part.thought) {
              timing.thoughtChunks++;
              timing.thoughtChars += part.text.length;
            } else if (!part.fromTool) {
              timing.plainTextChunks++;
              timing.plainTextChars += part.text.length;
              timing.firstPlainTextMs ??= sinceStart();
            }
          }
        }

        // A selected tool-only route must never silently become plain output.
        // Reject at the first visible ordinary body instead of discarding a
        // whole answer and reporting the mismatch minutes later at STOP.
        plainObserved ||= event.parts.some(
          part => !part.thought && !part.fromTool && part.text?.trim()
        );
        if (wrapped && plainObserved && (requireTool || envelope.observed)) {
          throw new ApiError(
            502,
            envelope.observed
              ? '上游混合输出工具正文和普通正文，无法保证完整交付，本次生成已停止。'
              : '模型开始输出普通正文，未调用正文工具；本次工具模式已停止，未切换为普通输出。',
            envelope.observed ? 'mixed_tool_output' : 'tool_not_used'
          );
        }

        // Anti-truncation must not silently accept an ordinary text answer.
        const deliver = event.parts.filter(part => !requireTool || part.thought || part.fromTool);
        if (extended && !nativeContinuation && round > 0) {
          // A prompt continuation can replay previous paragraphs. Commit its
          // body only after clean transport completion and exact seam checks.
          for (const part of deliver) {
            if (part.fromTool) continuationBuffer += part.text ?? '';
          }
          forwardParts(deliver.filter(part => !part.fromTool));
        } else {
          forwardParts(deliver);
        }
      });

    let parser = makeParser();

    const receive = raw => {
      trace.data(sinceStart());
      observeRequests();
      roundHasData = true;
      if (timing.phase !== 'streaming') {
        timing.phase = 'streaming';
        timing.phaseAtMs = sinceStart();
        timing.streamingMs ??= sinceStart();
      }
      timing.upstreamChunks++;
      timing.upstreamBytes += Buffer.byteLength(raw);
      timing.firstUpstreamMs ??= sinceStart();
      timing.lastUpstreamMs = sinceStart();
      if (parser.raw.length + raw.length > 32 * 1024 * 1024) {
        throw new ApiError(502, '上游响应超过 32 MiB', 'upstream_too_large');
      }
      parser.push(raw);
      deadlines.data(sinceStart(), roundHasContent);
      if (owner.panelVersion === 1 && !progressTimer) {
        const wait = lastReport + 250 - sinceStart();
        if (wait <= 0) reportProgress();
        else progressTimer = setTimeout(reportProgress, wait);
      }
    };

    let timer;
    let keepAlive;

    const cleanup = (status, message = '', errorCode) => {
      if (progressTimer) reportProgress();
      owner.finishLogicalRequest?.(id);
      ended = true;
      clearTimeout(timer);
      clearInterval(keepAlive);
      pending.delete(currentId);
      sendExperiments();
      trace.end(status, sinceStart());
      history.add({ ...diagnostics(), status, ...(errorCode ? { errorCode } : {}) });
      auditFinish(status, {
        model,
        requestedModel,
        ...trace.snapshot(),
        code: errorCode,
        firstBodyMs: timing.firstClientTextMs ?? timing.firstBodyMs,
        firstByteMs: timing.firstUpstreamMs,
        generation,
        finishReason: reason,
      });
      if (owner.mmdb) {
        const { usage, usageComplete, attempts, requestCounts } = trace.snapshot();
        sendTask({
          type: 'settled',
          status,
          message,
          elapsedMs: sinceStart(),
          diagnostics: {
            id: id.slice(0, 8),
            modelIdentity,
            finishReason: reason ?? null,
            rounds: round,
            usage,
            usageComplete,
            attempts,
            requestCounts,
            inputReadMode,
            ...envelopeMetadata(),
          },
        });
      }
    };

    const abort = error => {
      if (ended) return;
      sendTask({ type: 'cancel' });
      cleanup(error.status === 499 ? 'cancelled' : 'failed', error.message, error.code);
      fail(res, error);
    };

    // Re-arm against absolute deadlines, never against progress or heartbeats.
    const refreshIdleTimer = () => {
      if (ended) return;
      clearTimeout(timer);
      const deadline = deadlines.next();
      timer = setTimeout(
        () => abort(new ApiError(504, deadline.message, deadline.code)),
        Math.max(0, deadline.at - sinceStart())
      );
    };
    refreshIdleTimer();

    keepAlive = setInterval(() => {
      if (ended || res.writableEnded) return;
      try {
        if (streaming) {
          ensureSSE();
          res.write(': mmdb-waiting\n\n');
        } else {
          jsonHeartbeat(res);
        }
        timing.clientKeepAlives++;
        timing.lastKeepAliveMs = sinceStart();
      } catch (error) {
        abort(error);
      }
    }, config.streamKeepAliveMs ?? 15000);

    const finish = () => {
      if (progressTimer) reportProgress();
      parser.end();

      if (inputRead && !inputRead.ready) {
        inputRead.complete(reason);
        basePayload = encodePayload(originalBody);
        nativeContinuation = useNative ? new NativeContinuation(basePayload, capability) : null;
        trace.end('finished', sinceStart());
        trace.nativeContinuation = !!nativeContinuation;
        trace.begin(sinceStart(), 0, 'initial');
        const previous = pending.get(currentId);
        pending.delete(currentId);
        currentId = `${id}-answer`;
        reason = undefined;
        responseId = undefined;
        roundHasData = false;
        roundHasContent = false;
        attemptIndex = 0;
        timing.phase = 'dispatched';
        timing.phaseAtMs = sinceStart();
        if (nativeContinuation) generation.nativeOutputBudget = nativeContinuation.total;
        parser = makeParser();
        pending.set(currentId, previous);
        deadlines.round(sinceStart(), owner.protocolVersion === 2);
        refreshIdleTimer();
        sendTask({
          type: 'request',
          model,
          round,
          allowNetworkRetry: false,
          elapsedMs: sinceStart(),
          stream: true,
          requestBody: JSON.stringify(
            nativeContinuation ? nativeContinuation.payload() : basePayload
          ),
        });
        return;
      }

      assertSuccessfulFinish(reason, { allowContinuation: !!nativeContinuation });
      const externalParts = externalCalls?.finish(reason) ?? [];
      const nextNative = nativeContinuation?.next(reason, config.maxContinuations ?? 2);

      // Intermediate native rounds can carry only a name or thought. Preserve
      // the envelope state until the provider finishes the logical response.
      if (!nextNative) {
        if (requireTool && !envelope.observed && ['STOP', 'MAX_TOKENS'].includes(reason)) {
          throw new ApiError(502, '模型未调用正文工具，本次未退回普通输出。', 'tool_not_used');
        }
        if (
          wrapped &&
          envelope.observed &&
          !envelope.hasVisibleContent &&
          ['STOP', 'MAX_TOKENS'].includes(reason)
        ) {
          throw new ApiError(502, '上游调用了正文工具但未返回有效正文', 'empty_tool_envelope');
        }
        if (wrapped && !envelope.observed && !plainObserved && reason === 'STOP') {
          throw new ApiError(502, '上游没有返回有效任务结果', 'empty_tool_envelope');
        }
      }

      if (extended && !nativeContinuation && round > 0) {
        const joined = joinContinuation(
          parts.filter(p => !p.thought).map(p => p.text ?? '').join(''),
          continuationBuffer,
          previousRoundText
        );
        timing.continuationOverlapChars =
          (timing.continuationOverlapChars ?? 0) + joined.overlapChars;
        if (!joined.hasProgress && ['STOP', 'MAX_TOKENS'].includes(reason)) {
          throw new ApiError(
            502,
            '续写只重复已有正文或没有新增内容，已停止继续请求',
            'continuation_no_progress'
          );
        }
        if (joined.text) forwardParts([{ text: joined.text }]);
        continuationBuffer = '';
      }

      const visibleThisRound = parts
        .slice(currentPartsStart)
        .filter(p => !p.thought)
        .map(p => p.text ?? '')
        .join('');
      const budget =
        extended && !nativeContinuation
          ? continuationBudget(
              basePayload.wire[3][3],
              trace.snapshot({ excludeInputRead: true }).usage
            )
          : {};
      if (budget.remaining !== undefined) {
        timing.continuationRemainingTokens = budget.remaining;
      }

      let nextPrompt = false;
      if (!nativeContinuation && extended && reason === 'MAX_TOKENS' && visibleThisRound) {
        timing.continuationStop =
          budget.stop ?? (round >= (config.maxContinuations ?? 2) ? 'max_rounds' : undefined);
        nextPrompt = !timing.continuationStop;
      }

      if (nextNative || nextPrompt) {
        // Encode before transferring pending ownership, so an encoding error
        // still cancels/cleans up the actual in-flight request ID.
        const nextPayload =
          nextNative ??
          encodePayload(
            nextTurn(
              originalBody,
              parts.filter(p => !p.thought).map(p => p.text ?? '').join(''),
              budget.remaining
            )
          );
        const previous = pending.get(currentId);
        pending.delete(currentId);
        trace.end('continued', sinceStart());
        previousRoundText = visibleThisRound;
        round++;
        trace.begin(sinceStart(), round, 'continuation');
        currentId = `${id}-${round}`;
        currentPartsStart = parts.length;
        reason = undefined;
        roundHasData = false;
        roundHasContent = false;
        attemptIndex = 0;
        timing.phase = 'dispatched';
        timing.phaseAtMs = sinceStart();
        if (!nativeContinuation) envelope = new AnswerEnvelope();
        parser = makeParser();
        pending.set(currentId, previous);
        deadlines.round(sinceStart(), owner.protocolVersion === 2);
        refreshIdleTimer();
        sendTask({
          type: 'request',
          model,
          round,
          allowNetworkRetry:
            !inputRead && extended && !nativeContinuation && !timing.networkRetries,
          elapsedMs: sinceStart(),
          stream: true,
          requestBody: JSON.stringify(nextPayload),
        });
        return;
      }

      if (completeOutput && reason !== 'STOP') {
        throw new ApiError(
          502,
          `任务结果未完整结束（${reason}），未交付残缺正文。`,
          'incomplete_tool_output'
        );
      }
      if (completeOutput) publishParts(parts);

      // The public response and diagnostics share the same attempt ledger.
      // Failed or missing-usage attempts cannot disappear from aggregate costs.
      const { usage, usageComplete, requestCounts } = trace.snapshot();
      if (!streaming && parts.some(part => !part.thought && part.text)) {
        timing.firstClientTextMs ??= sinceStart();
      }

      if (streaming) {
        if (openai) {
          if (externalParts.length) {
            if (!roleSent) {
              streamWrite(oaChunk({ role: 'assistant' }));
              roleSent = true;
            }
            streamWrite(
              oaChunk({
                tool_calls: externalParts.map((part, index) => ({
                  index,
                  ...openAIToolCall(part),
                })),
              })
            );
          }
          streamWrite(
            oaChunk({}, externalParts.length ? 'tool_calls' : finishOpenAI(reason), {
              mmdb: {
                requestCounts,
                ...(headless ? { requestCountScope: 'runtime-dispatch' } : {}),
                inputReadMode,
                ...envelopeMetadata(),
                ...externalMetadata,
              },
            })
          );
          if (body.stream_options?.include_usage && openAIUsage(usage)) {
            streamWrite({ ...oaChunk({}), choices: [], usage: openAIUsage(usage) });
          }
          res.write('data: [DONE]\n\n');
        } else {
          streamWrite(
            geminiChunk({
              parts: externalParts,
              finishReason: reason,
              usageMetadata: usage,
              responseId,
            })
          );
        }
        res.end();
      } else if (openai) {
        const text = parts.filter(p => !p.thought).map(p => p.text).join('');
        const thought = parts.filter(p => p.thought).map(p => p.text).join('');
        json(res, 200, {
          id: `chatcmpl-${id}`,
          object: 'chat.completion',
          created,
          model: `pg-${requestedModel}`,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: text || (externalParts.length ? null : ''),
                ...(thought ? { reasoning_content: thought } : {}),
                ...(externalParts.length
                  ? { tool_calls: externalParts.map(openAIToolCall) }
                  : {}),
              },
              finish_reason: externalParts.length ? 'tool_calls' : finishOpenAI(reason),
            },
          ],
          ...(openAIUsage(usage) ? { usage: openAIUsage(usage) } : {}),
          mmdb: {
            continuations: round,
            usageComplete,
            requestCounts,
            ...(headless ? { requestCountScope: 'runtime-dispatch' } : {}),
            inputReadCompleted: inputRead?.mode === 'real' && inputRead.ready === true,
            inputReadMode,
            ...envelopeMetadata(),
            ...externalMetadata,
            continuationMode: nativeContinuation ? 'native' : extended ? 'prompt' : 'none',
            ...(wrapped
              ? { transport: 'tool-envelope', toolObserved: toolCallsObserved }
              : {}),
          },
        });
      } else {
        json(
          res,
          200,
          geminiChunk({
            parts: [...parts, ...externalParts],
            usageMetadata: usage,
            finishReason: reason,
            responseId,
          })
        );
      }

      cleanup('finished');
    };

    res.on('close', () => {
      if (!ended) abort(new ApiError(499, '调用方已断开', 'client_disconnected'));
    });

    pending.set(currentId, {
      owner,
      logicalRequestId: id,
      abort,
      diagnostics,
      handle(msg) {
        try {
          if (ended) return;

          if (owner.protocolVersion === 2) {
            if (msg.connectionId !== owner.connectionId || msg.logicalRequestId !== id) return;
            const accountSwitch =
              owner.kind === 'headless' &&
              msg.type === 'progress' &&
              msg.phase === 'account-switch' &&
              msg.attemptIndex === attemptIndex + 1 &&
              !roundHasData &&
              msg.attemptIndex < 16;
            if (accountSwitch) {
              attemptIndex++;
              timing.accountSwitches = (timing.accountSwitches ?? 0) + 1;
              trace.phase('account-switch', sinceStart());
              return;
            }
            const retry =
              msg.type === 'progress' &&
              msg.phase === 'network-retry' &&
              msg.attemptIndex === attemptIndex + 1 &&
              !inputRead &&
              extended &&
              !nativeContinuation &&
              !timing.networkRetries &&
              !roundHasData;
            if (retry) {
              attemptIndex++;
            } else if (msg.attemptIndex !== attemptIndex) {
              return;
            }
          }

          if (msg.type === 'progress') {
            if (Object.hasOwn(phaseFields, msg.phase)) {
              if (msg.phase === 'network-retry') {
                if (
                  inputRead ||
                  !extended ||
                  nativeContinuation ||
                  timing.networkRetries ||
                  roundHasData
                ) {
                  return;
                }
                timing.networkRetries++;
              }
              trace.phase(msg.phase, sinceStart(), msg.httpStatus);
              observeRequests();
              timing.phase = msg.phase;
              timing.phaseAtMs = sinceStart();
              timing[phaseFields[msg.phase]] ??= sinceStart();
              if (
                msg.phase === 'headers' &&
                Number.isInteger(msg.httpStatus) &&
                msg.httpStatus >= 100 &&
                msg.httpStatus <= 599
              ) {
                timing.upstreamHttpStatus = msg.httpStatus;
              }
              if (
                ['preparing', 'proof', 'request-sent', 'headers', 'streaming'].includes(
                  msg.phase
                )
              ) {
                deadlines.start(sinceStart());
                refreshIdleTimer();
              }
            }
            return;
          }

          if (msg.type === 'error') {
            const error = new ApiError(
              msg.status >= 400 && msg.status <= 599 ? msg.status : 502,
              msg.error?.message ?? '执行器失败',
              msg.error?.code
            );
            if (owner.kind === 'headless' && Number.isFinite(msg.error?.retryAt)) {
              error.retryAt = msg.error.retryAt;
            }
            abort(error);
            return;
          }

          if (msg.type === 'stream-chunk') {
            if (typeof msg.chunkBody !== 'string') {
              throw new ApiError(502, '执行器数据格式错误');
            }
            if (msg.chunkBody.length) {
              receive(msg.chunkBody);
              refreshIdleTimer();
            }
          }
          if (msg.type === 'response') {
            if (typeof msg.rawResponse !== 'string') {
              throw new ApiError(502, '执行器数据格式错误');
            }
            receive(msg.rawResponse);
            finish();
          }
          if (msg.type === 'stream-end') finish();
        } catch (e) {
          abort(
            e instanceof ApiError
              ? e
              : new ApiError(502, '无法解析上游响应，可能是 Google 协议变化', 'invalid_upstream')
          );
        }
      },
    });

    sendExperiments();
    sendTask({
      type: 'request',
      model,
      experimentUsage: inputRead
        ? inputReadMode === 'synthetic'
          ? 'input-synthetic'
          : 'input-read'
        : !extended
          ? 'plain'
          : config.nativeContinuation === true
            ? nativeContinuation
              ? 'native'
              : 'unavailable'
            : 'off',
      allowNetworkRetry:
        !inputRead && extended && !nativeContinuation && !timing.networkRetries,
      elapsedMs: sinceStart(),
      stream: true,
      requestBody: JSON.stringify(payload),
    });
  } catch (e) {
    auditFinish(e.status === 499 ? 'cancelled' : 'failed', {
      code: e.code ?? 'internal_error',
      httpStatus: e.status ?? 500,
    });
    fail(res, e);
  } finally {
    if (admission) preparing.delete(admission);
  }
}
