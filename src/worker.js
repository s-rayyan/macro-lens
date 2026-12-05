// Cloudflare Worker: static files in ./public are served automatically by
// Workers Static Assets; only /api/* reaches this code.
import { estimate } from '../functions/estimate.js';
import { verifyIdToken } from './firebase-auth.js';

const SECURITY = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
// Pages that may call /api/estimate from another address (the iPhone app isn't a browser, so CORS doesn't apply to it)
const ORIGINS = [/^https:\/\/macro-lens-18f95\.(web\.app|firebaseapp\.com)$/, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/];
function cors(request) {
  const origin = request.headers.get('origin');
  if (!origin || !ORIGINS.some(o => o.test(origin))) return { vary: 'origin' };
  return { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST', 'access-control-max-age': '86400', vary: 'origin' };
}

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...SECURITY, ...extra } });

// Transfer codes: the website uploads its log and gets a short code; the iPhone
// app sends the code and gets the log back once. A log is kept for 10 minutes at
// most and is deleted as soon as it's picked up. No names or accounts are stored.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LEN = 6;
const TRANSFER_TTL = 600;
const MAX_LOG = 20e6;

function newCode() {
  let code = '';
  while (code.length < CODE_LEN) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && code.length < CODE_LEN) code += CODE_CHARS[b % CODE_CHARS.length]; // 248 = 8 × 31, so no bias
    }
  }
  return code;
}

async function sendLog(request, env) {
  if (Number(request.headers.get('content-length') || 0) > MAX_LOG) return json({ error: 'too_large' }, 413);
  const text = await request.text();
  if (text.length > MAX_LOG) return json({ error: 'too_large' }, 413);
  let log;
  try { log = JSON.parse(text); } catch { return json({ error: 'bad_request' }, 400); }
  if (!log || log.app !== 'macro-lens' || typeof log.days !== 'object' || !Array.isArray(log.weights)) return json({ error: 'bad_request' }, 400);
  let code = newCode();
  for (let i = 0; i < 3 && (await env.TRANSFER.get('t:' + code)) !== null; i++) code = newCode();
  await env.TRANSFER.put('t:' + code, text, { expirationTtl: TRANSFER_TTL });
  return json({ code, expiresIn: TRANSFER_TTL });
}

async function claimLog(request, env) {
  let body = {};
  try { body = await request.json(); } catch {}
  const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== CODE_LEN) return json({ error: 'not_found' }, 404);
  const text = await env.TRANSFER.get('t:' + code);
  if (text === null) return json({ error: 'not_found' }, 404);
  await env.TRANSFER.delete('t:' + code);
  return new Response(text, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY } });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/estimate') {
      const h = cors(request);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST', ...h });
      // only people signed in to Macro Lens (Firebase Auth) can use the AI
      const token = /^Bearer (.+)$/.exec(request.headers.get('authorization') || '')?.[1];
      let uid = null;
      try { uid = await verifyIdToken(token); } catch (e) { console.warn('token check failed', e); return json({ error: 'unavailable' }, 503, h); }
      if (!uid) return json({ error: 'sign_in' }, 401, h);
      if (Number(request.headers.get('content-length') || 0) > 6e6) return json({ error: 'too_large' }, 413, h);
      let body = {};
      try { body = await request.json(); } catch {}
      const { status, data } = await estimate(body, env);
      return json(data, status, { 'cache-control': 'no-store', ...h });
    }
    if (pathname === '/api/transfer' || pathname === '/api/transfer/claim') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
      if (!env.TRANSFER) return json({ error: 'not_configured' }, 503);
      return pathname === '/api/transfer' ? sendLog(request, env) : claimLog(request, env);
    }
    if (pathname === '/healthz') return json({ ok: true });
    return env.ASSETS.fetch(request);
  },
};
