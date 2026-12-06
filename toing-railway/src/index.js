// ===== Toing Railway (50 Parallel Slots) — Entrypoint =====
import 'dotenv/config';
import { Telegraf } from 'telegraf';
import { loadConfig, ZEPTO_DEFAULT_ACCESS_KEY } from './config.js';
import { ToingDb, bootstrapEnvSessions } from './db.js';
import { ToingClient } from './toing-client.js';
import { BlinkitClient } from './blinkit-client.js';
import { FlipkartClient } from './flipkart-client.js';
import { SwiggyClient } from './swiggy-client.js';
import { ZeptoClient } from './zepto-client.js';
import { SlotManager } from './slot-manager.js';
import { OtpEngine } from './otp-engine.js';
import { parseFirebaseSourceBulkInput, listPoolNumbers as fbListPoolNumbers } from './firebase-client.js';
import { DeliveryWorker } from './delivery-worker.js';
import { startHealthServer } from './health-server.js';
import { registerBotUi } from './bot-ui.js';

async function main() {
  const baseConfig = loadConfig(process.env);
  if (!baseConfig.botToken) {
    console.error('❌ BOT_TOKEN missing! Railway Variables me naya @BotFather token daalo.');
    process.exit(1);
  }

  // 1. Initialize SQLite (WAL) on Railway Persistent Volume (/data/toing.db)
  const db = new ToingDb({
    dbPath: baseConfig.dbPath,
    dataDir: baseConfig.dataDir,
    encryptionKey: baseConfig.vaultEncryptionKey,
    sessionsDir: baseConfig.sessionsDir,
  });

  // Clean any orphaned in-flight claims left over from a prior crash/redeploy
  const clearedClaims = db.clearAllActiveClaims();

  // One-time migration: disable registered-number filter & unlock all previously skipped already_registered numbers
  if (!db.getSetting('migratedRemoveRegisteredFilterV1', false)) {
    db.setSetting('skipRegistered', false);
    const freedRegistered = db.clearCooldownsByStatus(['already_registered']);
    db.setSetting('migratedRemoveRegisteredFilterV1', true);
    console.log(`[Boot] Filter removed: skipRegistered=false | unlocked ${freedRegistered} already_registered numbers`);
  }

  const skipSeedOnBoot = Boolean(db.getSetting('skipSeedOnBoot', false));
  const seedRes = skipSeedOnBoot
    ? { present: false, added: 0, kept: 0, expired: 0, purged: db.clearCooldownsByStatus(['seed']), skippedByUser: true }
    : db.seedUsedNumbersFromFile(baseConfig.seedUsedNumbersFile, {
      defaultCooldownDays: baseConfig.usedCooldownDays,
    });
  const envBoot = bootstrapEnvSessions(db, process.env, {
    defaultOtpBot: baseConfig.defaultOtpBot,
    maxSlots: baseConfig.maxSlots,
  });

  // Seed built-in ROLEX VIP Firebase Realtime DB list + any env FIREBASE_DB_URLS (respects Delete All)
  const envFbUrls = baseConfig.firebaseDbUrlsRaw
    ? parseFirebaseSourceBulkInput(baseConfig.firebaseDbUrlsRaw).entries
    : [];
  const fbSeedRes = db.seedFirebaseSources({
    envUrls: envFbUrls,
    defaultUrl: baseConfig.firebaseDbUrl || undefined,
    defaultAuth: baseConfig.firebaseDbAuth || '',
  });

  console.log(`[Boot] SQLite WAL ready at ${baseConfig.dbPath} (encryption=${db.keySource})`);
  console.log(`[Boot] Seeded used numbers: ${seedRes.skippedByUser ? `skipped (cleared by owner, purged=${seedRes.purged || 0})` : `added=${seedRes.added}, kept=${seedRes.kept}, expired=${seedRes.expired}`} | cleared stale claims=${clearedClaims}`);
  console.log(`[Boot] Firebase sources ready: total=${fbSeedRes.total} (added=${fbSeedRes.added}${fbSeedRes.skippedByClear ? ', cleared by owner' : ''})`);
  if (envBoot.added > 0) {
    console.log(`[Boot] Bootstrapped ${envBoot.added} TG spare account(s) from env`);
  }

  // Runtime config merges persistent SQLite settings over env defaults
  const getRuntimeConfig = () => {
    const s = db.getAllSettings();
    return {
      ...baseConfig,
      toingBaseUrl: String(s.toingBaseUrl || baseConfig.toingBaseUrl).replace(/\/+$/, ''),
      toingAccessKeys: Array.isArray(s.toingAccessKeys) && s.toingAccessKeys.length
        ? s.toingAccessKeys
        : baseConfig.toingAccessKeys,
      toingHttpConcurrency: Number(s.toingHttpConcurrency) || baseConfig.toingHttpConcurrency,
      defaultOtpBot: String(s.defaultOtpBot || baseConfig.defaultOtpBot),
      otpTimeoutMs: Number(s.otpTimeoutMs) || baseConfig.otpTimeoutMs,
      otpRefreshMs: Number(s.otpRefreshMs) || baseConfig.otpRefreshMs,
      autoFailoverBots: s.autoFailoverBots !== undefined ? Boolean(s.autoFailoverBots) : baseConfig.autoFailoverBots,
      poolRotateThreshold: Number(s.poolRotateThreshold) || baseConfig.poolRotateThreshold,
      skipRegistered: s.skipRegistered !== undefined ? Boolean(s.skipRegistered) : baseConfig.skipRegistered,
      otpTimeoutCooldownMin: s.otpTimeoutCooldownMin !== undefined ? Number(s.otpTimeoutCooldownMin) : baseConfig.otpTimeoutCooldownMin,
      deliveryChatId: String(s.deliveryChatId || baseConfig.deliveryChatId || baseConfig.primaryOwnerId || ''),
      autoResume: s.autoResume !== undefined ? Boolean(s.autoResume) : baseConfig.autoResume,
      firebaseMode: s.firebaseMode !== undefined ? Boolean(s.firebaseMode) : baseConfig.firebaseMode,
      firebaseConcurrency: Number(s.firebaseConcurrency) || baseConfig.firebaseConcurrency,
      firebaseOtpTimeoutMs: Number(s.firebaseOtpTimeoutMs) || baseConfig.firebaseOtpTimeoutMs,
      firebaseOtpProbeMs: Number(s.firebaseOtpProbeMs) || baseConfig.firebaseOtpProbeMs,
      firebaseActiveWindowMs: Number(s.firebaseActiveWindowMs) || baseConfig.firebaseActiveWindowMs,
      // ── OTP provider (Toing / Blinkit) ─────────────────────────────────
      otpProvider: String(s.otpProvider || baseConfig.otpProvider || 'blinkit_plus').toLowerCase(),
      blinkitBaseUrl: String(s.blinkitBaseUrl || baseConfig.blinkitBaseUrl || 'https://storelex.store/webapp').replace(/\/+$/, ''),
      blinkitAccessKey: String(s.blinkitAccessKey || baseConfig.blinkitAccessKey || ''),
      blinkitPlusBaseUrl: String(s.blinkitPlusBaseUrl || baseConfig.blinkitPlusBaseUrl || 'https://food.thehidden.shop/blinkit').replace(/\/+$/, ''),
      blinkitPlusAccessKey: String(s.blinkitPlusAccessKey || baseConfig.blinkitPlusAccessKey || '6484999726'),
      swiggyBaseUrl: String(s.swiggyBaseUrl || baseConfig.swiggyBaseUrl || 'https://storelex.store/swiggy_web').replace(/\/+$/, ''),
      swiggyAccessKey: String(s.swiggyAccessKey || baseConfig.swiggyAccessKey || 'SWG-WZEY-9089-69ZS'),
      // 🛒 Zepto Pro
      zeptoBaseUrl: String(s.zeptoBaseUrl || baseConfig.zeptoBaseUrl || 'https://storelex.store/zzbot').replace(/\/+$/, ''),
      // Built-in ZPT key default — provider ON karte hi OTP jaye.
      zeptoAccessKey: String(s.zeptoAccessKey || baseConfig.zeptoAccessKey || ZEPTO_DEFAULT_ACCESS_KEY),
    };
  };

  // 2. Toing Pro HTTP Client (shared concurrency gate + multi-key round-robin)
  const toingClient = new ToingClient({
    getBaseUrl: () => getRuntimeConfig().toingBaseUrl,
    getAccessKeys: () => getRuntimeConfig().toingAccessKeys,
    concurrency: getRuntimeConfig().toingHttpConcurrency,
  });

  // 2b. ⚡ Blinkit Pro client — Toing ke bilkul same interface par.
  //     Dono ek hi registry me rehte hain, isliye `otpProvider` badalne se
  //     poori pipeline (engine + slots) us provider par chali jati hai.
  //     Koi engine code duplicate nahi.
  const blinkitClient = new BlinkitClient({
    mode: 'pro',
    baseUrl: getRuntimeConfig().blinkitBaseUrl,
    accessKey: getRuntimeConfig().blinkitAccessKey,
    getBaseUrl: () => getRuntimeConfig().blinkitBaseUrl,
    getAccessKey: () => getRuntimeConfig().blinkitAccessKey,
  });

  const blinkitPlusClient = new BlinkitClient({
    mode: 'plus',
    baseUrl: getRuntimeConfig().blinkitPlusBaseUrl,
    accessKey: getRuntimeConfig().blinkitPlusAccessKey,
    targetAccountsLimit: 200,
    concurrency: 25,
    getBaseUrl: () => getRuntimeConfig().blinkitPlusBaseUrl,
    getAccessKey: () => getRuntimeConfig().blinkitPlusAccessKey,
  });

  // 2c. 🛒 Flipkart Pro client — Fast Python asyncio + httpx worker (residential IN proxy)
  const flipkartClient = new FlipkartClient({
    proxies: getRuntimeConfig().flipkartProxies,
    concurrency: getRuntimeConfig().flipkartConcurrency,
  });

  // 2d. 🍔 Swiggy Pro Web client — storelex.store/swiggy_web (any SWG-* key, delete-then-relogin on existing)
  const swiggyClient = new SwiggyClient({
    getBaseUrl: () => getRuntimeConfig().swiggyBaseUrl,
    getAccessKey: () => getRuntimeConfig().swiggyAccessKey,
    concurrency: 60,
    logger: console,
  });

  // 2e. 🛒 Zepto Pro client — Toing/Blinkit ke bilkul same interface par.
  const zeptoClient = new ZeptoClient({
    baseUrl: getRuntimeConfig().zeptoBaseUrl,
    accessKey: getRuntimeConfig().zeptoAccessKey,
    getAccessKey: () => getRuntimeConfig().zeptoAccessKey,
    getBaseUrl: () => getRuntimeConfig().zeptoBaseUrl,
  });

  const providerRegistry = {
    toing: toingClient,
    blinkit: blinkitClient,
    blinkit_plus: blinkitPlusClient,
    flipkart: flipkartClient,
    swiggy: swiggyClient,
    zepto: zeptoClient,
  };

  // Abhi kaun sa provider chal raha hai (runtime setting se).
  const activeProvider = () => providerRegistry[getRuntimeConfig().otpProvider] || toingClient;
  const activeProviderName = () => (providerRegistry[getRuntimeConfig().otpProvider]
    ? getRuntimeConfig().otpProvider : 'toing');

  // 3. Telegram Control Bot
  const bot = new Telegraf(baseConfig.botToken);
  // Har handler error yahan aata hai. Pehle sirf err.message log hota tha —
  // isliye button click crash hone par pata hi nahi chalta tha kaunsa handler
  // mara. Ab ek hi line me: callback/handler type + update id + stack ka head.
  // Saath hi: agar ye callback query ka error hai, Telegram ko jawab de do,
  // warna user ko spinner ghumta rehta hai ("click par kuch nahi hota").
  bot.catch(async (err, ctx) => {
    const u = ctx?.update || {};
    const kind = u.callback_query ? `cb:${u.callback_query.data}`
      : u.message ? `msg:${String(u.message.text || '').split(' ')[0].slice(0, 24)}`
        : 'other';
    const where = String(err?.stack || err?.message || err).split('\n').slice(0, 3).join(' <- ');
    console.warn(`[Telegraf] Unhandled error [${kind}] update=${u.update_id ?? '?'}: ${where}`);
    try {
      if (u.callback_query) {
        await ctx.answerCbQuery('⚠️ Internal error — dobara try karo').catch(() => {});
      }
    } catch { /* ignore */ }
  });

  const sendOwnerAlert = async (html) => {
    const cfg = getRuntimeConfig();
    const target = cfg.deliveryChatId || cfg.primaryOwnerId;
    if (!target) return;
    await bot.telegram.sendMessage(target, html, { parse_mode: 'HTML' }).catch(() => {});
  };

  // 4. 50-Slot Parallel Manager (Telegram OTP Bots)
  let blinkitTargetStopTriggered = false;
  const slotManager = new SlotManager({
    db,
    // Proxy — provider runtime par badal sakta hai (Toing <-> Blinkit)
    toingClient: {
      checkMobile: (...a) => activeProvider().checkMobile(...a),
      sendOtp: (...a) => activeProvider().sendOtp(...a),
      verifyOtp: (...a) => activeProvider().verifyOtp(...a),
      exportAccount: (...a) => activeProvider().exportAccount(...a),
      checkFlat50Coupon: (...a) => activeProvider().checkFlat50Coupon?.(...a),
      deleteAccount: (...a) => activeProvider().deleteAccount?.(...a),
      deleteStart: (...a) => activeProvider().deleteStart?.(...a),
      deleteConfirm: (...a) => activeProvider().deleteConfirm?.(...a),
      removeAccount: (...a) => activeProvider().removeAccount?.(...a),
      acquireOtpSessionLock: (...a) => activeProvider().acquireOtpSessionLock?.(...a),
      isTargetReached: () => activeProvider().isTargetReached?.() || false,
      getAccountCount: (...a) => activeProvider().getAccountCount?.(...a),
      getStats: () => activeProvider().getStats?.(),
    },
    getRuntimeConfig,
    onSignupSuccess: ({ slotNo, phone, isNew, durationMs }) => {
      const pTag = String(activeProviderName?.() || 'toing').toUpperCase();
      console.log(`[${pTag} OK] Slot #${slotNo} | ${phone} | ${isNew ? 'NEW' : 'EXISTING'} | ${(durationMs / 1000).toFixed(1)}s`);
      if (activeProviderName() === 'blinkit_plus') {
        const cnt = Number(blinkitPlusClient.lastAccountCount || 0);
        if (cnt < blinkitPlusClient.targetAccountsLimit) {
          blinkitTargetStopTriggered = false;
        } else if (!blinkitTargetStopTriggered) {
          blinkitTargetStopTriggered = true;
          console.log(`[BLINKIT_PLUS] 🎯 Target ${cnt}/${blinkitPlusClient.targetAccountsLimit} accounts reached — auto-stopping all slots!`);
          sendOwnerAlert(`🎯 <b>Blinkit Plus Target Reached!</b>\n\n<b>${cnt}/${blinkitPlusClient.targetAccountsLimit}</b> accounts created on <code>food.thehidden.shop/blinkit</code>.\nAll slots auto-stopped.`);
          slotManager.stopAll().catch(() => {});
        }
      }
    },
    onSlotAlert: ({ slotNo, label, severity, code, message }) => {
      const icon = severity === 'dead' ? '⛔' : '⏳';
      console.warn(`[SlotAlert] #${slotNo} (${label}) ${code}: ${message}`);
      sendOwnerAlert(`${icon} <b>Slot #${slotNo} (${label})</b> — <code>${code}</code>\n<i>Baaki slots uninterrupted chal rahe hain.</i>`);
    },
  });

  // Node ka global fetch — engines isi ko use karte hain
  const fetchImpl = globalThis.fetch;

  // 4b. OTP Engine v2 — SSE streaming based (purane factory/manager/blitz hate)
  //     Numbers Firebase panels se, OTP bhi panels ke stream se (push, poll nahi).
  const otpEngine = new OtpEngine({
    db,
    toingClient: {
      checkMobile: (...a) => activeProvider().checkMobile(...a),
      sendOtp: (...a) => activeProvider().sendOtp(...a),
      verifyOtp: (...a) => activeProvider().verifyOtp(...a),
      exportAccount: (...a) => activeProvider().exportAccount(...a),
      checkFlat50Coupon: (...a) => activeProvider().checkFlat50Coupon?.(...a),
      deleteAccount: (...a) => activeProvider().deleteAccount?.(...a),
      deleteStart: (...a) => activeProvider().deleteStart?.(...a),
      deleteConfirm: (...a) => activeProvider().deleteConfirm?.(...a),
      removeAccount: (...a) => activeProvider().removeAccount?.(...a),
      getStats: () => activeProvider().getStats?.(),
    },
    logger: console,
    getRuntimeConfig,
    listPoolNumbers: fbListPoolNumbers,
    fetchImpl,
    shouldAbort: () => !otpEngine.running,
  });

  // 5. Guaranteed Serialized .json Delivery Worker (NO shop bot — direct bot DM .json only)
  const deliveryWorker = new DeliveryWorker({
    db,
    getGapMs: () => getRuntimeConfig().deliveryGapMs,
    sendDocument: async ({ chatId, buffer, filename, caption }) => {
      try {
        await bot.telegram.sendDocument(chatId, { source: buffer, filename }, {
          caption,
          parse_mode: 'HTML',
        });
      } catch (err) {
        // Fallback plain caption if HTML parsing fails
        if (/parse|entities/i.test(String(err?.message || ''))) {
          await bot.telegram.sendDocument(chatId, { source: buffer, filename }, {
            caption: caption.replace(/<[^>]+>/g, ''),
          });
          return;
        }
        throw err;
      }
    },
  });

  const botUi = registerBotUi({
    bot, db, slotManager, otpEngine, toingClient, getRuntimeConfig, fetchImpl,
    providers: providerRegistry,
    getActiveProvider: activeProvider,
    getActiveProviderName: activeProviderName,
  });

  // 6. Start HTTP /health server immediately so Railway marks deployment healthy
  const healthServer = await startHealthServer({
    port: baseConfig.port,
    getHealthSnapshot: () => ({
      mode: getRuntimeConfig().firebaseMode ? 'firebase' : 'telegram',
      ...slotManager.getDashboardSnapshot(),
      otpEngine: otpEngine.getSnapshot(),
    }),
  });
  console.log(`[Health] Listening on http://0.0.0.0:${baseConfig.port}/health`);

  // 7. Start delivery queue worker & Swiggy 3-day auto-purge
  deliveryWorker.start();
  try {
    const purged = db.purgeExpiredSwiggyData({ maxAgeDays: 3 });
    if (purged.usedNumbers || purged.sessions || purged.numberEvents || purged.filesDeleted) {
      console.log(`[Boot] Swiggy 3d purge: used=${purged.usedNumbers}, sessions=${purged.sessions}, events=${purged.numberEvents}, files=${purged.filesDeleted}`);
    }
  } catch (err) {
    console.warn('[Boot] Swiggy 3d purge error:', err?.message || err);
  }
  try {
    const clearedTimeoutCool = db.db.prepare("DELETE FROM used_numbers WHERE status = 'otp_timeout_cool'").run();
    if (clearedTimeoutCool?.changes) {
      console.log(`[Boot] Cleared ${clearedTimeoutCool.changes} old otp_timeout_cool entries (cooldown only on registration)`);
    }
  } catch {}
  const swiggyPurgeTimer = setInterval(() => {
    try {
      const purged = db.purgeExpiredSwiggyData({ maxAgeDays: 3 });
      if (purged.usedNumbers || purged.sessions || purged.numberEvents || purged.filesDeleted) {
        console.log(`[SwiggyPurge] 3d cleanup: used=${purged.usedNumbers}, sessions=${purged.sessions}, events=${purged.numberEvents}, files=${purged.filesDeleted}`);
      }
    } catch {}
  }, 60 * 60_000);
  swiggyPurgeTimer.unref?.();

  // 8. Launch Telegraf long-polling
  bot.launch({ dropPendingUpdates: true })
    .then(() => console.log('[Bot] Telegraf connected & listening'))
    .catch((err) => {
      console.error('[Bot] Telegraf launch error:', err?.message || err);
    });

  // 9. Auto-resume active mode if cluster was running before Railway restart/redeploy
  const cfgNow = getRuntimeConfig();
  const accountCount = db.listAccounts({ onlyEnabled: true }).length;

  // ── DONO INDEPENDENT HAIN ──────────────────────────────────────────────
  //   OTP ENGINE = Firebase se number + OTP (stream)
  //   SLOTS      = Telegram accounts se JSON
  // Ye do alag cheezein hain aur SAATH chal sakti hain. Pehle `if/else`
  // tha — engine start karte hi slots band ho jate the (aur ulta bhi).
  if (!db.getSetting('stopped_once_v1', false)) {
    db.setSetting('running', false);
    db.setSetting('engineRunning', false);
    db.setSetting('stopped_once_v1', true);
    console.log('[Boot] Stopped all previous running activity (stopped_once_v1) — waiting for user start.');
  }

  const engineWasRunning = db.getSetting('engineRunning', false);
  const slotsWereRunning = db.getSetting('running', false);
  const savedOtpSource = String(db.getSetting('otpSource', '') || '').toLowerCase();
  const autoStartSwiggyEngine = activeProviderName() === 'swiggy' && (engineWasRunning || slotsWereRunning) && (savedOtpSource === '' || savedOtpSource === 'fb_itryiget' || savedOtpSource === 'firebase');

  if (cfgNow.autoResume && ((engineWasRunning && !(activeProviderName() === 'blinkit_plus' && slotsWereRunning && accountCount > 0)) || autoStartSwiggyEngine)) {
    console.log('[Boot] Auto-resuming OTP engine (stream mode)...');
    otpEngine.start().catch((err) => console.warn('[Boot] Engine auto-resume error:', err?.message || err));
  }
  if (cfgNow.autoResume && slotsWereRunning && accountCount > 0) {
    console.log(`[Boot] Auto-resuming ${accountCount} enabled slot(s)...`);
    slotManager.startAll().catch((err) => console.warn('[Boot] Slot auto-resume error:', err?.message || err));
  }
  if (!(cfgNow.autoResume && (engineWasRunning || slotsWereRunning))) {
    console.log(`[Boot] OTP provider: ${String(getRuntimeConfig().otpProvider || 'toing').toUpperCase()}`);
  console.log(`[Boot] Ready (mode=${cfgNow.firebaseMode ? 'firebase' : 'telegram'}, slots=${accountCount}, fbSources=${fbSeedRes.total}). Send /start in Telegram to launch.`);
  }

  // 10. Graceful shutdown (Railway SIGTERM gives 30s)
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(swiggyPurgeTimer);
    console.log(`[Shutdown] Received ${signal} — draining active verify/exports & deliveries...`);
    try {
      await Promise.allSettled([
        slotManager.stopAll({ gracefulMs: 18_000, persistStopped: false }),
        otpEngine.stop({ gracefulMs: 12_000 }),
        // Factory ke in-flight verify/export ko poora hone do
        botUi?.shutdownEngine?.(10_000),
      ]);
    } catch {}
    try {
      await deliveryWorker.stop({ drainMs: 5_000 });
    } catch {}
    try {
      bot.stop(signal);
    } catch {}
    try {
      await new Promise((r) => healthServer.close(r));
    } catch {}
    try {
      db.close();
    } catch {}
    console.log('[Shutdown] Clean exit complete.');
    process.exit(0);
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[Fatal]', err?.stack || err);
  process.exit(1);
});
