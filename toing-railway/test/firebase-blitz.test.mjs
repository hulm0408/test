// ===== Firebase BLITZ engine tests ========================================
// Engine ka poora idea: OTP waiting ko batch problem banao. Ye tests usi ko
// sabit karte hain — fake Firebase inbox + fake Toing client ke saath.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb } from '../src/db.js';
import {
  AdaptiveTick, CandidateRing, DeviceMemory,
  FirebaseBlitz, makeTicket, expiredTickets,
} from '../src/firebase-blitz.js';

const makeTmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'blitz-'));

// ── Pure units ────────────────────────────────────────────────────────────
test('blitz: AdaptiveTick panel latency se poll interval seekhta hai', () => {
  const tick = new AdaptiveTick({ minMs: 300, maxMs: 3_000, startMs: 1_500, minSamples: 3 });
  assert.equal(tick.ms, 1_500);
  // Ek lucky fast OTP se interval aggressive nahi hota (warm-up)
  tick.noteLatency(900);
  assert.equal(tick.ms, 1_500, 'warm-up: ek sample se nahi badalta');
  // Fast panel: lagatar ~900ms -> tick ~300ms (1/3)
  tick.noteLatency(900);
  tick.noteLatency(900);
  assert.equal(tick.ms, 300);
  // Slow panel: 12s latency -> tick max (3s) par clamp
  for (let i = 0; i < 24; i++) tick.noteLatency(12_000);
  assert.equal(tick.ms, 3_000);
  // Zero/NaN samples ignore
  const before = tick.ms;
  tick.noteLatency(0);
  tick.noteLatency(NaN);
  assert.equal(tick.ms, before);
});

test('blitz: DeviceMemory dead device pehchan leta hai', () => {
  const mem = new DeviceMemory();
  assert.equal(mem.trust('devA'), 0.5, 'unknown device neutral');
  mem.noteOk('devA', 5_000);
  assert.equal(mem.trust('devA'), 1);
  assert.equal(mem.p50('devA'), 5_000);
  assert.equal(mem.isDead('devA'), false);

  // devB: kabhi SMS nahi bheja
  for (let i = 0; i < 3; i++) mem.noteFail('devB');
  assert.equal(mem.isDead('devB'), true, '3 fail + 0 success = dead');
  assert.equal(mem.trust('devB'), 0);

  // devC: 1 success + 3 fail = abhi bhi usable (trust kam, dead nahi)
  mem.noteOk('devC', 4_000);
  for (let i = 0; i < 3; i++) mem.noteFail('devC');
  assert.equal(mem.isDead('devC'), false);
  assert.ok(mem.trust('devC') > 0 && mem.trust('devC') < 1);
});

test('blitz: CandidateRing fairness — ek device poora ring na le', () => {
  const ring = new CandidateRing({ capacity: 100 });
  // devA ki 20 numbers, devB ki 2
  for (let i = 0; i < 20; i++) ring.push({ phone: `90000000${String(i).padStart(2, '0')}`, deviceId: 'devA' });

  assert.equal(ring.size, 8, 'ek device ki max 8 numbers (maxPerDevice)');
  ring.push({ phone: '9111111111', deviceId: 'devB' });
  ring.push({ phone: '9111111112', deviceId: 'devB' });

  const first = ring.shift();
  assert.equal(first.phone, '9111111111', 'kam-use device (devB) pehle nikalti hai');

  // Duplicate reject
  assert.equal(ring.push({ phone: first.phone, deviceId: 'devA' }), false);
  // Phone nahi = reject
  assert.equal(ring.push({ deviceId: 'devA' }), false);
});

test('blitz: expiredTickets deadline ke hisaab se alag karta hai', () => {
  const now = 10_000;
  const t1 = makeTicket({ phone: '9000000001', now: 0, budgetMs: 5_000 }); // expired
  const t2 = makeTicket({ phone: '9000000002', now: 9_000, budgetMs: 5_000 }); // alive
  const { expired, alive } = expiredTickets([t1, t2], now);
  assert.deepEqual(expired.map((t) => t.phone), ['9000000001']);
  assert.deepEqual(alive.map((t) => t.phone), ['9000000002']);
});

