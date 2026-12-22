// MMDB executor: bounded serial work, per-connection ownership, no offline replay.
async function clearRetiredEmailSuggestions() {
  try {
    if (typeof GM_deleteValue === 'function') await GM_deleteValue('mmdb.accountEmails');
  } catch {
    // Some mobile script managers reject deletes. This legacy key is never read.
  }
}

export function startMMDB(options = {}) {
  if (
    document.querySelector('mmdb-local-bridge') ||
    document.documentElement.dataset.mmdbBridgeMounted === 'true'
  ) {
    return;
  }
  document.documentElement.dataset.mmdbBridgeMounted = 'true';

  const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  const port = Number(options.port) || 8765;
  const saved = (key, fallback) =>
    typeof GM_getValue === 'function' ? GM_getValue(`mmdb.${key}`, fallback) : fallback;
  const persist = (key, value) => {
    if (typeof GM_setValue === 'function') GM_setValue(`mmdb.${key}`, value);
  };

  // A random base64url key may also begin with two underscores.
  let key = saved('key', /^__LOCAL_PG_KEY_{2}$/.test(options.key) ? 'mmdb' : options.key || 'mmdb');
  let activeRequest;
  let activeLogicalRequest;
  let generation;
  let cancelTimer;
  let experimentTimer;
  let menuSaveTimer;
  let activationController;
  let activating = false;
  void clearRetiredEmailSuggestions();

  let sessionRevision = -1;
  let connectionBlock = null;
  let takeoverConnectionId = null;
  let socket;
  let reconnectTimer;
  let registrationRetries = 0;
  let catalogTimer;
  let catalogReplyTimer;
  let catalogController;
  let wakeLock;
  let wakePending = false;
  let wakeWanted = false;
  let stopped = false;
  let chain = Promise.resolve();
  let completed = 0;
  let keepAliveEnabled = saved('keepAlive', true) !== false;
  let audioKeepAliveEnabled = saved('audioKeepAlive', false) === true;
  const jobs = new Map();

  const ui = mountBridgePanel(
    {
      activate: async () => {
        if (activating || stopped || connectionBlock === 'headless') return;
        if (jobs.size) {
          ui.update({ error: '请先结束酒馆生成，再激活会话。' });
          return;
        }
        connectionBlock = null;
        registrationRetries = 0;
        takeoverConnectionId = null;
        activating = true;
        activationController = new page.AbortController();
        clearTimeout(reconnectTimer);
        disconnect();
        ui.update({ activating: true, error: '', activationError: '' });
        try {
          await session.activate(activationController.signal);
          if (!stopped) {
            ui.update({ session: session.ready });
            ui.addEvent('Meow · 会话已激活');
          }
        } catch (error) {
          if (!stopped) {
            // The backend probe in finally must not erase a Playground failure.
            const activationError = error.message || '激活未完成，请检查 AI Studio 页面。';
            ui.update({ activationError });
            ui.addEvent(`激活未完成 · ${activationError}`);
          }
        } finally {
          activating = false;
          activationController = null;
          if (!stopped) {
            ui.update({ activating: false });
            connect();
          }
        }
      },
      reconnect: () => {
        if (jobs.size || activating) return;
        const target = takeoverConnectionId;
        connectionBlock = null;
        registrationRetries = 0;
        takeoverConnectionId = null;
        clearTimeout(reconnectTimer);
        disconnect();
        connect(target);
      },
      saveKey: value => {
        if (jobs.size || activating) return;
        key = value;
        persist('key', value);
        connectionBlock = null;
        registrationRetries = 0;
        takeoverConnectionId = null;
        disconnect();
        connect();
        ui.addEvent('连接设置已保存');
        ui.update({ error: '' });
      },
      saveTheme: value => persist('theme', value),
      saveThemeMode: value => persist('themeMode', value),
      savePosition: value => persist('position', value),
      setKeepAlive: value => {
        keepAliveEnabled = value === true;
        persist('keepAlive', keepAliveEnabled);
        background.setEnabled(keepAliveEnabled);
      },
      setAudioKeepAlive: value => {
        audioKeepAliveEnabled = value === true;
        persist('audioKeepAlive', audioKeepAliveEnabled);
        silentAudio.setEnabled(audioKeepAliveEnabled);
      },
      resumeAudio: () => silentAudio.ensure({ gesture: true }),
      resume: () => resume(),
      refreshCatalog: () => refreshCatalog(socket, true),
      saveModelMenu: preferences => {
        if (!socket?.panelVersion || socket.readyState !== 1 || menuSaveTimer || jobs.size) {
          ui.update({ menuError: '请等本轮生成结束、后台连接就绪后再保存。' });
          return;
        }
        ui.update({ menuSaving: true, menuError: '' });
        tell(socket, { type: 'model-menu:set', connectionId: socket.connectionId, preferences });
        menuSaveTimer = setTimeout(() => {
          menuSaveTimer = null;
          ui.update({ menuSaving: false, menuError: '未收到保存确认，请重新连接后检查模型列表。' });
        }, 8000);
      },
      cancelGeneration: (requestId, logicalRequestId) => {
        const job = jobs.get(requestId);
        if (
          !socket?.panelVersion || socket.readyState !== 1 || cancelTimer ||
          !job?.running || job.owner !== socket || job.experiment || job.controller.signal.aborted ||
          !requestId || !logicalRequestId ||
          requestId !== activeRequest || logicalRequestId !== activeLogicalRequest
        ) return;
        // The server owns the logical request, including continuation rounds.
        // Wait for its cancel/settled response rather than abandoning the local stream.
        ui.update({ stopping: true });
        tell(socket, {
          type: 'generation:cancel',
          connectionId: socket.connectionId,
          requestId,
          logicalRequestId,
        });
        cancelTimer = setTimeout(() => {
          cancelTimer = null;
          ui.update({ stopping: false, error: '未收到停止确认，请在酒馆检查生成状态。' });
        }, 8000);
      },
      saveExperiments: settings => {
        if (socket?.readyState !== 1 || socket.protocolVersion !== 2) {
          ui.update({ experimentError: '请先连接新版后台。' });
          return;
        }
        clearTimeout(experimentTimer);
        ui.update({ experimentSaving: true, experimentError: '' });
        tell(socket, {
          type: 'experiments:set',
          connectionId: socket.connectionId,
          settings,
        });
        experimentTimer = setTimeout(
          () =>
            ui.update({
              experimentSaving: false,
              experimentError: '未收到保存确认，请重连检查当前设置。',
            }),
          8000
        );
      },
      toggleWake: async () => {
        wakeWanted = !wakeWanted;
        if (!wakeWanted) {
          const previous = wakeLock;
          wakeLock = null;
          ui.update({ wake: false });
          await previous?.release();
          return;
        }
        if (!navigator.wakeLock) {
          wakeWanted = false;
          ui.addEvent('此浏览器不支持屏幕常亮，请在系统设置中保持页面运行');
          return;
        }
        await syncWake();
      },
    },
    {
      apiKey: key,
      baseURL: `http://127.0.0.1:${port}/v1`,
      theme: saved('theme', 'dark'),
      themeMode: saved('themeMode', 'tavern'),
      tavernTheme: saved('tavernTheme', null),
      position: saved('position', null),
      pageWindow: page,
      keepAliveEnabled,
    }
  );

  const background = createBackgroundKeepAlive({
    page,
    enabled: keepAliveEnabled,
    changed: ({ enabled, state }) =>
      ui.update({ keepAliveEnabled: enabled, keepAliveState: state }),
  });
  const silentAudio = createSilentAudioKeepAlive({
    page,
    enabled: audioKeepAliveEnabled,
    changed: ({ enabled, state }) =>
      ui.update({ audioKeepAliveEnabled: enabled, audioKeepAliveState: state }),
  });
  const keepAliveTimer = setInterval(() => background.ensure(), 15000);
  const stopTheme = watchTavernTheme(theme => ui.update({ tavernTheme: theme }));
  const tell = (owner, message) => {
    if (owner?.readyState === 1) owner.send(JSON.stringify(message));
  };

  const session = new GooglePageSession(
    page,
    ready => {
      if (connectionBlock === 'retry') connectionBlock = null;
      if (sessionRevision !== session.contextVersion) {
        sessionRevision = session.contextVersion;
        clearTimeout(reconnectTimer);
        disconnect();
      }
      ui.update({ session: ready, ...(ready ? { activationError: '' } : {}) });
      if (connectionBlock === 'session' && ready) connectionBlock = null;
      if (!ready) {
        clearTimeout(reconnectTimer);
        if (socket?.sessionReady !== false) disconnect();
        connect();
        return;
      }
      connect();
      if (socket?.catalogRevision !== session.contextVersion) refreshCatalog(socket);
    },
    message => ui.addEvent(message)
  );

  async function refreshCatalog(owner, manual = false) {
    if (!owner || owner !== socket || owner.readyState !== 1 || owner.protocolVersion !== 2) {
      return;
    }
    if (manual) {
      if (!owner.panelVersion || catalogController || catalogReplyTimer || !session.ready) return;
      if (owner.lastManualRefresh != null && performance.now() - owner.lastManualRefresh < 5000) {
        ui.update({ catalogNotice: '刚刚刷新过，请稍等几秒再试。' });
        return;
      }
      owner.lastManualRefresh = performance.now();
    }
    clearTimeout(catalogTimer);
    catalogController?.abort();
    if (owner.panelVersion) ui.update({ menuRefreshing: true, catalogError: '', catalogNotice: '' });
    const controller = new page.AbortController();
    catalogController = controller;
    const revision = session.contextVersion;
    // Periodic refreshes keep the last successful catalog within its original TTL.
    // A new connection or page context must still invalidate previous evidence.
    if (owner.catalogRevision !== revision) {
      tell(owner, {
        type: 'catalog-invalidated',
        connectionId: owner.connectionId,
        sessionRevision: revision,
      });
    }
    owner.catalogRevision = revision;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const raw = await session.listModels(controller.signal);
      if (controller.signal.aborted) throw Error('aborted');
      if (owner === socket && revision === session.contextVersion) {
        if (owner.panelVersion) {
          catalogReplyTimer = setTimeout(() => {
            catalogReplyTimer = null;
            ui.update({ menuRefreshing: false, catalogError: '后台未确认模型目录，请稍后再刷新。' });
          }, 8000);
        }
        tell(owner, {
          type: 'model-catalog',
          connectionId: owner.connectionId,
          sessionRevision: revision,
          raw,
        });
      }
    } catch {
      if (catalogController === controller && owner === socket && !stopped) {
        const catalogError = controller.signal.aborted ? '模型目录刷新超时' : '模型目录刷新失败';
        ui.update({ menuRefreshing: false, catalogError: `${catalogError}，可手动重试。` });
        ui.addEvent(`${catalogError}，5 分钟后自动重试`);
      }
    } finally {
      clearTimeout(timeout);
      if (catalogController === controller) {
        catalogController = null;
        if (owner === socket && !stopped) {
          catalogTimer = setTimeout(() => refreshCatalog(owner), 5 * 60 * 1000);
        }
      }
    }
  }

  function resetConnection() {
    clearTimeout(catalogTimer);
    clearTimeout(catalogReplyTimer);
    clearTimeout(experimentTimer);
    clearTimeout(menuSaveTimer);
    clearTimeout(cancelTimer);
    menuSaveTimer = catalogReplyTimer = cancelTimer = null;
    catalogController?.abort();
    catalogController = null;
    activeRequest = activeLogicalRequest = generation = null;
    ui.update({
      link: 'disconnected',
      experiments: null,
      experimentSaving: false,
      requestTotals: null,
      modelMenu: null,
      menuSaving: false,
      menuRefreshing: false,
      menuError: '',
      catalogError: '',
      catalogNotice: '',
      generation: null,
      stopping: false,
      busy: false,
    });
  }

  function disconnect() {
    if (socket) {
      const previous = socket;
      socket = null;
      previous.close();
      for (const job of jobs.values()) {
        if (job.owner === previous) job.controller.abort();
      }
    }
    resetConnection();
  }

  function connect(target = null) {
    if (
      stopped ||
      activating ||
      connectionBlock ||
      socket?.readyState === 0 ||
      socket?.readyState === 1
    ) {
      return;
    }
    clearTimeout(reconnectTimer);
    ui.update({ link: 'connecting', connectionBlock: null, error: '' });
    const owner = new WebSocket(`ws://127.0.0.1:${port}/api/build/ws`);
    socket = owner;
    owner.sessionReady = session.ready;

    owner.onopen = () => {
      if (owner === socket) {
        tell(owner, {
          type: 'register',
          executorType: 'playground',
          apiKey: key,
          clientVersion: `mmdb-${MMDB_VERSION}`,
          protocolVersion: 2,
          panelVersion: 1,
          pageHeartbeat: 1,
          sessionReady: session.ready,
          ...(target ? { takeoverConnectionId: target } : {}),
        });
      }
    };

    owner.onmessage = event => {
      if (owner !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

      if (msg.type === 'connection-blocked') {
        if (
          ['occupied', 'busy', 'replaced'].includes(msg.reason) &&
          typeof msg.ownerConnectionId === 'string' &&
          msg.ownerConnectionId.length <= 64
        ) {
          takeoverConnectionId = msg.ownerConnectionId;
        }
        return;
      }

      if (msg.type === 'registered') {
        connectionBlock = null;
        registrationRetries = 0;
        takeoverConnectionId = null;
        owner.connectionId = msg.connectionId;
        owner.protocolVersion = msg.protocolVersion;
        owner.panelVersion = msg.protocolVersion === 2 && msg.panelVersion === 1 ? 1 : 0;
        ui.update({
          link: 'connected',
          connectionBlock: null,
          error: '',
          experiments: msg.experiments ?? null,
          experimentError: '',
          requestTotals: msg.requestTotals ?? null,
          requestCounts: null,
          modelMenu: owner.panelVersion ? msg.modelMenu : null,
        });
        ui.addEvent('已连接本地服务');
        refreshCatalog(owner);
        return;
      }

      if (owner.protocolVersion === 2 && msg.connectionId !== owner.connectionId) return;

      if (msg.type === 'model-menu' && owner.panelVersion) {
        const patch = msg.modelMenu ? { modelMenu: msg.modelMenu } : {};
        if (typeof msg.saved === 'boolean') {
          clearTimeout(menuSaveTimer);
          menuSaveTimer = null;
          const menuError = msg.saved ? '' : msg.error?.message || '模型列表未保存。';
          ui.update({ ...patch, menuSaving: false, menuError, menuSaved: msg.saved });
          ui.addEvent(menuError || '模型列表已保存，回到酒馆重新获取列表即可。');
        } else {
          // Neither invalidation nor expiry acknowledges a pending ListModels request.
          if (['unavailable','stale'].includes(msg.modelMenu?.state) && !msg.error) {
            ui.update(patch);
            return;
          }
          clearTimeout(catalogReplyTimer);
          catalogReplyTimer = null;
          const catalogError = msg.error?.message ?? '';
          ui.update({ ...patch, menuRefreshing: false, catalogError });
          if (catalogError) ui.addEvent(catalogError);
        }
        return;
      }

      if (msg.type === 'generation-progress' && owner.panelVersion) {
        if (!generation || activeRequest !== msg.requestId || activeLogicalRequest !== msg.logicalRequestId) return;
        generation = { ...generation };
        for (const key of ['bodyChars', 'thoughtChars', 'round', 'maxContinuations', 'lastUpstreamMs']) {
          if (Number.isFinite(msg[key]) && msg[key] >= 0) generation[key] = msg[key];
        }
        ui.update({ generation });
        return;
      }

      if (msg.type === 'page-ping') {
        if (typeof msg.nonce !== 'string' || msg.nonce.length > 64) return;
        background.ensure();
        tell(owner, {
          type: 'page-pong',
          connectionId: owner.connectionId,
          nonce: msg.nonce,
          visibility: document.visibilityState,
          keepAlive: background.state,
        });
        return;
      }

      if (msg.type === 'experiments') {
        clearTimeout(experimentTimer);
        ui.update({
          experiments: msg,
          experimentSaving: false,
          experimentError: msg.error?.message ?? '',
        });
        return;
      }

      if (msg.type === 'request-counts') {
        ui.update({
          requestTotals: msg.requestTotals,
          ...(msg.logicalRequestId === activeLogicalRequest && msg.requestCounts
            ? { requestCounts: msg.requestCounts }
            : {}),
        });
        return;
      }

      if (msg.type === 'body-start') {
        if (msg.requestId === activeRequest) ui.update({ phase: 'body' });
        return;
      }

      if (msg.type === 'cancel') {
        const job = jobs.get(msg.requestId);
        if (job?.owner === owner) {
          job.controller.abort();
          if (!job.running) jobs.delete(msg.requestId);
        }
        return;
      }

      if (msg.type === 'settled') {
        if (msg.requestId === activeRequest && Number.isFinite(msg.elapsedMs)) {
          clearTimeout(cancelTimer);
          cancelTimer = null;
          ui.update({ busy: false, stopping: false, elapsed: msg.elapsedMs / 1000 });
        }
        if (msg.experiment) {
          ui.addEvent(
            msg.status === 'finished'
              ? '能力验证结束，结果见本地探测记录'
              : msg.message || '能力验证未完成'
          );
          return;
        }
        if (
          msg.logicalRequestId === activeLogicalRequest &&
          msg.diagnostics?.requestCounts
        ) {
          ui.update({ requestCounts: msg.diagnostics.requestCounts });
        }
        const detail = generationDiagnosticText(msg.diagnostics);
        if (msg.status === 'finished') {
          completed++;
          ui.update({ completed, error: '' });
          ui.addEvent(`回复已送达${detail ? ' · ' + detail : ''}`);
        } else if (msg.status === 'cancelled') {
          ui.addEvent(`已停止生成${detail ? ' · ' + detail : ''}`);
        } else {
          ui.update({ error: msg.message || '本次生成失败' });
          ui.addEvent(`${msg.message || '生成失败'}${detail ? ' · ' + detail : ''}`);
        }
        return;
      }

      if (msg.type !== 'request') return;
      if (jobs.has(msg.requestId)) return;

      let attemptIndex = 0;
      const reply = message =>
        tell(owner, {
          ...message,
          requestId: msg.requestId,
          logicalRequestId: msg.logicalRequestId,
          connectionId: owner.connectionId,
          attemptIndex,
        });
      if (jobs.size >= 8) {
        reply({
          type: 'error',
          status: 429,
          error: { code: 'executor_busy', message: '页面队列已满，请稍后重试' },
        });
        return;
      }

      const job = {
        owner,
        experiment: !!msg.experiment,
        controller: new page.AbortController(),
        receivedAt: performance.now(),
        elapsedMs: Number(msg.elapsedMs) || 0,
        running: false,
      };
      jobs.set(msg.requestId, job);
      reply({ type: 'progress', phase: 'queued' });

      chain = chain
        .catch(() => {})
        .then(async () => {
          if (job.controller.signal.aborted || owner !== socket || owner.readyState !== 1) return;
          job.running = true;
          clearTimeout(cancelTimer);
          cancelTimer = null;
          generation = owner.panelVersion && !msg.experiment && msg.logicalRequestId ? {
            ...(activeLogicalRequest === msg.logicalRequestId ? generation : null),
            requestId: msg.requestId,
            logicalRequestId: msg.logicalRequestId,
            round: msg.round ?? 0,
            maxContinuations: msg.maxContinuations ?? 0,
          } : null;
          activeRequest = msg.requestId;
          activeLogicalRequest = msg.logicalRequestId;
          const elapsed = () =>
            Math.max(0, job.elapsedMs + performance.now() - job.receivedAt) / 1000;
          ui.update({
            busy: true,
            generation,
            stopping: false,
            phase: 'preparing',
            requestCounts: msg.requestCounts ?? null,
            model: msg.model,
            rounds: msg.round ?? 0,
            elapsed: elapsed(),
            error: '',
            ...(msg.experiment
              ? { experimentUsage: 'probe' }
              : msg.experimentUsage
                ? { experimentUsage: msg.experimentUsage }
                : {}),
          });
          ui.addEvent(
            msg.experiment
              ? '正在验证 Playground 能力'
              : msg.round
                ? `继续生成，第 ${msg.round} 次续写`
                : '收到酒馆请求，正在准备'
          );
          const phaseText = { 'network-retry': '连接中断，正在重试一次' };
          const progress = (phase, details = {}) => {
            if (phase === 'network-retry') attemptIndex++;
            reply({ type: 'progress', phase, ...details });
            ui.update({ phase });
            if (phaseText[phase]) ui.addEvent(phaseText[phase]);
          };
          progress('preparing');
          const ticker = setInterval(() => ui.update({ elapsed: elapsed() }), 1000);
          try {
            const payload = JSON.parse(msg.requestBody);
            await generateWithRecovery(
              session,
              payload,
              job.controller.signal,
              text => reply({ type: 'stream-chunk', chunkBody: text }),
              progress,
              { retry: msg.allowNetworkRetry === true }
            );
            if (!job.controller.signal.aborted) reply({ type: 'stream-end' });
          } catch (error) {
            reply({
              type: 'error',
              status: job.controller.signal.aborted ? 499 : error.status || 502,
              error: {
                code: job.controller.signal.aborted
                  ? 'cancelled'
                  : error.code || 'executor_error',
                message: job.controller.signal.aborted
                  ? '用户已停止生成'
                  : error.message || '浏览器执行失败',
              },
            });
          } finally {
            clearInterval(ticker);
            if (owner === socket && activeRequest === msg.requestId) {
              clearTimeout(cancelTimer);
              cancelTimer = null;
              ui.update({ busy: false, stopping: false, elapsed: elapsed() });
            }
          }
        })
        .finally(() => {
          if (jobs.get(msg.requestId) === job) jobs.delete(msg.requestId);
        });
    };

    owner.onclose = event => {
      for (const job of jobs.values()) {
        if (job.owner === owner) job.controller.abort();
      }
      if (socket !== owner) return;
      socket = null;
      resetConnection();
      // Older servers used 1008 for registration timeouts and malformed JSON as well as auth.
      const timedOut = event.code === 4007 ||
        (event.code === 1008 && event.reason === 'Registration timeout');
      if (timedOut) {
        const wait = [2, 4, 8][registrationRetries++];
        if (wait && !stopped) {
          const error = `连接本地服务超时，${wait} 秒后重试（${registrationRetries}/3）。`;
          ui.update({ error });
          ui.addEvent(error);
          connectionBlock = 'retry';
          reconnectTimer = setTimeout(() => {
            connectionBlock = null;
            connect();
          }, wait * 1000);
        } else {
          connectionBlock = 'timeout';
          const error = '本地服务连续超时，请检查后台后重新连接。';
          ui.update({ connectionBlock, error });
          ui.addEvent(error);
        }
        return;
      }
      const blocks = {
        1007: 'protocol',
        1008: event.reason === 'Invalid JSON' ? 'protocol' : 'auth',
        4008: 'occupied',
        4009: 'headless',
        4010: 'busy',
        4011: 'replaced',
        4012: 'session',
      };
      if (blocks[event.code]) {
        registrationRetries = 0;
        connectionBlock = blocks[event.code];
        clearTimeout(reconnectTimer);
        const errors = {
          auth: '连接被拒绝，请确认面板密钥与本地配置一致。',
          protocol: '本地服务无法读取连接消息，请检查后台和网页脚本版本后重新连接。',
          busy: '原页面仍有生成或验证任务，请结束后再使用此页面连接。',
        };
        ui.update({ connectionBlock, error: errors[connectionBlock] ?? '' });
        if (connectionBlock === 'session' && session.ready) {
          connectionBlock = null;
          connect();
        }
        return;
      }
      if (!stopped) reconnectTimer = setTimeout(connect, 2000);
    };

    owner.onerror = () => {
      if (owner === socket) ui.update({ error: '无法连接本地服务，请确认启动窗口仍在运行。' });
    };
  }

  async function syncWake() {
    if (
      stopped ||
      !wakeWanted ||
      wakeLock ||
      wakePending ||
      !navigator.wakeLock ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    wakePending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (stopped || !wakeWanted || document.visibilityState !== 'visible') {
        await lock.release();
        return;
      }
      wakeLock = lock;
      ui.update({ wake: true });
      lock.addEventListener(
        'release',
        () => {
          if (wakeLock === lock) {
            wakeLock = null;
            if (!stopped) ui.update({ wake: false });
          }
        },
        { once: true }
      );
    } catch {
      if (!stopped) ui.addEvent('屏幕常亮未获准，后台保活仍按当前设置运行');
    } finally {
      wakePending = false;
    }
  }

  function resume() {
    if (stopped) return;
    background.ensure();
    silentAudio.ensure();
    connect();
    void syncWake();
  }

  const resumeAudio = () => silentAudio.ensure({ gesture: true });
  document.addEventListener('pointerdown', resumeAudio);
  document.addEventListener('keydown', resumeAudio);

  const visible = () => {
    if (document.visibilityState === 'visible') resume();
  };
  document.addEventListener('visibilitychange', visible);
  document.addEventListener('resume', resume);
  page.addEventListener('online', resume);
  page.addEventListener('focus', resume);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    activationController?.abort();
    clearTimeout(reconnectTimer);
    clearInterval(keepAliveTimer);
    background.destroy();
    silentAudio.destroy();
    disconnect();
    session.destroy();
    wakeLock?.release();
    stopTheme();
    ui.destroy();
    document.removeEventListener('pointerdown', resumeAudio);
    document.removeEventListener('keydown', resumeAudio);
    document.removeEventListener('visibilitychange', visible);
    document.removeEventListener('resume', resume);
    page.removeEventListener('online', resume);
    page.removeEventListener('focus', resume);
    page.removeEventListener('pagehide', stop);
    delete document.documentElement.dataset.mmdbBridgeMounted;
  };
  page.addEventListener('pagehide', stop, { once: true });

  // GooglePageSession only emits changes after native activity. Detect the
  // configured backend immediately, without generating a Meow first.
  sessionRevision = session.contextVersion;
  ui.update({ session: session.ready });
  connect();
  return { ui, session, stop };
}
