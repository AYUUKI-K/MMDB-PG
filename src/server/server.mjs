import http from 'node:http';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { createAccountPool } from '../../runtime-manager/src/headless-pool.mjs';
import { createRuntimeWatchdog } from '../../runtime-manager/src/headless-watchdog.mjs';
import { ApiError } from './protocol.mjs';
import { readConfig, saveExperimentalConfig, saveModelPreferences } from './config.mjs';
import {
  modelCapability,
  supportsNativeContinuation,
  CATALOG_TTL_MS,
  selectableModels,
} from './capabilities.mjs';
import { MMDB_VERSION } from '../shared/version.js';
import { diagnosticHistory } from './diagnostics.mjs';
import { json } from './json-response.mjs';
import { runExperimentProbe } from './experiment-probes.mjs';
import {
  experimentSettings,
  EXPERIMENT_DEFAULTS,
  EXPERIMENT_AVAILABILITY,
} from '../shared/experiments.js';
import { createHeadlessExecutor } from './headless-executor.mjs';
import {
  readRuntimeSettings,
  runtimeAdmin,
  ensureRuntime,
  runtimeRoot,
} from './headless-runtime.mjs';
import { runtimeInspector } from '../../runtime-manager/src/headless-operations.mjs';
import { appRoot, assetRoot } from './paths.mjs';
import { bodyJSON, fail, isAuthorized, validHost, validOrigin } from './http-helpers.mjs';
import { attachWebSocketBridge } from './ws-bridge.mjs';
import { handleGenerationRequest } from './generation-runner.mjs';

export function loadConfig() {
  return readConfig();
}

