// ===== FIREBASE SWEEP tests ==============================================
// 983 sources me se kaun zinda hai — parallel check. Yehi "naya tarika" hai:
// pehle poochho kaunsa panel chalega, phir numbers uthao.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkSource, sweepSources, formatSweepReport, SWEEP_STATES,
} from '../src/firebase-sweep.js';

// Firebase REST ka fake — path ke hisaab se data deta hai.
function makeFakeFetch({ numbers = {}, clients = {}, messages = {}, fail = () => null } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = String(url);
    const failure = fail(u);
    if (failure) {
      return {
        ok: false,
        status: failure.status || 401,
        text: async () => JSON.stringify({ error: failure.error || 'Permission denied' }),
        json: async () => ({ error: failure.error || 'Permission denied' }),
      };
    }
    let body = {};
    if (/\/numbers\.json/.test(u)) body = numbers;
    else if (/\/clients\.json/.test(u)) body = clients;
    else if (/\/messages\.json/.test(u)) body = messages;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
  return { fetchImpl, calls };
}

const src = (id, extra = {}) => ({ id, name: `panel-${id}`, url: `https://${id}.firebaseio.com`, ...extra });

test('sweep: zinda source detect hota hai (numbers + devices ke saath)', async () => {
  const { fetchImpl } = makeFakeFetch({
    numbers: { '9800000001': 1, '9800000002': 1, '9800000003': 1 },
    messages: { devA: 1, devB: 1 },
  });
  const res = await checkSource(src('alive'), { fetchImpl });
  assert.equal(res.state, SWEEP_STATES.LIVE);
  assert.equal(res.numbers, 3);
  assert.equal(res.devices, 2);
  assert.equal(res.error, '');
});

test('sweep: 401 permission denied = DEAD_AUTH', async () => {
  const { fetchImpl } = makeFakeFetch({ fail: () => ({ status: 401, error: 'Permission denied' }) });
  const res = await checkSource(src('noauth'), { fetchImpl });
  assert.equal(res.state, SWEEP_STATES.DEAD_AUTH);
  assert.match(res.error, /permission/i);
});

test('sweep: 423 deactivated = DEAD_GONE', async () => {
  const { fetchImpl } = makeFakeFetch({
    fail: () => ({ status: 423, error: 'The Firebase database has been deactivated.' }),
  });
  const res = await checkSource(src('gone'), { fetchImpl });
  assert.equal(res.state, SWEEP_STATES.DEAD_GONE);
});

test('sweep: auth theek par numbers nahi = EMPTY', async () => {
  const { fetchImpl } = makeFakeFetch({ numbers: {}, clients: {} });
  const res = await checkSource(src('blank'), { fetchImpl });
  assert.equal(res.state, SWEEP_STATES.EMPTY);
  assert.equal(res.numbers, 0);
});

test('sweep: clients path wale source ke numbers bhi gine jaate hain', async () => {
  const { fetchImpl } = makeFakeFetch({
    numbers: {},
    clients: { c1: 1, c2: 1, c3: 1, c4: 1 },
    messages: { devA: 1 },
  });
  const res = await checkSource(src('clientsfmt'), { fetchImpl });
  assert.equal(res.state, SWEEP_STATES.LIVE);
  assert.equal(res.numbers, 4);
});

test('sweep: 100 sources parallel check, live ones numbers ke hisaab se sort', async () => {
  let active = 0;
  let peak = 0;
  const list = Array.from({ length: 100 }, (_, i) => src(`s${i}`));

  const { fetchImpl } = makeFakeFetch({
    numbers: { '9800000001': 1, '9800000002': 1 },
    fail: (u) => {
      // har teesra source dead
      const m = u.match(/\/\/s(\d+)\./);
      if (!m) return null;
      return Number(m[1]) % 3 === 0 ? { status: 401, error: 'Permission denied' } : null;
    },
  });

  const wrappedFetch = async (url, init) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    const res = await fetchImpl(url, init);
    active -= 1;
    return res;
  };

  const t0 = Date.now();
  const sweep = await sweepSources(list, { concurrency: 20, fetchImpl: wrappedFetch });
  const elapsed = Date.now() - t0;

  assert.equal(sweep.total, 100);
  assert.ok(peak >= 10, `parallel nahi chala (peak ${peak})`);
  assert.ok(elapsed < 8_000, `bahut slow (${elapsed}ms)`);
  assert.equal((sweep.counts.live || 0) + (sweep.counts.dead_auth || 0), 100);
  assert.ok(sweep.counts.dead_auth > 0, 'dead sources count hone chahiye');
  assert.ok(sweep.live.length > 0, 'live sources milne chahiye');
});

test('sweep: report me live aur dead dono dikhte hain', async () => {
  const sweep = {
    ok: true,
    total: 3,
    elapsedMs: 1234,
    counts: { live: 1, empty: 0, dead_auth: 1, dead_gone: 1, unreachable: 0 },
    live: [{ name: 'good-panel', numbers: 42, devices: 3, latencyMs: 120 }],
    dead: [
      { name: 'admin-no-056', error: 'Firebase 401 Permission denied' },
      { name: 'old-db', error: 'Firebase 423 deactivated' },
    ],
    empty: [],
    unreachable: [],
  };
  const text = formatSweepReport(sweep);
  assert.match(text, /LIVE/);
  assert.match(text, /good-panel/);
  assert.match(text, /42 numbers/);
  assert.match(text, /admin-no-056/);
  assert.match(text, /Dead panels/);
});

test('sweep: koi live panel nahi to saaf warning deta hai', async () => {
  const text = formatSweepReport({
    ok: true, total: 2, elapsedMs: 500,
    counts: { live: 0, empty: 0, dead_auth: 1, dead_gone: 1, unreachable: 0 },
    live: [], dead: [{ name: 'x', error: 'Permission denied' }], empty: [], unreachable: [],
  });
  assert.match(text, /Koi zinda panel nahi mila/);
  assert.match(text, /JSON nahi banega/);
});
