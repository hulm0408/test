// ===== Number pipeline — EK number ka poora lifecycle (single + batch dono ke liye) =====
//
// processSingleNumber() in sab scenarios ko handle karta hai:
//   🆕 naya number  → OTP → verify/register → session save          → fresh_new
//   ♻️ purana number → login → Delete OTP → verify delete →
//        • charges/order/wallet/other block                          → skipped_delete_blocked
//        • delete OTP hi nahi aaya (window me)                       → deferred_delete_otp_miss
//        • delete SUCCESS → purge → usi number se fresh registration → fresh_after_delete
//   ⚠️ infrastructure outcomes (engine alag tarah handle karta hai):
//        • Swiggy rate limit        → rate_limited      (backoff)
//        • Swiggy security check    → security_challenge (engine auto-recover: defer + IP cool-down)
//        • Swiggy/proxy 5xx/network → deferred_swiggy_transient (number safe, proxy rotate + retry)
//        • OTP send/miss/verify fail→ failed_*           (agla number)
//        • STOP dabane par           → aborted            (number untouched/retryable)
//
// Har outcome ka ledger + Firebase pool marking yahin hota hai.

import {
  getDb,
  saveDb,
  deleteAccount,
  importSessionJson,
  getSessionExportJson,
  syncCloudVaultNow,
  findAccountKeyByPhone,
  getNextAutoUserName,
  extractedNumberCooldownDays,
  extractedNumberCooldownMs,
  DEFAULT_EXTRACTED_NUMBER_COOLDOWN_DAYS,
  MAX_EXTRACTED_NUMBER_COOLDOWN_DAYS,
} from './store.js';
import { queueShopStockJson, shopStockStatus } from './shop-bot-stock.js';
import { sessionFileText, writeSessionFile } from './session-file.js';
import {
  requestSwiggyOtpViaBridge,
  requestSwiggyDeleteOtpViaBridge,
  verifySwiggyOtpViaBridge,
  verifyAndDeleteSwiggyAccountViaBridge,
  signupSwiggyViaBridge,
  setSwiggyBridgeSessionProgressReporter,
  setSwiggyBridgeSessionAbortChecker,
} from './swiggy-bridge.js';
import {
  snapshotSeenOtpState,
  waitForOtpCode,
  markPoolNumberStatus,
  fetchDeviceLastActivityMs,
  doubledWidenWindowMs,
} from './firebase-numbers.js';
import { esc, section, sub, field } from './rich-text.js';
import { normalizeIndianMobileNumber, swiggyNameFromPhone } from './phone-utils.js';
import { getOtpBotProfile } from './otp-bot-profiles.js';
import {
  snapshotTelegramOtpState,
  captureTelegramOtpWatermark,
  waitForTelegramOtpCode,
  discardCurrentTelegramNumber,
} from './telegram-otp-source.js';
import {
  worldBotLogin,
  worldBotDeleteAccount,
  worldBotPermanentLogout,
  worldBotExportLoginJson,
  worldBotConfig,
  WORLD_BOT_DEFAULT_NAME,
  normalizeWorldPhone,
  listWorldBotUsernames,
  currentWorldBotUsername,
  rotateWorldBot,
  shouldSwitchWorldBot,
} from './swiggy-world-bot.js';
import { processSingleNumberViaToingPro } from './toing-pro-engine.js';
import { processSingleNumberViaZeptoPro } from './zepto-pro-engine.js';
import { processSingleNumberViaSwiggyWeb } from './swiggy-web-engine.js';
import { processSingleNumberViaBlinkitPro } from './blinkit-pro-engine.js';

// ---------------------------------------------------------------------------
// Ledger (db.json → premiumFlow.used) + fresh-selection helpers
// ---------------------------------------------------------------------------
// Boss ka hard rule: jis number ka OTP ek baar consume ho gaya, woh number
// cooldown window tak dobara process NAHI hoga (OTP dobara nahi lena). Ledger
// local db ke saath linked DB (cloud vault / KV) me bhi sync hota hai
// (store.js snapshot), warna Render restart/deploy par sirf accounts wapas
// aate aur used-list ud jati.
//
// Cooldown ab 30 din (pehle 7 din tha). Env se badal sakta hai:
//   PREMIUM_USED_COOLDOWN_DAYS=30
// (Helper store.js me hai — DB ka owner wahi hai; wahan se yahan re-export.)
export {
  extractedNumberCooldownDays,
  extractedNumberCooldownMs,
  DEFAULT_EXTRACTED_NUMBER_COOLDOWN_DAYS,
  MAX_EXTRACTED_NUMBER_COOLDOWN_DAYS,
};

// Back-compat export (purane importers ke liye) — runtime par function chalti hai.
export const EXTRACTED_NUMBER_COOLDOWN_MS = extractedNumberCooldownMs();

function timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return 0;
  }
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function ledgerTimestampMs(entry) {
  return timestampMs(
    entry?.extractedAt || entry?.sentAt || entry?.at || entry?.updatedAt || entry?.createdAt || ''
  );
}

function isExtractedLedgerStatus(status) {
  return /^(success|extracted|sent)$/i.test(String(status || '').trim());
}

function normalizeLedgerService(service = '') {
  const s = String(service || '').trim().toLowerCase();
  if (s === 'blinkit' || s === 'blinkit_pro') return 'blinkit';
  return 'default';
}

function isBlinkitSessionEntry(value, phone, db) {
  if (!value || typeof value !== 'object') return false;
  if (String(value.source || '').toLowerCase() === 'blinkit-pro-web') return true;
  if (/^blinkit\b/i.test(String(value.name || value.account || '').trim())) return true;
  if (phone && db?.premiumFlow?.used?.[phone]?.kind === 'blinkit_pro') return true;
  return false;
}

function savedSessionTimestampsByPhone(db, service = 'default') {
  const svc = normalizeLedgerService(service);
  const out = new Map();
  const add = (rawPhone, value) => {
    const phone = normalizeIndianMobileNumber(rawPhone);
    if (!phone || !value || typeof value !== 'object') return;
    if (svc === 'blinkit' && !isBlinkitSessionEntry(value, phone, db)) return;
    const ts = timestampMs(value.savedAt || value.updatedAt || value.createdAt || value.at || '');
    if (ts && ts > (out.get(phone) || 0)) out.set(phone, ts);
  };

  for (const [key, acc] of Object.entries(db?.config?.accounts || {})) {
    if (!acc || acc.isLoggedIn === false || acc.isLoggedOut || acc.sessionExpired) continue;
    if (!(acc.cookies || acc.tid || acc.token || acc._session_tid || acc.isLoggedIn)) continue;
    add(acc.phone || acc.mobile || String(key).replace(/^acc_/, ''), acc);
  }
  for (const [key, value] of Object.entries(db?.sessionVault || {})) {
    add(value?.phone || value?.mobile || value?.account || String(key).replace(/^acc_/, ''), value);
  }
  return out;
}

function extractedCooldownFromMaps(phone, { now = Date.now(), used = {}, savedSessions = new Map() } = {}) {
  const cleanPhone = normalizeIndianMobileNumber(phone) || String(phone || '');
  const entry = used?.[cleanPhone] || used?.[phone] || null;
  let extractedAtMs = 0;
  let source = '';

  if (entry && isExtractedLedgerStatus(entry.status)) {
    extractedAtMs = ledgerTimestampMs(entry);
    source = 'ledger';
    if (!extractedAtMs) {
      // Purani/malformed success entry ka time hi na mile to andazay se
      // number ko release mat karo — boss ka 7-day rule fail-closed hai.
      return {
        blocked: true,
        extractedAtMs: 0,
        cooldownUntilMs: null,
        remainingMs: null,
        source,
      };
    }
  } else if (!entry) {
    // Ledger kisi restart/deploy me reh gaya ho to saved account/session
    // ka savedAt hi pichhle extraction ka saboot hai. Ledger maujood ho
    // to wahi authoritative hai; account baad me use honay se savedAt
    // badal bhi sakta hai, isliye use ledger ke upar nahi lagate.
    extractedAtMs = Number(savedSessions?.get(cleanPhone) || 0);
    source = extractedAtMs ? 'saved-session' : '';
  }

  if (!extractedAtMs) {
    return { blocked: false, extractedAtMs: 0, cooldownUntilMs: 0, remainingMs: 0, source: '' };
  }
  const cooldownUntilMs = extractedAtMs + extractedNumberCooldownMs();
  return {
    blocked: now < cooldownUntilMs,
    extractedAtMs,
    cooldownUntilMs,
    remainingMs: Math.max(0, cooldownUntilMs - now),
    source,
  };
}

function premiumSelectionMaps(opts = {}) {
  const svc = normalizeLedgerService(opts.service);
  let used = opts.ledger || null;
  let savedSessions = opts.savedSessions || null;
  if (!used || !savedSessions) {
    try {
      const db = opts.db || getDb();
      if (!used) {
        used = svc === 'blinkit'
          ? (db?.premiumFlow?.usedByService?.blinkit || {})
          : (db?.premiumFlow?.used || {});
      }
      if (!savedSessions) savedSessions = savedSessionTimestampsByPhone(db, svc);
    } catch {
      if (!used) used = {};
      if (!savedSessions) savedSessions = new Map();
    }
  }
  return { used, savedSessions };
}

export function getExtractedNumberCooldown(phone, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const { used, savedSessions } = premiumSelectionMaps(opts);
  return extractedCooldownFromMaps(phone, { now, used, savedSessions });
}

export function isPhoneBlockedByPremiumLedger(phone, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const { used, savedSessions } = premiumSelectionMaps(opts);
  const cleanPhone = normalizeIndianMobileNumber(phone) || String(phone || '');
  const entry = used?.[cleanPhone] || used?.[phone] || null;
  if (entry && !isExtractedLedgerStatus(entry.status)) return true;
  return extractedCooldownFromMaps(phone, { now, used, savedSessions }).blocked;
}

