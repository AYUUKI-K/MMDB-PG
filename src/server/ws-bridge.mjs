import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { ApiError } from './errors.mjs';
import { CATALOG_TTL_MS, decodeModelCatalog, modelMenu } from './capabilities.mjs';
import { createPageLiveness } from './page-liveness.mjs';
import { same, validHost, validOrigin } from './http-helpers.mjs';

export function attachWebSocketBridge({
  server,
  config,
  state,
  send,
  experiments,
  sendExperiments,
  saveExperiments,
  requestTotals,
}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const menuFor = (ws, preferences = config.modelPreferences) =>
    modelMenu(ws, config.models, false, preferences).menu;
  const sendMenu = (ws, extra = {}) => {
    if (ws.panelVersion === 1) {
      send(ws, { type: 'model-menu', connectionId: ws.connectionId, modelMenu: menuFor(ws), ...extra });
    }
  };

  function saveMenu(ws, preferences) {
    let menu;
    try {
      if (!preferences) throw Error();
      menu = menuFor(ws, preferences);
    } catch {
      sendMenu(ws, { saved: false, error: { message: '模型列表设置无效，请检查收藏和显示范围。' } });
      return;
    }
    if (menu.fallback) {
      sendMenu(ws, { saved: false, error: { message: '没有可显示的模型，请检查收藏或开启普通模型。' } });
      return;
    }
    try {
      config.persistModelPreferences?.(menu.preferences);
    } catch {
      sendMenu(ws, { saved: false, error: { message: '无法写入模型列表设置，原设置保持不变。' } });
      return;
    }
    config.modelPreferences = menu.preferences;
    sendMenu(ws, { saved: true });
  }

  server.on('upgrade', (req, socket, head) => {
    const port = server.address()?.port;
    if (!validHost(req, port) || !validOrigin(req, port) || req.url !== '/api/build/ws') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });

  function handleRegister(ws, msg, deadline) {
    if (
      msg?.type !== 'register' ||
      msg.executorType !== 'playground' ||
      !same(msg.apiKey, config.apiKey)
    ) {
      ws.close(1008, 'Invalid local key');
      return false;
    }
    if (state.headless) {
      ws.close(4009, 'Headless execution mode is enabled');
      return false;
    }
    // An unactivated page may discover headless mode, but cannot own browser work.
    if (msg.sessionReady === false) {
      ws.close(4012, 'Browser session is not ready');
      return false;
    }

    ws.connectionId = randomUUID();
    const currentExecutor = state.getExecutor();
    if (currentExecutor) {
      const busy = state.pending.size > 0 || currentExecutor.probeActive === true;
      const takeover =
        msg.protocolVersion === 2 &&
        msg.takeoverConnectionId === currentExecutor.connectionId;
      if (busy || (currentExecutor.readyState === WebSocket.OPEN && !takeover)) {
        send(ws, {
          type: 'connection-blocked',
          reason: busy ? 'busy' : 'occupied',
          ownerConnectionId: currentExecutor.connectionId,
        });
        ws.close(
          busy ? 4010 : 4008,
          busy ? 'Current page has active requests' : 'Another page is already connected'
        );
        return false;
      }
      currentExecutor.pageLiveness?.destroy();
      send(currentExecutor, {
        type: 'connection-blocked',
        reason: 'replaced',
        ownerConnectionId: ws.connectionId,
      });
      currentExecutor.close(4011, 'Connection moved to another page');
    }

    clearTimeout(deadline);
    state.setExecutor(ws);
    ws.mmdb = typeof msg.clientVersion === 'string' && msg.clientVersion.startsWith('mmdb-');
    ws.mmdbVersion = /^mmdb-[0-9.]{1,16}$/.test(msg.clientVersion ?? '')
      ? msg.clientVersion
      : null;
    ws.protocolVersion = msg.protocolVersion === 2 ? 2 : 1;
    ws.panelVersion = ws.protocolVersion === 2 && msg.panelVersion === 1 ? 1 : 0;
    ws.sessionRevision = -1;

    send(ws, {
      type: 'registered',
      protocolVersion: ws.protocolVersion,
      connectionId: ws.connectionId,
      experiments: experiments(ws),
      ...(ws.panelVersion ? { panelVersion: 1, modelMenu: menuFor(ws) } : {}),
      requestTotals,
    });
    if (ws.protocolVersion === 2 && msg.pageHeartbeat === 1) {
      ws.pageLiveness = createPageLiveness(message =>
        send(ws, { ...message, connectionId: ws.connectionId })
      );
    }
    return true;
  }

  function handleCatalogMessage(ws, msg) {
    if (
      msg.connectionId !== ws.connectionId ||
      !Number.isSafeInteger(msg.sessionRevision) ||
      msg.sessionRevision < 0 ||
      msg.sessionRevision < ws.sessionRevision
    ) {
      return;
    }
    if (ws.sessionRevision >= 0 && msg.sessionRevision > ws.sessionRevision) {
      for (const task of [...state.pending.values()]) {
        if (task.owner === ws) {
          task.abort(
            new ApiError(
              409,
              '浏览器账号或请求上下文已变化，请重新发起生成',
              'session_changed'
            )
          );
        }
      }
    }
    if (msg.sessionRevision !== ws.sessionRevision || msg.type === 'catalog-invalidated') {
      ws.catalog = null;
      ws.catalogAt = 0;
      ws.catalogState = 'unavailable';
    }
    ws.sessionRevision = msg.sessionRevision;
    // Replace only a fully decoded catalog. A same-session failure neither
    // erases valid evidence nor extends its expiry; changed sessions stay empty.
    let error;
    if (msg.type === 'model-catalog') {
      try {
        ws.catalog = decodeModelCatalog(msg.raw);
        ws.catalogAt = Date.now();
        ws.catalogState = 'ready';
      } catch {
        if (!ws.catalog) ws.catalogState = 'invalid';
        error = { message: '模型目录解析失败，请稍后重新刷新。' };
      }
    }
    sendMenu(ws, error ? { error } : {});
    sendExperiments();
  }

  wss.on('connection', ws => {
    let registered = false;
    const deadline = setTimeout(() => ws.close(4007, 'Registration timeout'), 5000);
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('error', () => {});

    ws.on('message', data => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        ws.close(1007, 'Invalid JSON');
        return;
      }

      if (!registered) {
        registered = handleRegister(ws, msg, deadline);
        return;
      }
      if (state.getExecutor() !== ws) return;

      if (msg?.type === 'model-menu:set' || msg?.type === 'generation:cancel') {
        if (ws.panelVersion !== 1 || msg.connectionId !== ws.connectionId) return;
        if (msg.type === 'model-menu:set') {
          saveMenu(ws, msg.preferences);
          return;
        }
        const active = state.pending.get(msg.requestId);
        if (active?.owner === ws && typeof msg.logicalRequestId === 'string' &&
            active.logicalRequestId === msg.logicalRequestId) {
          active.abort(new ApiError(499, '已从 Meow 面板停止本次生成。', 'panel_cancelled'));
        }
        return;
      }

      if (msg?.type === 'page-pong') {
        if (msg.connectionId === ws.connectionId) {
          ws.pageLiveness?.acknowledge(msg);
        }
        return;
      }

      if (msg?.type === 'experiments:set') {
        if (ws.protocolVersion !== 2 || msg.connectionId !== ws.connectionId) return;
        try {
          saveExperiments(msg.settings);
        } catch (error) {
          send(ws, {
            type: 'experiments',
            connectionId: ws.connectionId,
            ...experiments(),
            error: { code: error.code, message: error.message },
          });
        }
        return;
      }

      if (
        ws.protocolVersion === 2 &&
        ['model-catalog', 'catalog-invalidated'].includes(msg?.type)
      ) {
        handleCatalogMessage(ws, msg);
        return;
      }

      const task = state.pending.get(msg?.requestId);
      if (task?.owner === ws) task.handle(msg);
    });

    ws.on('close', () => {
      clearTimeout(deadline);
      ws.pageLiveness?.destroy();
      if (state.getExecutor() === ws) state.setExecutor(null);
      for (const task of [...state.pending.values()]) {
        if (task.owner === ws) {
          task.abort(
            new ApiError(
              502,
              '浏览器连接已断开，请重连后重试',
              'executor_disconnected'
            )
          );
        }
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else {
        // A failed periodic refresh must not leave the panel showing expired
        // model counts while the two HTTP lists have reverted to defaults.
        if (ws.panelVersion === 1 && ws.catalogState === 'ready' &&
            Date.now() - ws.catalogAt >= CATALOG_TTL_MS) {
          ws.catalogState = 'stale';
          sendMenu(ws);
        }
        ws.alive = false;
        ws.ping();
      }
    }
  }, 25000);
  heartbeat.unref();
  server.on('close', () => clearInterval(heartbeat));

  return {
    wss,
    close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
