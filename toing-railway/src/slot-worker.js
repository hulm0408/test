// ===== Single Independent Toing Slot Worker =====
// Runs one spare Telegram account in its own completely isolated loop:
//   claim number -> atomic SQLite lock -> parallel (check_mobile + watermark)
//   -> send_otp -> poll OTP -> verify_otp -> export -> atomic DB commit + delivery queue

import { classifyTelegramError, isConnectionError } from './telegram-health.js';
import { nextFailoverProfileId } from './otp-profiles.js';
import { TelegramSlotClient } from './telegram-slot-client.js';
import { isValidOtpCode, isForeignProviderSender } from './otp-parser.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

function formatCooldownLeft(ms = 0) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec >= 86_400) return `${Math.ceil(sec / 86_400)}d left`;
  if (sec >= 3_600) return `${Math.floor(sec / 3_600)}h${Math.floor((sec % 3_600) / 60)}m left`;
  if (sec >= 60) return `${Math.ceil(sec / 60)}m left`;
  return `${sec}s left`;
}

export class SlotWorker {
  constructor({
    account,
    db,
    toingClient,
    getRuntimeConfig,
    clientFactory = null,
    botPacer = null,
    onSignupSuccess = null,
    onSlotAlert = null,
  } = {}) {
    this.account = account; // { id, slotNo, label, session, apiId, apiHash, otpBotProfile, ... }
    this.db = db;
    this.toingClient = toingClient;
    this.getRuntimeConfig = getRuntimeConfig;
    this.clientFactory = clientFactory;
    this.botPacer = botPacer || null;
    this.onSignupSuccess = onSignupSuccess;
    this.onSlotAlert = onSlotAlert;

    this.client = null;
    this.running = false;
    this.stopRequested = false;
    this._cycleAborted = false;
    this._wakeCooldown = false;
    this._loopPromise = null;

    this.stage = 'idle'; // idle|paused|connecting|claiming|sending_otp|waiting_otp|verifying|exporting|cooldown|dead|stopped
    this.stageStartedAt = Date.now();
    this.currentPhone = '';
    this.lastError = account.lastError || '';
    this.cooldownUntil = Number(account.cooldownUntil || 0);
    this.healthStatus = account.healthStatus || 'ready';
    this.otpBotProfile = account.otpBotProfile || 'hathi';
    this.consecutiveClaimFails = 0;
    this.consecutiveSendFails = 0;
    this.consecutivePoolSkips = 0;
    this.localExcludes = [];
    this.createdInRun = 0;
    this.attemptsInRun = 0;
    this._lastCycleWasFastSkip = false;
  }

  _rotateBotIfPoolExhausted(cfg, trigger = 'pool_exhausted') {
    if (!cfg?.autoFailoverBots) return false;
    const threshold = Math.max(3, Number(cfg.poolRotateThreshold) || 12);
    if (this.consecutivePoolSkips < threshold) return false;
    const nextBot = nextFailoverProfileId(this.otpBotProfile);
    if (nextBot === this.otpBotProfile) return false;
    console.log(`[Slot #${this.account.slotNo}] 🔀 Pool rotate OTP bot: ${this.otpBotProfile} -> ${nextBot} (${this.consecutivePoolSkips} consecutive skips, trigger=${trigger})`);
    this.consecutivePoolSkips = 0;
    this.consecutiveClaimFails = 0;
    this.localExcludes = [];
    this.setOtpBotProfile(nextBot);
    this.db.setAccountOtpBot(this.account.id, nextBot);
    return true;
  }

  _logNumberEvent({ phone = '', outcome = 'skip', reason = 'unknown', detail = '', durationMs = 0, logConsole = true } = {}) {
    try {
      this.db.recordNumberEvent?.({
        slotId: this.account.id,
        slotNo: this.account.slotNo,
        phone,
        otpBot: this.otpBotProfile,
        outcome,
        reason,
        detail,
        durationMs,
      });
    } catch { }

    if (!logConsole) return;
    const tag = `[Slot #${this.account.slotNo}]`;
    const p = phone || '-';
    if (outcome === 'skip') {
      console.log(`${tag} ⏭ SKIP ${p} | reason=${reason} | ${detail}`);
    } else if (outcome === 'drop') {
      console.warn(`${tag} ❌ DROP ${p} | reason=${reason} | ${detail}`);
    } else if (outcome === 'claim_fail') {
      console.warn(`${tag} ⚠️ CLAIM_FAIL | bot=${this.otpBotProfile} | reason=${reason} | ${detail}`);
    }
  }

  // Provider tag — config se (runtime switch par badal jata hai).
  _providerTag() {
    try {
      const p = String(this.getRuntimeConfig?.().otpProvider || 'toing').toLowerCase();
      // toing / blinkit / blinkit_plus / flipkart / swiggy / zepto — har provider ka apna tag.
      if (p === 'blinkit' || p === 'blinkit_plus' || p === 'flipkart' || p === 'swiggy' || p === 'zepto') return p;
      return 'toing';
    } catch { return 'toing'; }
  }

  _setStage(stage, phone = undefined) {
    this.stage = stage;
    this.stageStartedAt = Date.now();
    if (phone !== undefined) this.currentPhone = phone;
  }

  _rememberExclude(phone) {
    if (!phone) return;
    if (!this.localExcludes.includes(phone)) {
      this.localExcludes.push(phone);
      const maxExcludes = this._providerTag() === 'blinkit_plus' ? 5 : 120;
      while (this.localExcludes.length > maxExcludes) this.localExcludes.shift();
    }
  }

  clearLocalExcludes() {
    this.localExcludes = [];
    this.consecutivePoolSkips = 0;
  }

  wakeFromCooldown() {
    if (this.healthStatus === 'cooldown' || this.stage === 'cooldown') {
      this._wakeCooldown = true;
      this.healthStatus = 'ready';
      this.cooldownUntil = 0;
      this.lastError = '';
    }
  }

  // Harvest / mannual takeover ke liye: worker ko temporarly rok do.
  // Iske bina harvest ke dauran worker CHUPKE se usi Telegram session par
  // "NEW NUMBER" tap karta rehta hai (production bug: "baar baar new number
  // par tap kar raha").
  pause(reason = 'harvest') {
    this.pauseReason = reason;
    this._pauseWaiter = this._pauseWaiter || [];
  }

  resume() {
    this.pauseReason = '';
    const waiters = this._pauseWaiter || [];
    this._pauseWaiter = [];
    for (const fn of waiters) { try { fn(); } catch { } }
  }

  isPaused() {
    return Boolean(this.pauseReason);
  }

  // Worker ko chalu rakhte hue, jab tak pause hai tab tak kuch na karo.
  async _waitWhilePaused() {
    if (!this.pauseReason) return false;
    this._setStage('paused', this.pauseReason);
    const warned = this._pauseWarnedAt || 0;
    if (Date.now() - warned > 60_000) {
      this._pauseWarnedAt = Date.now();
      console.log(`[Slot #${this.account.slotNo}] paused (${this.pauseReason}) — koi Telegram action nahi`);
    }
    await new Promise((resolve) => {
      (this._pauseWaiter = this._pauseWaiter || []).push(resolve);
      const t = setInterval(() => {
        if (!this.pauseReason) { clearInterval(t); resolve(); }
      }, 500);
      if (typeof t.unref === 'function') t.unref();
    });
    return true;
  }

