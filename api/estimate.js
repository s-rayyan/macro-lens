// Sends meal photos/descriptions to Google Gemini
// and returns a nutrition estimate. The prompts live here (not in the page) so
// this endpoint can't be used as a general-purpose proxy for your API key.
//
// Env vars / secrets (Cloudflare → Workers → macro-lens → Settings → Variables):
//   GEMINI_API_KEY  required — free key from https://aistudio.google.com/apikey
//   GEMINI_MODEL    optional — override the model used for meal photos

const API = 'https://generativelanguage.googleapis.com/v1beta';
const MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const MEAL_INSTRUCTIONS = `You estimate nutrition for a food-tracking app used by people who eat food from every cuisine: South Asian, East and Southeast Asian, Middle Eastern, African, Latin American, European and more.
First look closely at each food's shape, colour, surface and texture, then identify it by its usual dish name in its own cuisine (for example "aloo paratha", "masala omelette", "chana masala", "jollof rice"), not the nearest Western look-alike. Don't call a flatbread a tortilla, pancake, crepe or pizza unless it clearly is one.
Flatbreads look alike, so check the surface. Paratha: glossy or oily, golden-brown blistered patches, flaky layers or a spiral, thicker and often folded into a triangle or quarter; about 250-320 kcal each because of the ghee or oil. Roti or chapati: thin, matte and dry, light brown spots, sometimes puffed, often flour-dusted; about 100-120 kcal each. Naan: thick, soft, teardrop shaped, charred bubbles. Puri: small, deep-fried, puffed and shiny. If it looks oily or layered, it is a paratha, not a roti.
Eggs: an omelette with visible onion, chilli, tomato or coriander is a masala omelette, usually cooked in 1-2 teaspoons of oil or ghee.
Then estimate each portion and its calories and macronutrients. Judge size from cues such as plate size (a dinner plate is about 27 cm across), bowls, cutlery, hands and packaging. Include likely hidden calories: cooking oil, ghee, butter, dressing, sauces, sugar in drinks. Use typical values from standard nutrition databases. Round kcal to the nearest 5 and grams to whole numbers.
Reply with only JSON in this shape:
{"seen":"one sentence describing what you see, before you name anything","meal_name":"short name, 2-5 words","items":[{"name":"grilled chicken breast","portion":"1 fillet (150 g)","kcal":250,"protein_g":46,"carbs_g":0,"fat_g":6}],"confidence":"low|medium|high","notes":"one short sentence on the biggest assumption you made, naming the other food it might be if you're unsure","rating":4,"advice":"one short, friendly, specific sentence on how to make this meal better for their goal, or what to pair it with"}
"rating" is a whole number from 1 to 5 for how good this meal is for this person: 5 = balanced whole foods with plenty of protein and vegetables at a sensible portion for their goal; 3 = fine but missing something (protein, vegetables or fiber) or a bit large; 1 = mostly fried, sugary or ultra-processed food, or a portion far too big for their goal. Be honest, not harsh: an ordinary home-cooked meal is usually a 3 or 4.
Before you answer, check that every item name agrees with what you described in "seen" and with meal_name, and that the kcal fit that food (a paratha is never priced as a roti).
Always give your best guess when anything in the photo could be food or drink, even if it is blurry, dark, cropped, very close up, half eaten, in a lunch box or takeaway container, wrapped, or hard to identify: use confidence "low" and say in notes what else it might be. If they wrote a note saying what the food is, always estimate that food.
Only if the photo clearly shows no food or drink at all (for example only a person, a room, a screen or a document), reply {"error":"no food found","seen":"a few words on what the photo shows instead"}.`;

// Sent when the person taps "It's food, estimate anyway" after a no-food reply.
const FORCE = `The person confirms this photo shows food or drink they ate, so it is in the photo even if it is small, dark, blurry, cropped, wrapped or hard to make out. Never reply with an error: identify the most likely food and estimate it, with confidence "low" if you're unsure.`;

