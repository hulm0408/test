// ===== ⚙️ BOT SETTINGS — batch knobs bot UI se (env nahi chhedni padti) =====
//
// Storage: data/db.json → db.freshSettings = { target, maxMinutes, gapMs, ... }
// Missing knobs env (ya default) se fall back hote hain — backward compatible.
//
// Har set pehle validation + clamp — user galat value na daal paye.

import { getDb, saveDb } from './store.js';
import { getOtpBotProfile } from './otp-bot-profiles.js';

// 🎓 Custom trained bots 'custom_<hex>' id rakhte hain — static enum ke saath
// allowed hain (existence provider ke through getOtpBotProfile check se).
const CUSTOM_ID_RE = /^custom_[a-z0-9]{6,24}$/;
function isKnownOtpBotId(value = '') {
  const key = String(value || '').trim().toLowerCase();
  if (!key) return false;
  if (['hermes', 'hathi', 'chauhan'].includes(key)) return true;
  if (!CUSTOM_ID_RE.test(key)) return false;
  // Provider se resolve ho raha hai ya nahi (delete ho gaya bot → false).
  try { return getOtpBotProfile(key)?.id === key; } catch { return false; }
}

const SPECS = {
  target:            { min: 1,    max: 5000, dflt: 100,    label: '🎯 Target (fresh sessions)' },
  concurrency:       { min: 1,    max: 10,   dflt: 10,     label: '⚡ Parallel lanes (numbers ek saath)' },
  maxMinutes:        { min: 5,    max: 1440, dflt: 120,    label: '⏱ Max time (minutes)' },
  gapMs:             { min: 0,    max: 300000, dflt: 0, label: 'Gap between numbers (ms)' },
  backoffMs:         { min: 30000, max: 7200000, dflt: 900000, label: 'Rate-limit backoff (ms)' },
  otpWaitMs:         { min: 0,    max: 60000, dflt: 10000, label: 'OTP poll shuru karne se pehle wait (ms)' },
  otpTimeoutMs:      { min: 5000, max: 300000, dflt: 90000, label: 'OTP poll budget (ms)' },
  allowOffline:      { bool: true, dflt: false, label: 'Offline devices bhi try karein' },
  // 🔁 NEVER-STOP — owner ka pakka rule: "batch na ruke yaar".
  // ON: time-cap / fail-streak / rate-limit / WAF / 403 storm / pool khali
  //     par batch khatam NAHI hota — cool-off, route recovery, pool rescan
  //     karke khud aage badhta hai. Sirf TARGET ya manual STOP end karte hain.
  // OFF: purana behaviour (safety stop cards wapas).
  autoContinue:      { bool: true, dflt: true, label: '🔁 Never-stop mode (batch khud na ruke)' },
  // 🌍 Account engine — Swiggy account kaise bane:
  //   direct    = is bot ka apna Swiggy API/bridge flow (proxy + WAF solver)
  //   worldbot  = @SwiggyByWorldBot ke buttons click karke (koi proxy nahi)
  //   toing_pro = Toing Pro Web flow (storelex.store/toing_web API: check_mobile -> send_otp -> verify_otp -> export)
  //   zepto_pro = Zepto Pro Web flow (storelex.store/zzbot API: login/otp -> login/verify -> export)
  //   swiggy_pro = Swiggy Pro Web flow (storelex.store/swiggy_web API: check_mobile (registered = skip) -> send_otp -> verify_otp -> export)
  accountEngine:     { dflt: 'direct', label: '🌍 Account engine (Chromium / Swiggy World / Toing Pro Web / Zepto Pro Web / Swiggy Pro Web / Blinkit Pro Web)',
                       enum: ['direct', 'worldbot', 'toing_pro', 'zepto_pro', 'swiggy_pro', 'blinkit_pro'] },
  telegramOtpMode:   { bool: true, dflt: false, label: '📨 Telegram Hermes mode (number + OTP Telegram bot se)' },
  telegramOtpTimeoutMs: { min: 5000, max: 180000, dflt: 20000, label: 'Hermes OTP Refresh budget (ms)' },
  telegramOtpRefreshMs: { min: 1000, max: 15000, dflt: 2500, label: 'Hermes Refresh interval (ms)' },
  // Kaunsa OTP bot — 'itryiget' (@its_otp_bot), 'hermes' (@HermeshuOTPROBOT), 'hathi' (@Hathi_otp_bot),
  // 'chauhan' (@HardXotp_Bot) ya 'custom_<hex>' (owner ka Train Custom Bot).
  otpBotProfile:     { dflt: 'itryiget', label: '📨 OTP bot (itryiget = @its_otp_bot, hermes = @HermeshuOTPROBOT, hathi = @Hathi_otp_bot, chauhan = @HardXotp_Bot)',
                       enum: ['itryiget', 'hermes', 'hathi', 'chauhan'], allowKnownCustom: true },
  toingAccessKey:    { string: true, dflt: 'TNG-6BMI-SHBL-OOLY', label: '🔑 Toing Pro Access Key' },
  toingBaseUrl:      { string: true, dflt: 'https://storelex.store/toing_web', label: '🌐 Toing Pro Base URL' },
  // 🛒 Zepto Pro (storelex.store/zzbot) — owner ka rule: key HAMESHA yehi
  // default rahegi (Toing TNG key ki tarah built-in). Chat se set ki hui key
  // isko override kar sakti hai; 'reset' karne par wapas yehi default aata hai.
  zeptoAccessKey:    { string: true, dflt: 'ZPT-BW9Z-PLMB-1H1W-9HSD', label: '🔑 Zepto Pro Access Key' },
  zeptoBaseUrl:      { string: true, dflt: 'https://storelex.store/zzbot', label: '🛒 Zepto Pro Base URL' },
  // 🍔 Swiggy Pro (storelex.store/swiggy_web) — owner ka rule: SWG key HAMESHA
  // yehi built-in default rahegi (Zepto ZPT key ki tarah). Chat se override /
  // 'reset' karne par wapas yehi aati hai. Env: SWIGGY_WEB_ACCESS_KEY.
  swiggyWebAccessKey: { string: true, dflt: 'SWG-WZEY-9089-69ZS', label: '🔑 Swiggy Pro Access Key' },
  swiggyWebBaseUrl:  { string: true, dflt: 'https://storelex.store/swiggy_web', label: '🍔 Swiggy Pro Base URL' },
  // ⚡ Blinkit Pro (storelex.store/webapp) — owner ka rule: BLKP key HAMESHA
  // yehi built-in default rahegi (Zepto ZPT / Swiggy SWG key ki tarah).
  // Chat se override / 'reset' karne par wapas yehi aati hai. Env: BLINKIT_ACCESS_KEY.
    blinkitAccessKey: { string: true, dflt: 'BLKP-SP08-IYFV-BISB-Y5KL', label: '🔑 Blinkit Pro Access Key' },
  blinkitBaseUrl:   { string: true, dflt: 'https://storelex.store/webapp', label: '⚡ Blinkit Pro Base URL' },
  // 🛡️ NoCaptchaAI — Gold Drop security check (Cloudflare Turnstile) auto-solve.
  // '' (unset) = code ki built-in key; 'off' = auto-solve band; 'nocap_…' = apni key.
  nocapApiKey:       { string: true, dflt: '', label: '🛡️ NoCaptchaAI key (Gold Drop security check auto-solve)' },
};

