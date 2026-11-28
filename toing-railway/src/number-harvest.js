// ===== Hathi "Active Numbers" list harvest (pure parsing, zero I/O) =====
//
// Owner's manual flow (jo bot ko khud karna hai):
//   1. OTP bot par /start
//   2. "Active Numbers" button click
//   3. Bot 10 numbers ka ek page dikhata hai
//   4. Arrow (➡️ / Next) se agla page — jab tak poori list khatam
//   5. Jo numbers pehle se cooldown me nahi hain, unhe keep karo
//   6. Baaki sab DB me pool ke roop me save
//
// Ye file sirf TEXT samajhti hai — Telegram I/O caller (slot client) karta hai,
// isliye yahan sab kuch deterministic aur testable hai.

import { normalizeFancyText } from './otp-profiles.js';

// Sirf tab match karo jab digit-run ke aage-peeche aur digit na ho. Warna
// "919999999999" jaise invalid run se "9999999999" nikal aata tha.
// NOTE: real Hathi panel `+91 72758 01064` format deta hai — yaani 5+5 digits
// ke beech space. Pehle wala regex sirf ek optional space leta tha, isliye
// poora page 0 numbers de raha tha. Ab 4-5 digit block + optional separator.
const DIGIT_RUN = /(?<![\d])(?:\+?91[\s-]*)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g;

// Page/button texts jo "agla page" hain. Hathi ke UI me arrow icon (➡️, ▶,
// ⏭) ya "Next"/"More" hota hai. "New Number"/"Find Number" kabhi next-page
// nahi hain — unhe explicitly exclude karte hain.
// Arrow buttons often carry an invisible variation selector (U+FE0F) or a
// zero-width joiner, isliye pehle unhe strip karte hain — warna "➡️" match
// nahi hota aur harvest pehle hi page par ruk jata hai.
const stripInvisible = (text = '') =>
  normalizeFancyText(String(text || ''))
    .replace(/[\uFE0F\uFE0E\u200D\u200B]/g, '')
    .trim();

// Hathi bot ka kuch UI small-caps Unicode me aata hai: "ɴᴇᴡ ɴᴜᴍʙᴇʀ", "sᴍs ʜɪsᴛᴏʀʏ".
// normalizeFancyText pehle usse ASCII bana deta hai, phir sab matchers chalte hain.
// Ye helper har button-matcher me use hota hai.
export const plainButtonText = (text = '') =>
  stripInvisible(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const ARROWS = '➡▶►⏭⏩→➜»>';
const NEXT_PATTERNS = [
  new RegExp(`^[${ARROWS}]+$`, 'u'),
  /\b(next|next page|more|aage|agla|forward)\b/,
  new RegExp(`^[${ARROWS}]+\\s*(?:next|page|more)?$`, 'u'),
];

const IGNORE_PATTERNS = [
  /\b(new|change|another)\s+number\b/,
  /\b(find|search|get|show)\s+numbers?\b/,
  /\b(back|prev|previous|pehla|wapas)\b/,
  /\b(refresh|reload)\b/,
  /\b(balance|stats|profile|settings|help|support)\b/,
  /\b(live\s+stats|find\s+device)\b/,
];

// STRICT: sirf 10-digit Indian mobile ya 91XXXXXXXXXX. Kuch bhi extra digit
// ho to reject — warna invalid pool entries chup-chaap "valid" ban jaate hain.
export function normalizeHarvestNumber(value = '') {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    const rest = digits.slice(2);
    return /^[6-9]\d{9}$/.test(rest) ? rest : '';
  }
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) return digits;
  return '';
}

// Screen text se saare Indian mobile numbers nikaalo (order preserve).
export function extractNumbersFromText(text = '') {
  const normalized = normalizeFancyText(String(text ?? ''));
  const out = [];
  const seen = new Set();
  for (const match of normalized.matchAll(DIGIT_RUN)) {
    const phone = normalizeHarvestNumber(match[0]);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    out.push(phone);
  }
  return out;
}

export function isNextPageButton(text = '') {
  const raw = stripInvisible(text);
  if (!raw) return false;
  const plain = plainButtonText(text);
  for (const re of IGNORE_PATTERNS) {
    if (re.test(plain)) return false;
  }
  return NEXT_PATTERNS.some((re) => re.test(plain) || re.test(raw));
}

// "Search Number" / "Find Numbers" / "Get Numbers" — OTP try flow ka button.
export function isSearchNumberButton(text = '') {
  const plain = plainButtonText(text);
  if (!plain) return false;
  if (/\b(active|live|all)\s*numbers?\b/.test(plain)) return false;
  if (/\b(new|change|another)\s+number\b/.test(plain)) return false;
  return /\b(search|find|get|show|my|your|enter|type)\s+numbers?\b/.test(plain)
    || /\bnumbers?\s*(search|find|lookup)\b/.test(plain);
}

// "BACK" / "🔙 BACK" — galat panel se welcome par lautne ke liye.
export function isBackButton(text = '') {
  const plain = plainButtonText(text);
  return /^\s*(back|wapas|pichhe|previous)\b/.test(plain) || /\bback\b/.test(plain) && plain.length <= 12;
}

export function findBackButtonIndex(buttons = []) {
  const list = Array.isArray(buttons) ? buttons : [];
  for (let i = 0; i < list.length; i++) {
    if (isBackButton(list[i])) return i;
  }
  return -1;
}

export function findNextPageButtonIndex(buttons = []) {
  const list = Array.isArray(buttons) ? buttons : [];
  for (let i = 0; i < list.length; i++) {
    if (isNextPageButton(list[i])) return i;
  }
  return -1;
}

// Ek page parse karo: numbers + page signature (loop detect karne ke liye).
export function parseHarvestPage(text = '', buttons = []) {
  const numbers = extractNumbersFromText(text);
  const nextIndex = findNextPageButtonIndex(buttons);
  // Signature = numbers + button labels. Do identical pages in a row matlab
  // arrow kaam nahi kar raha (bot stuck) — infinite loop se bachne ke liye.
  const signature = `${numbers.join(',')}|${(Array.isArray(buttons) ? buttons : []).join(',')}`;
  return { numbers, nextIndex, hasNext: nextIndex >= 0, signature };
}

// Poore harvest ka result: dedupe, order preserve, aur filter callback.
export function mergeHarvestedNumbers(pages = [], { isBlocked = null, max = Infinity } = {}) {
  const all = [];
  const seen = new Set();
  let filteredOut = 0;
  for (const page of pages) {
    for (const phone of page?.numbers || []) {
      if (seen.has(phone)) continue;
      seen.add(phone);
      if (typeof isBlocked === 'function' && isBlocked(phone)) {
        filteredOut += 1;
        continue;
      }
      if (all.length >= max) break;
      all.push(phone);
    }
  }
  return { numbers: all, scanned: seen.size, filteredOut };
}

// Harvest chal raha hai ya nahi — progress string Telegram panel ke liye.
export function formatHarvestProgress({ page = 0, fetched = 0, kept = 0, filtered = 0, done = false, error = '' } = {}) {
  if (error) return `❌ Harvest ruk gaya: ${error}`;
  if (done) {
    return `✅ Harvest done — ${page} page(s) padhe, ${fetched} unique number mile, `
      + `${kept} pool me save (${filtered} cooldown/blocked skip)`;
  }
  return `⏳ Harvest chalu — page ${page}, ${fetched} unique, ${kept} kept, ${filtered} filtered`;
}
