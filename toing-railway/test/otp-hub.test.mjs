// ===== OTP HUB tests ====================================================
// Number + OTP matching ka core. Stream se aaya message -> phone + code
// nikaalo -> jo number wait kar raha hai usse turant match karo.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OtpHub, extractOtpCode, extractPhone, messageText, messageTs,
  flattenMessages, pathDeviceId,
} from '../src/otp-hub.js';

// ── Extraction ────────────────────────────────────────────────────────────
test('otp: code nikaalta hai alag-alag SMS formats se', () => {
  assert.equal(extractOtpCode('123456 is your OTP for Blinkit'), '123456');
  assert.equal(extractOtpCode('Your OTP is 987654. Do not share.'), '987654');
  assert.equal(extractOtpCode('OTP: 445566'), '445566');
  assert.equal(extractOtpCode('Your verification code is 112233'), '112233');
  assert.equal(extractOtpCode('Use 556677 as your pin'), '556677');
  assert.equal(extractOtpCode('G-778899 is your Google verification code'), '778899');
  assert.equal(extractOtpCode('no digits here'), '');
  assert.equal(extractOtpCode(''), '');
});

test('otp: phone nikaalta hai (10 digit + +91 format)', () => {
  assert.equal(extractPhone('Send to 9876543210 your OTP'), '9876543210');
  assert.equal(extractPhone('+91 9876543210 - OTP 123456'), '9876543210');
  assert.equal(extractPhone('91-8765432109 code'), '8765432109');
  assert.equal(extractPhone('no number'), '');
  // 10 digit se kam / zyada nahi
  assert.equal(extractPhone('12345'), '');
  assert.equal(extractPhone('12345678901234'), '');
});

test('otp: messageText har panel shape handle karta hai', () => {
  assert.equal(messageText({ body: 'A' }), 'A');
  assert.equal(messageText({ message: 'B' }), 'B');
  assert.equal(messageText({ text: 'C' }), 'C');
  assert.equal(messageText({ sms: 'D' }), 'D');
  assert.equal(messageText({ msg: 'E' }), 'E');
  assert.equal(messageText({ content: 'F' }), 'F');
  assert.equal(messageText('raw string'), 'raw string');
  assert.equal(messageText(null), '');
});

test('otp: messageTs various timestamp formats padhta hai', () => {
  const now = 1_700_000_000_000;
  assert.equal(messageTs({ timestamp: now }), now);
  assert.equal(messageTs({ time: 1_700_000_000 }), 1_700_000_000_000, 'seconds → ms');
  assert.equal(messageTs({ ts: '2024-01-01T00:00:00Z' }), Date.parse('2024-01-01T00:00:00Z'));
  assert.equal(messageTs({}, 12345), 12345, 'fallback');
  assert.equal(messageTs(null, 999), 999);
});

test('otp: flattenMessages nested device tree se saare messages nikaalta hai', () => {
  const data = {
    devA: {
      m1: { body: 'OTP 111111 for 9876543210' },
      m2: { body: 'OTP 222222 for 9876543211' },
    },
    devB: {
      m3: { text: 'OTP 333333 for 9876543212' },
    },
  };
  const flat = flattenMessages(data, '/');
  assert.equal(flat.length, 3);
  assert.ok(flat.some((f) => f.text.includes('111111')));
  assert.ok(flat.some((f) => f.path.includes('devB')));
});

test('otp: pathDeviceId device id nikaalta hai', () => {
  assert.equal(pathDeviceId('messages/devA/m1'), 'devA');
  assert.equal(pathDeviceId('/messages/device-xyz/123'), 'device-xyz');
  assert.equal(pathDeviceId('/messages'), '');
});

// ── Matching ──────────────────────────────────────────────────────────────
test('otp hub: stream event se waiting number ko OTP milta hai', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 5_000 });
  const matched = [];
  hub.onOtp = (o) => matched.push(o);

  // Waiter pehle se hai
  const promise = hub.waitForOtp('9876543210', { timeoutMs: 3_000 });

  // Stream event inject karo
  hub._handleEvent({ id: 'src1', name: 'panel-1' }, {
    event: 'patch',
    data: {
      path: '/',
      data: {
        devA: {
          m1: { body: 'OTP 445566 for 9876543210', timestamp: Date.now() },
        },
      },
    },
  });

  const res = await promise;
  assert.equal(res.ok, true);
  assert.equal(res.code, '445566');
  assert.equal(res.phone, '9876543210');
  assert.equal(res.deviceId, 'devA');
  assert.equal(res.sourceName, 'panel-1');
  assert.equal(matched.length, 1, 'onOtp callback chala');
});

test('otp hub: doosre number ka OTP match nahi hota', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 300 });
  const promise = hub.waitForOtp('9876543210', { timeoutMs: 250 });

  hub._handleEvent({ id: 's', name: 'p' }, {
    data: {
      path: '/',
      data: { devA: { m1: { body: 'OTP 111111 for 9999999999' } } },
    },
  });

  const res = await promise;
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
  assert.equal(hub.stats.unmatched, 1);
});

