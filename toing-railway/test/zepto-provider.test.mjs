import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ZeptoClient, detectZeptoAlreadyRegistered } from '../src/zepto-client.js';
import {
  isZeptoSender,
  isKnownOtpSender,
  isValidOtpCode,
  otpLengthRange,
  extractCodeNearSender,
  parseOtpBotText,
} from '../src/otp-parser.js';
import { normalizeService, SERVICES } from '../src/db.js';

// ── 🛒 ZEPTO PRO — teesra provider ─────────────────────────────────────────
// Owner: "ab zepto wala bhi add karde storex wale se blinkit toing swiggy
// ki tarah" — matlab Zepto bhi Toing/Blinkit jaisa hi FULL PARITY provider.
//
// Contract storelex.store/zzbot se liya gaya hai (invent nahi kiya):
//   POST /api/login/otp                  { mobile }
//   POST /api/login/verify               { mobile, otp }
//   POST /api/accounts/{mobile}/export    (body nahi)
// Auth: header `x-user-key`. Zepto me sid/tid/device_id NAHI hote.

const ZPT = 'ZPT-BW9Z-PLMB-1H1W-9HSD';

// Fake server — base URL me `/zzbot` prefix hota hai, usse strip karna padta hai.
function fakeServer(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/zzbot/, '');
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ path, method: opts.method, headers: opts.headers, body });
    const out = handler({ path, method: opts.method, headers: opts.headers, body }) || {};
    return {
      ok: out.status ? out.status < 400 : true,
      status: out.status || 200,
      text: async () => JSON.stringify(out.json ?? {}),
    };
  };
  return { fetchImpl, calls };
}

