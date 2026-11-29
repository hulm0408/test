// ===== OTP ENGINE v2 tests ==============================================
// Ye naya system hai: stream-based OTP, koi polling nahi, koi timeout nahi.
// Sabse important invariant: OTP SEND se pehle waiter lag jaye — warna OTP
// aa jata hai par match nahi hota (purane system ka core bug).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb } from '../src/db.js';
import { OtpEngine, E_STAGE } from '../src/otp-engine.js';
import { OtpHub } from '../src/otp-hub.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'otp-engine-'));

// Fake world: toing client + pool + inert SSE
function makeWorld({ phones = [], registered = new Set(), otpDelayMs = 20, sendOk = true } = {}) {
  const calls = { check: 0, send: 0, verify: 0, export: 0, exports: [] };
  const issued = new Map(); // phone -> code

  const toingClient = {
    async checkMobile(phone) {
      calls.check += 1;
      if (registered.has(phone)) return { ok: true, registered: true };
      return { ok: true, registered: false };
    },
    async sendOtp(phone) {
      calls.send += 1;
      if (!sendOk) return { ok: false, reason: 'send_otp failed' };
      const code = String(400000 + (calls.send % 90000));
      issued.set(phone, code);
      return { ok: true, sid: 'sid', tid: 'tid', deviceId: 'devA' };
    },
    async verifyOtp({ mobile, otp }) {
      calls.verify += 1;
      return issued.get(mobile) === otp ? { ok: true } : { ok: false, reason: 'invalid otp' };
    },
    async exportAccount(mobile) {
      calls.export += 1;
      calls.exports.push(mobile);
      return {
        ok: true,
        exportObj: { mobile, token: 't', sid: 's', tid: 'd', deviceId: 'dev', customerId: 'c' },
      };
    },
  };

  const listPoolNumbers = async () => phones.map((phone) => ({ phone, deviceId: 'devA' }));

  return { calls, toingClient, listPoolNumbers, issued };
}

// Engine ke hub me manually OTP inject karo (SSE ki jagah)
function injectOtp(engine, phone, code, { sourceId = 'src1', name = 'panel-1' } = {}) {
  engine.hub._handleEvent({ id: sourceId, name }, {
    event: 'patch',
    data: {
      path: '/',
      data: {
        devA: {
          [`m${Date.now()}${Math.random()}`]: {
            body: `Your OTP is ${code} for ${phone}`,
            timestamp: Date.now(),
          },
        },
      },
    },
  });
}

// Auto-responder: jab bhi send_otp ho, thodi der baad OTP stream me daal do
function autoOtp(engine, world, delayMs = 25) {
  const orig = world.toingClient.sendOtp.bind(world.toingClient);
  world.toingClient.sendOtp = async (phone, opts) => {
    const res = await orig(phone, opts);
    if (res?.ok) {
      const code = world.issued.get(phone);
      setTimeout(() => {
        try { injectOtp(engine, phone, code); } catch { /* ignore */ }
      }, delayMs).unref?.();
    }
    return res;
  };
}

function makeEngine(db, world, cfgOverrides = {}) {
  const cfg = {
    engineSendWorkers: 3,
    engineVerifyWorkers: 2,
    engineStockTarget: 30,
    engineScanParallel: 8,
    engineOtpWaitMs: 10_000,
    engineScanMs: 2_000,
    deliveryChatId: '1',
    ...cfgOverrides,
  };
  const engine = new OtpEngine({
    db,
    toingClient: world.toingClient,
    logger: { info() {}, warn() {} },
    getRuntimeConfig: () => cfg,
    listPoolNumbers: world.listPoolNumbers,
    fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }),
    shouldAbort: () => !engine.running,
  });
  engine.db.listFirebaseRunSources = () => ([
    { id: 'src1', name: 'panel-1', url: 'https://p1.firebaseio.com', okCount: 5 },
  ]);
  return engine;
}