export function getPremiumLedger() {
  try {
    const db = getDb();
    if (!db.premiumFlow) db.premiumFlow = {};
    if (!db.premiumFlow.used) db.premiumFlow.used = {};
    return db.premiumFlow.used;
  } catch {
    return {};
  }
}

export function markLedger(phone, status, extra = {}) {
  try {
    const db = getDb();
    if (!db.premiumFlow) db.premiumFlow = {};
    if (!db.premiumFlow.used) db.premiumFlow.used = {};
    const at = new Date().toISOString();
    const record = { status, at, ...extra };
    if (isExtractedLedgerStatus(status) && !record.extractedAt) record.extractedAt = at;
    const svc = normalizeLedgerService(extra?.service || (extra?.kind === 'blinkit_pro' ? 'blinkit' : ''));
    if (svc === 'blinkit') {
      if (!db.premiumFlow.usedByService) db.premiumFlow.usedByService = {};
      if (!db.premiumFlow.usedByService.blinkit) db.premiumFlow.usedByService.blinkit = {};
      db.premiumFlow.usedByService.blinkit[phone] = record;
    } else {
      db.premiumFlow.used[phone] = record;
    }
    saveDb(db);
    // Ledger ko bhi cloud vault snapshot ke saath bhej do. Warna account
    // to restart ke baad wapas aa jata tha, magar "ye number nikal chuka
    // hai" wali list local disk ke saath ghayab ho jati thi.
    void syncCloudVaultNow(getDb()).catch(() => {});
  } catch (e) {
    console.warn('[Pipeline] ledger save failed:', e?.message);
  }
}

export async function markPoolStatus(entry, status) {
  if (entry?.noPatch || entry?.source === 'telegram' || entry?.otpProvider === 'telegram') return;
  try {
    await markPoolNumberStatus(entry, status);
  } catch (e) {
    console.warn('[Pipeline] Firebase pool status skipped:', e?.message);
  }
}

export function freshEntriesFrom(pool, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const { used, savedSessions } = premiumSelectionMaps(opts);
  return (pool || []).filter((n) => {
    if (/^(used|skipped|deferred)$/i.test(String(n.status || '').trim())) return false;
    const entry = used?.[n.phone] || null;
    if (entry && !isExtractedLedgerStatus(entry.status)) return false;
    return !extractedCooldownFromMaps(n.phone, { now, used, savedSessions }).blocked;
  });
}

// Pakke ONLINE devices pehle, phir jinke status ka pata nahi, aur aakhir
// me pakke offline. Pehle unknown bhi online wale hi bucket me ghul jata
// tha; ab asal ONLINE saboot wale devices ko pehli tarjeeh milti hai.
export function preferOnline(entries) {
  const online = entries.filter((e) => e.online === true);
  const unknown = entries.filter((e) => e.online !== true && e.online !== false);
  const offline = entries.filter((e) => e.online === false);
  const shuffle = (arr) => arr.slice().sort(() => Math.random() - 0.5);
  return [...shuffle(online), ...shuffle(unknown), ...shuffle(offline)];
}

// 📦 Har fresh session (Swiggy JSON) shop bot ke stock queue me jaata hai.
// 10 poore hone par wahi 10 JSON files @its_shop_bot ko documents ki tarah
// bhej di jaati hain (zip nahi). Koi bhi fail ho to run par asar nahi —
// queue safe rehti hai aur agle fresh par dobara try hota hai.
async function pushSessionToShopStock({ accountKey = '', phone = '', report = null, json = null } = {}) {
  if (!accountKey) return { ok: false, kind: 'no-account' };
  try {
    // `json` diya ho (World Bot ki "starting se ending tak" copy) to wahi
    // jaata hai — warna DB export. Isse worker bot aur stock me bilkul same
    // text jaata hai.
    const payload = json || getSessionExportJson(accountKey);
    if (!payload) return { ok: false, kind: 'no-json' };
    return await queueShopStockJson({ accountKey, phone, json: payload, report });
  } catch (e) {
    console.warn('[Pipeline] shop-stock queue:', e?.message || e);
    return { ok: false, kind: 'exception' };
  }
}

export function isTelegramOtpEntry(entry = null, otpCfg = {}) {
  const entrySource = String(entry?.otpProvider || entry?.source || '').trim().toLowerCase();
  if (['telegram', 'hermes', 'hermeshu', 'telegram-hermes'].includes(entrySource)) return true;
  if (entry?.telegramBotUsername || String(entry?.deviceId || '').startsWith('hermes:')) return true;
  const cfgSource = String(otpCfg?.numberSource || otpCfg?.source || '').trim().toLowerCase();
  if (['telegram', 'hermes', 'hermeshu', 'telegram-hermes'].includes(cfgSource)) return true;
  return otpCfg?.telegramOtpMode === true;
}

// ---------------------------------------------------------------------------
// OTP → verify ka ONE-SHOT shared round
// ---------------------------------------------------------------------------
// Latest owner rule: ek number par OTP miss/verify failure ek baar ho jaye
// to dusra code, dusra verify ya same-number retry bilkul nahi. Engine
// route recovery karke seedha NEW NUMBER lega. Signup completion isi ek
// OTP ke saath wala registration step hai — ye dusra OTP try nahi hai.
async function grabAndVerifyRound({
  userId,
  phone,
  deviceIds,
  seen,
  waitCfg,
  report,
  waitText,
  shouldAbort,
  shouldSkip = null,
  waitOtp = null,
  sourceLabel = 'Firebase SMS inbox',
}) {
  const skipRequested = () => {
    try { return Boolean(shouldSkip?.()); } catch { return false; }
  };
  const aborted = () => Boolean(skipRequested() || (shouldAbort && shouldAbort()));
  const abortStatus = (stage) => ({
    status: skipRequested() ? 'manual_skip' : 'aborted',
    stage,
    manualSkip: skipRequested(),
  });
  const waitOtpCode = typeof waitOtp === 'function' ? waitOtp : waitForOtpCode;

  if (aborted()) return abortStatus('otp-wait');
  if (report && waitText) await report(waitText);
  if (aborted()) return abortStatus('otp-wait');

  const otp1 = await waitOtpCode(phone, { ...waitCfg, excludeIds: seen, deviceIds, shouldAbort: aborted });
  if (!otp1?.code) {
    if (otp1?.aborted || aborted()) return abortStatus('otp-wait');
    // Khali reason = card/console par "failed_otp_miss |" ke baad kuch nahi
    // dikhta tha. waitForOtpCode ka error nahi to bhi window ka bata do.
    return {
      status: 'miss',
      stage: 'otp_wait',
      otpFailure: true,
      otpAttemptConsumed: true,
      otpAttempts: 1,
      reason: otp1?.error
        || `OTP ${Math.max(1, Math.round((Number(waitCfg.timeoutMs) || 90_000) / 1000))}s window me ${sourceLabel} me nahi mila (SMS abhi tak show/forward nahi hua)`,
    };
  }

  if (aborted()) return abortStatus('before-verify');
  const verifyOnce = async (code) => {
    let v = await verifySwiggyOtpViaBridge(userId, code);
    if (!v?.success && !v?.aborted && (v?.isNewUser || v?.needsSignup)) {
      v = await signupSwiggyViaBridge(userId, getNextAutoUserName());
    }
    return v;
  };

  const v = await verifyOnce(otp1.code);
  if (skipRequested() || v?.aborted || v?.code === 'ABORTED') return abortStatus('verify');
  if (v?.success) return { status: 'ok', account: v, otpAttempts: 1 };

  const failure = {
    stage: 'otp_verify',
    otpFailure: true,
    otpAttemptConsumed: true,
    otpAttempts: 1,
  };
  if (v?.code === 'SWIGGY_WAF_COOLDOWN') return { ...failure, status: 'waf_cooldown', reason: v?.message || '', cooldownMs: Number(v?.cooldownMs) || 60_000 };
  if (v?.code === 'SWIGGY_RATE_LIMIT') return { ...failure, status: 'rate_limited', reason: v?.message || '' };
  if (v?.code === 'SWIGGY_SECURITY_CHALLENGE') return { ...failure, status: 'security_challenge', reason: v?.message || '' };
  if (aborted()) return abortStatus('verify');
  return { ...failure, status: 'failed', reason: v?.message || '', swiggyText: v?.swiggyStatus || '' };
}

// OTP-send failures ko engine ke samajhne wali shakl do. Route/WAF/5xx
// ki recovery engine karega, lekin latest one-shot rule ke tehat ye
// number isi run me dobara nahi uthega — recovery sirf agle NEW number
// ke liye hai. Isi liye har send failure `otpFailure` consumed hai.
export function _classifyOtpSendFailure(otpReq, phone, {
  failKind = 'failed_otp_send',
  stage = 'otp_send',
} = {}) {
  if (!otpReq || otpReq.success) return null;
  const code = String(otpReq.code || '');
  const httpStatus = Number(otpReq.httpStatus ?? otpReq.status) || 0;
  const reason = otpReq.message || 'Swiggy OTP send fail';
  const base = {
    ok: false,
    phone,
    code: code || undefined,
    httpStatus: httpStatus || undefined,
    stage,
    reason,
    otpFailure: true,
    otpAttemptConsumed: true,
    otpAttempts: 1,
  };

  if (code === 'SWIGGY_WAF_COOLDOWN') {
    return { ...base, kind: 'waf_cooldown', cooldownMs: Number(otpReq.cooldownMs) || 60_000 };
  }
  if (code === 'SWIGGY_RATE_LIMIT') return { ...base, kind: 'rate_limited' };
  if (code === 'SWIGGY_SECURITY_CHALLENGE') return { ...base, kind: 'security_challenge' };

  const isTransient =
    code === 'SWIGGY_SERVER_ERROR' ||
    code === 'SYSTEM_ERROR' ||
    code === 'NO_RESPONSE' ||
    (otpReq.retryable === true && httpStatus >= 500);
  if (isTransient) {
    return { ...base, kind: 'deferred_swiggy_transient', retryable: false, routeRetryable: true };
  }

  return { ...base, kind: failKind };
}

