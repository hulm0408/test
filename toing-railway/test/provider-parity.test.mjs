import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb } from '../src/db.js';
import { OtpEngine } from '../src/otp-engine.js';
import { BlinkitClient } from '../src/blinkit-client.js';

// ── Provider parity ───────────────────────────────────────────────────────
// Owner ka rule: "jaisa Toing me tha saare feature same, bas toggle".
// Matlab engine ko pata bhi nahi hona chahiye kaun sa provider chal raha hai.
// Ye tests wahi guarantee karte hain — ek hi engine, do providers.

function fakeBlinkit({ registered = false, otp = '123456' } = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/webapp/, '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: p, method: opts.method || 'GET', body });
    const json = (s, o) => ({ ok: s < 300, status: s, text: async () => JSON.stringify(o) });

    if (p.startsWith('/api/auth/validate_key/')) return json(200, { valid: true, user_id: 1 });
    if (p === '/api/login/send-otp') {
      if (registered) return json(200, { success: false, message: `Found ${body.mobile} registered. Click on Continue to send OTP` });
      return json(200, { success: true, sid: 'sid-9', tid: 'tid-9', device_id: 'dev-9' });
    }
    if (p === '/api/login/verify-otp') {
      return body.otp === otp ? json(200, { success: true }) : json(200, { success: false, detail: 'Invalid OTP' });
    }
    if (p === '/api/login/export') return json(200, { export: { mobile: u.searchParams.get('mobile'), token: 'tk' } });
    return json(404, {});
  };
  return { impl, calls };
}

function makeEngine({ db, client, provider, phones }) {
  let engine = null;
  engine = new OtpEngine({
    db, toingClient: client,
    logger: { info() {}, warn() {} },
    getRuntimeConfig: () => ({
      otpProvider: provider,
      engineSendWorkers: 1, engineVerifyWorkers: 1, engineStockTarget: 5,
      engineScanParallel: 1, engineOtpWaitMs: 8_000, engineScanMs: 60_000, deliveryChatId: '1',
    }),
    listPoolNumbers: async () => phones.map((phone) => ({ phone, deviceId: '' })),
    fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }),
    shouldAbort: () => !engine?.running,
  });
  engine.db.listFirebaseRunSources = () => [{ id: 's1', name: 'p', url: 'https://p.firebaseio.com' }];
  // OTP hub ko seedha OTP "push" karo — stream simulate
  return engine;
}

test('Toggle toing: already registered = login mode, JSON banta hai', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-toing-'));
  const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'k' });
  try {
    const toing = {
      async checkMobile() { return { ok: true, registered: true, isNew: false }; },
      async sendOtp() { return { ok: true, sid: 's', tid: 't', deviceId: 'd' }; },
      async verifyOtp() { return { ok: true }; },
      async exportAccount(m) { return { ok: true, exportObj: { mobile: m, token: 'tk-toing' } }; },
    };
    const engine = makeEngine({ db, client: toing, provider: 'toing', phones: ['9800000001'] });
    engine.toingClient.sendOtp = async (phone) => {
      setTimeout(() => engine.hub._handleEvent({ id: 's1', name: 'p' }, {
        data: { path: '/', data: { d: { m1: { body: `OTP 111222 ${phone}` } } } },
      }), 10).unref?.();
      return { ok: true, sid: 's', tid: 't', deviceId: 'd' };
    };

    await engine.start();
    const deadline = Date.now() + 10_000;
    while (engine.stats.exported < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await engine.stop({ gracefulMs: 500 });

    assert.equal(engine.stats.exported, 1, 'Toing: JSON bana');
    assert.equal(engine.stats.login, 1, 'Toing: login mode');
    assert.equal(engine.stats.skipped, 0, 'Toing: skip nahi hua');
  } finally {
    db.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Toggle blinkit: wahi engine, already registered = SKIP, JSON nahi', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-blinkit-'));
  const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'k' });
  try {
    const srv = fakeBlinkit({ registered: true });
    const blinkit = new BlinkitClient({ fetchImpl: srv.impl, accessKey: 'BLKP-X' });
    const engine = makeEngine({ db, client: blinkit, provider: 'blinkit', phones: ['9800000002'] });

    await engine.start();
    const deadline = Date.now() + 8_000;
    while (engine.stats.skipped === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await engine.stop({ gracefulMs: 500 });

    assert.equal(engine.stats.skipped, 1, 'Blinkit: skip hua');
    assert.equal(engine.stats.exported, 0, 'Blinkit: skip par JSON nahi');
    // Sirf ek send-otp — retry nahi
    assert.equal(srv.calls.filter((c) => c.path === '/api/login/send-otp').length, 1);
  } finally {
    db.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Toggle blinkit: naya number = poora flow (send → verify → export)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-blinkit-ok-'));
  const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'k' });
  try {
    const srv = fakeBlinkit({ registered: false, otp: '777888' });
    const blinkit = new BlinkitClient({ fetchImpl: srv.impl, accessKey: 'BLKP-X' });
    const engine = makeEngine({ db, client: blinkit, provider: 'blinkit', phones: ['9800000003'] });

    // Original ko pehle bachao — warna override khud ko call karega.
    const originalSend = blinkit.sendOtp.bind(blinkit);
    blinkit.sendOtp = async (phone, opts) => {
      const res = await originalSend(phone, opts);
      if (res.ok) {
        setTimeout(() => engine.hub._handleEvent({ id: 's1', name: 'p' }, {
          data: { path: '/', data: { dev: { m1: { body: `OTP 777888 ${phone}` } } } },
        }), 10).unref?.();
      }
      return res;
    };

    await engine.start();
    const deadline = Date.now() + 12_000;
    while (engine.stats.exported < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await engine.stop({ gracefulMs: 500 });

    assert.equal(engine.stats.exported, 1, 'Blinkit: JSON bana');

    // verify me sid/tid bheje gaye — Blinkit family ke liye zaroori
    const verifyCall = srv.calls.find((c) => c.path === '/api/login/verify-otp');
    assert.equal(verifyCall.body.sid, 'sid-9', 'sid verify me gaya');
    assert.equal(verifyCall.body.tid, 'tid-9', 'tid verify me gaya');
    assert.equal(verifyCall.body.otp, '777888');
  } finally {
    db.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Filename provider ke hisaab se badalta hai', () => {
  const engine = (provider) => new OtpEngine({
    db: null, toingClient: {}, getRuntimeConfig: () => ({ otpProvider: provider }),
    logger: { info() {}, warn() {} },
  });
  assert.equal(engine('toing')._providerTag(), 'toing');
  assert.equal(engine('blinkit')._providerTag(), 'blinkit');
  assert.equal(engine(undefined)._providerTag(), 'toing');
});
