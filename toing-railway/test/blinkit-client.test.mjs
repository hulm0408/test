import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BlinkitClient,
  detectAlreadyRegistered,
  isKnownProvider,
} from '../src/blinkit-client.js';
import { OtpEngine } from '../src/otp-engine.js';
import { ToingDb } from '../src/db.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Fake Blinkit server ────────────────────────────────────────────────────
// Har test apne responses de sakta hai. Contract storelex.store/webapp se:
//   GET  /api/auth/validate_key/{key} -> { valid: true }
//   POST /api/login/send-otp          -> { success, sid, tid } | "Account Found"
//   POST /api/login/verify-otp        -> { success }
//   GET  /api/login/export?mobile=    -> { export: {...} }

function fakeServer({ registered = false, otp = '123456', validKey = true } = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    const u = new URL(url);
    // Real base URL me /webapp prefix hai — usko strip karke route match karo
    const p = u.pathname.replace(/^\/webapp/, '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path: p, method: opts.method || 'GET', body, key: opts.headers?.['x-user-key'] });

    const json = (status, obj) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(obj),
    });

    if (p.startsWith('/api/auth/validate_key/')) {
      return validKey ? json(200, { valid: true, user_id: 7 }) : json(200, { valid: false });
    }
    if (p === '/api/login/send-otp') {
      if (registered) {
        // Real Blinkit ka text signal
        return json(200, { success: false, message: `Found ${body.mobile} registered. Click on Continue to send OTP` });
      }
      return json(200, { success: true, sid: 'sid-1', tid: 'tid-1' });
    }
    if (p === '/api/login/verify-otp') {
      return body.otp === otp
        ? json(200, { success: true, link: 'https://blinkit.example/s/abc' })
        : json(200, { success: false, detail: 'Invalid OTP' });
    }
    if (p === '/api/login/export') {
      return json(200, {
        export: {
          mobile: u.searchParams.get('mobile'),
          token: 'tk-blinkit',
          user_id: 'cust-9',
          name: 'Blinkit User',
        },
      });
    }
    return json(404, { detail: 'not found' });
  };
  return { impl, calls };
}

function makeClient(srv) {
  return new BlinkitClient({
    baseUrl: 'https://storelex.store/webapp',
    accessKey: 'BLKP-TEST-KEY',
    fetchImpl: srv.impl,
    logger: null,
  });
}

// ── detection unit tests ───────────────────────────────────────────────────

test('already-registered: Blinkit ka text signal pakda jata hai', () => {
  assert.equal(detectAlreadyRegistered({
    message: 'Found 6296591407 registered. Click on Continue to send OTP',
  }), true);
  assert.equal(detectAlreadyRegistered({ detail: 'Account Found' }), true);
  assert.equal(detectAlreadyRegistered({ already_registered: true }), true);
  assert.equal(detectAlreadyRegistered({ success: true, sid: 'x', tid: 'y' }), false);
  assert.equal(detectAlreadyRegistered(null), false);
  assert.equal(detectAlreadyRegistered({}), false);
});

test('provider registry me sirf known providers', () => {
  assert.equal(isKnownProvider('toing'), true);
  assert.equal(isKnownProvider('blinkit'), true);
  assert.equal(isKnownProvider('Blinkit'), true);
  assert.equal(isKnownProvider('nope'), false);
});

// ── client level ──────────────────────────────────────────────────────────

test('Blinkit: key valid honi chahiye', async () => {
  const srv = fakeServer({ validKey: false });
  const client = makeClient(srv);
  const res = await client.validateKey();
  assert.equal(res.valid, false);
  assert.equal(res.ok, false);
});

test('Blinkit: sendOtp key header bhejta hai aur sid/tid deta hai', async () => {
  const srv = fakeServer();
  const client = makeClient(srv);
  const res = await client.sendOtp('9876543210');
  assert.equal(res.ok, true);
  assert.equal(res.sid, 'sid-1');
  assert.equal(res.tid, 'tid-1');
  const sendCall = srv.calls.find((c) => c.path === '/api/login/send-otp');
  assert.equal(sendCall.key, 'BLKP-TEST-KEY', 'x-user-key header chahiye');
  assert.equal(sendCall.body.mobile, '9876543210');
});