export function createRelay(config) {
  const pending = new Map();
  const preparing = new Set();
  const history = diagnosticHistory(config.diagnosticsPath);
  const recent = history.recent;
  let executor = null;

  const runtimeSettings =
    config.executionBackend === 'headless'
      ? (config.headless ?? readRuntimeSettings())
      : null;
  const pool = runtimeSettings
    ? (config.headlessPool ??
      (!config.headless
        ? createAccountPool({
            root: runtimeRoot(),
            admin: runtimeAdmin(runtimeSettings),
            recover: () => ensureRuntime(),
          })
        : null))
    : null;
  const audit = config.callDiagnostics ?? pool?.diagnostics;
  const watchdog = pool ? createRuntimeWatchdog(() => pool.recoverOnce()) : null;
  const headless = runtimeSettings
    ? createHeadlessExecutor(
        runtimeSettings,
        message => {
          const task = pending.get(message.requestId);
          if (task?.owner === headless) task.handle(message);
        },
        {
          inspect: pool ? () => pool.summary() : runtimeInspector(runtimeAdmin(runtimeSettings)),
          pool,
        }
      )
    : null;
  if (headless) executor = headless;

  const requestTotals = {
    startedAt: new Date().toISOString(),
    total: 0,
    inputRead: 0,
    answer: 0,
    continuation: 0,
    retry: 0,
    probe: 0,
  };
  const addRequestCounts = counts => {
    for (const key of ['total', 'inputRead', 'answer', 'continuation', 'retry', 'probe']) {
      requestTotals[key] += counts[key] ?? 0;
    }
  };

  const send = (ws, data) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  };

  const experiments = (target = executor) => ({
    settings: experimentSettings(
      Object.fromEntries(
        Object.entries(EXPERIMENT_DEFAULTS).map(([key, value]) => [key, config[key] ?? value])
      )
    ),
    availability: EXPERIMENT_AVAILABILITY,
    nativeModels: config.models.filter(model =>
      supportsNativeContinuation(modelCapability(target, model))
    ),
    busy: pending.size + preparing.size > 0,
  });

  const sendExperiments = () => {
    if (executor?.protocolVersion === 2) {
      send(executor, {
        type: 'experiments',
        connectionId: executor.connectionId,
        ...experiments(),
      });
    }
  };

  const saveExperiments = value => {
    let settings;
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
      settings = experimentSettings({ ...experiments().settings, ...value });
    } catch {
      throw new ApiError(400, '生成设置格式无效', 'invalid_experiment_settings');
    }
    if (pending.size + preparing.size) {
      throw new ApiError(409, '生成或验证进行中，请结束后再修改生成设置', 'experiment_busy');
    }
    try {
      config.persistExperiments?.(settings);
    } catch {
      throw new ApiError(500, '无法保存生成设置，原设置保持不变', 'experiment_save_failed');
    }
    Object.assign(config, settings);
    sendExperiments();
    return experiments();
  };

  const state = {
    pending,
    preparing,
    headless,
    getExecutor: () => executor,
    setExecutor: ws => {
      executor = ws;
    },
  };

  const server = http.createServer(async (req, res) => {
    let auditContext;
    let auditEnded = false;
    const auditFinish = (status, extra = {}) => {
      if (!auditContext || auditEnded) return;
      auditEnded = true;
      audit.record('request-finish', {
        ...auditContext,
        status,
        elapsedMs: Date.now() - auditContext.at,
        ...extra,
      });
    };

    try {
      const port = server.address()?.port;
      if (!validHost(req, port) || !validOrigin(req, port)) {
        throw new ApiError(403, '不允许的 Host 或 Origin');
      }
      if (req.headers.origin) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Headers': 'Authorization,Content-Type,x-goog-api-key',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        });
        res.end();
        return;
      }

      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/health') {
        const runtime = await headless?.status();
        json(res, 200, {
          service: 'local-pg',
          version: `mmdb-${MMDB_VERSION}`,
          executionBackend: headless ? 'headless' : 'browser',
          executorOnline: runtime ? runtime.ready : !!executor,
          ...(runtime ? { runtime } : {}),
          pending: pending.size + preparing.size,
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/preview') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(readFileSync(new URL('preview.html', assetRoot)));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          `本机 PG 反代\n\n执行后端: ${
            headless
              ? '独立运行时，状态见 /health'
              : executor
                ? '浏览器已连接'
                : '浏览器未连接，请安装脚本并在 AI Studio 点击一键激活'
          }\n\n${
            headless
              ? '账号管理: npm run headless -- manage'
              : `安装油猴脚本: http://127.0.0.1:${port}/local-pg.user.js`
          }\nOpenAI Base URL: http://127.0.0.1:${port}/v1\n密钥保存在程序目录 config.json\n\n用法见 README.md。`
        );
        return;
      }

      if (req.method === 'GET' && ['/local-pg.user.js', '/local-pg.meta.js'].includes(url.pathname)) {
        const source = readFileSync(new URL('local-pg.user.js', assetRoot), 'utf8')
          .replaceAll('"__LOCAL_PG_KEY__"', () => JSON.stringify(config.apiKey))
          .replaceAll('__LOCAL_PG_PORT__', String(port));
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        const metaMarker = '// ==/UserScript==';
        res.end(
          url.pathname.endsWith('.meta.js')
            ? source.slice(0, source.indexOf(metaMarker) + metaMarker.length) + '\n'
            : source
        );
        return;
      }

      if (
        audit &&
        req.method === 'POST' &&
        (url.pathname === '/v1/chat/completions' ||
          /^\/v1beta\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(
            url.pathname
          ))
      ) {
        auditContext = { requestId: randomUUID(), source: 'mmdb', at: Date.now() };
        audit.record('request-start', auditContext);
        res.setHeader('X-MMDB-Request-Id', auditContext.requestId);
      }

      if (!isAuthorized(req, config.apiKey)) {
        throw new ApiError(401, '本机 API Key 不正确', 'unauthorized');
      }

      if (req.method === 'POST' && (
        (url.pathname === '/v1/lan/enable' && config.ensureLAN) ||
        (url.pathname === '/v1/lan/disable' && config.disableLAN)
      )) {
        if (
          req.headers.origin &&
          ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(req.headers.origin)
        ) {
          throw new ApiError(403, '仅允许本机菜单更改手机入口');
        }
        const disable = url.pathname === '/v1/lan/disable';
        const address = url.searchParams.get('address') ?? undefined;
        if ((disable || address !== undefined) && (pending.size || preparing.size || executor?.probeActive)) {
          throw new ApiError(409, '生成或验证进行中，请结束后再更改局域网设置。', 'lan_busy');
        }
        json(res, 200, disable ? await config.disableLAN() : await config.ensureLAN(address));
        return;
      }

      if (url.pathname === '/v1/experiments' && req.method === 'GET') {
        json(res, 200, experiments());
        return;
      }

      if (url.pathname === '/v1/experiments' && req.method === 'POST') {
        json(res, 200, saveExperiments(await bodyJSON(req)));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/experiments/probe') {
        if (headless) {
          throw new ApiError(
            400,
            '独立运行时请使用本地管理页测试；浏览器能力探测不适用',
            'headless_probe_unsupported'
          );
        }
        const result = await runExperimentProbe({
          body: await bodyJSON(req),
          owner: executor,
          pending,
          send,
          res,
          models: config.models,
          onChange: sendExperiments,
          onRequest: () => {
            addRequestCounts({ total: 1, probe: 1 });
            if (executor?.protocolVersion === 2) {
              send(executor, {
                type: 'request-counts',
                connectionId: executor?.connectionId,
                requestTotals,
              });
            }
          },
        });
        json(res, 200, result);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/status') {
        const runtime = await headless?.status();
        const catalogState = executor?.catalog
          ? Date.now() - executor.catalogAt < CATALOG_TTL_MS
            ? 'ready'
            : 'stale'
          : (executor?.catalogState ?? 'unavailable');
        json(res, 200, {
          version: MMDB_VERSION,
          revision: `release-${MMDB_VERSION}`,
          executionBackend: headless ? 'headless' : 'browser',
          requestCountScope: headless ? 'runtime-dispatch' : 'upstream',
          executorOnline: runtime ? runtime.ready : !!executor,
          ...(runtime ? { runtime } : {}),
          executorVersion: executor?.mmdbVersion ?? null,
          executorProtocol: executor?.protocolVersion ?? 1,
          page:
            executor?.pageLiveness?.snapshot() ?? {
              state: executor ? 'unsupported' : 'offline',
            },
          nativeContinuationEnabled: config.nativeContinuation === true,
          catalog: {
            state: catalogState,
            updatedAt: executor?.catalogAt || null,
            models: config.models.map(model => ({
              model,
              capability: modelCapability(executor, model) ?? null,
            })),
          },
          experiments: experiments(),
          connections: config.connectionStatus?.(),
          requestTotals,
          pending: pending.size + preparing.size,
          active: [...new Set(pending.values())].map(task => task.diagnostics()),
          recent,
        });
        return;
      }

      if (req.method === 'GET' && ['/v1/models', '/v1beta/models'].includes(url.pathname)) {
        const models = selectableModels(executor, config.models, !!headless, config.modelPreferences);
        json(
          res,
          200,
          url.pathname.startsWith('/v1/')
            ? {
                object: 'list',
                data: models.map(id => ({
                  id,
                  object: 'model',
                  owned_by: 'local-playground',
                })),
              }
            : {
                models: models.map(id => ({
                  name: `models/${id}`,
                  displayName: id,
                  supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
                })),
              }
        );
        return;
      }

      const native = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(
        url.pathname
      );
      const openai = url.pathname === '/v1/chat/completions';
      if (req.method !== 'POST' || (!native && !openai)) {
        throw new ApiError(404, '接口不存在');
      }

      await handleGenerationRequest({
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
      });
    } catch (e) {
      auditFinish(e.status === 499 ? 'cancelled' : 'failed', {
        code: e.code ?? 'internal_error',
        httpStatus: e.status ?? 500,
      });
      fail(res, e);
    }
  });

  const bridge = attachWebSocketBridge({
    server,
    config,
    state,
    send,
    experiments,
    sendExperiments,
    saveExperiments,
    requestTotals,
  });

  return {
    server,
    wss: bridge.wss,
    close: () => {
      watchdog?.close();
      headless?.close();
      for (const task of [...pending.values()]) {
        task.abort(new ApiError(503, '本地服务已停止', 'server_stopped'));
      }
      bridge.close();
      server.close();
    },
  };
}

