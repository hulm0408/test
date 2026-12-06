// ===== OTP ENGINE v2 — STREAM BASED =====================================
//
// PURANA TARIKA (hata diya):
//   har number ke liye alag poll, 45s budget, timeout, 0-poll storm...
//
// NAYA TARIKA:
//   1. Panels par SSE stream khula rehta hai (ek connection, hamesha)
//   2. Number stock se uthao -> check_mobile -> send_otp
//   3. OTP ka "intezaar" = hub.waitForOtp() — ek promise, koi polling nahi
//   4. OTP aaya (push) -> verify -> export -> JSON
//
// Kyunki OTP push se aata hai, "OTP ka intezaar" ka koi budget nahi hota.
// Sirf ek safety timeout hai (default 3 min) taaki koi number hamesha ke
// liye na atke.

import { OtpHub } from './otp-hub.js';
import { isValidOtpCode } from './otp-parser.js';
import { isDeadSourceError } from './firebase-source-health.js';

export const E_STAGE = Object.freeze({
  QUEUED: 'queued',
  PROBING: 'probing',
  SENDING: 'sending',
  WAITING_OTP: 'waiting_otp',
  VERIFYING: 'verifying',
  EXPORTING: 'exporting',
  DONE: 'done',
  FAIL: 'fail',
});