  _isAborted() {
    return this.stopRequested || this._cycleAborted;
  }

  _createClient() {
    const cfg = this.getRuntimeConfig();
    const apiId = this.account.apiId || cfg.telegramApiId;
    const apiHash = this.account.apiHash || cfg.telegramApiHash;
    const opts = {
      slotId: this.account.id,
      slotNo: this.account.slotNo,
      label: this.account.label,
      session: this.account.session,
      apiId,
      apiHash,
      otpBotProfile: this.otpBotProfile,
      botPacer: this.botPacer,
    };
    if (typeof this.clientFactory === 'function') {
      return this.clientFactory(opts);
    }
    return new TelegramSlotClient(opts);
  }

  setOtpBotProfile(profileId) {
    this.otpBotProfile = profileId;
    if (this.client?.setBotProfile) {
      this.client.setBotProfile(profileId);
    }
  }

  start() {
    if (this.running) return;
    if (this.healthStatus === 'dead') {
      this._setStage('dead', '');
      return;
    }
    this.running = true;
    this.stopRequested = false;
    this._cycleAborted = false;
    this._loopPromise = this._runLoop().finally(() => {
      this.running = false;
      if (this.healthStatus !== 'dead' && this.healthStatus !== 'cooldown') {
        this._setStage('stopped', '');
      }
    });
  }

  async stop({ gracefulMs = 20_000 } = {}) {
    this.stopRequested = true;
    // Allow an in-flight verify/export to finish cleanly, otherwise abort right away
    if (this._loopPromise) {
      const waitMs = (this.stage === 'verifying' || this.stage === 'exporting')
        ? Math.min(gracefulMs, 15_000)
        : Math.min(gracefulMs, 3_000);
      await Promise.race([
        this._loopPromise.catch(() => { }),
        sleep(waitMs),
      ]);
    }
    if (this.currentPhone) {
      this.db.releaseClaim(this.currentPhone, this.account.id);
      this.currentPhone = '';
    }
    if (this.client) {
      try { await this.client.disconnect(); } catch { }
      this.client = null;
    }
    this.running = false;
    if (this.healthStatus !== 'dead') {
      this._setStage('stopped', '');
    }
  }

  // Called by SlotManager watchdog if a socket hangs silently beyond slotStuckTimeoutMs
  async forceRecover(reason = 'watchdog_stuck') {
    if (!this.running) return;
    // ⚠️ Same stage chhodna zaroori hai: warna `stageStartedAt` purana hi
    // rehta hai aur watchdog har 30s tick par isi slot ko dobara "stuck"
    // bata kar recover karta rehta tha (production me 200s+ tak loop).
    this._setStage('recovering', '');
    console.warn(`[Slot #${this.account.slotNo}] Watchdog recovery triggered (${reason})`);
    this._cycleAborted = true;
    if (this.currentPhone) {
      this.db.releaseClaim(this.currentPhone, this.account.id);
      this.currentPhone = '';
    }
    const oldClient = this.client;
    this.client = null;
    if (oldClient) {
      try { await oldClient.disconnect(); } catch { }
    }
  }

  // Recovery ke baad bhi cycle wapas na aaye to loop ko zabardasti restart karo.
  // Wajah: kabhi-kabhi socket disconnect hone par bhi pending promise resolve
  // nahi hota, aur worker hamesha ke liye 'recovering' me baith jata hai.
  async hardRestart() {
    if (!this.running || this.healthStatus === 'dead') return false;
    console.warn(`[Slot #${this.account.slotNo}] Hard restart (recovery me atka tha)`);
    this.stopRequested = true;
    this._cycleAborted = true;
    this._wakeCooldown = true;
    const oldClient = this.client;
    this.client = null;
    if (oldClient) {
      try { await oldClient.disconnect(); } catch { /* ignore */ }
    }
    // Purana loop chhod do — naya loop naye sire se chalega.
    this._loopPromise = null;
    this.running = false;
    this.stopRequested = false;
    this._cycleAborted = false;
    this._setStage('idle', '');
    this.start();
    return true;
  }

  async _sleepInterruptible(ms, { wakeOnCooldownReset = false } = {}) {
    const end = Date.now() + Math.max(0, Number(ms) || 0);
    while (Date.now() < end) {
      if (this._isAborted()) return;
      if (wakeOnCooldownReset && this._wakeCooldown) {
        this._wakeCooldown = false;
        return;
      }
      await sleep(Math.min(250, end - Date.now()));
    }
  }

  _handleTelegramError(err) {
    const classified = classifyTelegramError(err);
    const now = Date.now();
    this.lastError = `${classified.label}: ${classified.raw}`.slice(0, 200);
    console.warn(`[Slot #${this.account.slotNo}] ⚠️ TG_ERROR | code=${classified.code} | kind=${classified.kind} | ${classified.raw}`);

    if (classified.fatal || classified.healthStatus === 'dead') {
      this.healthStatus = 'dead';
      this.cooldownUntil = now + classified.cooldownMs;
      this.db.updateAccountHealth(this.account.id, {
        healthStatus: 'dead',
        cooldownUntil: this.cooldownUntil,
        lastError: this.lastError,
      });
      this._setStage('dead', '');
      this.onSlotAlert?.({
        slotNo: this.account.slotNo,
        label: this.account.label,
        severity: 'dead',
        code: classified.code,
        message: this.lastError,
      });
      return 'dead';
    }

    if (classified.cooldownMs > 0) {
      this.healthStatus = 'cooldown';
      this.cooldownUntil = now + classified.cooldownMs;
      this.db.updateAccountHealth(this.account.id, {
        healthStatus: 'cooldown',
        cooldownUntil: this.cooldownUntil,
        lastError: this.lastError,
      });
      this._setStage('cooldown', '');
      if (classified.kind === 'peer-flood' || classified.kind === 'blocked') {
        this.onSlotAlert?.({
          slotNo: this.account.slotNo,
          label: this.account.label,
          severity: 'cooldown',
          code: classified.code,
          message: this.lastError,
        });
      }
      return 'cooldown';
    }

    this.db.updateAccountHealth(this.account.id, {
      healthStatus: 'ready',
      cooldownUntil: 0,
      lastError: this.lastError,
    });
    return 'retry';
  }

  async _ensureClientConnected() {
    if (this.client?.connected) return this.client;
    this._setStage('connecting', '');
    if (!this.client) {
      this.client = this._createClient();
    }
    const info = await this.client.connect();
    this.healthStatus = 'ready';
    this.cooldownUntil = 0;
    this.lastError = '';
    this.db.updateAccountHealth(this.account.id, {
      healthStatus: 'ready',
      cooldownUntil: 0,
      lastError: '',
      tgUserLabel: info?.me || '',
    });
    return this.client;
  }