// ── HAPPY PATH ────────────────────────────────────────────────────────────
test('engine: stream se aaye OTP par JSON export hota hai (koi polling nahi)', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e1' });
    const world = makeWorld({ phones: ['9811111111', '9822222222', '9833333333'] });
    const engine = makeEngine(db, world);
    autoOtp(engine, world, 30);

    try {
      await engine.start();
      await waitFor(() => engine.stats.exported >= 3, { label: '3 exports', timeoutMs: 20_000 });
    } finally {
      await engine.stop({ gracefulMs: 1_500 });
    }

    assert.equal(engine.stats.exported, 3, 'teeno JSON bane');
    assert.equal(world.calls.export, 3);
    assert.equal(engine.stats.otpTimeouts, 0, 'ek bhi OTP timeout nahi');
    assert.equal(engine.stats.otp, 3);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('engine: OTP wait send se PEHLE shuru hota hai (race nahi)', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e2' });
    const world = makeWorld({ phones: ['9844444444'] });
    const engine = makeEngine(db, world);

    // OTP BILKUL TURANT inject karo (0ms delay) — purane code me yahi miss hota tha
    let injectedAt = 0;
    const orig = world.toingClient.sendOtp.bind(world.toingClient);
    world.toingClient.sendOtp = async (phone, opts) => {
      const res = await orig(phone, opts);
      if (res?.ok) {
        // send_otp ke return hote hi, ek tick me OTP
        setImmediate(() => { injectedAt = Date.now(); injectOtp(engine, phone, world.issued.get(phone)); });
      }
      return res;
    };

    try {
      await engine.start();
      await waitFor(() => engine.stats.exported >= 1, { label: '1 export', timeoutMs: 10_000 });
    } finally {
      await engine.stop({ gracefulMs: 1_000 });
    }

    assert.ok(injectedAt > 0, 'OTP inject hua');
    assert.equal(engine.stats.otp, 1, 'turant aaya OTP bhi pakda gaya');
    assert.equal(engine.stats.otpTimeouts, 0);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('engine: already-registered number login mode me chalta hai (skip nahi)', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e3' });
    const world = makeWorld({ phones: ['9855555555', '9866666666'], registered: new Set(['9855555555']) });
    const engine = makeEngine(db, world);
    autoOtp(engine, world, 25);

    let loginSeen = null;
    const origVerify = world.toingClient.verifyOtp.bind(world.toingClient);
    world.toingClient.verifyOtp = async (payload, opts) => {
      if (payload.mobile === '9855555555') loginSeen = payload.isNew;
      return origVerify(payload, opts);
    };

    try {
      await engine.start();
      await waitFor(() => engine.stats.exported >= 2, { label: '2 exports', timeoutMs: 20_000 });
    } finally {
      await engine.stop({ gracefulMs: 1_500 });
    }

    assert.equal(loginSeen, false, 'registered number is_new:false se verify hua (login)');
    assert.equal(engine.stats.exported, 2);
    assert.equal(engine.stats.login, 1);
    assert.equal(engine.stats.fresh, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('engine: 20 numbers ek saath — sab parallel chalte hain', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e4' });
    const phones = Array.from({ length: 20 }, (_, i) => `98700000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones });
    const engine = makeEngine(db, world, { engineSendWorkers: 8, engineStockTarget: 40 });
    autoOtp(engine, world, 20);

    try {
      await engine.start();
      await waitFor(() => engine.stats.exported >= 18, { label: '18 exports', timeoutMs: 30_000 });
    } finally {
      await engine.stop({ gracefulMs: 1_500 });
    }

    assert.ok(engine.stats.exported >= 18, `sirf ${engine.stats.exported} export hue`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── FAILURES ──────────────────────────────────────────────────────────────
test('engine: OTP na aaye to waqt par fail, engine chalta rehta hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e5' });
    const world = makeWorld({ phones: ['9888888888'] });
    const engine = makeEngine(db, world, { engineOtpWaitMs: 1_500 });
    // koi OTP inject nahi

    try {
      await engine.start();
      await waitFor(() => engine.stats.otpTimeouts >= 1, { label: 'timeout', timeoutMs: 15_000 });
    } finally {
      await engine.stop({ gracefulMs: 1_000 });
    }

    assert.equal(engine.stats.otpTimeouts, 1);
    assert.equal(engine.stats.exported, 0);
    assert.equal(engine.running, false);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('engine: dead panel detect ho to quarantine + numbers na jalaye', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e6' });
    const world = makeWorld({ phones: ['9899999999'] });
    const engine = makeEngine(db, world);

    let scans = 0;
    engine.listPoolNumbers = async () => {
      scans += 1;
      throw new Error('Firebase 401 (GET numbers) {"error":"Permission denied"}');
    };

    try {
      await engine.start();
      await waitFor(() => engine.deadPanels.size >= 1, { label: 'dead panel', timeoutMs: 10_000 });
      const afterFirst = scans;
      await new Promise((r) => setTimeout(r, 2_500));
      // Quarantine ke baad dobara scan nahi hona chahiye
      assert.ok(scans <= afterFirst + 1, `dead panel dobara scan hua (${scans - afterFirst} extra)`);
    } finally {
      await engine.stop({ gracefulMs: 1_000 });
    }

    assert.equal(engine.stats.sent, 0, 'ek bhi number send nahi hua');
    assert.ok(engine.deadPanels.size >= 1);
    assert.match([...engine.deadPanels.values()][0].error, /401|permission/i);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('engine: source na ho to start saaf fail', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e7' });
    const world = makeWorld({ phones: [] });
    const engine = makeEngine(db, world);
    engine.db.listFirebaseRunSources = () => [];

    const res = await engine.start();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no_sources');
    assert.equal(engine.running, false);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('engine: stop() jaldi hota hai aur saaf', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e8' });
    const phones = Array.from({ length: 6 }, (_, i) => `98000000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones });
    const engine = makeEngine(db, world, { engineOtpWaitMs: 60_000 });

    await engine.start();
    await waitFor(() => engine.getSnapshot().counts.waiting > 0, { label: 'pipeline bhara', timeoutMs: 10_000 });

    const t0 = Date.now();
    await engine.stop({ gracefulMs: 2_000 });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 4_000, `stop jaldi (${elapsed}ms)`);
    assert.equal(engine.running, false);
    assert.equal(engine.hub.streams.size, 0);
    assert.equal(engine.activity.size, 0);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── SNAPSHOT ──────────────────────────────────────────────────────────────
test('engine: snapshot har stage aur hub stats deta hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'e9' });
    const phones = Array.from({ length: 10 }, (_, i) => `98100000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones });
    const engine = makeEngine(db, world, { engineOtpWaitMs: 30_000 });

    try {
      await engine.start();
      await waitFor(() => engine.getSnapshot().counts.waiting >= 2, { label: 'waiting', timeoutMs: 10_000 });
      const snap = engine.getSnapshot();
      assert.ok(snap.counts.waiting >= 2);
      assert.ok(snap.stock > 0 || snap.inflight > 0);
      assert.ok(snap.hub, 'hub snapshot hona chahiye');
      assert.equal(typeof snap.hub.waiting, 'number');
      assert.ok(Array.isArray(snap.hub.panels));
      assert.ok(snap.stats);
    } finally {
      await engine.stop({ gracefulMs: 1_500 });
    }
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── STAGE LABELS ──────────────────────────────────────────────────────────
test('engine: stage labels Hinglish me hain', () => {
  assert.equal(E_STAGE.WAITING_OTP, 'waiting_otp');
  assert.ok(Object.values(E_STAGE).includes('exporting'));
});

async function waitFor(fn, { label = 'condition', timeoutMs = 10_000, ms = 30 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, ms));
  }
  throw new Error(`timeout waiting for ${label}`);
}

// ── Production regression tests (logs 2026-11-29) ──────────────────────────
// 800+ panels ke saath teen bug production me dikhe:
//   1. dashboard crash: "Cannot read properties of undefined (reading 'total')"
//   2. watchdog har 30s me 40-800 stream band karke naye banata tha (log flood)
//   3. slot 'recovering' me hamesha ke liye atak jata tha (har 30s me loop)

test('36. Dashboard snapshot me health/desiredRunning hote hain (crash fix)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-36-'));
  const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'k36' });
  try {
    const engine = new OtpEngine({
      db,
      toingClient: {},
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({}),
      listPoolNumbers: async () => [],
      fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }),
    });

    const snap = engine.getSnapshot();
    // Ye teen keys na hone se bot-ui ka buildDashboard crash karta tha.
    assert.ok(snap.health, 'health object hona chahiye');
    assert.equal(typeof snap.health.total, 'number', 'health.total number hona chahiye');
    for (const k of ['desiredRunning', 'activeLanes', 'createdInRun', 'skippedRegisteredInRun', 'otpTimeoutsInRun', 'lastError']) {
      assert.ok(k in snap, `${k} snapshot me hona chahiye`);
    }
    assert.equal(snap.desiredRunning, false, 'start se pehle desiredRunning false');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('37. Stream churn: CONNECTING stream stale nahi hai, OPEN hi restart hota hai', async () => {
  const hub = new OtpHub({
    db: null,
    logger: { info() {}, warn() {} },
    fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }),
  });
  try {
    // fetch resolve nahi hota (abort tak) — stream CONNECTING par atka rahega.
    hub.fetchImpl = (_url, opts) => new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener?.('abort', () => reject(new Error('aborted')));
    });
    const sources = Array.from({ length: 40 }, (_, i) => ({
      id: `p${i}`, name: `panel-${i}`, url: `https://p${i}.firebaseio.com`,
    }));
    hub.startPanels(sources);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(hub.streams.size, 40);
    // Purana bug: ye 40 return karta tha aur har 30s me 40 stream dobara
    // khol deta tha. Ab connecting streams ko chhedna nahi chahiye.
    assert.equal(hub.revalidateStreams(sources), 0, 'CONNECTING streams restart nahi hone chahiye');
    assert.equal(hub.streams.size, 40, 'stream count wahi rahe');
  } finally {
    await hub.stopPanels();
  }
});