const ENV_MAP = {
  target: 'PREMIUM_BATCH_TARGET',
  concurrency: 'PREMIUM_BATCH_CONCURRENCY',
  maxMinutes: 'PREMIUM_BATCH_MAX_MINUTES',
  gapMs: 'PREMIUM_BATCH_GAP_MS',
  backoffMs: 'PREMIUM_RATE_LIMIT_BACKOFF_MS',
  otpWaitMs: 'PREMIUM_OTP_WAIT_MS',
  otpTimeoutMs: 'PREMIUM_OTP_TIMEOUT_MS',
  allowOffline: 'PREMIUM_ALLOW_OFFLINE_DEVICES',
  autoContinue: 'PREMIUM_NEVER_STOP',
  accountEngine: 'PREMIUM_ACCOUNT_ENGINE',
  telegramOtpMode: 'PREMIUM_TELEGRAM_OTP_MODE',
  telegramOtpTimeoutMs: 'TELEGRAM_OTP_TIMEOUT_MS',
  telegramOtpRefreshMs: 'TELEGRAM_OTP_REFRESH_MS',
  toingAccessKey: 'TOING_ACCESS_KEY',
  zeptoAccessKey: 'ZEPTO_ACCESS_KEY',
  zeptoBaseUrl: 'ZEPTO_PRO_BASE_URL',
  swiggyWebAccessKey: 'SWIGGY_WEB_ACCESS_KEY',
  swiggyWebBaseUrl: 'SWIGGY_WEB_BASE_URL',
  blinkitAccessKey: 'BLINKIT_ACCESS_KEY',
  blinkitBaseUrl: 'BLINKIT_PRO_BASE_URL',
  nocapApiKey: 'NOCAP_API_KEY',
};