test('otp hub: timeout saaf message deta hai', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 5_000 });
  const res = await hub.waitForOtp('9876543210', { timeoutMs: 120 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
  assert.equal(hub.stats.timeouts, 1);
});

test('otp hub: duplicate message dobara match nahi karta', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 200 });
  const frame = {
    data: { path: '/', data: { devA: { m1: { body: 'OTP 445566 for 9876543210' } } } },
  };

  const first = hub.waitForOtp('9876543210', { timeoutMs: 150 });
  hub._handleEvent({ id: 's', name: 'p' }, frame);
  assert.equal((await first).ok, true);

  // Wahi frame dobara — naya waiter par match nahi hona chahiye
  const second = hub.waitForOtp('9876543210', { timeoutMs: 120 });
  hub._handleEvent({ id: 's', name: 'p' }, frame);
  const res = await second;
  assert.equal(res.ok, false, 'duplicate OTP reject hua');
});

test('otp hub: ek saath kai numbers wait kar rahe hain, sahi match', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 5_000 });
  const p1 = hub.waitForOtp('9111111111', { timeoutMs: 3_000 });
  const p2 = hub.waitForOtp('9222222222', { timeoutMs: 3_000 });
  const p3 = hub.waitForOtp('9333333333', { timeoutMs: 3_000 });

  hub._handleEvent({ id: 's', name: 'p' }, {
    data: {
      path: '/',
      data: {
        dev1: { a: { body: 'OTP 100001 for 9222222222' } },
        dev2: { b: { body: 'OTP 100002 for 9333333333' } },
        dev3: { c: { body: 'OTP 100003 for 9111111111' } },
      },
    },
  });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.code, '100003');
  assert.equal(r2.code, '100001');
  assert.equal(r3.code, '100002');
});

test('otp hub: stats aur snapshot panel ke liye taiyaar', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 200 });
  const p = hub.waitForOtp('9876543210', { timeoutMs: 150 });
  hub._handleEvent({ id: 's', name: 'panel-x' }, {
    data: { path: '/', data: { d: { m: { body: 'OTP 555555 for 9876543210' } } } },
  });
  await p;

  const snap = hub.snapshot();
  assert.equal(snap.events, 1);
  assert.equal(snap.codes, 1);
  assert.equal(snap.matched, 1);
  assert.equal(snap.waiting, 0);
  assert.ok(Array.isArray(snap.recent));
  assert.equal(snap.recent[0].code, '555555');
});

test('otp hub: waiting count sahi track hota hai', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 5_000 });
  assert.equal(hub.waitingCount, 0);
  const p1 = hub.waitForOtp('9111111111', { timeoutMs: 3_000 });
  const p2 = hub.waitForOtp('9222222222', { timeoutMs: 3_000 });
  assert.equal(hub.waitingCount, 2);

  hub._handleEvent({ id: 's', name: 'p' }, {
    data: { path: '/', data: { d: { m: { body: 'OTP 999999 for 9111111111' } } } },
  });
  await p1;
  assert.equal(hub.waitingCount, 1);

  hub._handleEvent({ id: 's', name: 'p' }, {
    data: { path: '/', data: { d: { m2: { body: 'OTP 888888 for 9222222222' } } } },
  });
  await p2;
  assert.equal(hub.waitingCount, 0);
});

test('otp hub: panel dead hone par callback milta hai', async () => {
  const dead = [];
  const hub = new OtpHub({
    waitTimeoutMs: 1_000,
    onPanelDead: (src, err) => dead.push({ src, err }),
    fetchImpl: async () => ({
      ok: false, status: 401, body: null,
      text: async () => JSON.stringify({ error: 'Permission denied' }),
    }),
  });

  hub.startPanels([{ id: 'dead1', name: 'admin-no-056', url: 'https://x.firebaseio.com' }]);
  await waitFor(() => dead.length > 0, { label: 'panel dead', timeoutMs: 3_000 });
  assert.equal(dead[0].src.name, 'admin-no-056');
  assert.match(String(dead[0].err), /401/);
  await hub.stopPanels();
});

test('otp hub: syncPanels naye add karta hai aur hate hue band karta hai', async () => {
  const hub = new OtpHub({ waitTimeoutMs: 500, fetchImpl: async () => ({ ok: true, status: 200, body: null, text: async () => '' }) });
  hub.syncPanels([
    { id: 'a', name: 'A', url: 'https://a.firebaseio.com' },
    { id: 'b', name: 'B', url: 'https://b.firebaseio.com' },
  ]);
  assert.equal(hub.streams.size, 2);

  hub.syncPanels([{ id: 'b', name: 'B', url: 'https://b.firebaseio.com' }]);
  assert.equal(hub.streams.size, 1);
  assert.ok(hub.streams.has('b'));
  await hub.stopPanels();
});

async function waitFor(fn, { label = 'condition', timeoutMs = 5_000, ms = 25 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, ms));
  }
  throw new Error(`timeout waiting for ${label}`);
}