// ---------------------------------------------------------------------------
// Main: ek number ko shuru se end tak
// ---------------------------------------------------------------------------
export async function processSingleNumber({
  userId,
  entry,
  report = null,            // async (text) => {} — stage cards (caller buttons lagata hai)
  otpCfg = {},
  shouldAbort = null,
  shouldSkip = null,
  markUsed = true,
  sendSession = null,       // async (payload) => bool — JSON file worker bot par
}) {
  // 🌍 Swiggy World Bot mode — Swiggy ka saara kaam @SwiggyByWorldBot karta
  // hai (koi proxy/WAF/bridge nahi). Alag chhota pipeline.
  if (String(otpCfg?.accountEngine || '').toLowerCase() === 'worldbot') {
    return processSingleNumberViaWorldBot({ userId, entry, report, otpCfg, shouldAbort, shouldSkip, markUsed, sendSession });
  }
  // 🌐 Toing Pro Web mode — storelex.store/toing_web API
  if (String(otpCfg?.accountEngine || '').toLowerCase() === 'toing_pro') {
    return processSingleNumberViaToingPro({ userId, entry, report, otpCfg, shouldAbort, shouldSkip, markUsed, sendSession });
  }
  // 🛒 Zepto Pro Web mode — storelex.store/zzbot API
  if (String(otpCfg?.accountEngine || '').toLowerCase() === 'zepto_pro') {
    return processSingleNumberViaZeptoPro({ userId, entry, report, otpCfg, shouldAbort, shouldSkip, markUsed, sendSession });
  }
  // 🍔 Swiggy Pro Web mode — storelex.store/swiggy_web API
  if (String(otpCfg?.accountEngine || '').toLowerCase() === 'swiggy_pro') {
    return processSingleNumberViaSwiggyWeb({ userId, entry, report, otpCfg, shouldAbort, shouldSkip, markUsed, sendSession });
  }
  // ⚡ Blinkit Pro Web mode — storelex.store/webapp API
  if (String(otpCfg?.accountEngine || '').toLowerCase() === 'blinkit_pro') {
    return processSingleNumberViaBlinkitPro({ userId, entry, report, otpCfg, shouldAbort, shouldSkip, markUsed, sendSession });
  }
  const phone = entry?.phone;
  if (!phone) return { ok: false, kind: 'failed_bad_entry', phone: '', reason: 'Entry me phone nahi hai' };
  const telegramMode = isTelegramOtpEntry(entry, otpCfg);

  // 7-day extracted-number cooldown — selection ke ilawa yahan bhi hard
  // gate hai. Pehle retry-later queue ki purani entry ledger check bypass
  // karke wohi number dobara utha sakti thi jo thodi der pehle extract /
  // send ho chuka tha. Ab kisi bhi rasty se aaye, OTP se pehle ruk jayega.
  if (markUsed) {
    const cooldown = getExtractedNumberCooldown(phone);
    if (cooldown.blocked) {
      const until = cooldown.cooldownUntilMs
        ? new Date(cooldown.cooldownUntilMs).toISOString()
        : 'unknown (purani success entry me timestamp nahi)';
      if (telegramMode) discardCurrentTelegramNumber(phone);
      return {
        ok: false,
        kind: 'deferred_number_cooldown',
        phone,
        extractedAtMs: cooldown.extractedAtMs || null,
        cooldownUntilMs: cooldown.cooldownUntilMs,
        remainingMs: cooldown.remainingMs,
        reason: `Ye number pehle extract/send ho chuka hai — ${extractedNumberCooldownDays()}-day cooldown ${until} tak hai, OTP nahi bheja`,
      };
    }
  }

  const deviceIds = !telegramMode && entry?.deviceId ? [entry.deviceId] : null;
  const say = async (text) => { if (report) { try { await report(text); } catch {} } };
  const skipRequested = () => {
    try { return Boolean(shouldSkip?.()); } catch { return false; }
  };
  const aborted = () => Boolean(skipRequested() || (shouldAbort && shouldAbort()));
  const abortResult = (stage) => ({
    ok: false,
    kind: skipRequested() ? 'manual_skip' : 'aborted',
    phone,
    stage,
    manualSkip: skipRequested(),
    reason: skipRequested() ? 'Owner ne current number SKIP kar diya' : '',
  });
  const registerBridgeSessionHooks = () => {
    try { setSwiggyBridgeSessionProgressReporter(userId, say); } catch {}
    try { setSwiggyBridgeSessionAbortChecker(userId, skipRequested); } catch {}
  };
  const telegramBotLabel = `@${String(entry?.telegramBotUsername || 'HermeshuOTPROBOT').replace(/^@+/, '')}`;
  // HardXotp me REFRESH button nahi hota — wahan "VIEW MESSAGES" hi naya SMS
  // dekhta hai. UI wahi naam bole jo asal me click hoga.
  const telegramRefreshLabel = getOtpBotProfile(entry?.otpBotProfile || '').refreshLabel || 'REFRESH';
  const sourceLabel = telegramMode ? telegramBotLabel : 'Firebase SMS inbox';

  const telegramTimeoutMs = Number(otpCfg.telegramOtpTimeoutMs ?? otpCfg.hermesOtpTimeoutMs ?? 20_000);
  const telegramRefreshMs = Number(otpCfg.telegramOtpRefreshMs ?? otpCfg.hermesOtpRefreshMs ?? 2_500);
  // Telegram mode me Hermes-specific values hi authoritative hain.
  // Autopilot ka generic Firebase config (90s timeout, 3s wait, 1.5s poll)
  // agar saath aa jaye to bhi Hermes flow 20s / 0s / Refresh interval se
  // hi chalega — warna "20 second me New Number" wala rule toot jata hai.
  const resolvedTimeoutMs = Number(telegramMode ? telegramTimeoutMs : (otpCfg.timeoutMs ?? 90_000));
  const waitCfg = {
    waitMs: Number(telegramMode ? (otpCfg.telegramWaitMs ?? otpCfg.hermesWaitMs ?? 0) : (otpCfg.waitMs ?? 3_000)),
    timeoutMs: resolvedTimeoutMs,
    pollMs: Number(telegramMode ? telegramRefreshMs : (otpCfg.pollMs ?? 1_500)),
    refreshMs: telegramRefreshMs,
    acceptAnyAfterMs: Number(
      telegramMode
        ? (otpCfg.telegramAcceptAnyAfterMs ?? otpCfg.hermesAcceptAnyAfterMs ?? Math.min(15_000, Math.floor((resolvedTimeoutMs || 20_000) * 0.75)))
        : (otpCfg.acceptAnyAfterMs ?? 15_000)
    ),
  };
  const snapshotOtp = () => telegramMode
    ? snapshotTelegramOtpState(phone)
    : snapshotSeenOtpState(phone, { deviceIds });
  const waitOtp = (targetPhone, cfg = {}) => {
    // Engine aksar STOP+SKIP combined callback bhejta hai, lekin pipeline
    // khud bhi dono ko hamesha combine rakhegi — warna shouldSkip akela
    // dene par delete-OTP wait SKIP ke bawjood poori window jala sakti thi.
    const callerAbort = cfg.shouldAbort;
    const combinedCfg = {
      ...cfg,
      shouldAbort: () => {
        try { return Boolean(aborted() || callerAbort?.()); } catch { return aborted(); }
      },
    };
    return telegramMode
      ? waitForTelegramOtpCode(targetPhone, combinedCfg)
      : waitForOtpCode(targetPhone, combinedCfg);
  };
  const otpWaitSeconds = Math.max(1, Math.round((waitCfg.timeoutMs || 0) / 1000));
  const waitLine = telegramMode
    ? `⏳ OTP bhej diya — <b>${esc(telegramBotLabel)}</b> me ${telegramRefreshLabel} dabate hue ${otpWaitSeconds}s tak naya OTP check kar raha hoon.`
    : '⏳ OTP bhej diya — Firebase inbox live poll kar raha hoon (jaise hi SMS forward hoga, code mil jayega).';
  const pollLine = telegramMode
    ? `${telegramRefreshLabel} par naya OTP check kar raha hoon (${otpWaitSeconds}s)…`
    : 'Firebase SMS inbox live poll kar raha hoon…';

  const mapVerify = (r, failKind) => {
    if (r.status === 'manual_skip' || skipRequested()) return abortResult(r.stage || 'otp_verify');
    const failure = {
      ok: false,
      phone,
      stage: r.stage || 'otp_verify',
      reason: r.reason || '',
      otpFailure: true,
      otpAttemptConsumed: true,
      otpAttempts: 1,
    };
    if (r.status === 'waf_cooldown') return { ...failure, kind: 'waf_cooldown', cooldownMs: r.cooldownMs };
    if (r.status === 'rate_limited') return { ...failure, kind: 'rate_limited' };
    if (r.status === 'security_challenge') return { ...failure, kind: 'security_challenge' };
    if (r.status === 'aborted') return abortResult(r.stage || 'otp_verify');
    if (r.status === 'miss') return { ...failure, kind: failKind };
    return { ...failure, kind: 'failed_verify', swiggyText: r.swiggyText };
  };

  try {
    if (aborted()) return abortResult('before-process');

    // ---- Step 0: DEVICE LAST-SEEN GATE ----
    // Andhere me random number try karne ka koi faida nahi — OTP sirf usi
    // device ko jayega jiski last activity (taaza forwarded message) window
    // ke andar hai. Stale device = OTP bheje baghair turant skip (na 100s
    // wait, na Swiggy rate-limit burn, na fail count). Window:
    // PREMIUM_DEVICE_ACTIVE_WINDOW_MS (default 60s; 0 = gate off).
    const activeWindowRaw = Number(otpCfg.activeWindowMs ?? process.env.PREMIUM_DEVICE_ACTIVE_WINDOW_MS ?? 60_000);
    const activeWindowMs = Number.isFinite(activeWindowRaw) && activeWindowRaw > 0 ? activeWindowRaw : 0;
    // Scanner ne agar device ko Firebase clients ke ONLINE status par
    // explicitly chuna hai, to use last incoming SMS ki age par dobara
    // mat roko. SMS na aana device ke band honay ka saboot nahi hai.
    const skipLastSeenGate = telegramMode || Boolean(otpCfg.skipLastSeenGate);
    if (deviceIds?.length && activeWindowMs > 0 && !skipLastSeenGate) {
      let lastActivityMs = null;
      // Engine ka parallel scan pehle hi ye device probe kar chuka hai to
      // wahin ka fresh result use karo (dobara Firebase GET = fuzool time).
      // Lekin 10s jaise sakht window me queue me baithe-baithe activity
      // purani ho sakti hai — aur beech me device par NAYI activity bhi aa
      // sakti hai. Isliye prechecked activity ab window se bahar ho to
      // number ko seedha stale kehne se pehle EK live refetch lazmi hai.
      const preTs = Number(otpCfg.precheckedLastActivityMs || 0) || null;
      const preAt = Number(otpCfg.precheckedAt || 0);
      const precheckNow = Date.now();
      const precheckStillFresh = Boolean(
        preTs && preAt &&
        (precheckNow - preAt) < 45_000 &&
        (precheckNow - preTs) <= activeWindowMs
      );
      if (precheckStillFresh) {
        lastActivityMs = preTs;
      } else {
        const timestamps = await Promise.all(
          deviceIds.map((devId) => fetchDeviceLastActivityMs(devId).catch(() => null))
        );
        for (const t of timestamps) {
          if (t && (!lastActivityMs || t > lastActivityMs)) lastActivityMs = t;
        }
      }
      const ageMs = lastActivityMs ? Date.now() - lastActivityMs : Infinity;
      // Autopilot ladder mode me scanner ne is device ko sabse taaza
      // available samajh kar chuna hota hai. Scan/queue/WAF warm-up ke
      // beech woh chuni hui limit se chand second bahar ho jaye to use
      // stale keh kar poora scan dobara ghumana pagalpan hai — wahin
      // window ko double karke aage badho (10s→20s→40s→…), jab tak asal
      // activity age andar na aa jaye. Sirf bilkul timestamp na hona stale hai.
      const allowDoubling = Boolean(otpCfg.widenLastSeenByDoubling);
      const effectiveWindowMs = allowDoubling && Number.isFinite(ageMs)
        ? doubledWidenWindowMs(activeWindowMs, ageMs)
        : activeWindowMs;
      if (!(ageMs <= effectiveWindowMs)) {
        return {
          ok: false, kind: 'deferred_device_stale', phone,
          lastActivityMs, ageMs: ageMs === Infinity ? null : ageMs, activeWindowMs: effectiveWindowMs,
          reason: lastActivityMs
            ? `Device ki last activity ${Math.round(ageMs / 1000)}s purani hai (limit ${Math.round(effectiveWindowMs / 1000)}s) — OTP nahi bheja`
            : 'Device ki koi recent activity mili hi nahi — OTP nahi bheja',
        };
      }
    }

    if (aborted()) return abortResult('before-otp-send');

    // ---- Step 1: Swiggy OTP bhejo (purana/naya Swiggy khud detect karta hai) ----
    const seen1 = await snapshotOtp();
    if (aborted()) return abortResult('before-otp-send');

    const db = getDb();
    const existingKey = findAccountKeyByPhone(db.config?.accounts || {}, phone) || '';
    const existingName = existingKey ? (db.config.accounts[existingKey]?.name || existingKey) : null;

    const otpReq = await requestSwiggyOtpViaBridge(userId, phone, existingKey, existingName);
    registerBridgeSessionHooks();
    if (aborted()) return abortResult('otp_send');
    if (!otpReq?.success) {
      return _classifyOtpSendFailure(otpReq, phone, {
        failKind: 'failed_otp_send',
        stage: 'otp_send',
      });
    }
    const isNew = Boolean(otpReq.isNewUser);
    await say(
      section(
        isNew ? '🆕 Naya Number — Fresh Registration' : '♻️ Purana Number — Delete + Fresh Login',
        [
          `📱 <b>Number:</b> <code>${esc(phone)}</code>`,
          isNew
            ? '→ Number Swiggy par pehle se nahi hai — seedha naya account banega.'
            : '→ Purana account mila: login → Settings → Delete Account → phir fresh registration.',
          '',
          sub(waitLine),
        ].join('\n')
      )
    );
    if (aborted()) return abortResult('after-send');

    // ---- Step 2: OTP lana + verify (new = yahin done; old = aage delete) ----
    const round1 = await grabAndVerifyRound({
      userId, phone, deviceIds, seen: seen1, waitCfg, report: say, shouldAbort, shouldSkip,
      waitOtp, sourceLabel,
      waitText: section('⏳ OTP Wait — Step 1/3', [
        `📱 <b>Number:</b> <code>${esc(phone)}</code>`,
        sub(pollLine),
      ].join('\n')),
    });
    if (round1.status !== 'ok') return mapVerify(round1, 'failed_otp_miss');

    if (aborted()) return abortResult('after-verify');
    const loginAcc = round1.account;
    syncCloudVaultNow(getDb()).catch(() => {});

    // 🆕 NAYA NUMBER — done!
    if (isNew) {
      if (markUsed) {
        markLedger(phone, 'success', { accountKey: loginAcc.accountKey, kind: 'new' });
        await markPoolStatus(entry, 'used');
      }
      // 📦 Shop bot stock queue (10 poore hone par JSON files jayengi).
      await pushSessionToShopStock({ accountKey: loginAcc.accountKey, phone, report: say });
      return {
        ok: true, kind: 'fresh_new', phone,
        accountKey: loginAcc.accountKey, account: loginAcc,
      };
    }

    // ---- ♻️ PURANA NUMBER: Step 2/3 — Delete Account ----
    await say(section('♻️ Step 2/3 — Delete Account', [
      `📱 <b>Number:</b> <code>${esc(phone)}</code>`,
      sub('Login ho gaya — ab Settings → Delete Account ka OTP bhej raha hoon…'),
    ].join('\n')));
    if (aborted()) return abortResult('before-delete-request');

    const seen2 = await snapshotOtp();
    if (aborted()) return abortResult('before-delete-request');
    const delReq = await requestSwiggyDeleteOtpViaBridge(userId, phone, loginAcc.accountKey, loginAcc.name || null);
    if (aborted()) return abortResult('delete_otp_send');
    if (!delReq?.success) {
      const otpFlags = { stage: 'delete_otp_send', otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1 };
      if (delReq?.code === 'SWIGGY_WAF_COOLDOWN') return { ok: false, kind: 'waf_cooldown', phone, cooldownMs: Number(delReq?.cooldownMs) || 60_000, reason: delReq?.message || '', ...otpFlags };
      if (delReq?.code === 'SWIGGY_RATE_LIMIT') return { ok: false, kind: 'rate_limited', phone, reason: delReq?.message || '', ...otpFlags };
      if (delReq?.code === 'SWIGGY_SECURITY_CHALLENGE') return { ok: false, kind: 'security_challenge', phone, reason: delReq?.message || '', ...otpFlags };
      if (markUsed) {
        markLedger(phone, 'skipped', { reason: String(delReq?.message || ''), accountKey: loginAcc.accountKey });
        await markPoolStatus(entry, 'skipped');
      }
      return {
        ok: false, kind: 'skipped_delete_blocked', phone,
        reason: String(delReq?.message || 'Delete possible nahi'), accountKey: loginAcc.accountKey, account: loginAcc,
        ...otpFlags,
      };
    }

    const otpD = await waitOtp(phone, { ...waitCfg, excludeIds: seen2, deviceIds, shouldAbort });
    if (!otpD?.code) {
      if (otpD?.aborted || aborted()) return abortResult('delete_otp_wait');
      if (markUsed) {
        markLedger(phone, 'deferred', { reason: 'delete OTP not received', accountKey: loginAcc.accountKey });
      }
      return {
        ok: false, kind: 'deferred_delete_otp_miss', phone,
        stage: 'delete_otp_wait', otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        reason: otpD?.error || 'Delete OTP window me nahi mila', accountKey: loginAcc.accountKey, account: loginAcc,
      };
    }
    if (aborted()) return abortResult('before-delete-verify');

    const delRes = await verifyAndDeleteSwiggyAccountViaBridge(userId, otpD.code, loginAcc.accountKey);
    if (aborted()) return abortResult('delete_otp_verify');
    if (!delRes?.success) {
      const otpFlags = { stage: 'delete_otp_verify', otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1 };
      if (delRes?.code === 'SWIGGY_RATE_LIMIT') return { ok: false, kind: 'rate_limited', phone, reason: delRes?.message || '', ...otpFlags };
      if (delRes?.code === 'SWIGGY_SECURITY_CHALLENGE') return { ok: false, kind: 'security_challenge', phone, reason: delRes?.message || '', ...otpFlags };
      if (markUsed) {
        markLedger(phone, 'skipped', { reason: String(delRes?.message || ''), accountKey: loginAcc.accountKey });
        await markPoolStatus(entry, 'skipped');
      }
      return {
        ok: false, kind: 'skipped_delete_blocked', phone,
        reason: String(delRes?.message || 'Delete blocked'), accountKey: loginAcc.accountKey, account: loginAcc,
        ...otpFlags,
      };
    }

    // Swiggy se delete OK → bot DB + vault se purge (tabhi fresh login milega)
    deleteAccount(loginAcc.accountKey, { purgeVault: true });
    syncCloudVaultNow(getDb()).catch(() => {});
    if (aborted()) return abortResult('after-delete');

    // ---- Step 3/3: usi number se FRESH registration ----
    await say(section('✅ Step 3/3 — Delete Ho Gaya — Fresh Registration', [
      `📱 <b>Number:</b> <code>${esc(phone)}</code>`,
      sub('Swiggy account delete + bot DB purge done — ab fresh OTP bhej raha hoon…'),
    ].join('\n')));

    if (aborted()) return abortResult('before-fresh-otp-send');
    const seen3 = await snapshotOtp();
    if (aborted()) return abortResult('before-fresh-otp-send');
    const otpReq2 = await requestSwiggyOtpViaBridge(userId, phone, '', null);
    registerBridgeSessionHooks();
    if (aborted()) return abortResult('fresh_otp_send');
    if (!otpReq2?.success) {
      return _classifyOtpSendFailure(otpReq2, phone, {
        failKind: 'failed_fresh_otp_send',
        stage: 'fresh_otp_send',
      });
    }

    const round3 = await grabAndVerifyRound({
      userId, phone, deviceIds, seen: seen3, waitCfg, report: say, shouldAbort, shouldSkip,
      waitOtp, sourceLabel,
      waitText: section('⏳ Fresh OTP Wait — Step 3/3', [
        `📱 <b>Number:</b> <code>${esc(phone)}</code>`,
        sub(telegramMode
          ? `Fresh registration OTP — Hermes card par Refresh dabate hue naya OTP check kar raha hoon (${otpWaitSeconds}s)…`
          : 'Fresh registration OTP — inbox live poll kar raha hoon…'),
      ].join('\n')),
    });
    if (round3.status !== 'ok') return mapVerify(round3, 'failed_fresh_otp_miss');

    if (aborted()) return abortResult('after-fresh-verify');
    const freshAcc = round3.account;
    syncCloudVaultNow(getDb()).catch(() => {});
    if (markUsed) {
      markLedger(phone, 'success', { accountKey: freshAcc.accountKey, kind: 'after-delete' });
      await markPoolStatus(entry, 'used');
    }
    await pushSessionToShopStock({ accountKey: freshAcc.accountKey, phone, report: say });
    return {
      ok: true, kind: 'fresh_after_delete', phone,
      accountKey: freshAcc.accountKey, account: freshAcc,
    };
  } catch (err) {
    if (aborted()) return abortResult('exception');
    console.error('[Pipeline]', err?.stack || err?.message);
    return { ok: false, kind: 'failed_exception', phone, reason: String(err?.message || err) };
  } finally {
    if (telegramMode) discardCurrentTelegramNumber(phone);
  }
}