function load() {
  const db = getDb();
  if (!db.freshSettings || typeof db.freshSettings !== 'object') db.freshSettings = {};
  return db.freshSettings;
}

// Final value: user setting > env > spec default
export function getSetting(key) {
  const spec = SPECS[key];
  if (!spec) return undefined;
  const s = load();
  if (spec.bool) {
    if (typeof s[key] === 'boolean') return s[key];
    const envVal = String(process.env[ENV_MAP[key]] || '').trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(envVal)) return true;
    if (['0', 'false', 'no', 'off'].includes(envVal)) return false;
    return spec.dflt;
  }
  if (spec.enum) {
    const local = String(s[key] || '').trim().toLowerCase();
    if (spec.enum.includes(local)) return local;
    if (spec.allowKnownCustom && isKnownOtpBotId(local)) return local;
    const envVal = String(process.env[ENV_MAP[key]] || '').trim().toLowerCase();
    if (spec.enum.includes(envVal)) return envVal;
    if (spec.allowKnownCustom && isKnownOtpBotId(envVal)) return envVal;
    return spec.dflt;
  }
  if (spec.string) {
    if (typeof s[key] === 'string' && s[key].trim()) return s[key].trim();
    const envVal = String(process.env[ENV_MAP[key]] || '').trim();
    return envVal || spec.dflt;
  }
  if (Number.isFinite(s[key])) return s[key];
  const envVal = Number(process.env[ENV_MAP[key]]);
  return Number.isFinite(envVal) && envVal >= 0 ? envVal : spec.dflt;
}

export function getAllSettings() {
  const out = {};
  for (const key of Object.keys(SPECS)) out[key] = getSetting(key);
  return out;
}

export function setSetting(key, value) {
  const spec = SPECS[key];
  if (!spec) return { ok: false, error: `Unknown setting: ${key}` };
  const s = load();
  if (spec.bool) {
    s[key] = value === true || value === 'true' || value === 1 || value === '1';
  } else if (spec.string) {
    const v = String(value || '').trim();
    if (!v) return { ok: false, error: `${spec.label}: Empty value allowed nahi hai.` };
    s[key] = v;
  } else if (spec.enum) {
    const v = String(value || '').trim().toLowerCase();
    const allowed = spec.enum.includes(v) || (spec.allowKnownCustom && isKnownOtpBotId(v));
    if (!allowed) return { ok: false, error: `${spec.label}: ${spec.enum.join(' / ')} me se chuno (ya custom trained bot).` };
    s[key] = v;
  } else {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, error: 'Number daalo.' };
    if (n < spec.min || n > spec.max) {
      return { ok: false, error: `${spec.label}: ${spec.min}–${spec.max} ke beech.` };
    }
    s[key] = Math.round(n);
  }
  const db = getDb();
  db.freshSettings = s;
  saveDb(db);
  return { ok: true, value: s[key] };
}

export function resetSettings() {
  const db = getDb();
  db.freshSettings = {};
  saveDb(db);
  return { ok: true };
}

