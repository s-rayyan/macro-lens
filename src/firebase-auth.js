// Checks a Firebase Auth ID token (the "Bearer" token the website and app send)
// with Web Crypto, so the Worker needs no Firebase SDK. A token is accepted when
// Google signed it for this project and it hasn't expired.
// https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library

export const PROJECT_ID = 'macro-lens-18f95';
const ISSUER = 'https://securetoken.google.com/' + PROJECT_ID;
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const SKEW = 300; // seconds of clock difference to allow

let cache = { keys: null, until: 0, at: 0 };

async function signingKeys(refresh = false) {
  const fresh = cache.keys && Date.now() < cache.until;
  if (fresh && (!refresh || Date.now() - cache.at < 60e3)) return cache.keys; // refetch for an unknown key at most once a minute
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new Error('jwks ' + r.status);
  const { keys } = await r.json();
  const age = Number(/max-age=(\d+)/.exec(r.headers.get('cache-control') || '')?.[1] || 3600);
  cache = { keys, until: Date.now() + age * 1000, at: Date.now() };
  return keys;
}

const b64url = s => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};
const part = s => JSON.parse(new TextDecoder().decode(b64url(s)));

// Returns the user's id (uid) for a good token, or null
export async function verifyIdToken(token) {
  const bits = String(token || '').split('.');
  if (bits.length !== 3) return null;
  let header, claims;
  try { header = part(bits[0]); claims = part(bits[1]); } catch { return null; }
  if (header.alg !== 'RS256' || !header.kid) return null;

  const now = Date.now() / 1000;
  if (claims.aud !== PROJECT_ID || claims.iss !== ISSUER) return null;
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) return null;
  if (!(claims.exp > now - SKEW) || !(claims.iat < now + SKEW) || !(claims.auth_time < now + SKEW)) return null;

  let jwk = (await signingKeys()).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await signingKeys(true)).find(k => k.kid === header.kid); // Google rotated its keys
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(bits[2]), new TextEncoder().encode(bits[0] + '.' + bits[1]));
    return ok ? claims.sub : null;
  } catch { return null; }
}
