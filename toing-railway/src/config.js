import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const APP_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_TOING_BASE_URL = 'https://storelex.store/toing_web';
export const DEFAULT_TOING_ACCESS_KEY = 'TNG-6BMI-SHBL-OOLY';
export const DEFAULT_MAX_SLOTS = 50;

function envInt(env, key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function envBool(env, key, fallback = false) {
  const raw = String(env?.[key] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return fallback;
}

export function parseCsvList(raw = '') {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseOwnerIds(raw = '') {
  const ids = parseCsvList(raw)
    .map((s) => s.replace(/\D/g, ''))
    .filter(Boolean);
  return [...new Set(ids)];
}

// 🛒 Zepto Pro built-in key — owner ki di hui default. Blinkit ke BLKP ki
// tarah built-in chalti hai, taaki provider ON karte hi OTP jaye.
export const ZEPTO_DEFAULT_ACCESS_KEY = 'ZPT-BW9Z-PLMB-1H1W-9HSD';

export function loadConfig(env = process.env) {
  const dataDir = env.DATA_DIR
    ? path.resolve(env.DATA_DIR)
    : path.join(APP_ROOT, 'data');

  const ownerIds = parseOwnerIds(env.OWNER_IDS || env.OWNER_ID || '6484999726');
  const toingKeys = parseCsvList(env.TOING_ACCESS_KEYS || env.TOING_ACCESS_KEY || DEFAULT_TOING_ACCESS_KEY);

  return {
    botToken: String(env.BOT_TOKEN || '').trim(),
    ownerIds,
    primaryOwnerId: ownerIds[0] || '',
    dataDir,
    dbPath: path.join(dataDir, 'toing.db'),
    sessionsDir: path.join(dataDir, 'sessions'),
    seedUsedNumbersFile: env.USED_NUMBERS_SEED_FILE
      ? path.resolve(env.USED_NUMBERS_SEED_FILE)
      : path.join(APP_ROOT, 'seed', 'used-numbers.json'),

    vaultEncryptionKey: String(env.VAULT_ENCRYPTION_KEY || '').trim(),

    telegramApiId: envInt(env, 'TELEGRAM_API_ID', 0, 0),
    telegramApiHash: String(env.TELEGRAM_API_HASH || '').trim(),

    toingBaseUrl: String(env.TOING_PRO_BASE_URL || DEFAULT_TOING_BASE_URL).trim().replace(/\/+$/, ''),
    toingAccessKeys: toingKeys.length ? toingKeys : [DEFAULT_TOING_ACCESS_KEY],
    toingHttpConcurrency: envInt(env, 'TOING_HTTP_CONCURRENCY', 20, 1, 100),

    defaultOtpBot: String(env.DEFAULT_OTP_BOT || 'itryiget').trim().toLowerCase(),
    otpTimeoutMs: envInt(env, 'OTP_TIMEOUT_MS', 30_000, 5_000, 120_000),
    otpRefreshMs: envInt(env, 'OTP_REFRESH_MS', 2_200, 800, 10_000),
    claimTimeoutMs: envInt(env, 'CLAIM_TIMEOUT_MS', 25_000, 4_000, 120_000),
    autoFailoverBots: envBool(env, 'AUTO_FAILOVER_BOTS', false),
    poolRotateThreshold: envInt(env, 'POOL_ROTATE_THRESHOLD', 12, 3, 100),
    skipRegistered: envBool(env, 'SKIP_REGISTERED', false),
    otpTimeoutCooldownMin: envInt(env, 'OTP_TIMEOUT_COOLDOWN_MIN', 10, 0, 1440),

    maxSlots: envInt(env, 'MAX_SLOTS', DEFAULT_MAX_SLOTS, 1, 100),
    bootBatchSize: envInt(env, 'BOOT_BATCH_SIZE', 5, 1, 25),
    bootBatchDelayMs: envInt(env, 'BOOT_BATCH_DELAY_MS', 1_500, 100, 15_000),
    slotStuckTimeoutMs: envInt(env, 'SLOT_STUCK_TIMEOUT_MS', 75_000, 20_000, 300_000),
    slotJitterMinMs: envInt(env, 'SLOT_JITTER_MIN_MS', 250, 0, 10_000),
    slotJitterMaxMs: envInt(env, 'SLOT_JITTER_MAX_MS', 900, 0, 20_000),

    deliveryChatId: String(env.DELIVERY_CHAT_ID || '').trim(),
    deliveryGapMs: envInt(env, 'DELIVERY_GAP_MS', 1_050, 250, 10_000),

    usedCooldownDays: envInt(env, 'USED_COOLDOWN_DAYS', 30, 1, 365),
    claimLockTtlMs: envInt(env, 'CLAIM_LOCK_TTL_MS', 120_000, 30_000, 600_000),
    autoResume: envBool(env, 'AUTO_RESUME', true),
    targetAccountsPerMin: envInt(env, 'TARGET_ACCOUNTS_PER_MIN', 20, 1, 500),

    // Firebase Fresh-Only Mode (toggleable ON/OFF from Telegram UI / /firebase)
    firebaseMode: envBool(env, 'FIREBASE_MODE', false),
    // ── OTP provider ──────────────────────────────────────────────────────
    // 'toing'   = Toing API (default)
    // 'blinkit' = Blinkit Pro (storelex.store/webapp)
    // 'zepto'   = Zepto Pro   (storelex.store/zzbot)
    // Registry me hone par engine/slots usi client par chalte hain.
    otpProvider: String(env.OTP_PROVIDER || 'blinkit_plus').toLowerCase(),
    blinkitBaseUrl: env.BLINKIT_PRO_BASE_URL || 'https://storelex.store/webapp',
    blinkitAccessKey: env.BLINKIT_ACCESS_KEY || '',
    blinkitPlusBaseUrl: env.BLINKIT_PLUS_BASE_URL || 'https://food.thehidden.shop/blinkit',
    blinkitPlusAccessKey: env.BLINKIT_PLUS_ACCESS_KEY || '6484999726',
    swiggyBaseUrl: env.SWIGGY_WEB_BASE_URL || 'https://storelex.store/swiggy_web',
    swiggyAccessKey: env.SWIGGY_ACCESS_KEY || 'SWG-WZEY-9089-69ZS',
    flipkartProxies: parseCsvList(
      env.FLIPKART_PROXY_URLS
      || 'http://res-in-rotate:pgw-cf08083afe0928ca4f48fe2a41411331084aa209d757d454@gw.proxyrise.com:443'
    ),
    flipkartConcurrency: envInt(env, 'FLIPKART_CONCURRENCY', 16, 1, 64),
    // 🛒 Zepto Pro — teesra provider, same pipeline.
    // Owner ka rule: ZPT key HAMESHA yehi built-in default rahegi (Toing TNG /
    // Blinkit BLKP ki tarah). Env ya /setkey se override ho sakti hai.
    zeptoBaseUrl: env.ZEPTO_PRO_BASE_URL || 'https://storelex.store/zzbot',
    zeptoAccessKey: env.ZEPTO_ACCESS_KEY || ZEPTO_DEFAULT_ACCESS_KEY,
    firebaseConcurrency: envInt(env, 'FIREBASE_CONCURRENCY', 12, 1, 30),
    firebaseOtpTimeoutMs: envInt(env, 'FIREBASE_OTP_TIMEOUT_MS', 60_000, 15_000, 180_000),
    // ── BLITZ engine (batch OTP waiting) ──────────────────────────────────
    blitzEnabled: envBool(env, 'BLITZ_ENABLED', true),
    blitzSenders: envInt(env, 'BLITZ_SENDERS', 6, 1, 50),
    blitzMaxPending: envInt(env, 'BLITZ_MAX_PENDING', 40, 1, 500),
    blitzOtpBudgetMs: envInt(env, 'BLITZ_OTP_BUDGET_MS', 45_000, 5_000, 180_000),
    blitzTickMinMs: envInt(env, 'BLITZ_TICK_MIN_MS', 400, 100, 10_000),
    blitzTickMaxMs: envInt(env, 'BLITZ_TICK_MAX_MS', 3_000, 400, 30_000),
    blitzAcceptAnyMs: envInt(env, 'BLITZ_ACCEPT_ANY_MS', 18_000, 0, 60_000),
    // ── FACTORY engine (5-stage parallel pipeline) ────────────────────────
    factoryProbeWorkers: envInt(env, 'FACTORY_PROBE_WORKERS', 6, 1, 60),
    factorySendWorkers: envInt(env, 'FACTORY_SEND_WORKERS', 6, 1, 60),
    factoryReceiveWorkers: envInt(env, 'FACTORY_RECEIVE_WORKERS', 2, 1, 20),
    factoryVerifyWorkers: envInt(env, 'FACTORY_VERIFY_WORKERS', 4, 1, 60),
    factoryExportWorkers: envInt(env, 'FACTORY_EXPORT_WORKERS', 4, 1, 60),
    factoryStockTarget: envInt(env, 'FACTORY_STOCK_TARGET', 80, 5, 5000),
    factoryMaxPending: envInt(env, 'FACTORY_MAX_PENDING', 60, 1, 2000),
    factoryOtpBudgetMs: envInt(env, 'FACTORY_OTP_BUDGET_MS', 45_000, 3_000, 180_000),
    factoryTickMinMs: envInt(env, 'FACTORY_TICK_MIN_MS', 400, 100, 10_000),
    factoryTickMaxMs: envInt(env, 'FACTORY_TICK_MAX_MS', 3_000, 400, 30_000),
    factoryAcceptAnyMs: envInt(env, 'FACTORY_ACCEPT_ANY_MS', 18_000, 0, 60_000),
    // Ek receive tick me kitne tickets parallel poll honge. 2 workers * 20 = 40
    // numbers ek saath — pehle serial tha aur backlog khud ko timeout kar deta tha.
    factoryPollParallel: envInt(env, 'FACTORY_POLL_PARALLEL', 20, 1, 100),
    // Ek ticket ka ek poll kitna lamba chal sakta hai (panel latency se kam).
    factoryPollTicketMs: envInt(env, 'FACTORY_POLL_TICKET_MS', 4_000, 500, 30_000),
    // Queue me bina poll ke baithe ticket ka absolute max (safety valve).
    factoryQueueHardCapMs: envInt(env, 'FACTORY_QUEUE_HARD_CAP_MS', 300_000, 30_000, 900_000),
    // Receive workers: 2 se badha kar 6 — ek worker ek hi source poll karta hai.
    factoryReceiveBurst: envInt(env, 'FACTORY_RECEIVE_BURST', 40, 1, 200),
    // Kitne sources PARALLEL scan honge. 983 sources ke saath serial scan
    // ghante lega — isliye default 32.
    factoryPoolScanParallel: envInt(env, 'FACTORY_POOL_SCAN_PARALLEL', 32, 1, 128),
    // Ek pool scan ka timeout. Dead panel par 20s waste na karo.
    factoryPoolScanMs: envInt(env, 'FACTORY_POOL_SCAN_MS', 6_000, 2_000, 40_000),
    // Source health sweep ka parallelism
    sweepConcurrency: envInt(env, 'SWEEP_CONCURRENCY', 24, 1, 128),
    // ── OTP ENGINE v2 (stream based) ──────────────────────────────────────
    // Kitty numbers ek saath pipeline me (probe + send_otp).
    engineSendWorkers: envInt(env, 'ENGINE_SEND_WORKERS', 8, 1, 100),
    engineVerifyWorkers: envInt(env, 'ENGINE_VERIFY_WORKERS', 6, 1, 100),
    // Stock me kitne numbers rakhein.
    engineStockTarget: envInt(env, 'ENGINE_STOCK_TARGET', 120, 5, 5_000),
    // Pool scan parallelism — 983 sources ke liye zaroori.
    engineScanParallel: envInt(env, 'ENGINE_SCAN_PARALLEL', 24, 1, 128),
    engineScanMs: envInt(env, 'ENGINE_SCAN_MS', 8_000, 2_000, 40_000),
    // OTP ka safety wait. SSE push se aata hai, isliye ye sirf safety net hai
    // — 3 min default (polling nahi hoti, sirf promise wait).
    engineOtpWaitMs: envInt(env, 'ENGINE_OTP_WAIT_MS', 180_000, 10_000, 600_000),
    // Short "prove it" wait used for sources/devices that have never delivered
    // an OTP. Full timeout is reserved for panels that already proved delivery.
    firebaseOtpProbeMs: envInt(env, 'FIREBASE_OTP_PROBE_MS', 25_000, 8_000, 120_000),
    firebaseActiveWindowMs: envInt(env, 'FIREBASE_ACTIVE_WINDOW_MS', 60_000, 10_000, 600_000),
    firebaseDbUrl: String(env.FIREBASE_DB_URL || '').trim(),
    firebaseDbAuth: String(env.FIREBASE_DB_AUTH || '').trim(),
    firebaseDbUrlsRaw: ['FIREBASE_DB_URLS', 'FIREBASE_URLS', 'FIREBASE_DB_URL_LIST']
      .map((k) => String(env[k] || '').trim())
      .filter(Boolean)
      .join('\n'),

    port: envInt(env, 'PORT', 3000, 1, 65535),
  };
}