test('Zepto: default base URL storelex.store/zzbot hai', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({ json: { sid: 's1' } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  await client.sendOtp('9812345670');
  assert.equal(calls[0].path, '/api/login/otp');
  assert.equal(calls[0].method, 'POST');
});

test('Zepto: key header me jaati hai (x-user-key), body me nahi', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({ json: { sid: 's1' } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  await client.sendOtp('9812345671');
  assert.equal(calls[0].headers['x-user-key'], ZPT);
  assert.deepEqual(calls[0].body, { mobile: '9812345671' });
});

test('Zepto: sendOtp body sirf { mobile } — koi sid/tid invent nahi', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({ json: { sid: 's1' } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  const res = await client.sendOtp('9812345672');
  assert.equal(res.ok, true);
  assert.deepEqual(Object.keys(calls[0].body), ['mobile']);
});

test('Zepto: verify body { mobile, otp } — spec se bahar kuch nahi', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({ json: { success: true, token: 'tok' } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  const res = await client.verifyOtp({ mobile: '9812345673', otp: '5363' });
  assert.equal(res.ok, true);
  assert.equal(calls[0].path, '/api/login/verify');
  assert.deepEqual(calls[0].body, { mobile: '9812345673', otp: '5363' });
});

test('Zepto: 4-digit OTP verify me chalta hai (Blinkit jaisa)', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({ json: { success: true } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  await client.verifyOtp({ mobile: '9812345674', otp: '5363' });
  assert.equal(calls[0].body.otp, '5363');
});

test('Zepto: export POST /api/accounts/{mobile}/export hai — GET nahi', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({
    json: { export: { mobile: '9812345675', access_token: 'v2::abc', name: 'Test' } },
  }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  const res = await client.exportAccount('9812345675');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/accounts/9812345675/export');
  assert.equal(res.ok, true);
  assert.equal(res.exportObj.provider, 'zepto');
  assert.equal(res.exportObj.mobile, '9812345675');
  assert.equal(res.exportObj.token, 'v2::abc');
});

test('Zepto: export response data.export ?? data — object shape', async () => {
  const { fetchImpl } = fakeServer(() => ({ json: { mobile: '9812345676', token: 'tk' } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  const res = await client.exportAccount('9812345676');
  assert.equal(res.ok, true);
  assert.equal(res.exportObj.token, 'tk');
});

test('Zepto: export array aaye to apna mobile pick hota hai', async () => {
  const { fetchImpl } = fakeServer(() => ({
    json: [{ mobile: '9999999999', token: 'wrong' }, { mobile: '9812345677', token: 'right' }],
  }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  const res = await client.exportAccount('9812345677');
  assert.equal(res.exportObj.token, 'right');
});

test('Zepto: key missing par sendOtp saaf reason deta hai', async () => {
  const client = new ZeptoClient({ accessKey: '', fetchImpl: async () => { throw new Error('no call'); } });
  const res = await client.sendOtp('9812345678');
  assert.equal(res.ok, false);
  assert.equal(res.keyInvalid, true);
  assert.match(res.reason, /key set nahi/i);
});

test('Zepto: validateKey key na ho to invalid batata hai', async () => {
  const empty = new ZeptoClient({ accessKey: '' });
  const bad = await empty.validateKey();
  assert.equal(bad.valid, false);

  const good = new ZeptoClient({ accessKey: ZPT });
  const ok = await good.validateKey();
  assert.equal(ok.valid, true);
});

test('Zepto: live key — getAccessKey callback se har request par key', async () => {
  const { fetchImpl, calls } = fakeServer(() => ({ json: { sid: 's' } }));
  let key = 'first-key';
  const client = new ZeptoClient({ accessKey: key, getAccessKey: () => key, fetchImpl });
  await client.sendOtp('9812345679');
  assert.equal(calls.at(-1).headers['x-user-key'], 'first-key');

  key = 'second-key';
  client.refreshKey();
  await client.sendOtp('9812345680');
  assert.equal(calls.at(-1).headers['x-user-key'], 'second-key');
});

test('Zepto: already-registered detection — sid aana kabhi skip nahi', () => {
  assert.equal(detectZeptoAlreadyRegistered({ sid: 'x', message: 'Account found' }), false);
  assert.equal(detectZeptoAlreadyRegistered({ message: 'Account found' }), true);
  assert.equal(detectZeptoAlreadyRegistered({ registered: true }), true);
  assert.equal(detectZeptoAlreadyRegistered({ message: 'OTP sent' }), false);
  assert.equal(detectZeptoAlreadyRegistered(null), false);
});

test('Zepto: already registered par sendOtp skip karta hai', async () => {
  const { fetchImpl } = fakeServer(() => ({ json: { message: 'Account found, login instead' } }));
  const client = new ZeptoClient({ accessKey: ZPT, fetchImpl });
  const res = await client.sendOtp('9812345681');
  assert.equal(res.ok, false);
  assert.equal(res.skip, true);
  assert.equal(res.alreadyRegistered, true);
});

// ── OTP length policy ────────────────────────────────────────────────────
test('Zepto: OTP length 4-6 hai', () => {
  assert.deepEqual(otpLengthRange('zepto'), { min: 4, max: 6 });
  assert.equal(isValidOtpCode('5363', 'zepto'), true);
  assert.equal(isValidOtpCode('483920', 'zepto'), true);
  assert.equal(isValidOtpCode('536', 'zepto'), false);
  assert.equal(isValidOtpCode('2024', 'zepto'), false);
});

test('Zepto: sender detect hota hai (zepto / zpto typos)', () => {
  assert.equal(isZeptoSender('CP-zepto-S'), true);
  assert.equal(isZeptoSender('VM-zepto'), true);
  assert.equal(isZeptoSender('AX-zept-S'), true);
  assert.equal(isZeptoSender('CP-blnkit-S'), false);
  assert.equal(isKnownOtpSender('CP-zepto-S'), true);
});

test('Zepto: 4-digit OTP SMS se nikalta hai', () => {
  assert.equal(extractCodeNearSender('[CP-zepto-S] OTP: 5363', 'CP-zepto-S'), '5363');
  const parsed = parseOtpBotText('[CP-zepto-S] ▪ ᴏᴛᴘ: 9137\nᴛɪᴍᴇ: 01-12-2026');
  assert.equal(parsed?.code, '9137');
});

// ── Service separation ───────────────────────────────────────────────────
test('Zepto: service normalize alag hai — toing/blinkit se mix nahi', () => {
  assert.ok(SERVICES.includes('zepto'));
  assert.equal(normalizeService('zepto'), 'zepto');
  assert.equal(normalizeService('zzbot'), 'zepto');
  assert.equal(normalizeService('blinkit'), 'blinkit');
  assert.equal(normalizeService('toing'), 'toing');
});

// ── UI wiring ────────────────────────────────────────────────────────────
test('UI: Zepto teesra provider hai — toggle, panel, key button', () => {
  const src = readFileSync(new URL('../src/bot-ui.js', import.meta.url), 'utf8');
  assert.match(src, /provider_set_zepto/, 'provider toggle button');
  assert.match(src, /key_pick_zepto/, 'key panel button');
  assert.match(src, /key_clear_zepto/, 'key clear button');
  assert.match(src, /Use Zepto Pro/, 'provider panel option');
  assert.match(src, /Zepto Pro/, 'provider label');
});

test('index.js: zepto client registry me register hai', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ ZeptoClient \} from '\.\/zepto-client\.js'/);
  assert.match(src, /zepto: zeptoClient/);
  assert.match(src, /zeptoAccessKey/);
});