// ── Fake world ────────────────────────────────────────────────────────────
// Fake Toing Pro + fake Firebase panels.
function makeWorld({ numbers = [], deviceOf = () => 'devA', otpDelayMs = 0, registered = new Set() } = {}) {
  const inbox = new Map(); // sourceId -> Map(phone -> [{idKey, code, ts}])
  let seq = 0;
  const calls = { check: 0, send: 0, verify: 0, export: 0, polls: 0 };
  const sentAtByPhone = new Map();

  const source = { id: 1, name: 'panel-1', url: 'https://fb1.firebaseio.com' };

  const toingClient = {
    async checkMobile(phone) {
      calls.check += 1;
      if (registered.has(phone)) return { ok: true, registered: true };
      return { ok: true, registered: false, key: 'k1' };
    },
    async sendOtp(phone) {
      calls.send += 1;
      sentAtByPhone.set(phone, Date.now());
      // OTP thodi der baad inbox me aata hai
      setTimeout(() => {
        seq += 1;
        const key = `msg${seq}`;
        if (!inbox.has(source.id)) inbox.set(source.id, new Map());
        const byPhone = inbox.get(source.id);
        if (!byPhone.has(phone)) byPhone.set(phone, []);
        byPhone.get(phone).push({
          idKey: `messages/${deviceOf(phone)}/${key}`,
          code: String(1_000_000 + seq).slice(-6),
          ts: Date.now(),
        });
      }, Number(otpDelayMs) || 0).unref?.();
      return { ok: true, sid: 'sid1', tid: 'tid1', deviceId: deviceOf(phone), key: 'k1' };
    },
    async verifyOtp({ mobile, otp }) {
      calls.verify += 1;
      const list = inbox.get(source.id)?.get(mobile) || [];
      const hit = list.some((m) => m.code === otp);
      return hit ? { ok: true } : { ok: false, reason: 'invalid otp' };
    },
    async exportAccount(mobile) {
      calls.export += 1;
      return { ok: true, exportObj: { mobile, name: 'x', token: 't', sid: 's', tid: 'd', deviceId: 'dev', customerId: 'c' } };
    },
  };

  const listPoolNumbers = async () => numbers.map((phone) => ({
    phone, deviceId: deviceOf(phone), childKey: deviceOf(phone),
  }));

  const snapshotSeenOtpState = async (src, phone) => {
    const list = inbox.get(src.id)?.get(phone) || [];
    return { ids: new Set(list.map((m) => m.idKey)), codes: new Set(list.map((m) => m.code)) };
  };

  // waitForOtpCode jaise asli firebase-client ka contract (poll + timeout)
  const waitForOtpCode = async (src, phone, opts = {}) => {
    calls.polls += 1;
    const startedAt = Date.now();
    const timeoutMs = Math.max(2_000, Number(opts.timeoutMs) || 5_000);
    const sinceTs = Number(opts.sinceTs) || 0;
    const excludeIds = opts.exclude?.ids || new Set();
    const rejected = opts.rejectedCodes || new Set();
    while (Date.now() - startedAt < timeoutMs) {
      if (opts.shouldAbort?.()) return { ok: false, aborted: true };
      const list = inbox.get(src.id)?.get(phone) || [];
      const hit = list.find((m) => m.ts >= sinceTs && !excludeIds.has(m.idKey) && !rejected.has(m.code));
      if (hit) return { ok: true, code: hit.code, ts: hit.ts, polls: 1 };
      await new Promise((r) => setTimeout(r, 40));
    }
    return { ok: false, code: '', timeout: true, polls: 1 };
  };

  return { source, inbox, calls, toingClient, listPoolNumbers, snapshotSeenOtpState, waitForOtpCode, sentAtByPhone };
}