const SECOND_LOOK = `A first look at this photo found no food. Look again carefully: people photograph their meals close up, in dim light, half eaten, in containers or on the go. If anything could be food or drink, estimate it as your best guess with confidence "low".`;

const COACH_INSTRUCTIONS = `You are a friendly, practical nutrition coach. Here is a person's goal, daily targets and the last 7 days of food they logged:

{SUMMARY}

Give exactly 3 short, specific tips for the rest of today and this week, based on the numbers above (for example which macro is short and which foods would close the gap). One sentence each, plain text, each line starting with "• ". No intro or sign-off. Don't give medical advice.`;

// Flash-Lite goes first: on the free tier it answers in 1–3 s and allows far
// more requests per day, while full Flash is often overloaded and allows only
// ~20 free requests a day. Set GEMINI_MODEL (e.g. "gemini-flash-latest") to
// prefer a different model for meal estimates.
const modelsFor = (kind, override) => kind === 'meal'
  ? [override, 'gemini-flash-lite-latest', 'gemini-flash-latest'].filter(Boolean)
  : ['gemini-flash-lite-latest', 'gemini-flash-latest'];

let discovered = null; // cached result of listing models, used if the aliases above ever go away
async function discoverModels(key) {
  if (discovered) return discovered;
  try {
    const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
    const j = await r.json();
    const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    const names = (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(n))
      .sort((a, b) => ver(b) - ver(a) || (a.includes('lite') ? 1 : -1));
    discovered = names.slice(0, 3);
  } catch { discovered = []; }
  return discovered;
}

// When Google's servers are busy a request can hang for 60–90 s before failing
// with 503. So: if the preferred model hasn't answered after HEDGE_MS, also ask
// the next one and use whichever answers first; move on at once when a model
// fails; and put a model that was busy or out of quota at the back of the line
// for a few minutes.
const HEDGE_MS = 6000, MAX_MS = 50000, SLOW_COOLDOWN_MS = 2 * 60e3;
const FALLBACK = new Set([404, 429, 500, 503, 504]); // unknown model, quota, overloaded, timed out
const COOLDOWN_MS = { 429: 10 * 60e3, 503: 5 * 60e3, 504: 5 * 60e3, 500: 2 * 60e3 };
const coolUntil = new Map(); // model -> timestamp; lives as long as the server instance does
const isCool = m => (coolUntil.get(m) || 0) > Date.now();

// Start list[0]; start the next model when the current one fails with a
// fallback error or HEDGE_MS passes (calling onSlow for the slow one);
// resolve with the first success.
function hedge(list, call, onSlow) {
  return new Promise((resolve, reject) => {
    let next = 0, live = 0, settled = false, last, timer;
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const launch = () => {
      clearTimeout(timer);
      if (settled) return;
      if (next >= list.length) { if (!live) finish(reject, last || new Error('no model available')); return; }
      live++;
      call(list[next++]).then(v => finish(resolve, v), e => {
        live--; last = e;
        if (!FALLBACK.has(e.status)) finish(reject, e); else launch();
      });
      if (next < list.length) {
        const slow = list[next - 1];
        timer = setTimeout(() => { onSlow?.(slow); launch(); }, HEDGE_MS);
      }
    };
    launch();
  });
}

