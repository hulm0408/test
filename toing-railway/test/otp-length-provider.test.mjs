import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isValidOtpCode,
  otpLengthRange,
  parseOtpBotText,
} from '../src/otp-parser.js';
import { detectAlreadyRegistered } from '../src/blinkit-client.js';
import { _extractSixDigitCode } from '../src/firebase-client.js';

// ── Prod incident 2026-11-30 21:0x: "ek bhi account nahi bana" ────────────
// Log: `[Slot #14] ❌ DROP 8001160521 | reason=otp_timeout | 2.7s me koi OTP
//       nahi aaya (0 refreshes)`
//
// 2.7 second = OTP **aa gaya tha** par reject ho gaya. Wajah: slot-worker me
// hardcoded `^\\d{6}$` — Blinkit 4-digit bhejta hai.
//
// Log: har number `already_registered` skip ho raha tha, phir wapas try.
// Wajah: `skipRegistered=false` (Toing ka default) Blinkit par bhi bypass
// laga raha tha.

test('otpLengthRange: Blinkit 4-6, Toing 6', () => {
  assert.deepEqual(otpLengthRange('blinkit'), { min: 4, max: 6 });
  assert.deepEqual(otpLengthRange('BLINKIT'), { min: 4, max: 6 });
  assert.deepEqual(otpLengthRange('toing'), { min: 6, max: 6 });
  assert.deepEqual(otpLengthRange(''), { min: 6, max: 6 });
});

test('isValidOtpCode: Blinkit ka 4-digit OTP valid hai (asli bug)', () => {
  // Ye wahi case hai jo prod me 10m cooldown par ja raha tha
  assert.equal(isValidOtpCode('5363', 'blinkit'), true);
  assert.equal(isValidOtpCode('2924', 'blinkit'), true);
  assert.equal(isValidOtpCode('483920', 'blinkit'), true);
  // Toing sirf 6
  assert.equal(isValidOtpCode('5363', 'toing'), false);
  assert.equal(isValidOtpCode('483920', 'toing'), true);
  // Kachra
  assert.equal(isValidOtpCode('', 'blinkit'), false);
  assert.equal(isValidOtpCode('12', 'blinkit'), false);
  assert.equal(isValidOtpCode('1234567', 'toing'), false);
  assert.equal(isValidOtpCode('2026', 'blinkit'), false, 'saal OTP nahi hai');
  assert.equal(isValidOtpCode('53 63', 'blinkit'), false, 'space wala code invalid');
});

test('Panel card ka 4-digit OTP parse hota hai aur validator pass karta hai', () => {
  const card = `📞 ɴᴜᴍʙᴇʀ: +91 62021 31667
▪ ʟᴀꜱᴛ ꜱᴍꜱ
[CP-blnkit-S] ▪ ᴏᴛᴘ: 5363`;
  const p = parseOtpBotText(card);
  assert.equal(p.code, '5363');
  assert.equal(isValidOtpCode(p.code, 'blinkit'), true,
    'parse + validate dono pass hone chahiye — warna 2.7s timeout');
});

test('detectAlreadyRegistered: sid aane par KABHI already-registered nahi', () => {
  // Prod ka false positive: `exists: true` akela hi trigger tha
  assert.equal(detectAlreadyRegistered({ success: true, sid: 'x', exists: true }), false);
  assert.equal(detectAlreadyRegistered({ success: true, tid: 't', user_exists: true }), false);
  assert.equal(detectAlreadyRegistered({ success: true, device_id: 'd', registered: true }), false);
  // Normal success payloads
  assert.equal(detectAlreadyRegistered({ success: true, sid: 'a', tid: 'b' }), false);
  assert.equal(detectAlreadyRegistered({ success: true, message: 'OTP sent to your registered mobile' }), false);
});

test('detectAlreadyRegistered: genuine signals abhi bhi pakadta hai', () => {
  assert.equal(detectAlreadyRegistered({ already_registered: true }), true);
  assert.equal(detectAlreadyRegistered({ registered: true }), true);
  assert.equal(detectAlreadyRegistered({ message: 'Account found, please login' }), true);
  assert.equal(detectAlreadyRegistered({ message: 'Found 6202131667 registered' }), true);
  assert.equal(detectAlreadyRegistered({ message: 'already registered' }), true);
});

