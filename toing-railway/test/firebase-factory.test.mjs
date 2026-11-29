// ===== FIREBASE FACTORY tests =============================================
// Sabse zaroori invariant: "already registered = skip" BILKUL nahi hona chahiye.
// Registered number login mode me chalna chahiye aur session export hona chahiye.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb } from '../src/db.js';
import {
  PollTuner, StageQueue, PanelMemory, NumberStock,
  RegistrationFactory, STAGES,
} from '../src/firebase-factory.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'factory-'));

// ── Units ─────────────────────────────────────────────────────────────────
test('factory: PollTuner warm-up ke saath latency seekhta hai', () => {
  const p = new PollTuner({ minMs: 300, maxMs: 3_000, startMs: 1_500, minSamples: 3 });
  assert.equal(p.ms, 1_500);
  p.note(900);
  assert.equal(p.ms, 1_500, 'ek sample se nahi badalta');
  p.note(900);
  p.note(900);
  assert.equal(p.ms, 300, 'lagatar fast -> 300ms');
  for (let i = 0; i < 24; i++) p.note(12_000);
  assert.equal(p.ms, 3_000, 'lagatar slow -> max clamp');
});

test('factory: StageQueue basic FIFO + capacity', () => {
  const q = new StageQueue('t', { capacity: 2 });
  assert.equal(q.push(1), true);
  assert.equal(q.push(2), true);
  assert.equal(q.push(3), false, 'capacity full');
  assert.equal(q.shift(), 1);
  assert.equal(q.shift(), 2);
  assert.equal(q.shift(), null);
  q.push(9);
  q.unshift(8);
  assert.equal(q.shift(), 8, 'unshift priority deta hai');
});

test('factory: PanelMemory 3 fail = dead panel', () => {
  const m = new PanelMemory();
  assert.equal(m.isDead('a'), false);
  m.noteOk('a', 4_000);
  assert.equal(m.p50('a'), 4_000);
  assert.equal(m.trust('a'), 1);
  for (let i = 0; i < 3; i++) m.noteFail('b');
  assert.equal(m.isDead('b'), true);
  m.noteOk('c', 5_000);
  m.noteFail('c'); m.noteFail('c'); m.noteFail('c');
  assert.equal(m.isDead('c'), false, 'ek success hai to dead nahi');
});

test('factory: NumberStock ek device ke saare numbers rakhta hai, fair take karta hai', () => {
  const s = new NumberStock();
  // Ek hi panel ke 10 numbers — stock inhe rokna nahi chahiye (warna
  // pipeline batch-by-batch chalegi, parallel nahi).
  for (let i = 0; i < 10; i++) s.add({ phone: `90000000${i}`, deviceId: 'devA' });
  assert.equal(s.size, 10, 'ek device ke saare numbers stock me');

  s.add({ phone: '9111111111', deviceId: 'devB' });
  const first = s.take();
  assert.equal(first.deviceId, 'devB', 'kam-use device pehle nikalti hai');
  assert.equal(s.add({ phone: first.phone, deviceId: 'devA' }), false, 'duplicate reject');
  assert.equal(s.add({ phone: '9111111112', deviceId: 'devA' }), true);
});

