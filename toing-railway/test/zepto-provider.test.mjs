import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ZeptoClient, detectZeptoAlreadyRegistered } from '../src/zepto-client.js';
import {
  isZeptoSender,
  isKnownOtpSender,
  isValidOtpCode,
  otpLengthRange,
  isForeignProviderSender,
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
  const client = new ZeptoClient({ accessKey: '', builtinKey: '', fetchImpl: async () => { throw new Error('no call'); } });
  const res = await client.sendOtp('9812345678');
  assert.equal(res.ok, false);
  assert.equal(res.keyInvalid, true);
  assert.match(res.reason, /key set nahi/i);
});

test('Zepto: validateKey key na ho to invalid batata hai', async () => {
  const empty = new ZeptoClient({ accessKey: '', builtinKey: '' });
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
test('Zepto: OTP length 6 hai (asli card 055902)', () => {
  assert.deepEqual(otpLengthRange('zepto'), { min: 6, max: 6 });
  assert.equal(isValidOtpCode('055902', 'zepto'), true);
  assert.equal(isValidOtpCode('483920', 'zepto'), true);
  assert.equal(isValidOtpCode('5363', 'zepto'), false); // Blinkit ka 4-digit
  assert.equal(isValidOtpCode('536', 'zepto'), false);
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

// ── 🛒 Asli Zepto panel card (owner ka bheja hua, 03-12-2026) ──────────────
// Sender `JM-ZEPTOO-T` hai (double O), OTP **6-digit with leading zero**:
// "OTP: 055902". Ye do cheezein pehle tooti thi:
//   1. `zep too` — editDistance('zeptoo','zepto') = 1, par token check `zept`
//      par hi ruk jata tha (ab bhi chalta hai, test se lock kar diya)
//   2. leading-zero OTP: code ko kabhi Number() se parse nahi karna, warna
//      "055902" -> 55902 (5 digit) ho jata
const REAL_CARD = `━[ 📞 ʏᴏᴜʀ ɴᴜᴍʙᴇʀ ]━  
────────────────────  
  
📞 ɴᴜᴍʙᴇʀ: +91 79723 04127  
🟢 ꜱᴛᴀᴛᴜꜱ: ᴀᴄᴛɪᴠᴇ  
📱 ᴅᴇᴠɪᴄᴇ: @RORINDIANRAT  
  
▪ ʟᴀꜱᴛ ꜱᴍꜱ  
[JM-ZEPTOO-T] ▪ ᴏᴛᴘ: 055902  
ᴛɪᴍᴇ: 03-12-2026 | 11:45 PM`;

test('Zepto: asli panel card — sender JM-ZEPTOO-T + OTP 055902', () => {
  assert.equal(isZeptoSender('JM-ZEPTOO-T'), true);
  const parsed = parseOtpBotText(REAL_CARD);
  assert.equal(parsed.phone, '7972304127');
  assert.equal(parsed.code, '055902'); // leading zero bacha rahe
  assert.equal(parsed.sender, 'JM-ZEPTOO-T');
  assert.match(parsed.rawTime, /03-12-2026/);
});

test('Zepto: hub asli card se phone + otp dono nikaalta hai', async () => {
  const hub = await import('../src/otp-hub.js');
  assert.equal(hub.extractPhone(REAL_CARD), '7972304127');
  assert.equal(hub.extractOtpCode(REAL_CARD), '055902');
  // Spaced/dashed numbers bhi
  assert.equal(hub.extractPhone('OTP 5363 for +91-62965-91407'), '6296591407');
  assert.equal(hub.extractPhone('OTP 5363 for 62965 91407'), '6296591407');
});

test('Zepto: leading-zero 6-digit OTP valid hai (Number me convert nahi)', () => {
  assert.equal(isValidOtpCode('055902', 'zepto'), true);
  assert.equal(isValidOtpCode('055902', ''), true);
  // string hi rehna chahiye — kabhi number banake 55902 na ho
  const parsed = parseOtpBotText(REAL_CARD);
  assert.equal(typeof parsed.code, 'string');
  assert.equal(parsed.code.length, 6);
});

// ── Built-in default key ─────────────────────────────────────────────────
test('Zepto: built-in key ZPT-BW9Z-PLMB-1H1W-9HSD default hai', async () => {
  const cfg = await import('../src/config.js');
  assert.equal(cfg.ZEPTO_DEFAULT_ACCESS_KEY, 'ZPT-BW9Z-PLMB-1H1W-9HSD');
  assert.equal(cfg.loadConfig({}).zeptoAccessKey, 'ZPT-BW9Z-PLMB-1H1W-9HSD');
  assert.equal(cfg.loadConfig({ ZEPTO_ACCESS_KEY: 'custom-key' }).zeptoAccessKey, 'custom-key');
  // client bhi bina key diye isi default par chale
  assert.equal(new ZeptoClient().accessKey, 'ZPT-BW9Z-PLMB-1H1W-9HSD');
  assert.equal((await new ZeptoClient().validateKey()).valid, true);
});

test('Zepto: env key default ko override karti hai, aur client header me jaati hai', async () => {
  const cfg = await import('../src/config.js');
  const k = cfg.loadConfig({ ZEPTO_ACCESS_KEY: 'ZPT-OVERRIDE-0000' }).zeptoAccessKey;
  assert.equal(k, 'ZPT-OVERRIDE-0000');
  const { fetchImpl, calls } = fakeServer(() => ({ json: { sid: 's' } }));
  const client = new ZeptoClient({ accessKey: k, fetchImpl });
  await client.sendOtp('9812345699');
  assert.equal(calls[0].headers['x-user-key'], 'ZPT-OVERRIDE-0000');
});

test('UI: Zepto built-in key ka state dikhta hai (set nahi, built-in)', () => {
  const src = readFileSync(new URL('../src/bot-ui.js', import.meta.url), 'utf8');
  assert.match(src, /ZEPTO_DEFAULT_ACCESS_KEY/, 'UI default key jaanti hai');
  assert.match(src, /built-in default key use ho rahi hai/, 'built-in state text');
});

// ── 🚨 Prod regression (Railway log, 03-12-2026 18:30 UTC) ────────────────
// Zepto ON tha, par Blinkit panel ka 4-digit card Zepto numbers par chala gaya:
//   [Slot #3] ❌ DROP 9204765468 | verify_failed | OTP 0412 rejected
// Wahi "OTP 0412" do alag numbers (9204765468, 9495000964) par dikha — matlab
// ek hi Blinkit card Zepto flow me accept ho raha tha. Do root cause the:
//   1. Zepto ka OTP length 4-6 tha -> Blinkit ka 4-digit OTP "valid" maan liya
//   2. Sender provider ka filter hi nahi tha -> doosri service ka card chala

test('Zepto: OTP sirf 6-digit (Blinkit ka 4-digit 0412 Zepto par reject)', () => {
  assert.deepEqual(otpLengthRange('zepto'), { min: 6, max: 6 });
  assert.equal(isValidOtpCode('055902', 'zepto'), true);
  // 🚨 prod bug — ye kabhi valid nahi hona chahiye
  assert.equal(isValidOtpCode('0412', 'zepto'), false);
  // Blinkit par wahi code ab bhi valid hai (uska apna provider)
  assert.equal(isValidOtpCode('0412', 'blinkit'), true);
});

test('Zepto: doosri service ka sender card is provider par reject hota hai', () => {
  // Blinkit card Zepto flow me -> foreign
  assert.equal(isForeignProviderSender('CP-blnkit-S', 'zepto'), true);
  assert.equal(isForeignProviderSender('[CP-blnkit-S] ▪ OTP: 0412', 'zepto'), true);
  // Zepto card Blinkit flow me -> foreign
  assert.equal(isForeignProviderSender('JM-ZEPTOO-T', 'blinkit'), true);
  // Apna brand -> allowed
  assert.equal(isForeignProviderSender('JM-ZEPTOO-T', 'zepto'), false);
  assert.equal(isForeignProviderSender('CP-blnkit-S', 'blinkit'), false);
  assert.equal(isForeignProviderSender('AX-toing', 'toing'), false);
  // Unknown sender -> block nahi (kai panel brand nahi likhte)
  assert.equal(isForeignProviderSender('AX-123456-S', 'zepto'), false);
  assert.equal(isForeignProviderSender('', 'zepto'), false);
});

test('Zepto: slot-client provider-aware candidate filter lagata hai', () => {
  const src = readFileSync(new URL('../src/telegram-slot-client.js', import.meta.url), 'utf8');
  assert.match(src, /isForeignProviderSender/, 'sender brand filter');
  assert.match(src, /_readOtpCandidatesUnlocked\(phone, \{ forceFetch = false, provider = '' \} = \{\}\)/);
  const worker = readFileSync(new URL('../src/slot-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /provider: this\._providerTag\(\)/, 'slot-worker provider pass kare');
});

test('Zepto: slot-worker verify fail par claim release karta hai', () => {
  const src = readFileSync(new URL('../src/slot-worker.js', import.meta.url), 'utf8');
  // verify_failed branch me releaseClaim hona chahiye
  const idx = src.indexOf("reason: 'verify_failed'");
  assert.ok(idx > 0);
  const after = src.slice(idx, idx + 1400);
  assert.match(after, /releaseClaim/, 'verify fail par claim chhoote');
  assert.match(src, /isForeignProviderSender/);
});