  async _claimLockedPhone(cfg) {
    const excludeSet = new Set(this.localExcludes);
    const maxFastSkips = 14;
    // ⚠️ `skipRegistered` Toing ka concept hai: wahan already-registered number
    // par LOGIN ho jata hai, JSON banta hai. Blinkit par already-registered
    // number se kuch nahi milta (send-otp skip, koi token nahi) — usko dobara
    // try karna sirf 30s OTP budget jalata hai.
    //
    // Prod log: `skipRegistered=false` (default) ki wajah se ignore=true ho raha
    // tha aur same numbers (6299523776, 8001160521, ...) baar baar
    // already_registered skip hote rehte the — ek bhi account nahi bana.
    // Isliye Blinkit par bypass band: already_registered cooldown hamesha lagu.
    const providerBypassAllowed = this._providerTag() !== 'blinkit';
    const ignoreAlreadyRegistered = providerBypassAllowed && cfg.skipRegistered !== true;

    for (let skip = 0; skip < maxFastSkips; skip++) {
      if (this._isAborted()) return { ok: false, aborted: true };
      if (await this._waitWhilePaused()) return { ok: false, aborted: true, paused: true };
      if (skip > 0) {
        // Gentle spacing after deciding to skip the previous arrived number before clicking NEW NUMBER once again
        await this._sleepInterruptible(500);
        if (this._isAborted()) return { ok: false, aborted: true };
      }
      this._setStage('claiming', '');

      // On first attempt (skip === 0), pass forceNew=false so an untouched fresh card
      // ALREADY sitting on screen is used immediately (0 wasted numbers!).
      // Once we decide to skip a card, forceNew=true clicks NEW NUMBER ONCE and waits for the reply.
      const claimRes = await this.client.claimFreshNumber({
        forceNew: skip > 0,
        excludePhones: excludeSet,
        timeoutMs: cfg.claimTimeoutMs,
        shouldAbort: () => this._isAborted(),
      });

      if (Array.isArray(claimRes?.excludedPhonesSeen)) {
        for (const dupPhone of claimRes.excludedPhonesSeen) {
          this.consecutivePoolSkips += 1;
          this._logNumberEvent({
            phone: dupPhone,
            outcome: 'skip',
            reason: 'bot_duplicate',
            detail: 'OTP bot ne wahi number dobara diya jo ye slot pehle dekh chuka hai',
          });
        }
      }

      if (claimRes.aborted || this._isAborted()) return { ok: false, aborted: true };
      if (!claimRes.ok || !claimRes.phone) {
        if (claimRes.pendingWait) {
          // Strict single-click rule: NEW NUMBER already clicked once; still waiting for reply — DO NOT re-click!
          return {
            ok: false,
            pendingWait: true,
            reason: claimRes.reason || 'claim_waiting',
            waitedMs: claimRes.waitedMs || 0,
          };
        }
        if (this._rotateBotIfPoolExhausted(cfg, claimRes.reason || 'claim_empty')) {
          return { ok: false, rotated: true, reason: 'pool_rotated' };
        }
        if (claimRes.reason === 'bot_returned_excluded') {
          // Bot IS replying normally; it simply returned already-seen numbers — do NOT sleep 5s as CLAIM_FAIL!
          return { ok: false, poolDuplicate: true, reason: 'bot_returned_excluded' };
        }
        return { ok: false, reason: claimRes.reason || 'claim_empty' };
      }

      const phone = claimRes.phone;
      const lockRes = this.db.tryClaimPhone(phone, this.account.id, {
        ttlMs: cfg.claimLockTtlMs,
        ignoreAlreadyRegistered,
        bypassLegacyExtracted: this._providerTag() === 'blinkit_plus',
        // Per-service cooldown: Toing ka block Blinkit ko nahi roktA, ulta bhi.
        service: this._providerTag(),
      });
      if (lockRes.ok && this._providerTag() === 'blinkit_plus' && this.toingClient.hasLiveAccount?.(phone)) {
        try { this.db.releaseClaim(phone, this.account.id); } catch { /* ignore */ }
        excludeSet.add(phone);
        this._rememberExclude(phone);
        continue;
      }
      if (lockRes.ok) {
        this._rememberExclude(phone);
        return { ok: true, phone, card: claimRes.card, reusedOnScreen: Boolean(claimRes.reusedOnScreen) };
      }

      // Duplicate / cooldown / already in-flight on another slot -> explicit reason log + fast-skip!
      excludeSet.add(phone);
      this._rememberExclude(phone);
      this.consecutivePoolSkips += 1;
      this.db.recordMetric(this.account.id, 'duplicate_skip', 0);

      if (lockRes.reason === 'cooldown') {
        const sub = lockRes.status || 'used';
        const leftStr = lockRes.remainingMs > 0 ? formatCooldownLeft(lockRes.remainingMs) : 'cooldown active';
        this._logNumberEvent({
          phone,
          outcome: 'skip',
          reason: 'used_cooldown',
          detail: `pehle ${sub} list me hai (${leftStr}) — OTP nahi bheja`,
        });
      } else if (lockRes.reason === 'in_flight') {
        this._logNumberEvent({
          phone,
          outcome: 'skip',
          reason: 'in_flight',
          detail: `doosra slot (id=${lockRes.bySlot}) abhi process kar raha hai — OTP nahi bheja`,
        });
      } else {
        this._logNumberEvent({
          phone,
          outcome: 'skip',
          reason: lockRes.reason || 'claim_rejected',
          detail: 'SQLite claim guard ne reject kiya — OTP nahi bheja',
        });
      }

      if (this._rotateBotIfPoolExhausted(cfg, lockRes.reason || 'duplicate_skip')) {
        return { ok: false, rotated: true, reason: 'pool_rotated' };
      }
    }

    return { ok: false, poolDuplicate: true, reason: 'all_claimed_duplicates' };
  }