// ── Fake world ────────────────────────────────────────────────────────────
function makeWorld({ phones = [], alreadyRegistered = new Set(), otpDelayMs = 30, deviceOf = () => 'panelA', httpMs = 0 } = {}) {
  const lag = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms).unref?.()) : Promise.resolve());
  const inbox = new Map(); // sourceId -> Map(phone -> [{idKey, code, ts}])
  const calls = { check: 0, send: 0, verify: 0, export: 0, verifies: [], exports: [] };
  let seq = 0;
  const source = { id: 1, name: 'panel-1', url: 'https://fb.firebaseio.com' };
  const sentAt = new Map();

  const toingClient = {
    async checkMobile(phone) {
      await lag(httpMs);
      calls.check += 1;
      if (alreadyRegistered.has(phone)) return { ok: true, registered: true, isNew: false, key: 'k' };
      return { ok: true, registered: false, isNew: true, key: 'k' };
    },
    async sendOtp(phone) {
      await lag(httpMs);
      calls.send += 1;
      sentAt.set(phone, Date.now());
      setTimeout(() => {
        seq += 1;
        if (!inbox.has(source.id)) inbox.set(source.id, new Map());
        const byPhone = inbox.get(source.id);
        if (!byPhone.has(phone)) byPhone.set(phone, []);
        byPhone.get(phone).push({
          idKey: `${deviceOf(phone)}/msg${seq}`,
          code: String(100000 + (seq % 900000)),
          ts: Date.now(),
        });
      }, Number(otpDelayMs) || 0).unref?.();
      return { ok: true, sid: 'sid', tid: 'tid', deviceId: deviceOf(phone), key: 'k' };
    },
    async verifyOtp({ mobile, otp, isNew }) {
      await lag(httpMs);
      calls.verify += 1;
      calls.verifies.push({ mobile, otp, isNew });
      const list = inbox.get(source.id)?.get(mobile) || [];
      const hit = list.some((m) => m.code === otp);
      return hit ? { ok: true } : { ok: false, reason: 'invalid otp' };
    },
    async exportAccount(mobile) {
      await lag(httpMs);
      calls.export += 1;
      calls.exports.push(mobile);
      return {
        ok: true,
        exportObj: { mobile, name: 'n', token: 't', sid: 's', tid: 'd', deviceId: 'dev', customerId: 'c' },
      };
    },
  };

  const listPoolNumbers = async () => phones.map((phone) => ({ phone, deviceId: deviceOf(phone) }));
  const snapshotSeenOtpState = async (src, phone) => {
    const list = inbox.get(src.id)?.get(phone) || [];
    return { ids: new Set(list.map((m) => m.idKey)), codes: new Set(list.map((m) => m.code)) };
  };
  const waitForOtpCode = async (src, phone, opts = {}) => {
    const startedAt = Date.now();
    const timeoutMs = Math.max(2_000, Number(opts.timeoutMs) || 5_000);
    const sinceTs = Number(opts.sinceTs) || 0;
    const excludeIds = opts.exclude?.ids || new Set();
    while (Date.now() - startedAt < timeoutMs) {
      if (opts.shouldAbort?.()) return { ok: false, aborted: true };
      const hit = (inbox.get(src.id)?.get(phone) || []).find((m) => m.ts >= sinceTs && !excludeIds.has(m.idKey));
      if (hit) return { ok: true, code: hit.code, ts: hit.ts, polls: 1 };
      await new Promise((r) => setTimeout(r, 30));
    }
    return { ok: false, code: '', timeout: true, polls: 1 };
  };

  return { source, inbox, calls, toingClient, listPoolNumbers, snapshotSeenOtpState, waitForOtpCode, sentAt };
}

function makeFactory(db, world, cfgOverrides = {}) {
  const cfg = {
    factoryProbeWorkers: 2,
    factorySendWorkers: 2,
    factoryReceiveWorkers: 1,
    factoryVerifyWorkers: 2,
    factoryExportWorkers: 2,
    factoryOtpBudgetMs: 6_000,
    factoryTickMinMs: 30,
    factoryTickMaxMs: 80,
    factoryStockTarget: 50,
    factoryMaxPending: 30,
    factoryAcceptAnyMs: 200,
    ...cfgOverrides,
  };
  const f = new RegistrationFactory({
    db,
    toingClient: world.toingClient,
    logger: { info() {}, warn() {} },
    getRuntimeConfig: () => cfg,
    listPoolNumbers: world.listPoolNumbers,
    snapshotSeenOtpState: world.snapshotSeenOtpState,
    waitForOtpCode: world.waitForOtpCode,
    shouldAbort: () => false,
  });
  f.db.listFirebaseRunSources = () => [world.source];
  return f;
}

