import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  importCredentials,
  probeRuntime,
  setAccountEnabled,
  runtimeInspector,
  assertRuntimeReady,
} from './headless-operations.mjs';
import { createBrowserCapture } from './headless-browser-capture.mjs';
import { EXTENSION_ORIGIN } from '../../browser-extension/protocol.mjs';
import { diagnosticsHTML } from './diagnostics-page.mjs';
import { chromeEmail } from './chrome-oauth.mjs';
import { renderManagerPage } from './manager-page-script.mjs';

export const managerHTML = renderManagerPage();

const CSP_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function requestBody(req) {
  if (!/^application\/json(?:;|$)/.test(req.headers['content-type'] ?? '')) {
    throw Error('需要 JSON 请求');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Error('凭证文件过大');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Error('请求格式无效');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Error('请求格式无效');
  }
  return body;
}

export async function createHeadlessManager({
  admin,
  settings,
  pool,
  integration,
  supervision,
  importChrome,
  capture = createBrowserCapture(),
  importAccount = (cookies, options) => importCredentials(admin, cookies, options),
}) {
  const token = randomBytes(32).toString('hex');
  let job;

  const startJob = fn => {
    if (job?.state === 'running') throw Error('已有后台操作，请等待完成');
    const current = { id: randomBytes(16).toString('hex'), state: 'running' };
    job = current;
    void Promise.resolve()
      .then(fn)
      .then(
        () => {
          current.state = 'succeeded';
        },
        error => {
          current.state = 'failed';
          current.error =
            error instanceof TypeError ? '本地运行时连接失败' : error.message;
        }
      );
    return { id: current.id };
  };

  const json = (res, status, value) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(value));
  };

  async function handleGet(req, res) {
    if (req.url === '/api/health') {
      json(res, 200, {
        service: 'mmdb-headless-manager',
        pid: process.pid,
        browserCapture: 1,
        accountPool: 1,
        standalone: 1,
        diagnostics: 1,
      });
      return true;
    }
    if (req.url === '/api/control-state') {
      json(res, 200, {
        integration: integration ? await integration.status() : null,
        supervision: supervision ? await supervision.status() : null,
        chromeOAuth: !!importChrome,
      });
      return true;
    }
    if (req.url === '/api/browser/info') {
      json(res, 200, {
        ...capture.info(),
        extensionPath: fileURLToPath(new URL('../../browser-extension/', import.meta.url)),
      });
      return true;
    }
    if (req.url === '/api/state') {
      if (pool) {
        json(res, 200, await pool.summary({ privateView: true }));
        return true;
      }
      const [status, result] = await Promise.all([
        admin('/api/status'),
        admin('/api/accounts'),
      ]);
      json(res, 200, {
        state: status.state,
        ready: status.ready,
        accounts: result.accounts.map(row => ({
          id: row.id,
          label: row.label,
          enabled: row.enabled,
          state: row.state,
          models: row.models,
        })),
      });
      return true;
    }
    return false;
  }

  async function handlePost(req, res, body, origin) {
    if (pool?.diagnostics && req.url.startsWith('/api/diagnostics/')) {
      const audit = pool.diagnostics;
      if (req.url === '/api/diagnostics/query') {
        json(res, 200, audit.query(body));
        return true;
      }
      if (req.url === '/api/diagnostics/detail') {
        json(res, 200, audit.detail(body.requestId));
        return true;
      }
      if (req.url === '/api/diagnostics/settings') {
        json(res, 200, audit.configure(body));
        return true;
      }
      if (req.url === '/api/diagnostics/export') {
        const data = audit.exportJSONL(body);
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': 'attachment; filename="mmdb-diagnostics.jsonl"',
          'Cache-Control': 'no-store',
        });
        res.end(data);
        return true;
      }
    }

    if (req.url === '/api/job') {
      if (!job || body.id !== job.id) throw Error('后台操作不存在');
      json(res, 200, job);
      return true;
    }
    if (req.url === '/api/chrome/import') {
      if (!importChrome) throw Error('Chrome OAuth 导入目前只支持 Windows x64');
      const email = chromeEmail(body.email);
      json(res, 202, startJob(() => importChrome(email)));
      return true;
    }
    if (req.url === '/api/integration' && integration) {
      if (!['start', 'stop'].includes(body.action)) throw Error('控制操作无效');
      json(
        res,
        202,
        startJob(() =>
          body.action === 'start' ? integration.start(body.lan === true) : integration.stop()
        )
      );
      return true;
    }
    if (req.url === '/api/supervision' && supervision) {
      json(res, 202, startJob(() => supervision.update(body)));
      return true;
    }
    if (req.url === '/api/pool' && pool) {
      json(res, 200, await pool.configure(body));
      return true;
    }
    if (req.url === '/api/backend' && pool) {
      json(res, 202, startJob(() => pool.backend(body.backend)));
      return true;
    }
    if (req.url === '/api/login' && pool) {
      json(res, 202, startJob(() => pool.login(body.id)));
      return true;
    }
    if (req.url === '/api/verify-account' && pool) {
      json(res, 202, startJob(() => pool.verify(body.id)));
      return true;
    }
    if (req.url === '/api/recover' && pool) {
      json(res, 202, startJob(() => pool.recoverOnce({ force: true })));
      return true;
    }
    if (req.url === '/api/browser/pair') {
      json(res, 200, capture.pair(origin));
      return true;
    }
    if (req.url === '/api/browser/ticket') {
      json(res, 200, capture.issue(origin, body.authUser));
      return true;
    }
    if (req.url === '/api/browser/result') {
      json(res, 200, capture.result(body.ticket));
      return true;
    }
    if (req.url === '/api/import') {
      await importAccount(body.cookies, { authUser: body.authUser });
      json(res, 200, { ok: true });
      return true;
    }
    if (req.url === '/api/start') {
      if (pool) await pool.control(true);
      else await admin('/api/control/start', { method: 'POST', timeoutMs: 180000 });
      json(res, 200, { ok: true });
      return true;
    }
    if (req.url === '/api/stop' && pool) {
      await pool.control(false);
      json(res, 200, { ok: true });
      return true;
    }
    if (req.url === '/api/probe') {
      if (pool) {
        const logicalId = 'probe-' + randomBytes(16).toString('hex');
        const started = Date.now();
        const context = { requestId: logicalId, model: body.model, source: 'probe' };
        let lease;
        pool.diagnostics?.record('request-start', context);
        try {
          lease = await pool.lease({ model: body.model, logicalId, stage: 'probe' });
          pool.diagnostics?.record('request-sent', {
            ...context,
            accountId: lease.accountId,
            stage: 'probe',
          });
          const result = await probeRuntime(settings, body.model);
          lease.verified?.();
          pool.diagnostics?.record('request-finish', {
            ...context,
            status: 'finished',
            elapsedMs: Date.now() - started,
          });
          json(res, 200, result);
        } catch (error) {
          await lease?.failure(error);
          pool.diagnostics?.record('request-finish', {
            ...context,
            status: 'failed',
            httpStatus: error.status,
            code: error.code ?? 'probe_failed',
            elapsedMs: Date.now() - started,
          });
          throw error;
        } finally {
          lease?.release();
          await pool.finish(logicalId);
        }
      } else {
        assertRuntimeReady(await runtimeInspector(admin)());
        json(res, 200, await probeRuntime(settings, body.model));
      }
      return true;
    }
    if (req.url === '/api/account') {
      if (pool) await pool.membership(body.id, body.enabled);
      else await setAccountEnabled(admin, body.id, body.enabled);
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      const fromExtension =
        req.url === '/api/browser/import' && req.headers.origin === EXTENSION_ORIGIN;
      if (
        req.headers.host !== new URL(origin).host ||
        (req.headers.origin && req.headers.origin !== origin && !fromExtension)
      ) {
        json(res, 403, { error: '仅允许本地管理页访问' });
        return;
      }

      if (fromExtension) {
        res.setHeader('Access-Control-Allow-Origin', EXTENSION_ORIGIN);
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'POST');
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
          res.writeHead(204);
          res.end();
          return;
        }
      }

      if (req.method === 'GET' && ['/', '/diagnostics'].includes(req.url)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': CSP_POLICY,
        });
        res.end(req.url === '/diagnostics' ? diagnosticsHTML : managerHTML);
        return;
      }

      const key = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (req.method === 'POST' && req.url === '/api/browser/import') {
        const body = await requestBody(req);
        if (
          typeof body.cookies !== 'string' ||
          !body.cookies.trim() ||
          Buffer.byteLength(body.cookies) > 900 * 1024
        ) {
          throw Error('凭证不能为空，且必须小于 900 KiB');
        }
        const ticket = capture.accept(key);
        // A short acknowledgement keeps the browser service worker alive. The
        // authenticated manager page polls the result of upstream validation.
        void (async () => {
          try {
            const state = await admin('/api/status');
            if (state.active_requests > 0) {
              throw Error('正在生成，请等待完成后重新抓取');
            }
            await importAccount(body.cookies, { authUser: ticket.authUser });
            capture.finish(key);
          } catch (error) {
            capture.finish(
              key,
              error instanceof TypeError
                ? '本地运行时连接失败'
                : error.message || '凭证导入失败'
            );
          }
        })();
        json(res, 202, { ok: true, submitted: true });
        return;
      }

      if (!/^[a-f0-9]{64}$/.test(key) || !timingSafeEqual(Buffer.from(key), Buffer.from(token))) {
        json(res, 401, { error: '管理链接已失效，请从终端重新打开' });
        return;
      }

      if (req.method === 'GET') {
        if (await handleGet(req, res)) return;
        json(res, 404, { error: '接口不存在' });
        return;
      }

      if (req.method !== 'POST') {
        json(res, 404, { error: '接口不存在' });
        return;
      }

      if (!/^application\/json(?:;|$)/.test(req.headers['content-type'] ?? '')) {
        json(res, 415, { error: '需要 JSON 请求' });
        return;
      }

      const body = await requestBody(req);
      if (!(await handlePost(req, res, body, origin))) {
        json(res, 404, { error: '接口不存在' });
      }
    } catch (error) {
      json(res, 400, {
        error:
          error instanceof TypeError ? '本地运行时连接失败' : error.message || '操作失败',
      });
    }
  });

  server.requestTimeout = 200000;
  server.headersTimeout = 15000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    server,
    url: `http://127.0.0.1:${server.address().port}/#${token}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