test('Blinkit: already registered par skip:true milta hai', async () => {
  const srv = fakeServer({ registered: true });
  const client = makeClient(srv);
  const res = await client.sendOtp('9876543210');
  assert.equal(res.ok, false);
  assert.equal(res.skip, true, 'engine isi par number chhodta hai');
  assert.equal(res.alreadyRegistered, true);
  assert.match(res.reason, /already registered/i);
});

test('Blinkit: verify + export session JSON dete hain', async () => {
  const srv = fakeServer();
  const client = makeClient(srv);

  const ver = await client.verifyOtp({ mobile: '9876543210', otp: '123456', sid: 'sid-1' });
  assert.equal(ver.ok, true);
  assert.match(ver.link, /blinkit\.example/);

  const exp = await client.exportAccount('9876543210', { otpState: { sid: 'sid-1' } });
  assert.equal(exp.ok, true);
  assert.equal(exp.exportObj.provider, 'blinkit');
  assert.equal(exp.exportObj.mobile, '9876543210');
  assert.equal(exp.exportObj.token, 'tk-blinkit');
  assert.equal(exp.exportObj.customerId, 'cust-9');
});

test('Blinkit: galat OTP par verify fail + otpRejected', async () => {
  const srv = fakeServer({ otp: '999999' });
  const client = makeClient(srv);
  const ver = await client.verifyOtp({ mobile: '9876543210', otp: '123456' });
  assert.equal(ver.ok, false);
  assert.equal(ver.otpRejected, true);
});

test('Blinkit: checkMobile registered nahi batata (send-otp decide karta hai)', async () => {
  const srv = fakeServer();
  const client = makeClient(srv);
  const res = await client.checkMobile('9876543210');
  assert.equal(res.ok, true);
  assert.equal(res.registered, null, 'Blinkit me alag check_mobile nahi hai');
});

test('Blinkit: key kabhi log/error me leak nahi hoti', async () => {
  const srv = fakeServer({ validKey: false });
  const client = makeClient(srv);
  const res = await client.validateKey();
  assert.doesNotMatch(String(res.reason || ''), /BLKP-TEST-KEY/);
});

// ── engine level: skip rule ───────────────────────────────────────────────

test('Engine + Blinkit: already registered number SKIP hota hai, OTP bheje bina', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkit-skip-'));
  const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'kb' });
  try {
    const srv = fakeServer({ registered: true });
    const client = makeClient(srv);

    let sendCalls = 0;
    const wrapped = {
      checkMobile: (...a) => client.checkMobile(...a),
      sendOtp: (...a) => { sendCalls += 1; return client.sendOtp(...a); },
      verifyOtp: (...a) => client.verifyOtp(...a),
      exportAccount: (...a) => client.exportAccount(...a),
    };

    const engine = new OtpEngine({
      db, toingClient: wrapped,
      logger: { info() {}, warn() {} },
      getRuntimeConfig: () => ({
        engineSendWorkers: 1, engineVerifyWorkers: 1, engineStockTarget: 5,
        engineScanParallel: 1, engineOtpWaitMs: 2_000, engineScanMs: 60_000, deliveryChatId: '1',
      }),
      listPoolNumbers: async () => [{ phone: '9876543210', deviceId: 'd' }],
      fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }),
      shouldAbort: () => !engine.running,
    });
    engine.db.listFirebaseRunSources = () => [{ id: 's1', name: 'p', url: 'https://p.firebaseio.com' }];

    try {
      await engine.start();
      const deadline = Date.now() + 6_000;
      while (engine.stats.skipped === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await engine.stop({ gracefulMs: 500 });

      assert.equal(engine.stats.skipped >= 1, true, 'number skip hona chahiye');
      assert.equal(sendCalls, 1, 'send-otp exactly ek baar (retry nahi)');
      assert.equal(engine.stats.exported, 0, 'skip par JSON nahi banta');
      assert.equal(engine.stats.login, 0, 'skip kabhi login mode nahi hota');
    } finally {
      await engine.stop({ gracefulMs: 300 }).catch(() => {});
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