async function waitFor(fn, { timeoutMs = 15_000, label = '' } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting for ${label}`);
}

// ── The main thing: registered numbers chalte hain ────────────────────────
test('factory: already-registered numbers SKIP nahi hote — login mode me session bante hain', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-1' });
    const phones = ['9000000001', '9000000002', '9000000003'];
    const world = makeWorld({ phones, alreadyRegistered: new Set(phones) }); // SAB registered
    const f = makeFactory(db, world);

    await f.start();
    try {
      await waitFor(() => f.getSnapshot().stats.exported >= 3, { label: '3 exports' });
      const snap = f.getSnapshot();
      assert.equal(snap.stats.existingLogin, 3, 'teenon login mode me detect hue');
      assert.equal(snap.stats.exported, 3, 'teenon ke session bane');
      assert.equal(world.calls.export, 3);

      // verify is_new:false ke saath gaya (login flow)
      for (const v of world.calls.verifies) {
        assert.equal(v.isNew, false, `${v.mobile} login mode me verify hua`);
      }
      const sessions = db.db.prepare('SELECT COUNT(*) AS c FROM toing_sessions').get();
      assert.equal(Number(sessions.c), 3, 'DB me 3 sessions');
    } finally {
      await f.stop();
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: fresh + registered dono ek saath chalte hain, sahi mode ke saath', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-2' });
    const fresh = ['9100000001', '9100000002'];
    const existing = ['9100000003', '9100000004'];
    const world = makeWorld({ phones: [...fresh, ...existing], alreadyRegistered: new Set(existing) });
    const f = makeFactory(db, world);

    await f.start();
    try {
      await waitFor(() => f.getSnapshot().stats.exported >= 4, { label: '4 exports' });
      const snap = f.getSnapshot();
      assert.equal(snap.stats.freshSignup, 2);
      assert.equal(snap.stats.existingLogin, 2);
      assert.equal(snap.stats.exported, 4);

      const byPhone = new Map(world.calls.verifies.map((v) => [v.mobile, v.isNew]));
      assert.equal(byPhone.get('9100000001'), true, 'fresh -> is_new true');
      assert.equal(byPhone.get('9100000003'), false, 'existing -> is_new false');
    } finally {
      await f.stop();
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: saare stages EK SAATH active rehte hain (parallel pipeline)', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-3' });
    const phones = Array.from({ length: 12 }, (_, i) => `92000000${String(i).padStart(2, '0')}`);
    // OTP thodi der baad -> receiving stage me der tak rehte hain
    // Asli duniya: har HTTP call me latency hoti hai — tab stages overlap karte hain
    const world = makeWorld({ phones, otpDelayMs: 220, httpMs: 90 });
    const f = makeFactory(db, world, {
      factoryProbeWorkers: 3, factorySendWorkers: 3,
      factoryReceiveWorkers: 2, factoryVerifyWorkers: 2, factoryExportWorkers: 2,
      factoryMaxPending: 20,
    });

    await f.start();
    try {
      // Jab tak pipeline chal rahi hai, kai stages me numbers hone chahiye.
      let sawParallel = false;
      const end = Date.now() + 8_000;
      while (Date.now() < end) {
        const c = f.getSnapshot().counts;
        const busy = [c.probing, c.sending, c.receiving, c.verifying, c.exporting].filter((n) => n > 0).length;
        if (busy >= 3 && c.receiving > 0) { sawParallel = true; break; }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(sawParallel, true, 'kam se kam 3 stages ek saath busy the');

      await waitFor(() => f.getSnapshot().stats.exported >= phones.length, { timeoutMs: 20_000, label: '12 exports' });
      assert.equal(f.getSnapshot().stats.exported, phones.length);
    } finally {
      await f.stop();
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: byStage() har number ka live stage batata hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-4' });
    const world = makeWorld({ phones: ['9300000001', '9300000002'], otpDelayMs: 600 });
    const f = makeFactory(db, world);
    await f.start();
    try {
      await waitFor(() => f.getSnapshot().counts.receiving > 0, { label: 'receiving stage' });
      const stages = f.byStage();
      const inReceiving = stages[STAGES.RECEIVING].map((e) => e.phone);
      assert.ok(inReceiving.length > 0, 'receiving me numbers hain');
      const snap = f.getSnapshot();
      assert.ok(snap.stages.receiving.length > 0);
      assert.ok(snap.stages.receiving[0].mode, 'mode (signup/login) bhi dikhta hai');
    } finally {
      await f.stop();
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: OTP na aaye to timeout -> number fail, pipeline chalta rehta hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-5' });
    const world = makeWorld({ phones: ['9400000001'], otpDelayMs: 60_000 });
    const f = makeFactory(db, world, { factoryOtpBudgetMs: 1_200 });
    await f.start();
    try {
      await waitFor(() => f.getSnapshot().stats.otpTimeouts >= 1, { timeoutMs: 8_000, label: 'timeout' });
      assert.equal(f.getSnapshot().stats.exported, 0);
      assert.equal(f.panels.isDead('panelA'), false, '1 fail se dead nahi');
      assert.equal(f.running, true, 'engine chalta rehta hai');
    } finally {
      await f.stop();
      db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: stop() instant hai aur saari queues clean karta hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-6' });
    const phones = Array.from({ length: 8 }, (_, i) => `95000000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones, otpDelayMs: 60_000 });
    const f = makeFactory(db, world);
    await f.start();
    await waitFor(() => f.getSnapshot().counts.receiving > 0, { label: 'pipeline filled' });

    const t0 = Date.now();
    await f.stop({ gracefulMs: 2_000 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3_500, `stop jaldi (${elapsed}ms)`);
    assert.equal(f.queues.receive.size, 0);
    assert.equal(f.activity.size, 0);
    assert.equal(f.running, false);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: source na ho to start saaf error deta hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-7' });
    const world = makeWorld({ phones: [] });
    const f = makeFactory(db, world);
    f.db.listFirebaseRunSources = () => [];
    const res = await f.start();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no_sources');
    assert.equal(f.running, false, 'fail hone par running nahi');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── REGRESSION: "0 polls" timeout storm ──────────────────────────────────
// Production me 60 numbers ek saath send queue se nikle aur receive loop
// ticket-by-ticket serial await karta raha. Nateeja: aadhe tickets ka deadline
// khatam hone tak unka EK BHI poll nahi hua -> `⏱ timeout <phone> (0 polls)`.
// Ye test wahi scenario banata hai (dheema Firebase poll + bada backlog) aur
// check karta hai ki har timeout ke saamne polls >= 1 ho.
test('factory: 60 numbers ka backlog ho to bhi koi ticket 0 polls par timeout nahi hota', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-8' });
    const phones = Array.from({ length: 60 }, (_, i) => `97100000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones, otpDelayMs: 600_000, httpMs: 20 });

    // Dheema panel: har poll 300ms leta hai, OTP kabhi nahi aata.
    let pollCalls = 0;
    const slowPoll = async (src, phone, opts = {}) => {
      pollCalls += 1;
      const timeoutMs = Math.max(100, Number(opts.timeoutMs) || 500);
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (opts.shouldAbort?.()) return { ok: false, aborted: true };
        await new Promise((r) => setTimeout(r, 60));
      }
      return { ok: false, code: '', timeout: true };
    };
    world.waitForOtpCode = slowPoll;

    const timeoutLogs = [];
    const f = new RegistrationFactory({
      db,
      toingClient: world.toingClient,
      logger: {
        info(msg) { if (String(msg).includes('⏱ timeout')) timeoutLogs.push(String(msg)); },
        warn() {},
      },
      getRuntimeConfig: () => ({
        factoryProbeWorkers: 4,
        factorySendWorkers: 6,
        factoryReceiveWorkers: 2,
        factoryVerifyWorkers: 2,
        factoryExportWorkers: 2,
        factoryOtpBudgetMs: 3_000,   // chhota budget — backlog stress
        factoryTickMinMs: 30,
        factoryTickMaxMs: 60,
        factoryStockTarget: 80,
        factoryMaxPending: 80,
        factoryAcceptAnyMs: 200_000, // accept-any off: sirf apna hi OTP
      }),
      listPoolNumbers: world.listPoolNumbers,
      snapshotSeenOtpState: world.snapshotSeenOtpState,
      waitForOtpCode: slowPoll,
      shouldAbort: () => false,
    });
    f.db.listFirebaseRunSources = () => [world.source];

    try {
      await f.start();
      // Backlog bharne do aur ek budget se zyada waqt do.
      await waitFor(() => f.getSnapshot().counts.receiving >= 40, { label: 'backlog bana', timeoutMs: 20_000 });
      await new Promise((r) => setTimeout(r, 6_000));
    } finally {
      await f.stop({ gracefulMs: 1_500 });
    }

    const snap = f.getSnapshot();
    const timedOut = snap.stats.otpTimeouts || 0;
    assert.ok(pollCalls > 0, 'poll to hua hi nahi');

    // ASLI CHECK: koi bhi timeout "0 polls" wala nahi hona chahiye.
    const zeroPoll = timeoutLogs.filter((l) => /\(0 polls\)/.test(l));
    assert.equal(
      zeroPoll.length, 0,
      `0-poll timeouts mil gaye (backlog bhookha mar raha hai): ${zeroPoll.slice(0, 3).join(' | ')}`,
    );

    // Agar timeout hue bhi, to unka poll count >= 1 hona chahiye.
    for (const line of timeoutLogs) {
      const m = line.match(/\((\d+) polls\)/);
      if (m) assert.ok(Number(m[1]) >= 1, `timeout bina poll: ${line}`);
    }

    // Parallel drain: itne tickets par sirf 1-2 poll total nahi hone chahiye.
    assert.ok(pollCalls >= 40, `poll calls bahut kam (${pollCalls}) — drain serial lag raha hai`);
    assert.ok(timedOut <= 60, `timeouts ${timedOut}`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── REGRESSION: ek panel ke 20 numbers = 20 identical Firebase fetch ──────
// Prod me ek hi deviceId ke saare OTP `messages/<deviceId>` par aate hain.
// Har ticket apna fetch karta tha -> 20 duplicate requests, har ek 1-2s.
// Isse per-ticket budget khatam aur OTP milne se pehle timeout.
test('factory: ek round me shared fetch — 20 tickets 1-2 requests me niptate hain', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-9' });
    // Sab numbers ek hi panel par — prod ka exact scenario
    const phones = Array.from({ length: 20 }, (_, i) => `97500000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones, otpDelayMs: 50, deviceOf: () => 'panelSame' });

    // Har waitForOtpCode call ka fetchImpl capture karo
    const captured = [];
    const origWait = world.waitForOtpCode;
    world.waitForOtpCode = async (src, phone, opts = {}) => {
      captured.push({ phone, fetchImpl: opts.fetchImpl });
      return origWait(src, phone, opts);
    };

    const f = makeFactory(db, world, {
      factoryProbeWorkers: 2,
      factorySendWorkers: 4,
      factoryReceiveWorkers: 2,
      factoryPollParallel: 20,
      factoryMaxPending: 40,
      factoryStockTarget: 30,
    });

    try {
      await f.start();
      await waitFor(() => f.getSnapshot().stats.exported >= 8, { label: '8 sessions', timeoutMs: 30_000 });
    } finally {
      await f.stop({ gracefulMs: 1_500 });
    }

    assert.ok(captured.length > 0, 'poll hua hi nahi');

    // Sabse zaroori: sab tickets ko WAHI ek function mila hona chahiye
    // (per-round shared fetch), na ki har ticket ko alag identity.
    const distinctFetchers = new Set(captured.map((c) => c.fetchImpl));
    assert.ok(
      distinctFetchers.size < captured.length,
      `har ticket ka alag fetchImpl hai (${distinctFetchers.size}/${captured.length}) — cache nahi lag raha`,
    );
    assert.equal(distinctFetchers.size, 1, 'ek round me ek hi shared fetch hona chahiye');

    const snap = f.getSnapshot();
    assert.ok(snap.stats.exported >= 8, `sessions ${snap.stats.exported}`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: pool khatam ho to exhausted flag + diagnosis aata hai', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-10' });
    const phones = ['9760000001', '9760000002'];
    const world = makeWorld({ phones, otpDelayMs: 60_000 });
    const f = makeFactory(db, world, { factoryStockTarget: 5, factoryMaxPending: 10 });

    try {
      await f.start();
      // Pipeline khali hone do (OTP kabhi nahi aayega, timeout ke baad stock
      // dobara wahi do numbers try karega jo cooldown par chale jayenge).
      await waitFor(() => f.getSnapshot().exhausted === true, { label: 'exhausted', timeoutMs: 40_000 });
    } finally {
      await f.stop({ gracefulMs: 1_000 });
    }

    const snap = f.getSnapshot();
    assert.equal(snap.exhausted, true, 'exhausted flag set hona chahiye');
    assert.ok(snap.exhaustion, 'diagnosis object hona chahiye');
    assert.ok(snap.exhaustion.reason, 'reason hona chahiye');
    assert.equal(typeof snap.exhaustion.blocked, 'number');
    assert.ok(snap.exhaustion.nextFreeIn, 'nextFreeIn hona chahiye');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── CRITICAL: DEAD Firebase source par numbers burn nahi hone chahiye ─────