async function generate(model, parts, key, json, timeoutMs) {
  const t0 = Date.now();
  let r;
  try {
    r = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: json ? { responseMimeType: 'application/json', temperature: 0.2 } : { temperature: 0.6 },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    console.log(JSON.stringify({ model, status: 'timeout', ms: Date.now() - t0 }));
    const e = new Error(`timed out after ${timeoutMs} ms`); e.status = 504; throw e;
  }
  const j = await r.json().catch(() => ({}));
  console.log(JSON.stringify({ model, version: j.modelVersion, status: r.status, ms: Date.now() - t0, err: j?.error?.message?.slice(0, 120) }));
  if (!r.ok) {
    const e = new Error(j?.error?.message || `Gemini returned ${r.status}`);
    e.status = r.status;
    throw e;
  }
  if (j.promptFeedback?.blockReason) { const e = new Error('blocked'); e.status = 451; throw e; }
  const text = (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
  if (!text) { const e = new Error('empty'); e.status = 502; throw e; }
  return text;
}

async function run(kind, parts, key, json, override) {
  const tried = new Set();
  let last;
  const call = m => generate(m, parts, key, json, MAX_MS).catch(e => {
    if (COOLDOWN_MS[e.status]) coolUntil.set(m, Date.now() + COOLDOWN_MS[e.status]);
    throw e;
  });
  const attempt = async list => {
    list = list.filter(m => !tried.has(m));
    list.forEach(m => tried.add(m));
    // models that were busy recently go to the back of the line
    list = [...list.filter(m => !isCool(m)), ...list.filter(isCool)];
    if (!list.length) return null;
    const onSlow = m => { if (!isCool(m)) coolUntil.set(m, Date.now() + SLOW_COOLDOWN_MS); };
    try { return await hedge(list, call, onSlow); }
    catch (e) { last = e; if (!FALLBACK.has(e.status)) throw e; return null; }
  };
  const out = (await attempt(modelsFor(kind, override))) ??(await attempt(await discoverModels(key)));
  if (out != null) return out;
  throw last || new Error('no model available');
}

// Models sometimes wrap the answer in a list or another object, or call the
// list "foods"; turn those back into {items:[...], ...}.
function unwrap(r) {
  if (Array.isArray(r)) r = r.length === 1 && r[0] && typeof r[0] === 'object' && !('kcal' in r[0]) ? r[0] : { items: r };
  if (!r || typeof r !== 'object') return null;
  if (!Array.isArray(r.items)) {
    const inner = ['meal', 'result', 'estimate', 'data'].map(k => r[k]).find(v => v && typeof v === 'object' && !Array.isArray(v));
    if (inner && (Array.isArray(inner.items) || Array.isArray(inner.foods))) r = { ...r, ...inner };
    const list = ['foods', 'food_items', 'dishes'].map(k => r[k]).find(Array.isArray);
    if (list) r = { ...r, items: list };
  }
  if (Array.isArray(r.items)) r.items = r.items.filter(i => i && typeof i === 'object' && (i.name || i.kcal));
  return r;
}
// At least one item with calories (a model unsure of a non-food photo may list "pixel art, 0 kcal")
// unless it's confident (water or black coffee really is ~0 kcal)
const hasFood = r => r && Array.isArray(r.items) && r.items.length > 0 && (r.items.some(i => Number(i.kcal) > 0) || ['medium', 'high'].includes(r.confidence));

function parseJson(text) {
  try { return JSON.parse(text); } catch {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  return null;
}

// Platform-neutral core: takes the parsed request body and an env object
// ({GEMINI_API_KEY, GEMINI_MODEL}) and returns {status, data}.
export async function estimate(body, env = {}) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { status: 503, data: { error: 'not_configured' } };
  body = body && typeof body === 'object' ? body : {};
  try {
    if (body.kind === 'meal') {
      const note = String(body.note || '').slice(0, 800);
      const parts = [];
      if (body.source === 'photo') {
        const mime = String(body.mime || 'image/jpeg').toLowerCase();
        const data = String(body.image || '');
        if (!MIME.has(mime) || !data) return { status: 400, data: { error: 'image_rejected' } };
        if (data.length > 4.4e6) return { status: 413, data: { error: 'too_large' } };
        parts.push({ inline_data: { mime_type: mime, data } });
        parts.push({ text: `${MEAL_INSTRUCTIONS}\n\nThe attached photo shows food or drink someone is about to eat.${note ? ` They add: "${note}". Trust their note over the photo where they disagree.` : ''}${body.force ? `\n\n${FORCE}` : ''}` });
      } else {
        if (!note.trim()) return { status: 400, data: { error: 'no_food' } };
        parts.push({ text: `${MEAL_INSTRUCTIONS}\n\nSomeone describes what they ate: "${note}".` });
      }
      const goal = String(body.goal || '').replace(/["\n\r]/g, ' ').slice(0, 300).trim();
      if (goal) parts[parts.length - 1].text += `\n\nTheir goal and daily targets, to judge the rating and advice against: ${goal}.`;
      const text = await run('meal', parts, key, true, env.GEMINI_MODEL);
      let r = unwrap(parseJson(text));
      if (!hasFood(r) && !(body.force && r?.items?.length)) {
        console.log(JSON.stringify({ no_food: 'first', reply: text.slice(0, 300) }));
        // a typed description the model says isn't food (e.g. "hello") stays that way
        if (body.source !== 'photo' && r?.error) return { status: 422, data: { error: 'no_food' } };
        // Fast models sometimes give up on hard photos, or reply in a broken
        // shape, so take one more look with the stronger model before saying
        // there's no food.
        const again = parts.map(p => p.text ? { text: `${p.text}\n\n${body.source === 'photo' && !body.force ? SECOND_LOOK : ''}` } : p);
        const text2 = await run('meal', again, key, true, 'gemini-flash-latest').catch(e => { console.log(JSON.stringify({ no_food: 'retry_failed', status: e.status })); return ''; });
        const r2 = unwrap(parseJson(text2));
        // When they tapped "estimate anyway", take any listed item, even 0 kcal.
        const forcedOk = body.force && Array.isArray(r2?.items) && r2.items.length;
        if (hasFood(r2) || forcedOk) r = r2;
        else {
          if (text2) console.log(JSON.stringify({ no_food: 'second', reply: text2.slice(0, 300) }));
          // They typed what it is: if the photo still doesn't show it, estimate from their words.
          if (body.source === 'photo' && note.trim()) {
            const text3 = await run('meal', [{ text: `${MEAL_INSTRUCTIONS}\n\nSomeone describes what they ate: "${note}".${goal ? `\n\nTheir goal and daily targets, to judge the rating and advice against: ${goal}.` : ''}` }], key, true, env.GEMINI_MODEL).catch(() => '');
            const r3 = unwrap(parseJson(text3));
            if (hasFood(r3)) return { status: 200, data: { ...r3, confidence: 'low', notes: 'Estimated from your note, since the photo was hard to read.' } };
          }
          // pass on what the model saw, so the app can say why
          const seen = String(r2?.seen || r?.seen || r2?.notes || r?.notes || '').slice(0, 160);
          return r || text2 ? { status: 422, data: { error: 'no_food', ...(seen ? { seen } : {}) } } : { status: 502, data: { error: 'invalid_json' } };
        }
      }
      return { status: 200, data: r };
    }
    if (body.kind === 'coach') {
      const summary = String(body.summary || '').slice(0, 4000);
      if (!summary.trim()) return { status: 400, data: { error: 'bad_request' } };
      const text = await run('coach', [{ text: COACH_INSTRUCTIONS.replace('{SUMMARY}', summary) }], key, false);
      return { status: 200, data: { text } };
    }
    return { status: 400, data: { error: 'bad_request' } };
  } catch (e) {
    console.error('estimate failed:', e.status, e.message);
    const code = e.status === 429 ? 'rate_limited'
      : e.status === 451 ? 'refused'
      : e.status === 400 && /image|mime|inline/i.test(e.message) ? 'image_rejected'
      : (e.status === 400 || e.status === 403) && /api key|API_KEY|permission/i.test(e.message) ? 'not_configured'
      : 'upstream_error';
    return { status: e.status === 429 ? 429 : 502, data: { error: code } };
  }
}

// Node-style handler (used by server.js for local runs).
export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('allow', 'POST'); return res.status(405).json({ error: 'method_not_allowed' }); }
  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : req.body;
  const { status, data } = await estimate(body, process.env);
  return res.status(status).json(data);
}
