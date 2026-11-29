// ===== FIREBASE SOURCE HEALTH SWEEP =====================================
//
// PROBLEM: 983 sources me se kai dead hain (401 permission / 423 deactivated).
// Factory unhe ek-ek karke serial try karti thi aur stock khali rah jata tha.
// Owner ko pata bhi nahi chalta tha KAUNSA zinda hai aur KAUNSA mara hua.
//
// SOLUTION: Ek parallel sweep — saare sources ko ek saath check karo, har
// ek ka score nikalo (kitne numbers, kaunse OTP device live), aur sirf zinda
// ones ko factory ke liye `preferred` list me daal do.
//
// Ye "naya tarika" hai: guess mat karo ki kaunsa panel chalega — PEHLE
// poochho, phir chalाओ.

import { fbGet } from './firebase-client.js';

export const SWEEP_STATES = Object.freeze({
  LIVE: 'live',           // pool hai + auth chal raha hai
  EMPTY: 'empty',         // auth theek, par koi number nahi
  DEAD_AUTH: 'dead_auth', // 401/403 — auth galat ya permission denied
  DEAD_GONE: 'dead_gone', // 423/404 — database deactivated ya gayab
  UNREACHABLE: 'unreachable', // timeout / network
});

const AUTH_DEAD_RE = /\b(401|403)\b|permission[_ ]denied|unauthori[sz]ed|forbidden/i;
const GONE_RE = /\b(423|404)\b|deactivated|not found|no such/i;

function classifyError(message) {
  const text = String(message || '');
  if (!text) return SWEEP_STATES.UNREACHABLE;
  if (GONE_RE.test(text)) return SWEEP_STATES.DEAD_GONE;
  if (AUTH_DEAD_RE.test(text)) return SWEEP_STATES.DEAD_AUTH;
  return SWEEP_STATES.UNREACHABLE;
}

// Ek source ko check karo: auth chal raha hai? numbers hain?
export async function checkSource(source, { timeoutMs = 6_000, fetchImpl = fetch } = {}) {
  const startedAt = Date.now();
  const base = {
    id: String(source?.id ?? ''),
    name: String(source?.name || source?.id || '?'),
    url: String(source?.url || ''),
    numbers: 0,
    devices: 0,
    state: SWEEP_STATES.UNREACHABLE,
    error: '',
    latencyMs: 0,
  };

  try {
    // 1. Pool node — numbers kitne hain
    const numbersPath = String(source?.numbersPath || '').trim() || 'numbers';
    let pool = null;
    try {
      pool = await fbGet(source, numbersPath, { shallow: 'true' }, { timeoutMs, fetchImpl });
    } catch (err) {
      const msg = String(err?.message || err);
      // numbers node nahi hai to clients try karo (naya format)
      if (!/\b404\b|not found/i.test(msg)) throw err;
    }

    // 2. clients path (naya format) — numbers + devices dono
    let clients = null;
    try {
      clients = await fbGet(source, String(source?.clientsPath || 'clients').trim() || 'clients',
        { shallow: 'true' }, { timeoutMs, fetchImpl });
    } catch { /* optional */ }

    const numberCount = pool && typeof pool === 'object' ? Object.keys(pool).length : 0;
    const clientCount = clients && typeof clients === 'object' ? Object.keys(clients).length : 0;
    const total = Math.max(numberCount, clientCount);

    base.latencyMs = Date.now() - startedAt;
    base.numbers = total;

    if (!total) {
      base.state = SWEEP_STATES.EMPTY;
      base.error = 'Auth theek hai, par koi number nahi';
      return base;
    }

    // 3. messages node — kitne device live hain
    try {
      const messages = await fbGet(source, String(source?.messagesPath || 'messages').trim() || 'messages',
        { shallow: 'true' }, { timeoutMs, fetchImpl });
      if (messages && typeof messages === 'object') base.devices = Object.keys(messages).length;
    } catch { /* optional */ }

    base.state = SWEEP_STATES.LIVE;
    return base;
  } catch (err) {
    base.latencyMs = Date.now() - startedAt;
    base.error = String(err?.message || err).slice(0, 180);
    base.state = classifyError(base.error);
    return base;
  }
}