// Prod me `Firebase 423 … has been deactivated` aa raha tha. Factory ne 155
// numbers send kar diye, 99 timeout ho gaye, aur 0 session bana — kyunki wo
// mara hua database se OTP dhoondh rahi thi. Aisa panel pipeline se HATNA
// chahiye, warna har number sirf jal jata hai.
test('factory: deactivated Firebase source detect ho ke hatt jaye, numbers burn na ho', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-11' });
    const phones = Array.from({ length: 10 }, (_, i) => `97700000${String(i).padStart(2, '0')}`);
    const world = makeWorld({ phones, otpDelayMs: 60_000 });

    // Panel 423 de raha hai — deactivated database (prod ka exact response)
    const deadError = 'Firebase 423 (GET clients) {"error":"The Firebase database \'ram-admin-setupp-default-rtdb\' has been deactivated."}';
    let poolAttempts = 0;
    let otpPolls = 0;

    const f = new RegistrationFactory({
      db,
      toingClient: world.toingClient,
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({
        factoryProbeWorkers: 2, factorySendWorkers: 2, factoryReceiveWorkers: 1,
        factoryVerifyWorkers: 1, factoryExportWorkers: 1,
        factoryOtpBudgetMs: 3_000, factoryTickMinMs: 30, factoryTickMaxMs: 60,
        factoryStockTarget: 20, factoryMaxPending: 20, factoryAcceptAnyMs: 200_000,
      }),
      // Pool scan dead panel par fail
      listPoolNumbers: async () => { poolAttempts += 1; throw new Error(deadError); },
      snapshotSeenOtpState: async () => ({ ids: new Set(), codes: new Set() }),
      // OTP poll bhi dead panel par fail
      waitForOtpCode: async () => { otpPolls += 1; throw new Error(deadError); },
      shouldAbort: () => false,
    });
    f.db.listFirebaseRunSources = () => [world.source];

    try {
      await f.start();
      await new Promise((r) => setTimeout(r, 6_000));
    } finally {
      await f.stop({ gracefulMs: 1_000 });
    }

    const snap = f.getSnapshot();

    // 1. Dead source panel list me flagged ho
    assert.ok(snap.deadSources >= 1, `dead source detect nahi hua (deadSources=${snap.deadSources})`);

    // 2. Source quarantine ho jaye — repeated scan band
    const src = db.getFirebaseSource?.(world.source.id) || null;
    if (src) {
      assert.ok(
        Number(src.quarantinedUntil || 0) > Date.now() || Number(src.failStreak || 0) >= 2,
        'source health record nahi hua — har baar dobara try karega',
      );
    }

    // 3. Sabse zaroori: numbers pipeline me NAHI jaane chahiye
    assert.equal(snap.stats.sent, 0, `dead panel par ${snap.stats.sent} numbers burn hue`);
    assert.equal(snap.stats.otpTimeouts, 0, `dead panel par ${snap.stats.otpTimeouts} timeouts`);

    // 4. Pool exhaustion ka reason dead source bataye
    assert.equal(snap.exhausted, true, 'exhausted flag nahi aaya');
    assert.match(
      String(snap.exhaustion?.reason || ''),
      /deactiv|dead|423/i,
      `reason dead panel nahi batata: "${snap.exhaustion?.reason}"`,
    );

    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('factory: NumberStock dead panel ke numbers nikaal deta hai', () => {
  const stock = new NumberStock();
  stock.add({ phone: '9780000001', deviceId: 'deadPanel', source: { id: 'dead' } });
  stock.add({ phone: '9780000002', deviceId: 'deadPanel', source: { id: 'dead' } });
  stock.add({ phone: '9780000003', deviceId: 'livePanel', source: { id: 'live' } });
  stock.add({ phone: '9780000004', deviceId: 'livePanel', source: { id: 'live' } });
  assert.equal(stock.size, 4);

  const removed = stock.dropDead((e) => e?.source?.id === 'dead');
  assert.equal(removed, 2, '2 dead numbers hatne chahiye');
  assert.equal(stock.size, 2, 'sirf live numbers bache');

  // Baaki numbers ab bhi take() se nikalte hain
  const a = stock.take();
  const b = stock.take();
  assert.deepEqual([a.phone, b.phone].sort(), ['9780000003', '9780000004']);

  // Wahi number dobara add ho sakta hai (seen se saaf ho gaya)
  assert.equal(stock.add({ phone: '9780000001', deviceId: 'livePanel' }), true);
});

test('factory: isDeadSourceError permanent errors ko pakadta hai, transient ko nahi', async () => {
  const { isDeadSourceError } = await import('../src/firebase-factory.js');
  // Prod ka exact response
  assert.equal(isDeadSourceError(
    `Firebase 423 (GET clients) {"error":"The Firebase database 'ram-admin-setupp-default-rtdb' has been deactivated."}`,
  ), true, '423 deactivated detect hona chahiye');
  assert.equal(isDeadSourceError('Firebase 401 (GET clients) unauthorized'), true);
  assert.equal(isDeadSourceError('Firebase 403 permission_denied'), true);
  // Ye permanent nahi hain — retry karna chahiye
  assert.equal(isDeadSourceError('Firebase 500 (GET clients) internal'), false);
  assert.equal(isDeadSourceError('fetch failed ETIMEDOUT'), false);
  assert.equal(isDeadSourceError('Firebase 429 rate limited'), false);
  assert.equal(isDeadSourceError(''), false);
});

// ── CRITICAL: 983 sources serial scan = hours. Must be parallel. ─────────
// Prod me 983 source the aur `_refillStock` ek-ek ko 20s timeout se try karta
// tha. Ek scan me ~5 ghante lag sakte the, isliye stock hamesha khali.
test('factory: 200 sources parallel scan hote hain, serial nahi', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-12' });

    // 200 "panels" — har ek 100ms leta hai
    let peakConcurrency = 0;
    let active = 0;
    const sources = Array.from({ length: 200 }, (_, i) => ({
      id: `src-${i}`, name: `panel-${i}`, url: `https://p${i}.firebaseio.com`,
    }));

    const f = new RegistrationFactory({
      db,
      toingClient: { async checkMobile() { return { ok: true, registered: false }; } },
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({ factoryStockTarget: 40, factoryMaxPending: 50 }),
      listPoolNumbers: async (source) => {
        active += 1;
        peakConcurrency = Math.max(peakConcurrency, active);
        await new Promise((r) => setTimeout(r, 100));
        active -= 1;
        // Har panel 2 numbers deta hai
        const n = String(source.id).replace('src-', '');
        return [
          { phone: `9800${String(n).padStart(2, '0')}0001`, deviceId: `dev-${n}` },
          { phone: `9800${String(n).padStart(2, '0')}0002`, deviceId: `dev-${n}` },
        ];
      },
      snapshotSeenOtpState: async () => ({ ids: new Set(), codes: new Set() }),
      waitForOtpCode: async () => ({ ok: false, timeout: true }),
      shouldAbort: () => false,
    });
    f.db.listFirebaseRunSources = () => sources;

    const t0 = Date.now();
    const added = await f._refillStock({ want: 40 });
    const elapsed = Date.now() - t0;

    assert.ok(added > 0, 'kai numbers add hone chahiye');
    assert.ok(
      peakConcurrency >= 10,
      `parallel scan nahi hua — peak concurrency sirf ${peakConcurrency} (serial ho raha hai)`,
    );
    // 200 sources x 100ms serial = 20s. Parallel me kaafi kam.
    assert.ok(elapsed < 5_000, `scan bahut slow (${elapsed}ms) — 983 sources par ye ghante lega`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── Dead panel ka same message baar baar nahi aana chahiye ──────────────
test('factory: dead panel ka warning ek hi baar aata hai (spam nahi)', async () => {
  const dir = tmp();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'fac-13' });
    const warnings = [];
    const source = { id: 'dead-1', name: 'admin-no-056', url: 'https://dead.firebaseio.com' };

    const f = new RegistrationFactory({
      db,
      toingClient: { async checkMobile() { return { ok: true, registered: false }; } },
      logger: {
        info() {},
        warn(msg) { warnings.push(String(msg)); },
        error(msg) { warnings.push(String(msg)); },
      },
      getRuntimeConfig: () => ({ factoryStockTarget: 20 }),
      listPoolNumbers: async () => { throw new Error('Firebase 401 (GET numbers) {"error":"Permission denied"}'); },
      snapshotSeenOtpState: async () => ({ ids: new Set(), codes: new Set() }),
      waitForOtpCode: async () => ({ ok: false, timeout: true }),
      shouldAbort: () => false,
    });
    f.db.listFirebaseRunSources = () => [source];

    // 6 baar scan karo
    for (let i = 0; i < 6; i++) await f._refillStock({ want: 20 });

    const deathMsgs = warnings.filter((w) => /DEAD PANEL/.test(w));
    assert.equal(deathMsgs.length, 1, `dead panel ka message ${deathMsgs.length} baar aaya — ek hi baar aana chahiye`);
    assert.equal(f.getSnapshot().deadSources, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