// ---------------------------------------------------------------------------
// 🌍 SWIGGY WORLD BOT PIPELINE — @SwiggyByWorldBot clicker
//
// Yahan Swiggy API / proxy / WAF solver kuch nahi. Flow:
//   1) World bot se OTP Login → bot khud Swiggy OTP bhejta hai
//   2) OTP Firebase inbox se aata hai (wahi device jisse number aaya)
//   3) Naam poochha gaya   → NAYA account → JSON file → bot DB me save
//      Naam nahi poochha   → PURANA account:
//        Order Hub → account → Delete Account → Delete OTP → deleted
//        → OTP Login dobara (ab naam poochhega) → fresh JSON
//   4) Best-effort: Switch Accounts → account → Permanently Logged Out
//   5) JSON owner ko .json file ke roop me jata hai (engine ka sendSession)
//
// Outcomes wahi hain jo engine samajhta hai: fresh_new / fresh_after_delete,
// one-shot OTP failures, skipped_delete_blocked, deferred_*.
// ---------------------------------------------------------------------------
export async function processSingleNumberViaWorldBot({
  userId = 'autopilot',
  entry,
  report = null,
  otpCfg = {},
  shouldAbort = null,
  shouldSkip = null,
  markUsed = true,
  // 📤 JSON file worker bot (isi chat) par bhejne ka rasta — engine deta hai
  // (fresh-bot ka ui.sendSession). Pipeline khud await karta hai, taaki logout
  // file bhejne ke BAAD hi ho (owner ka rule), aur engine dobara na bheje.
  sendSession = null,
} = {}) {
  const phone = normalizeWorldPhone(entry?.phone);
  if (!phone) return { ok: false, kind: 'failed_bad_entry', phone: '', reason: 'Entry me phone nahi hai' };

  const deviceIds = entry?.deviceId ? [entry.deviceId] : null;
  // Numbers Hermes/Hathi/Firebase — teeno se aa sakte hain. OTP bhi wahin se.
  const telegramMode = isTelegramOtpEntry(entry, otpCfg);
  const say = async (text) => { if (report) { try { await report(text); } catch {} } };
  const skipRequested = () => {
    try { return Boolean(shouldSkip?.()); } catch { return false; }
  };
  const aborted = () => Boolean(skipRequested() || (shouldAbort && shouldAbort()));
  const abortResult = (stage) => ({
    ok: false,
    kind: skipRequested() ? 'manual_skip' : 'aborted',
    phone,
    stage,
    manualSkip: skipRequested(),
    reason: skipRequested() ? 'Owner ne current number SKIP kar diya' : '',
    viaWorldBot: true,
  });

  if (markUsed) {
    const cooldown = getExtractedNumberCooldown(phone);
    if (cooldown.blocked) {
      return {
        ok: false,
        kind: 'deferred_number_cooldown',
        phone,
        reason: `Ye number pehle extract/send ho chuka hai — ${extractedNumberCooldownDays()}-day cooldown chal raha hai`,
        viaWorldBot: true,
      };
    }
  }

  const worldCfg = worldBotConfig();
  const waitMs = Number(otpCfg.waitMs ?? 3_000);
  // ⏱ Do ALAG budgets — owner ne saaf kaha: "number ki life 20 second nahi".
  //   • 20s  = bot ke screen par "OTP Sent" confirm hone ka budget
  //            (worldBotLogin → waitForOtpSent)
  //   • inbox = OTP SOURCE (Hermes/Firebase) me code aane ka intezaar — ye
  //            number ki jaan nahi, isliye 90s default (env se badla ja sakta).
  const worldOtpInboxMs = Math.min(
    180_000,
    Math.max(30_000, Number(
      otpCfg.worldOtpInboxTimeoutMs
      ?? process.env.SWIGGY_WORLD_OTP_INBOX_TIMEOUT_MS
      ?? 90_000
    ) || 90_000)
  );
  const timeoutMs = worldOtpInboxMs;
  const pollMs = Number(otpCfg.pollMs ?? 1_500);
  const acceptAnyAfterMs = Math.min(15_000, Math.floor(worldOtpInboxMs / 2));
  const telegramTimeoutMs = worldOtpInboxMs;
  // 🔄 Owner: "OTP Sent ke baad OTP bot me har second REFRESH dabao, 20s me
  // OTP aa jaye to copy karke world bot me do." Isliye world-bot flow me
  // refresh 1s par (purana 2.5s).
  const telegramRefreshMs = Math.max(
    800,
    Number(process.env.SWIGGY_OTP_REFRESH_MS ?? otpCfg.telegramOtpRefreshMs ?? 1_000) || 1_000
  );

  // Har OTP round ka apna baseline: purana SMS/OTP kabhi reuse na ho.
  // 🔖 Watermark = number/delete-trigger bhejne se THIK PEHLE ka OTP state.
  // Iske baad aaya ya edit hua code hi is number ka OTP hai — isliye jaldi
  // (2s me) aa gaya OTP bhi miss nahi hota.
  const makeOtpWatermark = () => async () => {
    if (telegramMode) {
      try { return await captureTelegramOtpWatermark(phone); } catch { return null; }
    }
    try { return await snapshotSeenOtpState(phone, { deviceIds }); } catch { return null; }
  };

  const makeOtpProvider = () => async (ctx = {}) => {
    if (aborted()) return { code: '', aborted: true };
    if (telegramMode) {
      // Pipeline ka diya watermark pehle; na ho to abhi ka state.
      let baseline = ctx?.watermark || null;
      if (!baseline) {
        try { baseline = await captureTelegramOtpWatermark(phone); } catch {
          try { baseline = await snapshotTelegramOtpState(phone); } catch {}
        }
      }
      const res = await waitForTelegramOtpCode(phone, {
        waitMs: 0,
        timeoutMs: telegramTimeoutMs,
        refreshMs: telegramRefreshMs,
        acceptAnyAfterMs,
        baseline,
        shouldAbort,
      });
      return res || { code: '' };
    }
    let seen = ctx?.watermark || null;
    if (!seen) {
      try { seen = await snapshotSeenOtpState(phone, { deviceIds }); } catch {}
    }
    const res = await waitForOtpCode(phone, {
      waitMs,
      timeoutMs,
      pollMs,
      acceptAnyAfterMs,
      excludeIds: seen || undefined,
      sinceTs: Date.now() - 30_000,
      deviceIds,
      shouldAbort,
    });
    return res || { code: '' };
  };

  const db = getDb();
  const existingKey = findAccountKeyByPhone(db.config?.accounts || {}, phone) || '';
  const existingName = existingKey ? (db.config.accounts[existingKey]?.name || existingKey) : '';
  // 🅰️ Owner ka naam rule: mobile ke pehle 5 digit → alphabetic (0 → x).
  const autoName = swiggyNameFromPhone(phone);

  // 🗂 + 📤 + 🚪 Owner ka aakhri hissa (Task T):
  //   login OK → JSON ka "starting se ending tak" hissa → EK file
  //   → wahi file worker bot (isi chat) par → 10 poore hone par stock
  //   → file bhejne ke BAAD world bot par Permanently Log Out.
  // Naya number / naya OTP card yahan kabhi nahi aata — jo number delete hua
  // wahi login hota hai, aur file usi ka JSON hota hai.
  const saveWorldSession = async (result, kind, botCfg = null) => {
    // 📤 Owner ka Part 5–6: JSON ka asli source bot ka "Export Login JSON"
    // DOCUMENT hai (swiggy-login-3.json), na ki chat ka text. Login se JSON
    // mil gaya ho aur export bhi available ho to document ko tarjeeh dete hain
    // (wahi file aage jaati hai, naam bhi bot ka). Export na mile/chale to
    // login ke JSON par wahi purana rasta chalta hai — number nahi jalta.
    const exportEnabled = String(botCfg?.exportJson ?? process.env.SWIGGY_WORLD_EXPORT_JSON ?? '1') !== '0';
    let exported = result?.export && result.export.ok ? result.export : null;
    if (!exported && exportEnabled) {
      try {
        const out = await worldBotExportLoginJson({
          phone,
          shouldAbort,
          config: {
            ...(botCfg || worldCfg),
            exportTimeoutMs: Number(process.env.SWIGGY_WORLD_EXPORT_TIMEOUT_MS || 0) || undefined,
          },
        });
        if (out?.ok) {
          exported = out;
          console.log(`[Pipeline] 📤 Export Login JSON mila: ${out.fileName} (${out.bytes} bytes${out.viaDocument ? ', asli document' : ', text'})`);
        } else {
          console.warn(`[Pipeline] 📤 Export Login JSON skip (${out?.kind}): ${String(out?.reason || '').slice(0, 160)} — login ke JSON se file banegi`);
        }
      } catch (e) {
        console.warn('[Pipeline] 📤 Export Login JSON fail:', String(e?.message || e).slice(0, 160));
      }
    }
    const imported = importSessionJson(exported?.text || result.jsonText);
    if (!imported?.success) {
      return {
        ok: false,
        kind: 'failed_bad_entry',
        phone,
        reason: imported?.message || 'World Bot ka JSON parse nahi hua',
        viaWorldBot: true,
      };
    }
    syncCloudVaultNow(getDb()).catch(() => {});

    // 📄 File ka text: bot ne jo JSON diya uska pehla `{` se aakhri `}` tak.
    // (JSON na mile to DB export — warna file hi khali chali jati.)
    let fileText = sessionFileText(exported?.text || result.jsonText);
    if (!fileText) {
      try { fileText = sessionFileText(getSessionExportJson(imported.key)); } catch {}
    }
    // Bot ka apna file naam ("swiggy-login-3.json") diya ho to wahi file banti
    // hai — owner ko wahi naam dikhna chahiye jo bot ne bheja tha.
    const file = fileText
      // Disk par naam unique (warna do accounts ki "swiggy-login-3.json" ek
      // dusre ko overwrite kar deti) — par Telegram par bot ka hi naam jaata hai.
      ? writeSessionFile({
        phone,
        accountKey: imported.key,
        text: fileText,
        name: exported?.fileName ? `${imported.key}-${exported.fileName}` : '',
      })
      : { ok: false, kind: 'no-json' };
    if (file.ok) console.log(`[Pipeline] 🗂 JSON file bani: ${file.name} (${file.bytes} bytes) → ${file.path}`);

    if (markUsed) {
      markLedger(phone, 'success', { accountKey: imported.key, kind: kind === 'new' ? 'new' : 'after-delete' });
      await markPoolStatus(entry, 'used');
    }

    // 📤 Worker bot par file — await, taaki "bhej diya" ka asli saboot mile
    // aur logout iske BAAD ho. Fail par ek retry; phir bhi fail to engine
    // (tally) apna purana rasta try karega — double send nahi hoga kyunki
    // sessionSent false rahega.
    let sessionSent = false;
    let sendReason = '';
    if (fileText && typeof sendSession === 'function') {
      for (let attempt = 1; attempt <= 2 && !sessionSent; attempt += 1) {
        try {
          const out = await sendSession({
            phone,
            accountKey: imported.key,
            kind: kind === 'new' ? 'fresh_new' : 'fresh_after_delete',
            account: imported.accountObj || getDb().config.accounts?.[imported.key] || null,
            jsonText: fileText,
            fileName: exported?.fileName || (file.ok ? file.name : ''),
            // 📤 Yahan se pata chalta hai ki file bot ke export document se
            // bani ya login ke JSON text se (owner ke Part 45 ka record).
            source: exported ? (exported.viaDocument ? 'export-document' : 'export-text') : 'login-json',
            bytes: file.ok ? file.bytes : 0,
            // 📎 Bot ke document ke asli bytes (text se dobara banane ki
            // zaroorat nahi — owner Part 43: file hi jaaye).
            buffer: exported?.buffer && Buffer.isBuffer(exported.buffer) && exported.buffer.length ? exported.buffer : null,
            note: attempt > 1 ? 'Dobara try — pehli baar file attach nahi hui thi.' : '',
          });
          sessionSent = out !== false;
          if (!sessionSent) sendReason = 'attach fail';
        } catch (e) {
          sendReason = String(e?.message || e).slice(0, 120);
          console.warn('[Pipeline] worker-bot JSON send:', sendReason);
        }
        if (!sessionSent && attempt < 2) await new Promise((r) => setTimeout(r, 1_500));
      }
    } else if (!fileText) {
      sendReason = 'JSON text hi nahi mila';
    } else {
      sendReason = 'sendSession available nahi (engine ka UI missing)';
    }
    await say(sessionSent
      ? section('📤 Worker Bot — JSON File Bhej Di', [
        `📱 <b>Number:</b> <code>${esc(phone)}</code> · 👤 <code>${esc(imported.key)}</code>`,
        `🗂 File: <code>${esc(file.ok ? file.name : 'json')}</code>${file.ok ? ` · ${file.bytes} bytes` : ''}`,
        '→ Ab daba kar logout kar raha hoon (file ja chuki hai).',
      ].join('\n'))
      : section('⚠️ Worker Bot — File Nahi Gayi', [
        `📱 <b>Number:</b> <code>${esc(phone)}</code> · 👤 <code>${esc(imported.key)}</code>`,
        `↳ Wajah: ${esc(sendReason || 'attach fail')}`,
        sub('JSON bot DB me safe hai — engine dobara bhejne ki koshish karega.'),
      ].join('\n')));

    // 🚪 File bhejne ke BAAD logout (owner ka rule). Fail ho to JSON par
    // koi asar nahi — sirf log/card me sach dikhta hai.
    let loggedOut = false;
    let logoutReason = '';
    if (sessionSent) {
      try {
        const out = await worldBotPermanentLogout({ phone, shouldAbort, config: botCfg || worldCfg });
        loggedOut = Boolean(out?.ok);
        logoutReason = String(out?.reason || out?.kind || '');
        if (!loggedOut) console.warn(`[Pipeline] logout (send ke baad) skip: ${logoutReason}`);
      } catch (e) {
        logoutReason = String(e?.message || e).slice(0, 140);
        console.warn('[Pipeline] logout (send ke baad):', logoutReason);
      }
    }

    // 📦 10 poore ho gaye → stock (@its_shop_bot) me bhi wahi JSON files.
    const stock = await pushSessionToShopStock({
      accountKey: imported.key,
      phone,
      report: say,
      json: fileText || null,
    });
    const stockPending = Number(stock?.pending ?? shopStockStatus().pending) || 0;

    return {
      ok: true,
      kind: kind === 'new' ? 'fresh_new' : 'fresh_after_delete',
      phone,
      accountKey: imported.key,
      account: imported.accountObj || getDb().config.accounts?.[imported.key] || null,
      viaWorldBot: true,
      // engine in do flags se duplicate send/logout nahi karta
      sessionSent,
      sessionFile: file.ok ? file.name : '',
      sessionSource: exported ? (exported.viaDocument ? 'export-document' : 'export-text') : 'login-json',
      sessionFilePath: file.ok ? file.path : '',
      sessionBytes: file.ok ? file.bytes : 0,
      sendReason: sessionSent ? '' : sendReason,
      loggedOut,
      logoutReason: loggedOut ? '' : logoutReason,
      stockPending,
    };
  };

  const mapLoginFailure = (res, stage) => {
    const kind = String(res?.kind || '');
    if (kind === 'aborted') return abortResult(stage);
    // Setup problem (spare Telegram session missing/dead) = config issue, not
    // number issue. Engine ise alag handle karta hai (batch clear message ke
    // saath rukta hai, numbers jalte nahi).
    // 🔌 Telegram socket disconnect ("Cannot send requests while
    // disconnected") — na number ki galti, na bot ki. Batch ruk kar batata
    // hai, number jalta nahi (pehle ye `deferred_swiggy_transient` ban kar
    // number retire kar deta tha).
    if (kind === 'worldbot_offline' || /cannot send requests while disconnected|telegram client disconnect|client (is )?not connected|connection closed/i.test(String(res?.reason || ''))) {
      return {
        ok: false,
        kind: 'worldbot_offline',
        phone,
        stage: 'worldbot_offline',
        reason: `Telegram client disconnect ho gaya tha (${String(res?.reason || 'socket down').slice(0, 160)}) — number bachaya, batch ruk raha hoon. Reconnect ke baad dobara START dabao.`,
        viaWorldBot: true,
        switchBot: false,
      };
    }
    if (kind === 'worldbot_setup' || /session authorized nahi|setup missing|api_id|api_hash|login chal raha|telegram account|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED/i.test(String(res?.reason || ''))) {
      return {
        ok: false,
        kind: 'worldbot_setup',
        phone,
        stage: 'worldbot_setup',
        reason: String(res.reason || 'Telegram session setup pending').slice(0, 220),
        viaWorldBot: true,
      };
    }
    const botTag = `@${res?.username || currentWorldBotUsername()}`;
    if (kind === 'failed_invalid_number') {
      return {
        ok: false, kind: 'failed_otp_send', phone, stage: 'worldbot_number',
        otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        reason: res.reason || 'World Bot ne number invalid bataya', viaWorldBot: true,
      };
    }
    // ⏱ 20s me OTP nahi aaya → number SKIP, bot wahi rahega (owner rule:
    // bina wajah bot switch bilkul nahi).
    if (kind === 'failed_otp_miss') {
      return {
        ok: false, kind: 'failed_otp_miss', phone, stage: 'otp_wait',
        otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        reason: res.reason || `${botTag}: OTP inbox me ${Math.round(worldOtpInboxMs / 1000)}s me code nahi aaya — number skip (bot wahi)`,
        viaWorldBot: true, switchBot: false,
      };
    }
    // OTP aa gaya par bot ne accept nahi kiya / bhejne me dikkat → number
    // aage, bot wahi.
    if (kind === 'failed_otp_verify') {
      return {
        ok: false, kind: 'failed_otp_verify', phone, stage: 'otp_verify',
        otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        reason: res.reason || `${botTag} ne OTP accept nahi kiya`,
        viaWorldBot: true, switchBot: false,
      };
    }
    // ❌ Swiggy ne khud OTP bhejne se mana kiya ("account suspended" /
    // "login attempts exceeded") → ye NUMBER ka faisla hai: retry nahi,
    // bot bhi nahi badalta.
    if (kind === 'number_blocked') {
      try {
        markLedger(phone, 'skipped', {
          reason: String(res?.reason || 'Swiggy ne OTP block kiya').slice(0, 160),
          kind: 'worldbot-blocked',
        });
      } catch {}
      return {
        ok: false, kind: 'failed_otp_send', phone, stage: 'worldbot_otp_send',
        otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        code: res?.code || 'WORLDBOT_BLOCKED',
        reason: res?.reason || `${botTag} ne OTP bhejne se mana kiya`,
        viaWorldBot: true, switchBot: false,
      };
    }
    // 🔤 Naam accept nahi hua / JSON miss — account ban chuka hai, number
    // turant retire nahi hota (engine ise agle run me wahi number de sakta hai).
    if (kind === 'name_rejected' || kind === 'no-json') {
      return {
        ok: false,
        kind: 'deferred_swiggy_transient',
        phone,
        code: kind === 'name_rejected' ? 'WORLDBOT_NAME_REJECTED' : 'WORLDBOT_JSON_MISSING',
        stage: 'worldbot_name',
        reason: `${botTag}: ${res?.reason || (kind === 'name_rejected' ? 'naam accept nahi hua' : 'JSON nahi mila')} — /start nahi bheja, bot wahi`,
        viaWorldBot: true,
        switchBot: false,
      };
    }
    // ❌ Bot ne login khud cancel kar diya (OTP send hi nahi hua) — number
    // skip, bot wahi.
    if (kind === 'login_cancelled') {
      return {
        ok: false, kind: 'failed_otp_send', phone, stage: 'worldbot_otp_send',
        otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        code: 'WORLDBOT_LOGIN_CANCELLED',
        reason: res.reason || `${botTag} ne login cancel kar diya`,
        viaWorldBot: true, switchBot: false,
      };
    }
    // ✅ Sirf YAHAN bot badalta hai: bot OTP bhej hi na paye ya queue me
    // 20s se zyada atka reh jaye.
    if (kind === 'failed_otp_send' || kind === 'queued_timeout' || kind === 'bot_unreachable') {
      return {
        ok: false, kind: 'failed_otp_send', phone, stage: 'worldbot_otp_send',
        otpFailure: true, otpAttemptConsumed: true, otpAttempts: 1,
        code: kind === 'queued_timeout' ? 'WORLDBOT_QUEUE' : (res?.code || 'WORLDBOT_SEND'),
        reason: res.reason || `${botTag} OTP bhej nahi paya`,
        viaWorldBot: true, switchBot: true,
      };
    }
    // Baaki flow atka (button/JSON/naam) = number ka faisla, bot nahi badalta.
    return {
      ok: false,
      kind: 'deferred_swiggy_transient',
      phone,
      code: res?.code || 'WORLDBOT',
      reason: `WorldBot ${botTag}: ${res?.reason || 'flow fail'}`,
      viaWorldBot: true,
      switchBot: false,
    };
  };

  // Ek bot par poora flow (login → new/old → delete → fresh → logout).
  const runFlowOnBot = async (botUsername) => {
    const cfg = { ...worldCfg, username: botUsername };

    await say(section('🌍 World Bot — Login Shuru', [
      `📱 <b>Number:</b> <code>${esc(phone)}</code>`,
      `🤖 Bot: <code>@${esc(botUsername)}</code>`,
      telegramMode
        ? '→ Number + OTP OTP-bot chat se · account Swiggy World Bot se banega'
        : '→ /start → Login → OTP Login → number → OTP (Firebase inbox se)',
      existingKey ? sub('Is number ka purana saved account hai — bot naam na poochhe to delete flow chalega.') : '',
    ].filter(Boolean).join('\n')));
    if (aborted()) return abortResult('before-login');

    // ---- Step 1: World bot se login (bot khud OTP bhejta hai) ----
    const loginOnce = (fresh = false) => worldBotLogin({
      phone,
      otpProvider: makeOtpProvider(),
      otpWatermark: makeOtpWatermark(),
      // 👤 Owner ka naam rule (2026-11-09): har account ka default naam
      // "Sudhani Kumar" — bot "New Account Detected" bole to yahi jaata hai.
      // (Fallback candidates world bot khud rakhta hai: digit-mapping etc.)
      nameProvider: async () => WORLD_BOT_DEFAULT_NAME || swiggyNameFromPhone(phone) || existingName || getNextAutoUserName(),
      report: say,
      shouldAbort,
      config: cfg,
      fresh,
    });
    let first = await loginOnce();
    // ⏱ OTP accept ho gaya par bot ka JSON/naam ka jawab Telegram flood wait me
    // late aaya — ye number ka fail NAHI hai. Wahi number par ek aur try
    // (Main Menu → Login → OTP Login → wahi number), naya number/card nahi.
    //
    // 🔤 Naam ka step bhi yahin aata hai: naam reject ho ya JSON miss ho jaye
    // to bhi WAHI number — `/start` bhej kar World Bot reset karna galat hai
    // (owner: "naam enter nahi hota aur /start chala jata hai").
    if (!first.ok && ['login_result_timeout', 'name_rejected', 'no-json'].includes(String(first.kind))) {
      await say(section(first.kind === 'name_rejected'
        ? '🔤 Naam Accept Nahi Hua — Wahi Number Dobara'
        : '⏳ Login Ka Jawab Late — Wahi Number Dobara', [
        `📱 <code>${esc(phone)}</code> · @${esc(botUsername)}`,
        first.kind === 'name_rejected'
          ? '→ Bot ne naam accept nahi kiya — naya number nahi, /start nahi.'
          : '→ Bot ka jawab Telegram flood wait me late aaya (OTP accept ho gaya tha) — number skip nahi kar raha.',
        '→ Ab wahi number dobara: pehle bot ka late jawab dekha jayega (naam/JSON).',
        '→ /start aur Cancel tab tak <b>band</b> hain — warna World Bot "Login Cancelled" de deta hai.',
      ].join('\n')));
      first = await loginOnce(true);
    }
    if (!first.ok) return mapLoginFailure(first, 'worldbot_login');
    if (aborted()) return abortResult('after-login');

    // 🆕 Naya account — naam poochha gaya → seedha save + JSON file
    if (first.askedName) {
      await say(section('🆕 World Bot — Naya Account (naam poochha)', [
        `📱 <code>${esc(phone)}</code> · @${esc(botUsername)} · JSON aa gaya, save kar raha hoon…`,
      ].join('\n')));
      return saveWorldSession(first, 'new', cfg);
    }

    // ---- ♻️ Purana account — delete → phir fresh login ----
    await say(section('♻️ World Bot — Purana Account Mila', [
      `📱 <code>${esc(phone)}</code> · @${esc(botUsername)}`,
      '→ Bot ne naam <b>nahi</b> poochha = account purana hai.',
      '→ Order Hub → account → Delete Account → Delete OTP → phir fresh login.',
    ].join('\n')));
    if (aborted()) return abortResult('before-delete');

    const deleteOnce = () => worldBotDeleteAccount({
      phone,
      otpProvider: makeOtpProvider(),
      otpWatermark: makeOtpWatermark(),
      report: say,
      shouldAbort,
      config: cfg,
    });
    let del = await deleteOnce();

    // ⏱ Delete ka jawab 45s+90s ke andar nahi aaya (Telegram flood wait ne
    // read sula diye). Ye "delete blocked" NAHI hai — number skip karna
    // galat hoga (owner: "jis number ko delete kiya usko login karna hai").
    // Wahi number se state check:
    //   • naam poochha  = account delete ho chuka → seedha file/send/logout
    //   • naam nahi     = account zinda → delete dobara (usi number par)
    const deleteStateUnknown = !del.ok && [
      'delete_result_timeout',
      'delete_account_not_listed',
      'delete_button_missing',
      'delete_failed',
    ].includes(String(del.kind || ''));
    if (deleteStateUnknown) {
      await say(section('⏳ Delete Ka Jawab Late — Wahi Number Se Check', [
        `📱 <code>${esc(phone)}</code> · @${esc(botUsername)}`,
        '→ Delete ka jawab Telegram flood wait me chhup gaya — number skip nahi kar raha.',
        '→ Ab Login → OTP Login → <b>wahi number</b>: naam poochha = delete ho chuka, nahi poochha = delete baaki.',
      ].join('\n')));
      const probe = await loginOnce(true);
      if (aborted()) return abortResult('delete_timeout_probe');
      if (probe.ok && probe.askedName) {
        console.log('[WorldBot] 🕰 delete ka jawab late — account delete ho chuka (naam poochha)');
        if (existingKey) {
          try { deleteAccount(existingKey, { purgeVault: true }); } catch (e) { console.warn('[Pipeline] worldbot purge (late):', e?.message); }
          syncCloudVaultNow(getDb()).catch(() => {});
        }
        return saveWorldSession(probe, 'after-delete', cfg);
      }
      if (probe.ok && !probe.askedName) {
        console.log('[WorldBot] 🕰 account abhi zinda — delete dobara (usi number par)');
        del = await deleteOnce();
      } else if (!probe.ok) {
        // Probe bhi late/fail — ab is number ko ledger me "skipped" mat likho
        // (7-day cooldown bhi na lage), taaki agle round me wahi number aaye.
        return {
          ok: false,
          kind: 'deferred_swiggy_transient',
          phone,
          code: 'WORLDBOT_LATE_REPLY',
          reason: `${botUsername}: delete/probe ka jawab late — number skip nahi kiya (agle round me wahi number)`,
          viaWorldBot: true,
          switchBot: false,
        };
      }
    }

    if (!del.ok) {
      if (del.kind === 'aborted') return abortResult('delete');
      // ⛔ "Account delete nahi ho sakta — user charges present": fresh account
      // is number par ban hi nahi sakta. Bot ne already Main Menu → Switch
      // Account → woh ID → Permanently Log Out kar diya hai; ab naya number.
      if (del.kind === 'delete_blocked_charges') {
        if (markUsed) {
          markLedger(phone, 'skipped', { reason: del.reason || 'delete blocked (charges/dues)', kind: 'worldbot-delete-blocked' });
          await markPoolStatus(entry, 'skipped');
        }
        return {
          ok: false,
          kind: 'skipped_delete_blocked',
          stage: 'worldbot_delete',
          code: 'DELETE_CHARGES',
          phone,
          reason: `${del.reason || 'Account delete nahi ho sakta (charges/dues)'} — is number par fresh account nahi ban sakta`
            + `${del.loggedOut ? ' · bot se account permanently log out kar diya' : ''} · naya number le raha hoon`,
          viaWorldBot: true,
          switchBot: false,
        };
      }
      if (del.kind === 'deferred_delete_otp_miss' || del.kind === 'delete_otp_rejected') {
        if (markUsed) markLedger(phone, 'deferred', { reason: del.reason || 'delete OTP miss', kind: 'worldbot-delete' });
        return {
          ok: false,
          kind: 'deferred_delete_otp_miss',
          phone,
          stage: 'delete_otp_wait',
          otpFailure: true,
          otpAttemptConsumed: true,
          otpAttempts: 1,
          reason: del.reason || 'Delete OTP nahi mila / accept nahi hua',
          viaWorldBot: true,
          switchBot: false,
        };
      }
      if (markUsed) {
        markLedger(phone, 'skipped', { reason: del.reason || 'worldbot delete blocked', kind: 'worldbot-delete' });
        await markPoolStatus(entry, 'skipped');
      }
      // Bot hi na mile to is number ko dobara try nahi karte, par agli baar
      // ke liye bot rotate kar dete hain (bot ki galti, number ki nahi).
      const rotateOnly = del.kind === 'bot_unreachable';
      return {
        ok: false,
        kind: del.kind === 'bot_unreachable' ? 'bot_unreachable' : 'skipped_delete_blocked',
        phone,
        reason: del.reason || `World Bot delete fail (${del.kind})`,
        viaWorldBot: true,
        switchBot: false,
        rotateOnly,
      };
    }

    // Bot side delete OK — apne DB/vault se bhi purana account hatao.
    if (existingKey) {
      try { deleteAccount(existingKey, { purgeVault: true }); } catch (e) { console.warn('[Pipeline] worldbot purge:', e?.message); }
      syncCloudVaultNow(getDb()).catch(() => {});
    }
    if (aborted()) return abortResult('after-delete');

    // ---- Fresh login (ab naam poochhna chahiye) ----
    // 🔁 Owner ka rule: yahan NA naya number, na OTP bot se naya card. Jo
    // number delete hua wahi dobara Login → OTP Login → OTP par jaata hai.
    await say(section('✅ World Bot — Delete Ho Gaya — Wahi Number Login', [
      `📱 <code>${esc(phone)}</code> · @${esc(botUsername)}`,
      '→ Main Menu → Login → OTP Login → <b>wahi number</b> → OTP → naam (is baar naya account banega).',
      '→ Naya number / naya OTP card nahi — OTP isi number ke card se.',
      autoName ? `📛 Naam: <code>${esc(autoName)}</code> (number ke pehle 5 digit → a–i, 0 → x)` : '',
      '→ JSON aa gaya to file banakar worker bot par bhej denge, phir logout.',
    ].filter(Boolean).join('\n')));
    // ⏱ Yahi rule fresh login par bhi: jawab late aaya to wahi number dobara
    // (delete to ho chuka hai, sirf bot ka JSON late hai).
    let again = await loginOnce(true);
    if (!again.ok && ['login_result_timeout', 'name_rejected', 'no-json'].includes(String(again.kind))) {
      await say(section('⏳ Fresh Login Ka Jawab Late — Wahi Number Dobara', [
        `📱 <code>${esc(phone)}</code> · @${esc(botUsername)}`,
        '→ Account delete ho chuka hai; bot ka JSON late aaya — wahi number dobara.',
      ].join('\n')));
      again = await loginOnce(true);
    }
    if (!again.ok) return mapLoginFailure(again, 'worldbot_fresh_login');
    if (!again.askedName) {
      if (markUsed) {
        markLedger(phone, 'skipped', { reason: 'delete ke baad bhi account purana lag raha hai', kind: 'worldbot' });
        await markPoolStatus(entry, 'skipped');
      }
      return {
        ok: false,
        kind: 'skipped_delete_blocked',
        phone,
        reason: 'Delete ke baad bhi World Bot ne naam nahi poochha — account abhi bhi purana hai',
        viaWorldBot: true,
      };
    }

    // 🗂 file → 📤 worker bot → 🚪 logout → 📦 stock (saveWorldSession ke andar)
    return saveWorldSession(again, 'after-delete', cfg);
  };

  // 🔁 BOT FAILOVER — owner ka final rule: ek hi bot par kaam. Bot SIRF tab
  // badalta hai jab wo OTP bhej hi na paye (ya queue 20s se zyada le jaye).
  // OTP 20s me nahi aaya / OTP galat / delete fail → number aage, bot wahi.
  // Ek number par max `min(pool, 3)` bots (poora pool ek number par nahi).
  const bots = listWorldBotUsernames();
  const maxTries = Math.max(1, Math.min(bots.length, 3));
  let lastResult = null;
  try {
    for (let round = 0; round < maxTries; round++) {
      if (aborted()) return abortResult('before-worldbot');
      const botUsername = currentWorldBotUsername();
      const result = await runFlowOnBot(botUsername);
      if (result?.ok) return result;
      lastResult = result;

      // rotateOnly = is number par retry nahi, bas agle number ke liye bot
      // badal do (jaise delete ke waqt bot hi na mile).
      if (result?.rotateOnly) {
        rotateWorldBot(`${result.kind}: ${result.reason || ''}`.slice(0, 140));
        return result;
      }
      const canSwitch = shouldSwitchWorldBot(result) && round + 1 < maxTries;
      if (!canSwitch) {
        // Owner rule: bina OTP-send fail / queue-timeout ke bot NAHI badalta.
        return result;
      }

      const nextBot = rotateWorldBot(`${result.kind}: ${result.reason || ''}`.slice(0, 140));
      await say(section('🔁 World Bot Switch', [
        `› <code>@${esc(botUsername)}</code> par error aaya — usi par atke nahi rehna.`,
        result.reason ? `<blockquote>${esc(String(result.reason).slice(0, 180))}</blockquote>` : '',
        `› Ab <code>@${esc(nextBot)}</code> par try (${round + 2}/${maxTries}) — sab bots same hain.`,
        sub('Bina error ke bot switch nahi hota; jo bot chal jaye wahi active rehta hai.'),
      ].filter(Boolean).join('\n')));
    }
    return lastResult;
  } catch (err) {
    if (aborted()) return abortResult('exception');
    console.error('[Pipeline/WorldBot]', err?.stack || err?.message);
    return {
      ok: false,
      kind: 'deferred_swiggy_transient',
      phone,
      code: 'WORLDBOT_EXCEPTION',
      reason: `WorldBot: ${String(err?.message || err).slice(0, 180)}`,
      viaWorldBot: true,
      switchBot: true,
    };
  }
}