// Saare sources parallel check karo.
export async function sweepSources(sources, {
  concurrency = 24,
  timeoutMs = 6_000,
  fetchImpl = fetch,
  onProgress = null,
  shouldAbort = null,
} = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const results = [];
  const counts = { live: 0, empty: 0, dead_auth: 0, dead_gone: 0, unreachable: 0 };
  let cursor = 0;
  let done = 0;
  const startedAt = Date.now();

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, list.length || 1)) }, async () => {
    while (cursor < list.length) {
      if (shouldAbort?.()) return;
      const idx = cursor++;
      const source = list[idx];
      let res;
      try {
        res = await checkSource(source, { timeoutMs, fetchImpl });
      } catch (err) {
        res = {
          id: String(source?.id ?? ''), name: String(source?.name || '?'), url: String(source?.url || ''),
          numbers: 0, devices: 0, state: SWEEP_STATES.UNREACHABLE,
          error: String(err?.message || err).slice(0, 180), latencyMs: 0,
        };
      }
      results[idx] = res;
      counts[res.state] = (counts[res.state] || 0) + 1;
      done += 1;
      try { onProgress?.({ done, total: list.length, counts, last: res }); } catch { /* ignore */ }
    }
  });

  await Promise.all(workers);

  const clean = results.filter(Boolean);
  // Zinda ones: pehle jinke numbers zyada
  const live = clean
    .filter((r) => r.state === SWEEP_STATES.LIVE)
    .sort((a, b) => (b.numbers - a.numbers) || (a.latencyMs - b.latencyMs));

  return {
    ok: true,
    total: clean.length,
    counts,
    live,
    dead: clean.filter((r) => r.state === SWEEP_STATES.DEAD_AUTH || r.state === SWEEP_STATES.DEAD_GONE),
    empty: clean.filter((r) => r.state === SWEEP_STATES.EMPTY),
    unreachable: clean.filter((r) => r.state === SWEEP_STATES.UNREACHABLE),
    elapsedMs: Date.now() - startedAt,
    results: clean,
  };
}

export function formatSweepReport(sweep, { limit = 8 } = {}) {
  if (!sweep?.ok) return 'Sweep result nahi mila.';
  const c = sweep.counts || {};
  const lines = [
    '🔬 <b>FIREBASE SOURCE SWEEP</b>',
    '',
    `⏱ ${(sweep.elapsedMs / 1000).toFixed(1)}s · 📊 ${sweep.total} sources check hue`,
    '',
    `🟢 <b>LIVE</b> (numbers + auth OK): <b>${c.live || 0}</b>`,
    `⚪️ Khali (auth OK, numbers nahi): ${c.empty || 0}`,
    `🔒 Auth fail (401/403): ${c.dead_auth || 0}`,
    `☠️ Deactivated/gayab (423/404): ${c.dead_gone || 0}`,
    `📡 Unreachable/timeout: ${c.unreachable || 0}`,
  ];

  if (sweep.live?.length) {
    const totalNums = sweep.live.reduce((sum, s) => sum + (s.numbers || 0), 0);
    lines.push('', `💰 <b>Zinda panels me total ${totalNums} numbers</b>`, '');
    for (const s of sweep.live.slice(0, limit)) {
      lines.push(`• <code>${escapeHtml(s.name).slice(0, 26)}</code> — ${s.numbers} nos · ${s.devices} dev · ${s.latencyMs}ms`);
    }
    if (sweep.live.length > limit) lines.push(`• …+${sweep.live.length - limit} aur zinda`);
  } else {
    lines.push('', '⚠️ <b>Koi zinda panel nahi mila.</b>', 'Naya source add karo — iske bina JSON nahi banega.');
  }

  const dead = (sweep.dead || []).slice(0, 5);
  if (dead.length) {
    lines.push('', '☠️ <b>Dead panels (hata do):</b>');
    for (const s of dead) {
      lines.push(`• <code>${escapeHtml(s.name).slice(0, 22)}</code> — ${escapeHtml(String(s.error).slice(0, 46))}`);
    }
    if ((sweep.dead?.length || 0) > 5) lines.push(`• …+${sweep.dead.length - 5} aur dead`);
  }

  return lines.join('\n');
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
