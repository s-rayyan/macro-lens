// Keeps a Macro Lens log ({profile, weights, days}) in step with Firestore.
// The website (public/sync.js) and the iPhone app (src/sync.js) use the same
// file: change both copies together.
//
// Firestore layout, one account per person:
//   users/{uid}              {profile, weights, updatedAt}
//   users/{uid}/days/{date}  {meals, updatedAt}       date is YYYY-MM-DD
//
// For each day, and for the profile + weigh-ins, this device remembers a
// fingerprint of the version it and the cloud last agreed on (the "base").
// If only one side changed since then, that side wins, so edits and deletions
// carry over in both directions. If both changed, meals are combined by id and
// weigh-ins by date. A day nobody has agreed on yet (the first sign-in on a
// device) is combined too, so nothing already on the device is lost.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// FNV-1a over the JSON, plus its length: cheap and plenty to spot a change
export function fp(v) {
  const s = JSON.stringify(v ?? null);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + '.' + s.length;
}

const mealsOf = d => (Array.isArray(d?.meals) && d.meals.length ? d.meals : null);
const dayFp = meals => (meals ? fp(meals) : null);
const userOf = (profile, weights) => ({ profile: profile || null, weights: Array.isArray(weights) ? weights : [] });
const userFp = u => (u && (u.profile || u.weights.length) ? fp(u) : null);

// a wins over b when both have the same meal (a is this device)
export function mergeMeals(a, b) {
  const by = new Map();
  for (const m of [...(a || []), ...(b || [])]) if (m && m.id && !by.has(m.id)) by.set(m.id, m);
  const out = [...by.values()].sort((x, y) => (x.at || 0) - (y.at || 0));
  return out.length ? out : null;
}
export function mergeUser(a, b) {
  const byD = new Map();
  for (const w of [...b.weights, ...a.weights]) if (w && w.d) byD.set(w.d, w);
  const weights = [...byD.values()].sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : 0));
  const pa = a.profile, pb = b.profile;
  const profile = !pa ? pb : !pb ? pa : (pa.updatedAt || 0) >= (pb.updatedAt || 0) ? pa : pb;
  return { profile: profile || null, weights };
}

// L = this device, C = cloud, B = base fingerprint (undefined: never agreed)
function resolve(L, C, B, f, merge) {
  const hL = f(L), hC = f(C);
  if (hL === hC) return { v: L, push: false };
  if (B !== undefined) {
    if (hL === B) return { v: C, push: false };
    if (hC === B) return { v: L, push: true };
  }
  const v = merge(L, C);
  return { v, push: f(v) !== hC };
}

/**
 * fs: the Firestore functions {doc, collection, getDoc, getDocs, setDoc, deleteDoc, onSnapshot}
 * getLog(): the log on this device; setLog(log): replace it (save locally and redraw)
 * loadBase()/saveBase(obj): keep the base fingerprints on this device
 * onStatus({state, pending}): state is 'syncing', 'synced' or 'error'
 */