// String setting wapas default/env par laane ke liye (stored value delete).
export function clearSetting(key) {
  if (!SPECS[key]) return { ok: false, error: `Unknown setting: ${key}` };
  const s = load();
  delete s[key];
  const db = getDb();
  db.freshSettings = s;
  saveDb(db);
  return { ok: true };
}

// Engine ko dene ke liye — knobs + spec metadata (UI labels ke liye)
export function settingsSpecs() {
  return Object.fromEntries(Object.entries(SPECS).map(([k, v]) => [k, { ...v, value: getSetting(k) }]));
}

export function fmtSetting(key) {
  const v = getSetting(key);
  if (key === 'allowOffline' || key === 'telegramOtpMode' || key === 'autoContinue') return v ? 'ON' : 'OFF';
  if (key === 'otpBotProfile') {
    const fallback = { hermes: 'Hermes', hathi: 'Hathi', chauhan: 'HardXotp' }[v];
    if (fallback) return fallback;
    try { return getOtpBotProfile(v)?.label || 'Hermes'; } catch { return 'Hermes'; }
  }
  if (key === 'accountEngine') {
    if (v === 'toing_pro') return 'Toing Pro Web';
    if (v === 'zepto_pro') return 'Zepto Pro Web';
    if (v === 'swiggy_pro') return 'Swiggy Pro Web';
    if (v === 'blinkit_pro') return 'Blinkit Pro Web';
    return v === 'worldbot' ? 'OTP bot + Swiggy World' : 'OTP bot + Chromium';
  }
  if (key === 'zeptoAccessKey' || key === 'swiggyWebAccessKey' || key === 'blinkitAccessKey') {
    const raw = String(v || '').trim();
    if (!raw) return '⚠️ set nahi hai';
    return `${raw.slice(0, 6)}…${raw.slice(-4)}`; // key kabhi poori mat dikhao
  }
  if (key === 'nocapApiKey') {
    const raw = String(v || '').trim();
    if (!raw) return 'built-in ✅';
    if (raw.toLowerCase() === 'off') return 'OFF';
    return `${raw.slice(0, 8)}…${raw.slice(-4)}`; // key kabhi poori mat dikhao
  }
  if (key === 'gapMs' || key === 'backoffMs' || key === 'otpWaitMs' || key === 'otpTimeoutMs' || key === 'telegramOtpTimeoutMs' || key === 'telegramOtpRefreshMs') {
    return v >= 60000 ? `${Math.round(v / 60000)} min` : `${Math.round(v / 1000)}s`;
  }
  return String(v);
}

// ---------------------------------------------------------------------------
// 🔁 AUTO-RESUME — process restart / deploy / GitHub-Actions runner badalne par
// batch khud wapas chale. Render free restart aur Actions ke ~6-ghante wale
// runner gap me batch yahin "ruk" jata tha; ab wanted flag db (aur cloud
// vault) me rehta hai aur boot par engine khud batch dobara shuru karta hai.
// Keys freshSettings ke andar hi rehti hain taaki vault sync (store.js) inhe
// bina kisi extra plumbing ke copy kare; SPECS me na hone se getSetting()
// inhe ignore karta hai.
// ---------------------------------------------------------------------------
const RESUME_KEY = '_autopilotResume';

export function setAutopilotResume(patch = {}) {
  const s = load();
  const cur = (s[RESUME_KEY] && typeof s[RESUME_KEY] === 'object') ? s[RESUME_KEY] : {};
  s[RESUME_KEY] = { ...cur, ...patch, savedAt: Date.now() };
  const db = getDb();
  db.freshSettings = s;
  saveDb(db);
  return s[RESUME_KEY];
}

export function getAutopilotResume() {
  const s = load();
  const cur = s[RESUME_KEY];
  return (cur && typeof cur === 'object') ? { ...cur } : null;
}

export function clearAutopilotResume() {
  const s = load();
  if (!s[RESUME_KEY]) return { ok: true, already: true };
  delete s[RESUME_KEY];
  const db = getDb();
  db.freshSettings = s;
  saveDb(db);
  return { ok: true, already: false };
}