export async function main() {
  const config = loadConfig();
  if (config.executionBackend === 'headless') await ensureRuntime();
  const relay = createRelay({
    ...config,
    persistExperiments: saveExperimentalConfig,
    persistModelPreferences: saveModelPreferences,
    diagnosticsPath: fileURLToPath(new URL('diagnostics.log', appRoot)),
  });
  relay.server.on('error', e => {
    console.error(`启动失败: ${e.message}`);
    process.exitCode = 1;
    relay.close();
  });
  const pidFile = new URL('runtime.pid', appRoot);
  relay.server.listen(config.port, '127.0.0.1', () => {
    writeFileSync(pidFile, String(process.pid));
    console.log(
      `Local PG: http://127.0.0.1:${config.port}\nOpenAI Base URL: http://127.0.0.1:${config.port}/v1\n${
        process.env.MMDB_API_KEY ? '密钥由 MMDB_API_KEY 提供'
          : config.apiKey === 'mmdb' ? '默认密钥：mmdb' : '自定义密钥见 config.json 的 apiKey'
      }\n${
        config.executionBackend === 'headless'
          ? '独立运行时模式；账号管理：npm run headless -- manage'
          : '请保持后端与 AI Studio 标签页运行。'
      }`
    );
  });
  process.on('exit', () => {
    try {
      if (readFileSync(pidFile, 'utf8') === String(process.pid)) unlinkSync(pidFile);
    } catch {}
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      relay.close();
    });
  }
}