test('blitz: poora engine chalta hai — N numbers ek hi run me register', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'blitz-key' });
    const numbers = ['9000000001', '9000000002', '9000000003', '9000000004'];
    const world = makeWorld({ numbers, otpDelayMs: 30 });

    const engine = new FirebaseBlitz({
      db,
      toingClient: world.toingClient,
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({ blitzSenders: 2, blitzOtpBudgetMs: 6_000, blitzTickMinMs: 40, blitzTickMaxMs: 90, blitzMaxPending: 10 }),
      listPoolNumbers: async () => world.listPoolNumbers(),
      snapshotSeenOtpState: world.snapshotSeenOtpState,
      waitForOtpCode: world.waitForOtpCode,
      shouldAbort: () => false,
    });

    // listFirebaseRunSources ko fake karo (db me source insert kiye bina)
    engine.db.listFirebaseRunSources = () => [world.source];

    await engine.start();
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const snap = engine.getSnapshot();
      if (snap.verified >= numbers.length) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const snap = engine.getSnapshot();
    await engine.stop();

    assert.equal(snap.verified, numbers.length, `saare ${numbers.length} verify hone chahiye (mila: ${snap.verified})`);
    assert.equal(snap.exported, numbers.length);
    assert.equal(snap.otpTimeouts, 0);
    assert.equal(world.calls.verify, numbers.length);

    // DB me sessions bhi save hone chahiye
    const sessions = db.db.prepare('SELECT COUNT(*) AS c FROM toing_sessions').get();
    assert.equal(Number(sessions.c), numbers.length, 'sessions DB me commit hue');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('blitz: already-registered numbers par OTP bilkul nahi bhejta', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'blitz-reg' });
    const numbers = ['9000000011', '9000000012'];
    const registered = new Set(['9000000011']);
    const world = makeWorld({ numbers, registered, otpDelayMs: 20 });

    const engine = new FirebaseBlitz({
      db,
      toingClient: world.toingClient,
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({ blitzSenders: 1, blitzOtpBudgetMs: 3_000, blitzTickMinMs: 40, blitzTickMaxMs: 80 }),
      listPoolNumbers: async () => world.listPoolNumbers(),
      snapshotSeenOtpState: world.snapshotSeenOtpState,
      waitForOtpCode: world.waitForOtpCode,
      shouldAbort: () => false,
    });
    engine.db.listFirebaseRunSources = () => [world.source];

    await engine.start();
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const snap = engine.getSnapshot();
      if (snap.verified >= 1 && snap.alreadyRegistered >= 1) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const snap = engine.getSnapshot();
    await engine.stop();

    assert.equal(snap.alreadyRegistered, 1, 'registered number detect hua');
    // ZERO-BURN: sirf 1 hi send_otp hua (registered par nahi)
    assert.equal(world.calls.send, 1, `send_otp sirf fresh number par (hua: ${world.calls.send})`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('blitz: OTP na aaye to timeout clean hota hai, engine chalta rehta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'blitz-to' });
    // Panel SMS forward hi nahi karta — otpDelayMs bahut zyada
    const world = makeWorld({ numbers: ['9000000021'], otpDelayMs: 60_000 });

    const engine = new FirebaseBlitz({
      db,
      toingClient: world.toingClient,
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({ blitzSenders: 1, blitzOtpBudgetMs: 1_200, blitzTickMinMs: 40, blitzTickMaxMs: 80 }),
      listPoolNumbers: async () => world.listPoolNumbers(),
      snapshotSeenOtpState: world.snapshotSeenOtpState,
      waitForOtpCode: world.waitForOtpCode,
      shouldAbort: () => false,
    });
    engine.db.listFirebaseRunSources = () => [world.source];

    await engine.start();
    try {
      const deadline = Date.now() + 6_000;
      while (Date.now() < deadline) {
        if (engine.getSnapshot().otpTimeouts >= 1) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      const snap = engine.getSnapshot();
      assert.ok(snap.otpTimeouts >= 1, 'OTP timeout count hua');
      assert.equal(snap.verified, 0);
      // Device ka record bana: 0 success, 1 fail (dead = 3 fail chahiye)
      assert.equal(engine.devices.trust('devA'), 0, 'device ka trust 0 ho gaya');
      assert.deepEqual(
        engine.devices.snapshot().map((d) => ({ id: d.deviceId, ok: d.ok, fail: d.fail })),
        [{ id: 'devA', ok: 0, fail: 1 }],
        'device memory me fail darj hua',
      );
    } finally {
      await engine.stop();
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('blitz: stop() turant rukta hai aur pending claims release karta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'blitz-stop' });
    const world = makeWorld({ numbers: ['9000000031', '9000000032'], otpDelayMs: 60_000 });
    const engine = new FirebaseBlitz({
      db,
      toingClient: world.toingClient,
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({ blitzSenders: 1, blitzOtpBudgetMs: 30_000, blitzTickMinMs: 50, blitzTickMaxMs: 100 }),
      listPoolNumbers: async () => world.listPoolNumbers(),
      snapshotSeenOtpState: world.snapshotSeenOtpState,
      waitForOtpCode: world.waitForOtpCode,
      shouldAbort: () => false,
    });
    engine.db.listFirebaseRunSources = () => [world.source];

    await engine.start();
    await new Promise((r) => setTimeout(r, 900));
    const beforeStop = engine.getSnapshot();
    assert.ok(beforeStop.pendingTickets >= 1, 'ticket queue me hai');

    const t0 = Date.now();
    await engine.stop({ gracefulMs: 2_000 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3_000, `stop jaldi hua (${elapsed}ms)`);
    assert.equal(engine.tickets.length, 0, 'pending tickets clear');

    // Claims release hone chahiye — wahi number dobara claim ho sake
    const phone = beforeStop.tickets[0].phone;
    const again = db.tryClaimPhone(phone, -9, { ttlMs: 5_000, ignoreAlreadyRegistered: false });
    assert.equal(again.ok === false && again.reason === 'locked', false, 'claim release ho gaya');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
