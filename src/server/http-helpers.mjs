import { timingSafeEqual } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { json } from './json-response.mjs';
import { MAX_BODY_BYTES } from './images.mjs';

export function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function fail(res, e) {
  const error = {
    message: e.message || '内部错误',
    type: 'relay_error',
    code: e.code ?? 'internal_error',
  };
  if ([429, 403].includes(e.status) && Number.isFinite(e.retryAt) && e.retryAt > 0) {
    error.retryAt = e.retryAt;
    error.retryAfter = Math.max(1, Math.ceil((e.retryAt - Date.now()) / 1000));
    if (!res.headersSent) {
      res.setHeader('Retry-After', String(error.retryAfter));
    }
  }
  if (res.headersSent && String(res.getHeader('Content-Type')).startsWith('text/event-stream')) {
    if (!res.destroyed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error })}\n\n`);
      res.end();
    }
    return;
  }
  json(res, e.status ?? 500, { error });
}

export async function bodyJSON(req) {
  const buffers = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw new ApiError(413, '请求体超过 20 MiB', 'body_too_large');
    }
    buffers.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      throw new Error('not_an_object');
    }
    return value;
  } catch {
    throw new ApiError(400, '请求体必须为 JSON 对象');
  }
}

export function validHost(req, port) {
  return [`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host);
}

export function validOrigin(req, port) {
  return (
    !req.headers.origin ||
    [
      'https://aistudio.google.com',
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
    ].includes(req.headers.origin)
  );
}

export function isAuthorized(req, apiKey) {
  const token =
    req.headers.authorization?.replace(/^Bearer\s+/i, '') ??
    req.headers['x-goog-api-key'];
  return same(token, apiKey);
}
