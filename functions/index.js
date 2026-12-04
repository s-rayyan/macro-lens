// Cloud Function: the Gemini proxy the website and the iPhone app call for meal
// estimates and Coach tips. Only signed-in Macro Lens users can use it, so the
// Gemini key can't be spent by anyone else.
import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { estimate as run } from './estimate.js';

initializeApp();
const GEMINI_API_KEY = defineSecret('GEMINI_API_KEY');

const ORIGINS = [
  'https://macro-lens-18f95.web.app',
  'https://macro-lens-18f95.firebaseapp.com',
  'https://macro-lens.rayyan0641.workers.dev', // old address, until everyone has moved
  /^http:\/\/(localhost|127\.0\.0\.1):\d+$/,
];

export const estimate = onRequest(
  { secrets: [GEMINI_API_KEY], cors: ORIGINS, region: 'us-central1', timeoutSeconds: 180, memory: '256MiB', maxInstances: 5, concurrency: 40 },
  async (req, res) => {
    if (req.method !== 'POST') { res.set('allow', 'POST'); res.status(405).json({ error: 'method_not_allowed' }); return; }
    const token = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1];
    let uid = '';
    try { uid = token ? (await getAuth().verifyIdToken(token)).uid : ''; } catch {}
    if (!uid) { res.status(401).json({ error: 'sign_in' }); return; }
    const { status, data } = await run(req.body || {}, { GEMINI_API_KEY: GEMINI_API_KEY.value(), GEMINI_MODEL: process.env.GEMINI_MODEL });
    res.set('cache-control', 'no-store').status(status).json(data);
  },
);