test('firebase-client: Blinkit brand line ka 4-digit code milta hai', () => {
  // Firebase panel SMS body
  assert.equal(_extractSixDigitCode('[CP-blnkit-S] OTP: 5363'), '5363');
  // Toing ka 6-digit behaviour bilkul waisa hi
  assert.equal(_extractSixDigitCode('[SWIGGY] OTP: 483920'), '483920');
  assert.equal(_extractSixDigitCode('[TOING] 123456 is your OTP'), '123456');
  // Blinkit 6-digit bhi chalta hai (aur 6 ko 4 se pehle prefer karta hai)
  assert.equal(_extractSixDigitCode('[BLINKIT] OTP: 483920'), '483920');
  // Saal ko code nahi samajhta
  assert.equal(_extractSixDigitCode('[CP-blnkit-S] OTP: 2026'), '');
});

// ── skipRegistered bypass: Blinkit par band hona chahiye ──────────────────
// `skipRegistered=false` Toing ke liye sahi hai (already-registered number par
// login hota hai, JSON banta hai). Blinkit par already-registered number se
// kuch nahi milta — bypass sirf 30s budget jalata hai aur same numbers loop
// me aate rehte hain (prod log me 6299523776, 8001160521, 9266614990).
function ignoreRegisteredFor({ skipRegistered, provider }) {
  // slot-worker.js _claimLockedPhone ka wahi logic
  const providerBypassAllowed = String(provider || 'toing').toLowerCase() !== 'blinkit';
  return providerBypassAllowed && skipRegistered !== true;
}

test('Blinkit: already_registered cooldown bypass NAHI hota (skipRegistered=false)', () => {
  assert.equal(ignoreRegisteredFor({ skipRegistered: false, provider: 'blinkit' }), false);
  assert.equal(ignoreRegisteredFor({ skipRegistered: undefined, provider: 'blinkit' }), false);
  assert.equal(ignoreRegisteredFor({ skipRegistered: true, provider: 'blinkit' }), false);
});

test('Toing: purana behaviour intact — bypass milta hai', () => {
  assert.equal(ignoreRegisteredFor({ skipRegistered: false, provider: 'toing' }), true);
  assert.equal(ignoreRegisteredFor({ skipRegistered: true, provider: 'toing' }), false);
});

// ── Cooldown fairness: "abhi to start hi kiya tha, phir bhi 10m cool" ─────
// Prod log (run ke pehle 40 second me hi):
//   [Slot #14] ❌ DROP 8001160521 | otp_timeout | 2.7s (0 refreshes, 10m cool)
//   [Slot #14] ❌ DROP 9508107350 | otp_timeout | 4.5s (0 refreshes, 10m cool)
//   [Slot #13] ❌ DROP 7992151507 | otp_timeout | 2.6s (0 refreshes, 10m cool)
//
// 0 refreshes = humne OTP bot se poochha hi nahi. Number ko blame karna galat.
function cooldownDecision({ ok, code, provider, refreshAttempts }) {
  // slot-worker.js ka wahi logic
  const gotCode = Boolean(ok && code);
  const valid = ok && isValidOtpCode(code, provider);
  if (valid) return 'accepted';
  const numberAtFault = !gotCode && refreshAttempts > 0;
  return numberAtFault ? 'cool' : 'fresh';
}

test('OTP mila par invalid -> number cooldown me NAHI (hamari galti)', () => {
  assert.equal(cooldownDecision({ ok: true, code: '5363', provider: 'toing', refreshAttempts: 0 }), 'fresh');
  assert.equal(cooldownDecision({ ok: true, code: '123', provider: 'blinkit', refreshAttempts: 2 }), 'fresh');
});

test('0 refreshes ka timeout -> number FRESH rehta hai (retry hoga)', () => {
  assert.equal(cooldownDecision({ ok: false, code: '', provider: 'blinkit', refreshAttempts: 0 }), 'fresh');
});

test('Sach me 30s refresh karke kuch nahi mila -> tabhi cooldown', () => {
  assert.equal(cooldownDecision({ ok: false, code: '', provider: 'blinkit', refreshAttempts: 13 }), 'cool');
});

test('Valid 4-digit Blinkit OTP accept hota hai (cooldown nahi)', () => {
  assert.equal(cooldownDecision({ ok: true, code: '5363', provider: 'blinkit', refreshAttempts: 3 }), 'accepted');
});