  async _runSingleCycle() {
    const cfg = this.getRuntimeConfig();
    const cycleStart = Date.now();
    let lockedPhone = '';
    this._lastCycleWasFastSkip = false;

    try {
      if (this.toingClient.isTargetReached?.()) {
        if (typeof this.toingClient.getAccountCount === 'function') {
          try { await this.toingClient.getAccountCount({ force: true }); } catch { /* ignore */ }
        }
        if (this.toingClient.isTargetReached?.()) {
          this.stopRequested = true;
          return;
        }
      }
      await this._ensureClientConnected();
      if (this._isAborted()) return;

      // 1. Claim fresh phone + atomic cross-slot SQLite lock
      const claimed = await this._claimLockedPhone(cfg);
      if (claimed.aborted || this._isAborted()) return;

      if (claimed.rotated) {
        this._lastCycleWasFastSkip = true;
        return;
      }

      if (claimed.pendingWait) {
        // Strict single-click rule: NEW NUMBER already clicked once — keep waiting WITHOUT re-clicking or backoff!
        const sec = Math.max(1, Math.round((Number(claimed.waitedMs) || 0) / 1000));
        console.log(`[Slot #${this.account.slotNo}] ⏳ WAIT_NUMBER | bot=${this.otpBotProfile} | ${sec}s ho gaye, abhi naya number nahi aaya — dubara NEW NUMBER click nahi kiya`);
        this._lastCycleWasFastSkip = true;
        return;
      }

      if (claimed.poolDuplicate) {
        // Single-bot pool scan hit repeated used/excluded numbers while bot IS responsive:
        // do NOT count as a broken-bot CLAIM_FAIL and do NOT stack 5s backoff sleep!
        this.consecutiveClaimFails = 0;
        this._lastCycleWasFastSkip = true;
        return;
      }

      if (!claimed.ok) {
        this.consecutiveClaimFails += 1;
        this.db.recordMetric(this.account.id, 'claim_fail', Date.now() - cycleStart);
        this._logNumberEvent({
          phone: '',
          outcome: 'claim_fail',
          reason: claimed.reason || 'claim_empty',
          detail: `consecutive_fails=${this.consecutiveClaimFails}`,
          durationMs: Date.now() - cycleStart,
        });

        // Optional OTP bot auto-failover if current bot is empty/stuck
        if (cfg.autoFailoverBots && this.consecutiveClaimFails >= 4) {
          const nextBot = nextFailoverProfileId(this.otpBotProfile);
          console.log(`[Slot #${this.account.slotNo}] Failover OTP bot: ${this.otpBotProfile} -> ${nextBot}`);
          this.consecutiveClaimFails = 0;
          this.consecutivePoolSkips = 0;
          this.localExcludes = [];
          this.setOtpBotProfile(nextBot);
          this.db.setAccountOtpBot(this.account.id, nextBot);
        }
        this._setStage('backoff', '');
        const baseBackoff = Number(cfg.claimFailBackoffMs ?? 1_200);
        await this._sleepInterruptible(Math.min(5_000, baseBackoff * this.consecutiveClaimFails));
        return;
      }

      this.consecutiveClaimFails = 0;
      lockedPhone = claimed.phone;
      this.attemptsInRun += 1;

      const skipRegistered = cfg.skipRegistered === true;
      let checkRes = null;
      let watermark = null;

      if (skipRegistered) {
        // Optional filter ON: check registration status BEFORE watermark RPC & BEFORE send_otp
        this._setStage('checking', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'checking');

        checkRes = await this.toingClient.checkMobile(lockedPhone, {
          shouldAbort: () => this._isAborted(),
        });
        if (checkRes?.aborted || this._isAborted()) return;

        if (!checkRes?.ok) {
          this.db.recordMetric(this.account.id, 'check_mobile_fail', Date.now() - cycleStart);
          this.lastError = `check_mobile: ${checkRes?.error || 'failed'}`.slice(0, 180);
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'skip',
            reason: 'check_mobile_failed',
            detail: `${checkRes?.error || 'unknown status'} — safe skip (OTP nahi bheja)`,
            durationMs: Date.now() - cycleStart,
          });
          this._setStage('backoff', '');
          await this._sleepInterruptible(500);
          return;
        }

        if (checkRes.registered === true) {
          const skippedPhone = lockedPhone;
          this.consecutivePoolSkips += 1;
          this.db.markNumberUsed(skippedPhone, {
            status: 'already_registered',
            slotId: this.account.id,
            cooldownDays: this._providerTag() === 'blinkit_plus' ? (1 / 24) : (this._providerTag() === 'swiggy' ? 3 : cfg.usedCooldownDays),
            source: 'toing_check',
            service: this._providerTag(),
          });
          lockedPhone = ''; // claim already released inside markNumberUsed TX
          this.db.recordMetric(this.account.id, 'already_registered_skip', Date.now() - cycleStart);
          this._logNumberEvent({
            phone: skippedPhone,
            outcome: 'skip',
            reason: 'already_registered',
            detail: checkRes.message || 'Already Registered on Toing — turant skip (OTP nahi bheja)',
            durationMs: Date.now() - cycleStart,
          });
          this._rotateBotIfPoolExhausted(cfg, 'already_registered');
          this._lastCycleWasFastSkip = true;
          return;
        }

        this._setStage('sending_otp', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'sending_otp');
        watermark = await this.client.captureOtpWatermark(lockedPhone);
        if (this._isAborted()) return;
      } else {
        // Default (NO registered filter): BOTH NEW and ALREADY REGISTERED numbers get OTP!
        // Run check_mobile (only for is_new flag, non-fatal) + OTP watermark in parallel for max speed.
        this._setStage('sending_otp', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'sending_otp');

        const [chk, wm] = await Promise.all([
          this.toingClient.checkMobile(lockedPhone, {
            shouldAbort: () => this._isAborted(),
          }).catch(() => ({ ok: false, registered: null, isNew: false, key: '' })),
          this.client.captureOtpWatermark(lockedPhone),
        ]);
        if (chk?.aborted || this._isAborted()) return;
        checkRes = chk;
        watermark = wm;
      }

      const isNew = Boolean(checkRes?.isNew);

      let otpSessionRelease = null;
      if (typeof this.toingClient.acquireOtpSessionLock === 'function') {
        this._setStage('queuing_otp', lockedPhone);
        otpSessionRelease = await this.toingClient.acquireOtpSessionLock({
          shouldAbort: () => this._isAborted(),
        });
        if (this._isAborted()) return;
        this._setStage('sending_otp', lockedPhone);
      }

