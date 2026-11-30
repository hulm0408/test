import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseOtpBotText,
  parseTelegramOtpMessage,
  extractLooseOtpCode,
  isBlinkitSender,
  isToingSender,
  isKnownOtpSender,
  extractCodeNearSender,
} from '../src/otp-parser.js';

// ── Blinkit OTP format (owner ke asli panel messages) ─────────────────────
// Bot "Blinkit OTP process nahi kar raha" tha. Do asli wajah:
//   1. Blinkit OTP 4-DIGIT hai ("OTP: 5363"), parser sirf \d{6} maangta tha
//   2. Sender tag `blnkit` hai — `i` missing (typo). Brand match fail -> OTP drop
// Plus panel small-caps unicode bhejta hai: `ᴏᴛᴘ`, `ɴᴜᴍʙᴇʀ`, `ʟᴀꜱᴛ ꜱᴍꜱ`

// Owner ka exact message — jaisa Telegram se aaya
const CARD_A = `━[ 📞 ʏᴏᴜʀ ɴᴜᴍʙᴇʀ ]━  
────────────────────  
  
📞 ɴᴜᴍʙᴇʀ: +91 62021 31667  
🟢 ꜱᴛᴀᴛᴜꜱ: ᴀᴄᴛɪᴠᴇ  
📱 ᴅᴇᴠɪᴄᴇ: RMX3388  
  
▪ ʟᴀꜱᴛ ꜱᴍꜱ  
[CP-blnkit-S] ▪ ᴏᴛᴘ: 5363  
ᴛɪᴍᴇ: 01-12-2026 | 02:21 am`;

const CARD_B = `━[ 📞 ʏᴏᴜʀ ɴᴜᴍʙᴇʀ ]━  
────────────────────  
  
📞 ɴᴜᴍʙᴇʀ: +91 87596 87327  
🟢 ꜱᴛᴀᴛᴜꜱ: ᴀᴄᴛɪᴠᴇ  
📱 ᴅᴇᴠɪᴄᴇ: CPH2387  
  
▪ ʟᴀꜱᴛ ꜱᴍꜱ  
[AX-blnkit-S] ▪ ᴏᴛᴘ: 2924  
ᴛɪᴍᴇ: 01-12-2026 | 02:20 am`;

test('Blinkit 4-digit OTP parse hota hai (owner ka exact card A)', () => {
  const p = parseOtpBotText(CARD_A);
  assert.equal(p.code, '5363', 'OTP 5363 milna chahiye');
  assert.equal(p.phone, '6202131667');
  assert.equal(p.sender, 'CP-blnkit-S');
});

test('Blinkit 4-digit OTP parse hota hai (owner ka exact card B)', () => {
  const p = parseOtpBotText(CARD_B);
  assert.equal(p.code, '2924');
  assert.equal(p.phone, '8759687327');
  assert.equal(p.sender, 'AX-blnkit-S');
});

test('parseTelegramOtpMessage strict path se hi code deta hai', () => {
  const msg = { id: 1, message: CARD_A, date: 1767226800 };
  const parsed = parseTelegramOtpMessage(msg);
  assert.ok(parsed, 'parse fail nahi hona chahiye');
  assert.equal(parsed.code, '5363');
  assert.equal(parsed.phone, '6202131667');
  assert.equal(parsed.via, 'strict');
});

test('Sender typo blnkit bhi Blinkit maana jata hai (edit distance)', () => {
  assert.equal(isBlinkitSender('CP-blnkit-S'), true);
  assert.equal(isBlinkitSender('AX-blnkit-S'), true);
  assert.equal(isBlinkitSender('blinkit'), true);
  assert.equal(isBlinkitSender('BLINKIT'), true);
  assert.equal(isBlinkitSender('blnkit'), true);
  assert.equal(isBlinkitSender('blinkt'), true);
  // Toing / Swiggy alag rehte hain
  assert.equal(isBlinkitSender('SWIGGY'), false);
  assert.equal(isBlinkitSender('TOING'), false);
  assert.equal(isBlinkitSender('toing_check'), false);
});

test('Toing/Swiggy sender detect hote hain aur Blinkit se mix nahi hote', () => {
  assert.equal(isToingSender('SWIGGY'), true);
  assert.equal(isToingSender('swgtns'), true);
  assert.equal(isToingSender('TOING'), true);
  assert.equal(isToingSender('CP-blnkit-S'), false);
  assert.equal(isKnownOtpSender('CP-blnkit-S'), true);
  assert.equal(isKnownOtpSender('GARBAGE'), false);
});

test('Blinkit 6-digit OTP bhi chalta hai (panic na ho)', () => {
  const text = '[BLINKIT] OTP: 483920 — valid for 5 mins';
  assert.equal(extractCodeNearSender(text, 'BLINKIT'), '483920');
  assert.equal(parseOtpBotText(text).code, '483920');
});

test('Toing 6-digit hi rehta hai — 4-digit nahi uthata', () => {
  const text = '[SWIGGY] OTP: 5363';
  assert.equal(extractCodeNearSender(text, 'SWIGGY'), '');
  // Loose path bhi 6-digit hi dega jab sender Blinkit na ho
  assert.notEqual(extractLooseOtpCode('SWIGGY OTP: 5363', { sender: 'SWIGGY' }), '5363');
});

test('Saal (2026) ko OTP nahi samajhta', () => {
  const text = '[CP-blnkit-S] OTP: 2026';
  assert.equal(extractCodeNearSender(text, 'CP-blnkit-S'), '');
  assert.equal(parseOtpBotText(text).code, '');
});

test('Loose path bhi Blinkit 4-digit pakadta hai', () => {
  // Strict parse fail ho jaye (sender tag na ho) par text me blinkit likha ho
  const loose = extractLooseOtpCode('Your Blinkit OTP: 7788', { sender: '' });
  assert.equal(loose, '7788');
});

test('Phone aur code dono alag alag cards se mix nahi hote', () => {
  const a = parseOtpBotText(CARD_A);
  const b = parseOtpBotText(CARD_B);
  assert.notEqual(a.phone, b.phone);
  assert.notEqual(a.code, b.code);
  assert.equal(a.phone, '6202131667');
  assert.equal(b.phone, '8759687327');
  // Cards ka sign deta hai dedupe ke liye, aur wo unique hai
  assert.notEqual(a.signature, b.signature);
});

test('Fancy unicode (small caps) normalize hota hai', () => {
  // ᴏᴛᴘ -> OTP, ɴᴜᴍʙᴇʀ -> NUMBER
  const p = parseOtpBotText(CARD_A);
  assert.match(p.normalizedText, /OTP:\s*5363/);
  assert.match(p.normalizedText, /NUMBER:/);
});