export const E_STAGE_LABEL = Object.freeze({
  [E_STAGE.QUEUED]: '📥 queue',
  [E_STAGE.PROBING]: '🔍 probing',
  [E_STAGE.SENDING]: '📨 sending',
  [E_STAGE.WAITING_OTP]: '📬 OTP wait',
  [E_STAGE.VERIFYING]: '🔐 verifying',
  [E_STAGE.EXPORTING]: '📤 exporting',
  [E_STAGE.DONE]: '✅ done',
  [E_STAGE.FAIL]: '❌ fail',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

export class OtpEngine {
  constructor({
    db,
    toingClient,
    logger = console,
    getRuntimeConfig = () => ({}),
    listPoolNumbers = null,
    fetchImpl = fetch,
    onSession = null,
    shouldAbort = null,
  } = {}) {
    this.db = db;
    this.toingClient = toingClient;
    this.logger = logger;
    this.getRuntimeConfig = getRuntimeConfig;
    this.listPoolNumbers = listPoolNumbers;
    this.fetchImpl = fetchImpl;
    this.onSession = onSession;
    this._shouldAbort = shouldAbort;

    this.hub = new OtpHub({
      db,
      logger,
      fetchImpl,
      onOtp: (o) => this._onOtpMatched(o),
      onPanelDead: (src, err) => this._onPanelDead(src, err),
    });

    this.activity = new Map(); // phone -> { stage, since, detail, mode }
    this.stock = [];            // { phone, deviceId, source }
    this.stockSeen = new Set();
    this.inflight = new Set();  // phones currently in pipeline
    this.running = false;
    this._loops = [];
    this._wake = null;

    this.stats = {
      added: 0, probed: 0, sent: 0, waiting: 0, otp: 0, verified: 0,
      exported: 0, failed: 0, probeFails: 0, sendFails: 0,
      verifyFails: 0, exportFails: 0, otpTimeouts: 0,
      fresh: 0, login: 0, scans: 0, deadPanels: 0, skipped: 0,
    };
    this.startedAt = 0;
    this.lastScan = { at: 0, added: 0, error: '' };
    this.deadPanels = new Map(); // sourceKey -> { error, at, name }
    this.exhausted = false;
    this._scanCursor = Math.floor(Math.random() * 5000);
    // Dashboard ise padhta hai. start()/stop() isko set karte hain.
    this.desiredRunning = false;
    this.lastError = '';
  }

  // Provider ka short tag — filename aur delivery ke liye.
  _providerTag() {
    try {
      const p = String(this.getRuntimeConfig?.().otpProvider || 'toing').toLowerCase();
      // toing / blinkit / blinkit_plus / flipkart / swiggy / zepto — har provider ka apna tag,
      // filename bhi apna (zepto-<phone>.json).
      if (p === 'blinkit' || p === 'blinkit_plus' || p === 'flipkart' || p === 'swiggy' || p === 'zepto') return p;
      return 'toing';
    } catch { return 'toing'; }
  }

  _aborted() {
    return this._shouldAbort ? Boolean(this._shouldAbort()) : false;
  }

  _log(level, msg) {
    try { this.logger?.[level]?.(`[OTP] ${msg}`); } catch { /* ignore */ }
  }

  _setStage(phone, stage, detail = '', mode = '') {
    if (!phone) return;
    const prev = this.activity.get(phone);
    this.activity.set(phone, {
      stage,
      since: prev?.stage === stage ? prev.since : Date.now(),
      detail: String(detail || '').slice(0, 60),
      mode: mode || prev?.mode || '',
    });
  }

  _drop(phone) {
    this.activity.delete(phone);
    this.inflight.delete(phone);
    // NOTE: stockSeen se NAHI hatate — warna wahi number baar baar stock me
    // aata rahega. Cooldown DB me lagta hai (markNumberUsed), wahi kaafi hai.
  }

  // ── START / STOP ────────────────────────────────────────────────────────
  async start() {
    if (this.running) return { ok: true, already: true };
    const sources = this._liveSources();
    if (!sources.length) {
      return { ok: false, reason: 'no_sources', error: 'Koi Firebase source nahi hai' };
    }

    this.running = true;
    this.desiredRunning = true;
    this.startedAt = Date.now();
    this.exhausted = false;
    this.lastError = '';

    const cfg = this.getRuntimeConfig();
    const isBlinkitPlus = this._providerTag() === 'blinkit_plus';
    const isSwiggy = this._providerTag() === 'swiggy';
    // Do NOT open 180 blind SSE streams at startup (they dump 40k+ old messages and freeze the event loop).
    // Instead, ensurePanelStream() opens SSE streams on-demand for the exact panels of numbers in flight!
    const sendN = isSwiggy
      ? clamp(Math.max(Number(cfg.engineSendWorkers || 0), 45), 1, 60)
      : (isBlinkitPlus ? clamp(Math.max(Number(cfg.engineSendWorkers || 0), 25), 1, 50) : clamp(cfg.engineSendWorkers ?? 8, 1, 50));
    const verifyN = isSwiggy
      ? clamp(Math.max(Number(cfg.engineVerifyWorkers || 0), 35), 1, 50)
      : clamp(cfg.engineVerifyWorkers ?? 6, 1, 40);
    this._log('info', `🏭 ENGINE start — on-demand SSE across ${sources.length} panels, `
      + `send:${sendN} verify:${verifyN}`);

    this._loops = [
      this._stockLoop(),
      this._heartbeatLoop(),
      ...Array.from({ length: sendN }, (_, i) => this._sendLoop(i + 1)),
      ...Array.from({ length: verifyN }, (_, i) => this._verifyLoop(i + 1)),
      this._panelWatchLoop(),
    ];

    return {
      ok: true,
      workers: { send: sendN, verify: verifyN, streams: this.hub.streams.size },
      sources: sources.length,
    };
  }

  async stop({ gracefulMs = 5_000 } = {}) {
    if (!this.running) {
      // desiredRunning ko bhi neeche karo — warna dashboard "chal raha hai"
      // dikhata rehta hai jabki kuch nahi chal raha.
      this.desiredRunning = false;
      return { ok: true, already: true };
    }
    this.running = false;
    this.desiredRunning = false;
    this._wakeAll();

    const loops = this._loops;
    this._loops = [];
    await Promise.race([
      Promise.allSettled(loops),
      sleep(gracefulMs),
    ]);
    await this.hub.stopPanels();
    this.activity.clear();
    this.inflight.clear();
    this._log('info', `🛑 ENGINE stop — ${this.stats.exported} JSON export hue`);
    return { ok: true, exported: this.stats.exported };
  }

  _wakeAll() {
    try { this._wake?.(); } catch { /* ignore */ }
  }

  // ── SOURCES ─────────────────────────────────────────────────────────────
  _sourceKey(source) {
    return String(source?.id ?? source?.url ?? '');
  }

  _liveSources() {
    let all = [];
    try { all = this.db.listFirebaseRunSources() || []; } catch { all = []; }
    const now = Date.now();
    return all
      .filter((s) => !this._isDead(s, now))
      .sort((a, b) => {
        const aQ = Number(a.quarantinedUntil || 0) > now ? 1 : 0;
        const bQ = Number(b.quarantinedUntil || 0) > now ? 1 : 0;
        if (aQ !== bQ) return aQ - bQ;
        return Number(b.okCount || 0) - Number(a.okCount || 0);
      });
  }

  _streamSources(sources) {
    const isSwiggy = this._providerTag() === 'swiggy';
    const maxS = isSwiggy ? 180 : clamp(this.getRuntimeConfig?.()?.engineMaxStreams ?? 80, 10, 180);
    return (sources || []).slice(0, maxS);
  }

  _isDead(source, now = Date.now()) {
    const rec = this.deadPanels.get(this._sourceKey(source));
    if (!rec) return false;
    if (now < rec.until) return true;
    this.deadPanels.delete(this._sourceKey(source));
    this._log('info', `♻️ Panel ${rec.name} quarantine khatam — dobara try`);
    return false;
  }

  _onPanelDead(source, error) {
    const key = this._sourceKey(source);
    const errStr = String(error || '');
    const isPermDead = /423|deactivated|404|not found/i.test(errStr) || isDeadSourceError(errStr);
    const banMs = isPermDead ? 7 * 24 * 60 * 60_000 : 30 * 60_000;
    this.deadPanels.set(key, {
      until: Date.now() + banMs,
      error: errStr.slice(0, 180),
      at: Date.now(),
      name: String(source?.name || key),
    });
    this.stats.deadPanels += 1;
    try {
      this.db.db.prepare(
        'UPDATE firebase_sources SET quarantined_until = ?, last_error = ?, fail_streak = fail_streak + 1 WHERE id = ?',
      ).run(Date.now() + banMs, errStr.slice(0, 160), key);
    } catch { /* best-effort */ }
  }

  // ── STOCK ───────────────────────────────────────────────────────────────
  async _stockLoop() {
    let emptyScans = 0;
    while (this._running()) {
      const cfg = this.getRuntimeConfig();
      const tag = this._providerTag();
      const target = tag === 'swiggy'
        ? clamp(Math.max(Number(cfg.engineStockTarget || 0), 600), 5, 5_000)
        : (tag === 'blinkit_plus' ? clamp(Math.max(Number(cfg.engineStockTarget || 0), 300), 5, 5_000) : clamp(cfg.engineStockTarget ?? 120, 5, 5_000));
      let added = 0;
      let batchTimedOut = false;
      const cancelRef = { cancelled: false };
      try {
        if (this.stock.length < target) {
          added = await Promise.race([
            this._refill(target, cancelRef),
            this._sleep(6_000).then(() => { batchTimedOut = true; cancelRef.cancelled = true; return 0; }),
          ]);
        }
      } catch (err) {
        cancelRef.cancelled = true;
        this._log('error', `scan: ${String(err?.message || err).slice(0, 100)}`);
      }
      if (batchTimedOut) {
        this._log('info', `⏱ scan batch 6s cap (cursor=${this._scanCursor}, stock=${this.stock.length}, scans=${this.stats.scans})`);
      }
      this.lastScan = { at: Date.now(), added, error: added ? '' : this.lastScan.error };

      if (this.stock.length === 0 && this.inflight.size === 0 && added === 0) {
        emptyScans += 1;
        // 7000+ panels me ek batch (500 panels) khali ho sakta hai — agle batch par turant jao;
        // sirf poore cycle (~15 batches) khali milne par 6s sleep karo.
        if (emptyScans >= 15) {
          if (!this.exhausted) {
            this.exhausted = true;
            this._log('warn', `🪫 Pool khali — ${this._exhaustionReason()}`);
          }
          await this._sleep(6_000);
          continue;
        }
        await this._sleep(250);
        continue;
      } else {
        emptyScans = 0;
        if (this.exhausted) { this.exhausted = false; this._log('info', '♻️ Pool wapas zinda'); }
      }
      await this._sleep(this.stock.length === 0 ? 400 : 1_500);
    }
  }

  _exhaustionReason() {
    if (this.deadPanels.size) {
      const first = [...this.deadPanels.values()][0];
      return `${this.deadPanels.size} panel dead (${String(first?.error || '').slice(0, 60)})`;
    }
    let blocked = 0;
    let nextFree = '';
    try {
      const row = this.db.db.prepare(
        'SELECT COUNT(*) AS c, MIN(cooldown_until) AS nx FROM used_numbers WHERE cooldown_until > ? AND service = ?',
      ).get(Date.now(), this._providerTag()) || {};
      blocked = Number(row.c || 0);
      const nx = Number(row.nx || 0);
      if (nx > Date.now()) nextFree = `${Math.ceil((nx - Date.now()) / 60_000)}m`;
    } catch { /* ignore */ }
    if (blocked) return `${blocked} numbers cooldown par (agla ${nextFree || '?'})`;
    return 'Pool me naye numbers nahi mile';
  }

  async _refill(want, cancelRef = { cancelled: false }) {
    const allSources = this._liveSources();
    if (!allSources.length) return 0;

    // Rotating window across ALL 7000+ Firebase panels (small fast 80-panel batches finish in ~2.5s).
    const batchSize = Math.min(allSources.length, 80);
    const startIdx = this._scanCursor % allSources.length;
    const sources = [];
    for (let i = 0; i < batchSize; i += 1) {
      sources.push(allSources[(startIdx + i) % allSources.length]);
    }
    this._scanCursor = (startIdx + batchSize) % allSources.length;

    const cfg = this.getRuntimeConfig();
    const isSwiggy = this._providerTag() === 'swiggy';
    const parallel = isSwiggy ? 40 : clamp(cfg.engineScanParallel ?? 24, 1, 48);
    const scanMs = isSwiggy ? 2_200 : clamp(cfg.engineScanMs ?? 8_000, 2_000, 40_000);
    const needed = want - this.stock.length;
    const now = Date.now();
    const maxPerPanel = 6;

    let added = 0;
    let cursor = 0;

    const workers = Array.from({ length: Math.min(parallel, sources.length) }, async () => {
      while (this._running() && !cancelRef.cancelled && added < needed) {
        const idx = cursor++;
        if (idx >= sources.length) return;
        const source = sources[idx];

        let pool = [];
        try {
          pool = await this.listPoolNumbers(source, { timeoutMs: scanMs, fetchImpl: this.fetchImpl, fast: isSwiggy });
        } catch (err) {
          const msg = String(err?.message || err).slice(0, 200);
          this.lastScan.error = msg.slice(0, 120);
          if (isDeadSourceError(msg)) this._onPanelDead(source, msg);
          continue;
        }
        this.stats.scans += 1;
        if (cancelRef.cancelled || !pool?.length) continue;

        const hasAnyProven = pool.some((e) => e?.smsProven === true && e?.online === true);
        let panelAdded = 0;
        for (const entry of pool) {
          if (added >= needed || panelAdded >= maxPerPanel || cancelRef.cancelled || !this._running()) break;
          if (entry?.online !== true) continue;
          if (isSwiggy && hasAnyProven && entry?.smsProven === false) continue;
          const phone = String(entry?.phone || '');
          if (!phone || this.stockSeen.has(phone) || this.inflight.has(phone)) continue;
          if (/-?DUMMY/i.test(String(entry?.deviceId || ''))) continue;
          // Per-service cooldown: sirf ACTIVE provider ka block dekho.
          // Blinkit par ye number fresh ho sakta hai jabki Toing par cooked.
          if (this.db.isPhoneBlocked(phone, now, {
            ignoreAlreadyRegistered: false, service: this._providerTag(),
          })) continue;

          this.stock.push({ ...entry, phone, source });
          this.stockSeen.add(phone);
          added += 1;
          panelAdded += 1;
          this._setStage(phone, E_STAGE.QUEUED, String(source?.name || ''));
        }
      }
    });

    await Promise.all(workers);
    this.stats.added += added;
    if (added > 0) this.lastScan.error = '';
    return added;
  }

  _take() {
    const item = this.stock.shift() || null;
    if (!item) return null;
    this.inflight.add(item.phone);
    return item;
  }

  // ── SEND LOOP (probe + send_otp + OTP wait) ─────────────────────────────
  async _sendLoop(workerNo) {
    const laneId = -Math.abs(Number(workerNo) || 1);
    while (this._running()) {
      const item = this._take();
      if (!item) { await this._sleep(200); continue; }
      const phone = item.phone;

      try {
        const cfg = this.getRuntimeConfig();
        const isBlinkitPlus = this._providerTag() === 'blinkit_plus';
        const isSwiggy = this._providerTag() === 'swiggy';
        const otpTimeoutMs = (isBlinkitPlus || isSwiggy)
          ? 14_000
          : clamp(cfg.engineOtpWaitMs ?? 180_000, 10_000, 600_000);

        // 1. claim
        const claim = this.db.tryClaimPhone(phone, laneId, {
          ttlMs: otpTimeoutMs + 30_000, ignoreAlreadyRegistered: false,
          service: this._providerTag(),
        });
        if (!claim.ok) { this._drop(phone); continue; }

        // Ensure SSE stream is OPEN for THIS number's Firebase panel before sendOtp!
        const srcKey = this._sourceKey(item.source);
        const streamReady = await this.hub.ensurePanelStreamReady(item.source, {
          maxStreams: isSwiggy ? 180 : 120,
          waitMs: 2_500,
        });
        if (!streamReady) {
          this.db.releaseClaim(phone, laneId);
          this._drop(phone);
          continue;
        }

        // 2. probe — mode decide
        this._setStage(phone, E_STAGE.PROBING);
        let mode = 'signup';
        try {
          const chk = await this.toingClient.checkMobile(phone, { shouldAbort: () => !this._running() });
          if (chk?.aborted) { this.db.releaseClaim(phone, laneId); this._drop(phone); continue; }
          if (chk?.ok && chk.registered === true) mode = 'login';
          else if (!chk?.ok) mode = 'unknown';
          this.stats.probed += 1;
        } catch {
          this.stats.probeFails += 1;
          mode = 'unknown';
        }

        // 3. OTP wait shuru karo SEND SE PEHLE — race miss nahi hogi.
        //    (Purane code me yahi bug tha: OTP aa jata tha, waiter baad me
        //     lagta tha, phir "0 polls" timeout.)
        const waitPromise = this.hub.waitForOtp(phone, {
          deviceIds: [item.deviceId].filter(Boolean),
          timeoutMs: otpTimeoutMs,
          since: Date.now() - 5_000,
          // Sirf active provider ka brand — doosri service ka OTP card nahi.
          provider: this._providerTag(),
          sourceKey: srcKey,
        });
        this.stats.waiting += 1;
        this._setStage(phone, E_STAGE.WAITING_OTP, 'waiting', mode);

        // 4. send_otp
        this._setStage(phone, E_STAGE.SENDING, '', mode);
        const sendRes = await this.toingClient.sendOtp(phone, {
          shouldAbort: () => !this._running(),
        }).catch((err) => ({ ok: false, reason: String(err?.message || err) }));

        if (sendRes?.aborted) {
          this.hub.cancelWaiter(phone, 'aborted');
          this.db.releaseClaim(phone, laneId);
          this._drop(phone);
          continue;
        }
        if (!sendRes?.ok) {
          // ⚡ SKIP RULE (Blinkit): provider ne `skip: true` bola to number
          // chhod do — OTP bekar nahi jayega, retry nahi. Toing me already
          // registered = login mode (JSON banta hai), par Blinkit me owner
          // ka rule hai: already registered = default SKIP.
          if (sendRes?.skip === true) {
            this.hub.cancelWaiter(phone, 'skipped');
            this.stats.skipped += 1;
            this._drop(phone);
            try { this.db.releaseClaim(phone, laneId); } catch { /* ignore */ }
            this._log('info', `⏭ SKIP ${phone} — already registered (${sendRes.reason || 'provider rule'})`);
            continue;
          }

          this.stats.sendFails += 1;
          const reason = String(sendRes?.reason || 'send_otp failed');
          if (sendRes?.suspended || Number(sendRes?.retryCooldownMs) > 0) {
            try {
              this.db.markNumberUsed(phone, {
                status: sendRes.suspended ? 'suspended' : 'send_otp_blocked',
                slotId: laneId,
                cooldownMs: sendRes.suspended ? 3 * 24 * 60 * 60_000 : Number(sendRes.retryCooldownMs),
                source: 'otp_engine',
                service: this._providerTag(),
              });
            } catch { /* ignore */ }
          }
          // already registered → login mode se ek retry (Toing behaviour)
          if (/already\s*registered/i.test(reason) && mode !== 'login') {
            const retry = await this.toingClient.sendOtp(phone, { shouldAbort: () => !this._running() })
              .catch(() => ({ ok: false }));
            if (retry?.ok) {
              mode = 'login';
              this._setStage(phone, E_STAGE.WAITING_OTP, 'waiting (login)', mode);
            } else {
              this.hub.cancelWaiter(phone, 'send_failed');
              this.stats.failed += 1;
              this._fail(phone, laneId, reason.slice(0, 40));
              continue;
            }
          } else {
            this.hub.cancelWaiter(phone, 'send_failed');
            this.stats.failed += 1;
            this._fail(phone, laneId, reason.slice(0, 40));
            continue;
          }
        } else {
          this.stats.sent += 1;
          if (mode === 'login') this.stats.login += 1; else this.stats.fresh += 1;
          this._setStage(phone, E_STAGE.WAITING_OTP, 'waiting', mode);
        }

        // Provider ka session state — Blinkit/Zepto family verify + export
        // me sid/tid/deviceId chahiye. Toing blank ignore karta hai.
        const otpState = {
          sid: String(sendRes?.sid || ''),
          tid: String(sendRes?.tid || ''),
          deviceId: String(sendRes?.deviceId || ''),
          key: String(sendRes?.key || ''),
        };

        // 5. OTP ka intezaar — PUSH se aayega, polling nahi
        const otp = await waitPromise;
        // OTP ki length provider ke hisaab se honi chahiye — Zepto/Toing 6,
        // Blinkit 4-6. Galat length par verify bekar jata hai.
        if (otp?.ok && !isValidOtpCode(otp.code, this._providerTag())) {
          this.stats.otpTimeouts += 1;
          console.warn(
            `[OTP] ⚠️ ${phone}: code ${JSON.stringify(String(otp.code || ''))} provider=${this._providerTag()} ke length rule se match nahi — chhoda`,
          );
          this._fail(phone, laneId, 'otp length mismatch');
          continue;
        }
        if (!otp?.ok) {
          this.stats.otpTimeouts += 1;
          this._fail(phone, laneId, otp?.reason === 'timeout' ? 'OTP timeout' : 'no OTP');
          continue;
        }

        this.stats.otp += 1;
        try {
          this.db.recordFirebaseOtpResult(otp.sourceId || item.source?.id, {
            ok: true, deviceId: otp.deviceId || item.deviceId || '', latencyMs: 0,
          });
        } catch { /* ignore */ }

        // 6. verify
        this._setStage(phone, E_STAGE.VERIFYING, `otp ${otp.code}`, mode);
        const isNew = mode !== 'login';
        // ⚡ sid/tid/deviceId zaroori hain — Blinkit/Zepto family verify
        // inhe maangti hai. Toing inhe ignore karta hai agar na mile.
        const ver = await this.toingClient.verifyOtp({
          mobile: phone,
          otp: otp.code,
          isNew,
          sid: otpState.sid,
          tid: otpState.tid,
          deviceId: otpState.deviceId,
        }, { preferredKey: otpState.key || '', shouldAbort: () => !this._running() }).catch((err) => ({ ok: false, reason: String(err?.message || err) }));

        if (!ver?.ok) {
          this.stats.verifyFails += 1;
          this._fail(phone, laneId, String(ver?.reason || 'verify fail').slice(0, 40));
          continue;
        }
        this.stats.verified += 1;

        let activeOtpState = otpState;
        let activeIsNew = isNew;

        // 6b. 🍔 SWIGGY: already-registered login ke baad delete OTP -> delete -> same number fresh login
        if (this._providerTag() === 'swiggy' && !activeIsNew) {
          await new Promise((r) => setTimeout(r, 300));
          if (!this._running()) {
            this.db.releaseClaim(phone, laneId);
            this._drop(phone);
            continue;
          }
          const delWait = this.hub.waitForOtp(phone, {
            deviceIds: [item.deviceId].filter(Boolean),
            timeoutMs: Math.max(otpTimeoutMs, 20_000),
            since: Date.now() - 2_000,
            provider: this._providerTag(),
            sourceKey: srcKey,
          });
          const delStart = await this.toingClient.deleteStart(phone, {
            preferredKey: activeOtpState.key || '',
            shouldAbort: () => !this._running(),
          }).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
          if (!delStart?.ok) {
            this.hub.cancelWaiter(phone, 'delete_start_fail');
            await this.toingClient.removeAccount?.(phone, { preferredKey: activeOtpState.key || '' }).catch(() => {});
            this._fail(phone, laneId, String(delStart?.reason || 'delete start fail').slice(0, 40));
            continue;
          }
          const delOtp = await delWait;
          if (!delOtp?.ok) {
            await this.toingClient.removeAccount?.(phone, { preferredKey: activeOtpState.key || '' }).catch(() => {});
            this._fail(phone, laneId, 'delete OTP timeout');
            continue;
          }
          const delConf = await this.toingClient.deleteConfirm(phone, delOtp.code, {
            preferredKey: activeOtpState.key || '',
            shouldAbort: () => !this._running(),
          }).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
          if (!delConf?.ok) {
            await this.toingClient.removeAccount?.(phone, { preferredKey: activeOtpState.key || '' }).catch(() => {});
            this._fail(phone, laneId, String(delConf?.reason || 'delete confirm fail').slice(0, 40));
            continue;
          }

          await new Promise((r) => setTimeout(r, 500));
          if (!this._running()) {
            this.db.releaseClaim(phone, laneId);
            this._drop(phone);
            continue;
          }

          const reWait = this.hub.waitForOtp(phone, {
            deviceIds: [item.deviceId].filter(Boolean),
            timeoutMs: Math.max(otpTimeoutMs, 20_000),
            since: Date.now() - 2_000,
            provider: this._providerTag(),
            sourceKey: srcKey,
          });
          const reSend = await this.toingClient.sendOtp(phone, {
            preferredKey: activeOtpState.key || '',
            shouldAbort: () => !this._running(),
          }).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
          if (!reSend?.ok) {
            this.hub.cancelWaiter(phone, 'relogin_send_fail');
            await this.toingClient.removeAccount?.(phone, { preferredKey: activeOtpState.key || '' }).catch(() => {});
            this._fail(phone, laneId, String(reSend?.reason || 'relogin send fail').slice(0, 40));
            continue;
          }
          const reOtp = await reWait;
          if (!reOtp?.ok) {
            await this.toingClient.removeAccount?.(phone, { preferredKey: reSend.key || activeOtpState.key || '' }).catch(() => {});
            this._fail(phone, laneId, 'relogin OTP timeout');
            continue;
          }
          const reVer = await this.toingClient.verifyOtp({
            mobile: phone,
            otp: reOtp.code,
            isNew: true,
            sid: reSend.sid,
            tid: reSend.tid,
            deviceId: reSend.deviceId,
          }, {
            preferredKey: reSend.key || activeOtpState.key || '',
            shouldAbort: () => !this._running(),
          }).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
          if (!reVer?.ok) {
            await this.toingClient.removeAccount?.(phone, { preferredKey: reSend.key || activeOtpState.key || '' }).catch(() => {});
            this._fail(phone, laneId, String(reVer?.reason || 'relogin verify fail').slice(0, 40));
            continue;
          }
          activeOtpState = reSend;
          activeIsNew = true;
        }

        // 6c. 🏷 BLINKIT PLUS: only keep accounts with ₹50 OFF @ ₹199 (offer50=true)
        if (this._providerTag() === 'blinkit_plus' && typeof this.toingClient.checkFlat50Coupon === 'function') {
          const couponRes = await this.toingClient.checkFlat50Coupon(phone, {
            shouldAbort: () => !this._running(),
          });
          if (couponRes?.aborted || !this._running()) {
            this.db.releaseClaim(phone, laneId);
            this._drop(phone);
            continue;
          }
          this._log('info', `🏷 COUPON_CHECK ${phone} | eligible=${couponRes?.eligible} | ${couponRes?.reason || ''}`);
          if (couponRes?.ok && couponRes.eligible === false) {
            const delRes = await this.toingClient.deleteAccount?.(phone);
            this.db.markNumberUsed(phone, {
              status: 'no_flat50_removed',
              slotId: laneId,
              cooldownDays: 1,
              source: 'coupon_check',
              service: this._providerTag(),
            });
            this.stats.skipped += 1;
            this._log('info', `🗑 REMOVED ${phone} | No ₹50 off on ₹199 (${delRes?.ok ? 'deleted' : delRes?.reason || 'delete_err'})`);
            this._drop(phone);
            continue;
          }
        }

        // 7. export
        this._setStage(phone, E_STAGE.EXPORTING, '', mode);
        const exp = await this.toingClient.exportAccount(phone, {
          otpState: activeOtpState,
          preferredKey: activeOtpState.key || '',
          shouldAbort: () => !this._running(),
        }).catch((err) => ({ ok: false, reason: String(err?.message || err) }));

        if (!exp?.ok || !exp?.exportObj) {
          this.stats.exportFails += 1;
          this._fail(phone, laneId, 'export fail');
          continue;
        }

        const cfg2 = this.getRuntimeConfig();
        this.db.commitCompletedSignup({
          phone, slotId: -1,
          otpBot: `otp-engine:${mode}`,
          isNew: activeIsNew,
          exportObj: exp.exportObj,
          // File ka naam provider se — Blinkit se bana JSON blinkit-*.json
          fileName: `${this._providerTag()}-${phone}.json`,
          deliveryChatId: cfg2.deliveryChatId || cfg2.primaryOwnerId || '',
          cooldownDays: this._providerTag() === 'blinkit_plus' ? (1 / 24) : (this._providerTag() === 'swiggy' ? 3 : (cfg2.usedCooldownDays || 30)),
        });

        this.stats.exported += 1;
        this._setStage(phone, E_STAGE.DONE, `${mode}`);
        this._log('info', `✅ JSON ${phone} (${mode}) — total ${this.stats.exported}`);
        try { this.onSession?.({ phone, mode, fileName: `${this._providerTag()}-${phone}.json` }); } catch { /* ignore */ }

        this._drop(phone);
      } catch (err) {
        this.stats.failed += 1;
        this._log('error', `worker ${workerNo} ${phone}: ${String(err?.message || err).slice(0, 90)}`);
        try { this.db.releaseClaim(phone, laneId); } catch { /* ignore */ }
        this._drop(phone);
      }
    }
  }

  _fail(phone, laneId, reason) {
    try { this.db.releaseClaim(phone, laneId); } catch { /* ignore */ }
    try {
      this.db.markNumberUsed(phone, {
        status: 'engine_fail', slotId: -1, cooldownMs: 10 * 60_000, source: 'engine',
        service: this._providerTag(),
      });
    } catch { /* ignore */ }
    this._setStage(phone, E_STAGE.FAIL, reason);
    this._log('info', `❌ ${phone} — ${reason}`);
    this._drop(phone);
  }

  // OTP hub se match aaya — activity update (optional, debug ke liye)
  _onOtpMatched(o) {
    // waiter promise khud resolve ho chuka hai; yahan sirf log
    this._log('info', `📬 OTP ${o.phone} (${o.sourceName || ''})`);
  }

  // ── VERIFY LOOP (reserved: abhi verify send loop me hai) ────────────────
  async _verifyLoop(workerNo) {
    // Verify send loop ke andar hota hai kyunki OTP ka promise wahi hold
    // karta hai. Ye loop sirf future me parallel verify ke liye jagah hai.
    while (this._running()) await this._sleep(1_500);
  }

  // ── HEARTBEAT (10s live telemetry) ────────────────────────────────────
  async _heartbeatLoop() {
    while (this._running()) {
      await this._sleep(10_000);
      if (!this._running()) break;
      try {
        const h = this.hub.snapshot();
        this._log(
          'info',
          `📊 stock=${this.stock.length} inflight=${this.inflight.size} scans=${this.stats.scans} `
          + `added=${this.stats.added} sent=${this.stats.sent} otp=${this.stats.otp} `
          + `ver=${this.stats.verified} exp=${this.stats.exported} `
          + `to=${this.stats.otpTimeouts} sendFail=${this.stats.sendFails} verFail=${this.stats.verifyFails} `
          + `streams=${h.open}/${h.streams} wait=${h.waiting} ev=${h.events} msg=${h.messages}`,
        );
      } catch { /* ignore */ }
    }
  }

  // ── PANEL WATCHDOG ──────────────────────────────────────────────────────
  async _panelWatchLoop() {
    while (this._running()) {
      await this._sleep(30_000);
      if (!this._running()) break;
      try {
        const restarted = this.hub.revalidateStreams();
        if (restarted) this._log('info', `♻️ ${restarted} stale stream restart kiye`);
      } catch (err) {
        this._log('error', `watch: ${String(err?.message || err).slice(0, 90)}`);
      }
    }
  }

  _running() {
    return this.running && !this._aborted();
  }

  // Interruptible sleep — stop() turant jagata hai
  _sleep(ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, ms));
      timer.unref?.();
      this._wake = finish;
    });
  }

  // ── SNAPSHOT (panel ke liye) ────────────────────────────────────────────
  getSnapshot() {
    const now = Date.now();
    const elapsedSec = this.startedAt ? Math.max(1, Math.round((now - this.startedAt) / 1000)) : 0;
    const byStage = new Map();
    for (const stage of Object.values(E_STAGE)) byStage.set(stage, []);

    for (const [phone, act] of this.activity) {
      const list = byStage.get(act.stage);
      if (!list) continue;
      list.push({
        phone,
        mode: act.mode,
        ageSec: Math.round((now - act.since) / 1000),
        detail: act.detail,
      });
    }

    const hubSnap = this.hub.snapshot();
    return {
      running: this.running,
      elapsedSec,
      perMinute: elapsedSec ? Number(((this.stats.exported / elapsedSec) * 60).toFixed(2)) : 0,
      stock: this.stock.length,
      inflight: this.inflight.size,
      exhausted: this.exhausted,
      exhaustionReason: this.exhausted ? this._exhaustionReason() : '',
      stats: { ...this.stats },
      stages: {
        queued: byStage.get(E_STAGE.QUEUED) || [],
        probing: byStage.get(E_STAGE.PROBING) || [],
        sending: byStage.get(E_STAGE.SENDING) || [],
        waiting: byStage.get(E_STAGE.WAITING_OTP) || [],
        verifying: byStage.get(E_STAGE.VERIFYING) || [],
        exporting: byStage.get(E_STAGE.EXPORTING) || [],
      },
      counts: {
        queued: (byStage.get(E_STAGE.QUEUED) || []).length,
        probing: (byStage.get(E_STAGE.PROBING) || []).length,
        sending: (byStage.get(E_STAGE.SENDING) || []).length,
        waiting: (byStage.get(E_STAGE.WAITING_OTP) || []).length,
        verifying: (byStage.get(E_STAGE.VERIFYING) || []).length,
        exporting: (byStage.get(E_STAGE.EXPORTING) || []).length,
      },
      hub: hubSnap,
      deadPanels: [...this.deadPanels.values()].map((d) => ({
        name: d.name, error: d.error.slice(0, 140),
        ageMin: Math.round((now - d.at) / 60_000),
      })),
      lastScan: this.lastScan,
      // ── Dashboard compatibility ─────────────────────────────────────────
      // bot-ui/buildDashboard purane FirebaseManager ka shape maangta hai.
      // Ye keys na dene se `fbSnap.health.total` par Telegraf crash hota tha
      // ("Cannot read properties of undefined (reading 'total')").
      desiredRunning: this.desiredRunning === true,
      health: this._healthSnapshot(),
      activeLanes: this.inflight.size,
      createdInRun: this.stats.exported,
      skippedRegisteredInRun: this.stats.login,
      otpTimeoutsInRun: this.stats.otpTimeouts,
      lastError: this.lastError || '',
    };
  }

  // Panels ka health summary — DB ka apna helper use karo, duplicate SQL nahi.
  // (Pehle yahan alag SQL tha jo galat columns padhta tha aur dashboard
  //  `health.total` par crash kar deta tha.)
  _healthSnapshot() {
    try {
      const h = this.db.getFirebaseHealthSummary?.();
      if (h && typeof h.total === 'number') return h;
    } catch { /* fall through */ }
    const hub = this.hub.snapshot();
    return {
      total: hub.streams, live: hub.open, open: hub.open,
      failed: hub.failed, quarantined: 0, neverTried: 0,
    };
  }
}