      let sendRes;
      try {
        console.log(`[Slot #${this.account.slotNo}] 📨 SEND_OTP ${lockedPhone} | ${isNew ? 'FRESH ✅' : 'EXISTING ✅'} | bot=${this.otpBotProfile}${claimed.reusedOnScreen ? ' (on-screen)' : ''}`);

        sendRes = await this.toingClient.sendOtp(lockedPhone, {
          shouldAbort: () => this._isAborted(),
          preferredKey: checkRes?.key || '',
        });
      if (sendRes.aborted || this._isAborted()) return;

      if (!sendRes.ok) {
        // ⚡ PROVIDER SKIP — jo provider khud kehta hai "is number par OTP
        // mat bhejo" (Blinkit: already registered). Toing me ye `skip` nahi
        // aata, wahan already-registered login mode me jata hai. Isliye ye
        // check `skipRegistered` setting se independent hai.
        if (sendRes.skip === true) {
          const skippedPhone = lockedPhone;
          this.consecutivePoolSkips += 1;
          this.db.markNumberUsed(skippedPhone, {
            status: 'already_registered',
            slotId: this.account.id,
            cooldownDays: this._providerTag() === 'blinkit_plus' ? (1 / 24) : (this._providerTag() === 'swiggy' ? 3 : cfg.usedCooldownDays),
            source: 'provider_skip',
            service: this._providerTag(),
          });
          lockedPhone = ''; // claim already released inside markNumberUsed TX
          this.db.recordMetric(this.account.id, 'already_registered_skip', Date.now() - cycleStart);
          this._logNumberEvent({
            phone: skippedPhone,
            outcome: 'skip',
            reason: 'already_registered',
            detail: sendRes.reason || 'Already Registered — provider ne skip bola (OTP nahi bheja)',
            durationMs: Date.now() - cycleStart,
          });
          this._rotateBotIfPoolExhausted(cfg, 'provider_skip');
          this._lastCycleWasFastSkip = true;
          return;
        }

        if (skipRegistered && sendRes.alreadyRegistered) {
          const skippedPhone = lockedPhone;
          this.consecutivePoolSkips += 1;
          this.db.markNumberUsed(skippedPhone, {
            status: 'already_registered',
            slotId: this.account.id,
            cooldownDays: this._providerTag() === 'blinkit_plus' ? (1 / 24) : (this._providerTag() === 'swiggy' ? 3 : cfg.usedCooldownDays),
            source: 'toing_send_otp',
            service: this._providerTag(),
          });
          lockedPhone = '';
          this.db.recordMetric(this.account.id, 'already_registered_skip', Date.now() - cycleStart);
          this._logNumberEvent({
            phone: skippedPhone,
            outcome: 'skip',
            reason: 'already_registered',
            detail: sendRes.reason || 'Already Registered (send_otp response)',
            durationMs: Date.now() - cycleStart,
          });
          this._rotateBotIfPoolExhausted(cfg, 'already_registered_send_otp');
          this._lastCycleWasFastSkip = true;
          return;
        }

        // Persist permanently suspended Swiggy/Toing accounts (3d for Swiggy, else 30d) so NO other slot retries them!
        if (sendRes.suspended) {
          const suspendedPhone = lockedPhone;
          const coolDays = this._providerTag() === 'swiggy' ? 3 : Math.max(1, Number(cfg.cooldownDays || 30));
          this.consecutivePoolSkips += 1;
          this.db.markNumberUsed(suspendedPhone, {
            status: 'suspended',
            slotId: this.account.id,
            cooldownMs: coolDays * 24 * 60 * 60 * 1000,
            source: 'swiggy_suspended',
            service: this._providerTag(),
          });
          lockedPhone = ''; // already released inside markNumberUsed TX
          this.db.recordMetric(this.account.id, 'send_otp_fail', Date.now() - cycleStart);
          this.lastError = `suspended: ${sendRes.reason || 'Account suspended'}`.slice(0, 180);
          this._logNumberEvent({
            phone: suspendedPhone,
            outcome: 'skip',
            reason: 'account_suspended',
            detail: `${sendRes.reason || 'Swiggy account suspended'} (${coolDays}d cooldown set — koi slot retry nahi karega)`,
            durationMs: Date.now() - cycleStart,
          });
          this._rotateBotIfPoolExhausted(cfg, 'account_suspended');
          this._lastCycleWasFastSkip = true;
          return;
        }

        // Persist phone-specific Swiggy/Toing OTP blocks so NO other slot retries this number!
        if (Number(sendRes.retryCooldownMs) > 0) {
          const blockedPhone = lockedPhone;
          const coolMin = Math.max(1, Math.round(sendRes.retryCooldownMs / 60_000));
          this.consecutivePoolSkips += 1;
          this.db.markNumberUsed(blockedPhone, {
            status: 'send_otp_blocked',
            slotId: this.account.id,
            cooldownMs: sendRes.retryCooldownMs,
            source: 'swiggy_block',
            service: this._providerTag(),
          });
          lockedPhone = ''; // already released inside markNumberUsed TX
          this.db.incrementAccountAttempt(this.account.id, { failed: true });
          this.db.recordMetric(this.account.id, 'send_otp_fail', Date.now() - cycleStart);
          this.lastError = `send_otp_blocked: ${sendRes.reason || 'blocked'}`.slice(0, 180);
          this._logNumberEvent({
            phone: blockedPhone,
            outcome: 'drop',
            reason: 'send_otp_blocked',
            detail: `${sendRes.reason || 'Swiggy blocking OTPs'} (${coolMin}m cooldown set — doosra slot retry nahi karega)`,
            durationMs: Date.now() - cycleStart,
          });
          this._rotateBotIfPoolExhausted(cfg, 'send_otp_blocked');
          this._lastCycleWasFastSkip = true;
          return;
        }

        this.consecutiveSendFails += 1;
        this.db.incrementAccountAttempt(this.account.id, { failed: true });
        this.db.recordMetric(this.account.id, 'send_otp_fail', Date.now() - cycleStart);
        this.lastError = `send_otp: ${sendRes.reason || 'failed'}`.slice(0, 180);
        this._logNumberEvent({
          phone: lockedPhone,
          outcome: 'drop',
          reason: 'send_otp_failed',
          detail: `${sendRes.reason || `${this._providerTag()} send_otp failed`}${sendRes.status ? ` (HTTP ${sendRes.status})` : ''}`,
          durationMs: Date.now() - cycleStart,
        });
        this._setStage('backoff', '');
        await this._sleepInterruptible(Math.min(4_000, 600 * this.consecutiveSendFails));
        return;
      }
      this.consecutiveSendFails = 0;
      this.consecutivePoolSkips = 0;

      // 4 + 5. Wait for OTP and verify on Toing Pro (same x-user-key as send_otp!).
      // If a stray/wrong 6-digit SMS code (e.g. from another app on a shared SIM) gets rejected
      // while >= 5s remain in the OTP budget, reject that code and keep waiting for the real Swiggy OTP!
      const rawOtpBudgetMs = Math.max(4_000, Number(cfg.otpTimeoutMs) || 30_000);
      // In serialized Zepto mode (1 key), cap dead-SIM wait at 13s so 10-12s SMS aren't dropped
      // while dead SIMs still release quickly. In Blinkit Plus (20/min target), use 13s; in Swiggy (100-acct burst), 16s.
      const isBlinkitPlus = this._providerTag() === 'blinkit_plus';
      const isSwiggy = this._providerTag() === 'swiggy';
      const otpBudgetMs = otpSessionRelease
        ? Math.min(rawOtpBudgetMs, 13_000)
        : (isBlinkitPlus ? Math.min(rawOtpBudgetMs, 14_500) : (isSwiggy ? Math.min(rawOtpBudgetMs, 16_000) : rawOtpBudgetMs));
      const effectiveRefreshMs = otpSessionRelease
        ? Math.min(Number(cfg.otpRefreshMs) || 2_200, 900)
        : (isBlinkitPlus ? Math.min(Number(cfg.otpRefreshMs) || 2_200, 750) : (isSwiggy ? Math.min(Number(cfg.otpRefreshMs) || 2_200, 950) : cfg.otpRefreshMs));
      const otpStartedAt = Date.now();
      const otpDeadline = otpStartedAt + otpBudgetMs;
      const rejectedCodes = new Set();
      let totalRefreshAttempts = 0;
      let wrongOtpRetries = 0;
      const maxWrongOtpRetries = 2;

      while (true) {
        const remainingMs = otpDeadline - Date.now();
        if (remainingMs < 1_500) {
          const timedOutPhone = lockedPhone;
          this.db.incrementAccountAttempt(this.account.id, { failed: true });
          this.db.recordMetric(this.account.id, 'otp_timeout', Date.now() - cycleStart);
          this.lastError = `OTP timeout on ${timedOutPhone}`;
          const elapsedSec = ((Date.now() - otpStartedAt) / 1000).toFixed(1);
          const rawCoolMin = Number(cfg.otpTimeoutCooldownMin ?? 10);
          const coolMin = this._providerTag() === 'blinkit_plus' ? Math.min(rawCoolMin, 10) : rawCoolMin;
          if (coolMin > 0) {
            this.db.markNumberUsed(timedOutPhone, {
              status: 'otp_timeout_cool',
              slotId: this.account.id,
              cooldownMs: coolMin * 60_000,
              source: 'otp_timeout',
              service: this._providerTag(),
            });
            lockedPhone = '';
          }
          this._logNumberEvent({
            phone: timedOutPhone,
            outcome: 'drop',
            reason: 'otp_timeout',
            detail: `${elapsedSec}s me koi valid OTP nahi aaya (${totalRefreshAttempts} refreshes, bot=${this.otpBotProfile}${coolMin > 0 ? `, ${coolMin}m cool` : ''})`,
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        this._setStage('waiting_otp', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'waiting_otp');

        const waitBaseline = watermark
          ? { ...watermark, rejectedCodes }
          : { ids: new Set(), codes: new Set(), rejectedCodes, ts: otpStartedAt, afterMs: otpStartedAt, messageId: 0 };

        const otpRes = await this.client.waitForOtp(lockedPhone, {
          baseline: waitBaseline,
          timeoutMs: remainingMs,
          refreshMs: effectiveRefreshMs,
          shouldAbort: () => this._isAborted(),
          // Sirf active provider ka brand accept — doosri service ka card nahi.
          provider: this._providerTag(),
        });
        totalRefreshAttempts += Number(otpRes?.attempts || 0);
        if (otpRes.aborted || this._isAborted()) return;

        // ⚠️ Yahan pehle `^\d{6}$` tha — Blinkit 4-digit bhejta hai, isliye har
        // valid OTP "timeout" ban jata tha (log: "2.3s me koi OTP nahi aaya").
        //
        // Ab do case alag-alag hain:
        //   (a) code AAYA par length galat  -> provider/parser ka bug, number
        //       ko blame nahi kar sakte. Number cooldown me NAHI jayega.
        //   (b) code hi nahi aaya (timeout) -> OTP bot ne diya hi nahi. Agar
        //       0 refreshes hue to ye BILKUL humari galti hai (wait turant
        //       abort ho gaya — bot chala hi nahi) — number fresh rehna chahiye.
        // Sirf (c) sach me 30s tak refresh karke kuch na mila -> number cook.
        if (!otpRes.ok || !isValidOtpCode(otpRes.code, this._providerTag())) {
          const timedOutPhone = lockedPhone;
          this.db.incrementAccountAttempt(this.account.id, { failed: true });
          this.db.recordMetric(this.account.id, 'otp_timeout', Date.now() - cycleStart);
          this.lastError = `OTP timeout on ${timedOutPhone}`;
          const elapsedSec = ((Date.now() - otpStartedAt) / 1000).toFixed(1);
          const rawCoolMin = Number(cfg.otpTimeoutCooldownMin ?? 10);
          const coolMin = this._providerTag() === 'blinkit_plus' ? Math.min(rawCoolMin, 10) : rawCoolMin;
          const gotCode = Boolean(otpRes?.ok && otpRes?.code);
          // Sirf refresh attempts asli signal hai — wall-clock nahi. Mock/slow
          // CI me time kam ho sakta hai, par 0 refreshes ka matlab pakka hai ki
          // humne bot se poochha hi nahi.
          const numberAtFault = !gotCode && totalRefreshAttempts > 0;
          if (gotCode) {
            // (a) Hamari galti — OTP aa gaya par accept nahi hua. Log me dikhe.
            console.warn(
              `[Slot #${this.slotNo}] ⚠️ OTP mila par accept nahi hua: code=${JSON.stringify(String(otpRes.code || ''))} provider=${this._providerTag()} — number cooldown me NAHI daala`,
            );
          } else if (!numberAtFault) {
            // (b) Wait hi nahi hua — number bilkul fresh hai, dobara try karega.
            console.warn(
              `[Slot #${this.slotNo}] ⚠️ OTP wait aborted in ${elapsedSec}s (${totalRefreshAttempts} refreshes) — number cooldown me NAHI daala (${timedOutPhone} fresh rahega)`,
            );
          }
          if (coolMin > 0 && numberAtFault) {
            this.db.markNumberUsed(timedOutPhone, {
              status: 'otp_timeout_cool',
              slotId: this.account.id,
              cooldownMs: coolMin * 60_000,
              source: 'otp_timeout',
              service: this._providerTag(),
            });
            lockedPhone = '';
          } else {
            // Number swasth hai — claim chhod do taaki koi bhi slot ise turant
            // le sake. Warna active_claims me atka reh jata (TTL 30s+).
            try { this.db.releaseClaim(timedOutPhone, this.account.id); } catch { /* ignore */ }
            lockedPhone = '';
          }
          this._logNumberEvent({
            phone: timedOutPhone,
            outcome: 'drop',
            reason: 'otp_timeout',
            detail: `${elapsedSec}s me koi OTP nahi aaya (${totalRefreshAttempts} refreshes, bot=${this.otpBotProfile}${coolMin > 0 && numberAtFault ? `, ${coolMin}m cool` : ', number fresh — retry hoga'})`,
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        // 5. Verify OTP on Toing Pro (stick to same x-user-key as send_otp!)
        this._setStage('verifying', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'verifying');

        // Active provider ke saath sender brand match karta hai?
        const otpSender = String(otpRes.sender || '');
        const badBrand = Boolean(otpSender) && isForeignProviderSender(otpSender, this._providerTag());

        const verifyRes = await this.toingClient.verifyOtp({
          mobile: lockedPhone,
          otp: otpRes.code,
          sid: sendRes.sid,
          tid: sendRes.tid,
          deviceId: sendRes.deviceId,
          isNew,
        }, {
          shouldAbort: () => this._isAborted(),
          preferredKey: sendRes.key || '',
        });
        if (verifyRes.aborted || this._isAborted()) return;

        if (verifyRes.ok) {
          break;
        }

        const verifyReason = String(verifyRes.reason || 'verify_otp failed');
        const isWrongOtp = /(invalid|incorrect|wrong|mismatch|enter.*valid.*otp|verification\s*failed)/i.test(verifyReason);
        const remAfterVerify = otpDeadline - Date.now();
        if (isWrongOtp && wrongOtpRetries < maxWrongOtpRetries && remAfterVerify >= 5_000) {
          wrongOtpRetries += 1;
          rejectedCodes.add(String(otpRes.code));
          this.logger?.info?.(
            `[Slot #${this.slotNo}] 🔁 OTP ${otpRes.code} invalid on ${lockedPhone} (${verifyReason}) — ignoring stray code & waiting ${(remAfterVerify / 1000).toFixed(1)}s more for real Swiggy OTP`
          );
          continue;
        }

        this.db.incrementAccountAttempt(this.account.id, { failed: true });
        this.db.recordMetric(this.account.id, 'verify_fail', Date.now() - cycleStart);
        this.lastError = `verify_otp: ${verifyReason}`.slice(0, 180);
        this._logNumberEvent({
          phone: lockedPhone,
          outcome: 'drop',
          reason: 'verify_failed',
          detail: `OTP ${otpRes.code} rejected: ${verifyReason}`,
          durationMs: Date.now() - cycleStart,
        });
        // ⚠️ Claim chhodo. Pehle yahan releaseClaim nahi hota tha — claim
        // active_claims me pada rehta aur wahi number slab me lock ho jata.
        try { this.db.releaseClaim(lockedPhone, this.account.id); } catch { /* ignore */ }
        // Doosre brand ka OTP accept ho gaya tha? Warna ek hi kharab number
        // loop me aata rehta hai. Is case me number ko blame nahi karte
        // (cooldown nahi), bas signal log karte hain.
        if (badBrand) {
          console.warn(
            `[Slot #${this.slotNo}] ⚠️ verify fail ${lockedPhone} — OTP sender provider ke brand ka nahi tha (provider=${this._providerTag()}), number fresh rahega`,
          );
        }
        return;
      }
      } finally {
        try { otpSessionRelease?.(); } catch { /* ignore */ }
      }

      let activeSendRes = sendRes;
      let activeIsNew = isNew;

      // 5b. 🍔 SWIGGY SPECIAL FLOW: already-registered number ko login ke baad
      // delete OTP bhej kar delete karo, phir SAME number par fresh login/signup OTP!
      if (this._providerTag() === 'swiggy' && !activeIsNew) {
        this._setStage('deleting', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'deleting');

        await this._sleepInterruptible(1_000);
        if (this._isAborted()) return;

        const delWm = await this.client.captureOtpWatermark(lockedPhone);
        if (this._isAborted()) return;

        const delStart = await this.toingClient.deleteStart(lockedPhone, {
          preferredKey: activeSendRes.key || '',
          shouldAbort: () => this._isAborted(),
        });
        if (delStart?.aborted || this._isAborted()) return;
        if (!delStart?.ok) {
          await this.toingClient.removeAccount?.(lockedPhone, { preferredKey: activeSendRes.key || '' }).catch(() => {});
          this.lastError = `delete_start: ${delStart?.reason || 'failed'}`.slice(0, 180);
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'drop',
            reason: 'delete_start_failed',
            detail: delStart?.reason || 'Swiggy delete OTP send fail',
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        const swiggySubOtpTimeoutMs = Math.min(Number(cfg.otpTimeoutMs) || 30_000, 18_000);
        const swiggySubRefreshMs = Math.min(Number(cfg.otpRefreshMs) || 2_200, 950);
        const delRejected = new Set([String(otpRes.code)]);
        let delOtp = await this.client.waitForOtp(lockedPhone, {
          baseline: { ...delWm, rejectedCodes: delRejected },
          timeoutMs: swiggySubOtpTimeoutMs,
          refreshMs: swiggySubRefreshMs,
          shouldAbort: () => this._isAborted(),
          provider: this._providerTag(),
        });
        if (delOtp?.aborted || this._isAborted()) return;
        if (!delOtp?.ok) {
          await this.toingClient.removeAccount?.(lockedPhone, { preferredKey: activeSendRes.key || '' }).catch(() => {});
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'drop',
            reason: 'delete_otp_timeout',
            detail: 'Swiggy delete OTP timeout',
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        let delConf = await this.toingClient.deleteConfirm(lockedPhone, delOtp.code, {
          preferredKey: activeSendRes.key || '',
          shouldAbort: () => this._isAborted(),
        });
        if (delConf?.aborted || this._isAborted()) return;
        if (!delConf?.ok && delConf?.otpRejected) {
          delRejected.add(String(delOtp.code));
          const retryDelOtp = await this.client.waitForOtp(lockedPhone, {
            baseline: { ...delWm, rejectedCodes: delRejected },
            timeoutMs: 8_000,
            refreshMs: swiggySubRefreshMs,
            shouldAbort: () => this._isAborted(),
            provider: this._providerTag(),
          });
          if (retryDelOtp?.aborted || this._isAborted()) return;
          if (retryDelOtp?.ok) {
            delOtp = retryDelOtp;
            delConf = await this.toingClient.deleteConfirm(lockedPhone, delOtp.code, {
              preferredKey: activeSendRes.key || '',
              shouldAbort: () => this._isAborted(),
            });
            if (delConf?.aborted || this._isAborted()) return;
          }
        }
        if (!delConf?.ok) {
          await this.toingClient.removeAccount?.(lockedPhone, { preferredKey: activeSendRes.key || '' }).catch(() => {});
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'drop',
            reason: 'delete_confirm_failed',
            detail: delConf?.reason || 'Swiggy delete confirm fail',
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        console.log(`[Slot #${this.account.slotNo}] 🗑 DELETED existing Swiggy ${lockedPhone} — ab fresh login OTP bhej raha hoon`);
        await this._sleepInterruptible(1_500);
        if (this._isAborted()) return;

        // Fresh login/signup on same number
        this._setStage('relogin_otp', lockedPhone);
        this.db.updateClaimStage(lockedPhone, this.account.id, 'relogin_otp');
        const reWm = await this.client.captureOtpWatermark(lockedPhone);
        if (this._isAborted()) return;

        const reSend = await this.toingClient.sendOtp(lockedPhone, {
          preferredKey: activeSendRes.key || '',
          shouldAbort: () => this._isAborted(),
        });
        if (reSend?.aborted || this._isAborted()) return;
        if (!reSend?.ok) {
          await this.toingClient.removeAccount?.(lockedPhone, { preferredKey: activeSendRes.key || '' }).catch(() => {});
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'drop',
            reason: 'relogin_send_otp_failed',
            detail: reSend?.reason || 'Swiggy re-login send_otp fail',
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        const reRejected = new Set([String(otpRes.code), String(delOtp.code)]);
        let reOtp = await this.client.waitForOtp(lockedPhone, {
          baseline: { ...reWm, rejectedCodes: reRejected },
          timeoutMs: swiggySubOtpTimeoutMs,
          refreshMs: swiggySubRefreshMs,
          shouldAbort: () => this._isAborted(),
          provider: this._providerTag(),
        });
        if (reOtp?.aborted || this._isAborted()) return;
        if (!reOtp?.ok) {
          await this.toingClient.removeAccount?.(lockedPhone, { preferredKey: reSend.key || activeSendRes.key || '' }).catch(() => {});
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'drop',
            reason: 'relogin_otp_timeout',
            detail: 'Swiggy re-login OTP timeout',
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        let reVerify = await this.toingClient.verifyOtp({
          mobile: lockedPhone,
          otp: reOtp.code,
          sid: reSend.sid,
          tid: reSend.tid,
          deviceId: reSend.deviceId,
          isNew: true,
        }, {
          preferredKey: reSend.key || activeSendRes.key || '',
          shouldAbort: () => this._isAborted(),
        });
        if (reVerify?.aborted || this._isAborted()) return;
        if (!reVerify?.ok && reVerify?.otpRejected) {
          reRejected.add(String(reOtp.code));
          const retryReOtp = await this.client.waitForOtp(lockedPhone, {
            baseline: { ...reWm, rejectedCodes: reRejected },
            timeoutMs: 8_000,
            refreshMs: swiggySubRefreshMs,
            shouldAbort: () => this._isAborted(),
            provider: this._providerTag(),
          });
          if (retryReOtp?.aborted || this._isAborted()) return;
          if (retryReOtp?.ok) {
            reOtp = retryReOtp;
            reVerify = await this.toingClient.verifyOtp({
              mobile: lockedPhone,
              otp: reOtp.code,
              sid: reSend.sid,
              tid: reSend.tid,
              deviceId: reSend.deviceId,
              isNew: true,
            }, {
              preferredKey: reSend.key || activeSendRes.key || '',
              shouldAbort: () => this._isAborted(),
            });
            if (reVerify?.aborted || this._isAborted()) return;
          }
        }
        if (!reVerify?.ok) {
          await this.toingClient.removeAccount?.(lockedPhone, { preferredKey: reSend.key || activeSendRes.key || '' }).catch(() => {});
          this._logNumberEvent({
            phone: lockedPhone,
            outcome: 'drop',
            reason: 'relogin_verify_failed',
            detail: reVerify?.reason || 'Swiggy re-login verify fail',
            durationMs: Date.now() - cycleStart,
          });
          return;
        }

        activeSendRes = reSend;
        activeIsNew = true;
      }

      // 6. Export clean session JSON (3x automatic retry so verified account is NEVER lost)
      this._setStage('exporting', lockedPhone);
      this.db.updateClaimStage(lockedPhone, this.account.id, 'exporting');

      if (this._providerTag() === 'blinkit_plus' && typeof this.toingClient.checkFlat50Coupon === 'function') {
        const couponRes = await this.toingClient.checkFlat50Coupon(lockedPhone, {
          shouldAbort: () => this._isAborted(),
        });
        if (couponRes?.aborted || this._isAborted()) return;
        console.log(`[Slot #${this.account.slotNo}] 🏷 COUPON_CHECK ${lockedPhone} | eligible=${couponRes?.eligible} | ${couponRes?.reason || ''}`);
        if (couponRes?.ok && couponRes.eligible === false) {
          const delRes = await this.toingClient.deleteAccount?.(lockedPhone);
          const removedPhone = lockedPhone;
          this.db.markNumberUsed(removedPhone, {
            status: 'no_flat50_removed',
            slotId: this.account.id,
            cooldownDays: 1,
            source: 'coupon_check',
            service: this._providerTag(),
          });
          lockedPhone = '';
          this._logNumberEvent({
            phone: removedPhone,
            outcome: 'drop',
            reason: 'no_flat50_offer',
            detail: `₹50 off on ₹199 nahi tha — account removed (${delRes?.ok ? 'deleted' : delRes?.reason || 'delete_err'})`,
            durationMs: Date.now() - cycleStart,
          });
          return;
        }
      }

      const exportRes = await this.toingClient.exportAccount(lockedPhone, {
        otpState: activeSendRes,
        preferredKey: activeSendRes.key || '',
      });

      const durationMs = Date.now() - cycleStart;

      // 7. Single atomic SQLite commit: saves session + 30d cooldown + delivery_queue + metrics
      const committed = this.db.commitCompletedSignup({
        phone: lockedPhone,
        slotId: this.account.id,
        otpBot: this.otpBotProfile,
        isNew: activeIsNew,
        exportObj: exportRes.exportObj,
        // Filename provider se — Blinkit bana to blinkit-*.json
        fileName: `${this._providerTag()}-${lockedPhone}.json`,
        deliveryChatId: cfg.deliveryChatId || cfg.primaryOwnerId,
        cooldownDays: this._providerTag() === 'blinkit_plus' ? (1 / 24) : (this._providerTag() === 'swiggy' ? 3 : cfg.usedCooldownDays),
        durationMs,
      });

      lockedPhone = ''; // already released inside commitCompletedSignup TX
      this.createdInRun += 1;
      this.lastError = '';
      this._logNumberEvent({
        phone: committed.exportObj.mobile,
        outcome: 'ok',
        reason: isNew ? 'created_new' : 'created_existing',
        detail: `${isNew ? 'NEW' : 'EXISTING'} created & queued in ${(durationMs / 1000).toFixed(1)}s`,
        durationMs,
        logConsole: false,
      });
      this.onSignupSuccess?.({
        slotNo: this.account.slotNo,
        phone: committed.exportObj.mobile,
        isNew,
        durationMs,
        sessionId: committed.sessionId,
      });
    } catch (err) {
      if (this._isAborted()) return;
      const action = this._handleTelegramError(err);
      // Only destroy & recreate TelegramClient on dead sessions or real connection errors —
      // NEVER tear down a healthy MTProto socket on FLOOD_WAIT or non-fatal bot UI errors!
      if (this.client && (action === 'dead' || isConnectionError(err))) {
        try { await this.client.disconnect(); } catch { }
        this.client = null;
      }
      if (action === 'dead') {
        this.stopRequested = true;
      } else if (action === 'cooldown') {
        this._wakeCooldown = false;
        const waitMs = Math.max(2_000, this.cooldownUntil - Date.now());
        await this._sleepInterruptible(waitMs, { wakeOnCooldownReset: true });
        if (!this.stopRequested) {
          this.healthStatus = 'ready';
          this.cooldownUntil = 0;
          this.db.updateAccountHealth(this.account.id, { healthStatus: 'ready', cooldownUntil: 0, lastError: '' });
        }
      } else {
        await this._sleepInterruptible(1_500);
      }
    } finally {
      if (lockedPhone) {
        this.db.releaseClaim(lockedPhone, this.account.id);
      }
      this.currentPhone = '';
    }
  }

  async _runLoop() {
    // Respect existing persisted cooldown on startup
    if (this.healthStatus === 'cooldown' && this.cooldownUntil > Date.now()) {
      this._wakeCooldown = false;
      this._setStage('cooldown', '');
      await this._sleepInterruptible(this.cooldownUntil - Date.now(), { wakeOnCooldownReset: true });
      if (this.stopRequested) return;
      this.healthStatus = 'ready';
      this.cooldownUntil = 0;
      this.db.updateAccountHealth(this.account.id, { healthStatus: 'ready', cooldownUntil: 0 });
    }

    while (!this.stopRequested && this.healthStatus !== 'dead') {
      // PAUSE GATE: harvest ya manual takeover ke dauran koi Telegram action
      // nahi. Iske bina worker usi session par "NEW NUMBER" tap karta rehta tha
      // (production bug). Pause khatam hone par wahi se aage chalta hai.
      if (this.pauseReason) {
        await this._waitWhilePaused();
        if (this.stopRequested) break;
        continue;
      }

      this._cycleAborted = false;
      await this._runSingleCycle();
      // Cycle ke turant baad bhi pause check — harvest ne beech me shuru kiya ho.
      if (this.pauseReason) continue;
      if (this.stopRequested || this.healthStatus === 'dead') break;

      // Tiny randomized jitter keeps 50 slots desynchronized (smoother throughput, fewer 429 bursts)
      this._setStage('idle', '');
      const cfg = this.getRuntimeConfig();
      const isFastBlinkit = this._providerTag() === 'blinkit_plus';
      const minJ = isFastBlinkit ? 50 : Math.max(0, Number(cfg.slotJitterMinMs) || 200);
      const maxJ = isFastBlinkit ? 200 : Math.max(minJ, Number(cfg.slotJitterMaxMs) || 800);
      const jitter = this._lastCycleWasFastSkip
        ? Math.min(350, minJ)
        : (minJ + Math.floor(Math.random() * (maxJ - minJ + 1)));
      if (jitter > 0) await this._sleepInterruptible(jitter);
    }
  }

  getStatusSnapshot(now = Date.now()) {
    return {
      id: this.account.id,
      slotNo: this.account.slotNo,
      label: this.account.label,
      otpBot: this.otpBotProfile,
      running: this.running,
      stage: this.stage,
      paused: Boolean(this.pauseReason),
      pauseReason: this.pauseReason || '',
      stageAgeSec: Math.round(Math.max(0, now - this.stageStartedAt) / 1000),
      currentPhone: this.currentPhone,
      healthStatus: this.healthStatus,
      cooldownLeftSec: this.cooldownUntil > now ? Math.ceil((this.cooldownUntil - now) / 1000) : 0,
      lastError: this.lastError,
      createdInRun: this.createdInRun,
      attemptsInRun: this.attemptsInRun,
    };
  }
}