export function createSync({ fs, db, uid, getLog, setLog, loadBase, saveBase, onStatus = () => {} }) {
  const userRef = fs.doc(db, 'users', uid);
  const daysRef = fs.collection(db, 'users', uid, 'days');
  let base = { uid, user: undefined, days: {} };
  let ready = false, stopped = false, timer = null, pending = 0, error = false;
  const inflight = new Map(); // what is being written for each key, so it isn't sent twice
  const unsubs = [];

  const status = () => onStatus({ state: error ? 'error' : pending || !ready ? 'syncing' : 'synced', pending });
  const keep = () => { try { saveBase(base); } catch {} };
  const setDayBase = (k, h) => { if (h === null) delete base.days[k]; else base.days[k] = h; };

  function write(key, h, run, done) {
    inflight.set(key, h); pending++; status();
    run().then(
      () => { if (inflight.get(key) === h) inflight.delete(key); error = false; done(); keep(); },
      e => { if (inflight.get(key) === h) inflight.delete(key); error = true; console.warn('sync write failed', key, e); },
    ).finally(() => { pending--; status(); });
  }
  const writeDay = (k, meals) => write('d:' + k, dayFp(meals),
    () => (meals ? fs.setDoc(fs.doc(daysRef, k), { meals, updatedAt: Date.now() }) : fs.deleteDoc(fs.doc(daysRef, k))),
    () => setDayBase(k, dayFp(meals)));
  const writeUser = u => write('u', userFp(u),
    () => fs.setDoc(userRef, { profile: u.profile, weights: u.weights, updatedAt: Date.now() }),
    () => { base.user = userFp(u); });

  // send whatever changed here since the last agreed version
  function push() {
    timer = null;
    if (!ready || stopped) return;
    const log = getLog();
    const keys = new Set([...Object.keys(log.days || {}), ...Object.keys(base.days)]);
    for (const k of keys) {
      if (!DAY_RE.test(k)) continue;
      const m = mealsOf(log.days?.[k]), h = dayFp(m);
      if (h === (base.days[k] ?? null) || inflight.get('d:' + k) === h) continue;
      writeDay(k, m);
    }
    const u = userOf(log.profile, log.weights), hu = userFp(u);
    if (hu !== (base.user ?? null) && inflight.get('u') !== hu) writeUser(u);
  }

  function onDays(snap) {
    if (stopped) return;
    const log = getLog(), days = { ...(log.days || {}) };
    let changed = false;
    for (const ch of snap.docChanges()) {
      const d = ch.doc, k = d.id;
      if (d.metadata.hasPendingWrites || !DAY_RE.test(k)) continue;
      const C = ch.type === 'removed' ? null : mealsOf(d.data());
      const L = mealsOf(days[k]), hC = dayFp(C), hL = dayFp(L);
      if (hC !== hL && !inflight.has('d:' + k)) {
        const v = hL === (base.days[k] ?? null) ? C : mergeMeals(L, C); // changed here too: combine, push() sends it
        if (v) days[k] = { meals: v }; else delete days[k];
        changed = true;
      }
      setDayBase(k, hC);
    }
    keep();
    if (changed) { setLog({ ...log, days }); schedule(); }
  }
  function onUser(snap) {
    if (stopped || snap.metadata.hasPendingWrites) return;
    const log = getLog(), L = userOf(log.profile, log.weights);
    const C = snap.exists() ? userOf(snap.data().profile, snap.data().weights) : userOf(null, []);
    const hC = userFp(C), hL = userFp(L);
    if (hC !== hL && !inflight.has('u')) {
      const v = hL === (base.user ?? null) ? C : mergeUser(L, C);
      setLog({ ...log, profile: v.profile, weights: v.weights });
      schedule();
    }
    base.user = hC; keep();
  }
  const fail = e => { error = true; status(); console.warn('sync listen failed', e); };

  async function start() {
    try { const saved = await loadBase(); if (saved && saved.uid === uid && saved.days) base = saved; } catch {}
    status();
    const [uSnap, dSnap] = await Promise.all([fs.getDoc(userRef), fs.getDocs(daysRef)]);
    if (stopped) return;
    const cloudDays = {};
    dSnap.forEach(d => { if (DAY_RE.test(d.id)) cloudDays[d.id] = mealsOf(d.data()); });
    const cloudUser = uSnap.exists() ? userOf(uSnap.data().profile, uSnap.data().weights) : userOf(null, []);

    const log = getLog(), days = {}, pushes = [];
    for (const k of new Set([...Object.keys(log.days || {}), ...Object.keys(cloudDays)])) {
      if (!DAY_RE.test(k)) continue;
      const r = resolve(mealsOf(log.days?.[k]), cloudDays[k] || null, base.days[k], dayFp, mergeMeals);
      if (r.v) days[k] = { meals: r.v };
      if (r.push) pushes.push(() => writeDay(k, r.v)); else setDayBase(k, dayFp(r.v));
    }
    const ru = resolve(userOf(log.profile, log.weights), cloudUser, base.user, userFp, mergeUser);
    if (ru.push) pushes.push(() => writeUser(ru.v)); else base.user = userFp(ru.v);
    keep();
    setLog({ profile: ru.v.profile, weights: ru.v.weights, days });
    ready = true;
    pushes.forEach(p => p());
    status();
    unsubs.push(fs.onSnapshot(daysRef, onDays, fail), fs.onSnapshot(userRef, onUser, fail));
  }

  function schedule() { if (!stopped && !timer) timer = setTimeout(push, 300); }
  function stop() { stopped = true; clearTimeout(timer); unsubs.splice(0).forEach(u => u()); }
  return { start, schedule, flush: () => { clearTimeout(timer); push(); }, stop, pending: () => pending, ready: () => ready };
}
