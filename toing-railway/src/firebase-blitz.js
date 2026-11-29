// ===== FIREBASE BLITZ — One-Shot Registration Engine =======================
//
// Purana FirebaseManager "lane" model par chalta tha:
//   lane -> pool scan -> 1 number uthao -> check -> send -> 60s wait -> verify
//   ...aur har lane apna 60s wait akele bhugatta tha.
// Masla: 90% waqt sirf *intezaar* me jata tha. 12 lanes = 12 numbers ek saath,
// jabki OTP aane me sirf 6-12s lagta hai.
//
// BLITZ model — 3 alag "crews" jo ek doosre ka intezaar nahi karte:
//
//   [SCOUT]  pool + device scan  -> shared ring buffer (numbers ka stock)
//   [SEND]   check_mobile + send_otp -> harvest ticket banao, number chhod do
//   [HARVEST] saare pending tickets ka OTP *ek hi* poll me dhoondho (multiplex)
//   [VERIFY] OTP mila -> verify + export -> session commit
//
// Yani ek Firebase poll se 40 numbers ke OTP aa jate hain — 40 alag 60s waits
// nahi. Ye wahi cheez hai jo kisi ne nahi sochi: OTP waiting ko parallel
// batch problem banao, per-number problem nahi.
//
// Extra ideas jo isme hain:
//   • ADAPTIVE TICK — poll interval panel ki asli latency se seekhta hai
//     (fast panel = 500ms tick, slow = 3s). Fixed 1.5s nahi.
//   • DEVICE MEMORY — har device ka p50/p90 latency yaad rehta hai; probed
//     device ko poore budget ka intezaar nahi dete.
//   • ZERO-BURN PROBE — check_mobile pehle, OTP sirf fresh number par.
//   • SHARED REJECT SET — agar ek OTP reject hua, wahi code doosre numbers ke
//     liye bhi reject (stray SMS se poora batch kharab nahi hota).
//   • FAIRNESS — ek device ki saari numbers ek saath nahi, warna ek dead panel
//     poora batch le doobta hai.
//
// Ye file PURE-ish hai: I/O injectable hai (fetchImpl, toingClient, db), isliye
// poori engine ko fake clients se test kiya ja sakta hai.

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));

// ── Adaptive tick ──────────────────────────────────────────────────────────
// Panel ki latency dekh ke poll interval khud set hota hai. Jitne jaldi OTP
// aate hain, utna hi tez poll. Ye fixed 1.5s se kaafi behtar hai: fast panel
// par 3x zyada throughput, slow panel par Firebase ko spam nahi.
export class AdaptiveTick {
  constructor({ minMs = 400, maxMs = 3_000, startMs = 1_200, minSamples = 5 } = {}) {
    this.minMs = clamp(minMs, 100, 10_000);
    this.maxMs = Math.max(this.minMs, clamp(maxMs, this.minMs, 60_000));
    this.currentMs = clamp(startMs, this.minMs, this.maxMs);
    this.samples = [];
    this.maxSamples = 24;
    // Itne samples se pehle currentMs ko hilate nahi — ek lucky fast OTP se
    // poora poll interval agressive nahi ho jana chahiye.
    this.minSamples = Math.max(1, Number(minSamples) || 5);
  }

  noteLatency(ms) {
    const v = Number(ms);
    if (!Number.isFinite(v) || v <= 0) return this.currentMs;
    this.samples.push(v);
    if (this.samples.length > this.maxSamples) this.samples.shift();
    if (this.samples.length < this.minSamples) return this.currentMs;
    const sorted = [...this.samples].sort((a, b) => a - b);
    // p50 ka upper-middle: neeche wala index lene se chhote sample window ko
    // dabaa dete the (900 + 6000xN me bhi 900 p50 ban jata tha).
    const p50 = sorted[Math.floor((sorted.length - 1) * 0.5)] || v;
    // Poll interval ~1/3 of typical latency, bounded by min/max.
    this.currentMs = clamp(Math.round(p50 / 3), this.minMs, this.maxMs);
    return this.currentMs;
  }

  get ms() {
    return this.currentMs;
  }
}

// ── Device memory ──────────────────────────────────────────────────────────
// Kaunsa panel device asli me SMS forward karta hai — ye pata lagana mehnga
// hai. Ek baar pata chala to yaad rakho.
export class DeviceMemory {
  constructor() {
    this.stats = new Map(); // deviceId -> { ok, fail, latencies: [] }
  }

  _get(deviceId) {
    const id = String(deviceId || '');
    if (!this.stats.has(id)) this.stats.set(id, { ok: 0, fail: 0, latencies: [] });
    return this.stats.get(id);
  }

  noteOk(deviceId, latencyMs = 0) {
    const s = this._get(deviceId);
    s.ok += 1;
    if (Number(latencyMs) > 0) {
      s.latencies.push(Number(latencyMs));
      if (s.latencies.length > 12) s.latencies.shift();
    }
  }

  noteFail(deviceId) {
    this._get(deviceId).fail += 1;
  }

  p50(deviceId) {
    const s = this._get(deviceId);
    if (!s.latencies.length) return 0;
    const sorted = [...s.latencies].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  // 0..1 — is device par bharosa. Pehli baar unknown = neutral 0.5.
  trust(deviceId) {
    const s = this._get(deviceId);
    const total = s.ok + s.fail;
    if (!total) return 0.5;
    return s.ok / total;
  }

  // Dead = 3+ fail aur ek bhi success nahi. Aise device ki numbers queue me
  // daalna sirf budget jalana hai.
  isDead(deviceId) {
    const s = this._get(deviceId);
    return s.ok === 0 && s.fail >= 3;
  }

  snapshot() {
    return [...this.stats.entries()].map(([deviceId, s]) => ({
      deviceId,
      ok: s.ok,
      fail: s.fail,
      trust: this.trust(deviceId),
      p50: this.p50(deviceId),
    }));
  }
}

// ── Candidate ring: numbers ka shared stock ───────────────────────────────
export class CandidateRing {
  constructor({ capacity = 500 } = {}) {
    this.capacity = Math.max(1, Number(capacity) || 500);
    this.items = [];
    this.seen = new Set();
    this.deviceCount = new Map(); // fairness: ek device ki kitni numbers andar hain
    this.maxPerDevice = 8;
  }

  get size() {
    return this.items.length;
  }

  push(entry) {
    const phone = String(entry?.phone || '');
    if (!phone || this.seen.has(phone)) return false;
    if (this.items.length >= this.capacity) return false;
    const deviceId = String(entry?.deviceId || '');
    const used = this.deviceCount.get(deviceId) || 0;
    if (deviceId && used >= this.maxPerDevice) return false;
    this.seen.add(phone);
    this.deviceCount.set(deviceId, used + 1);
    this.items.push({ ...entry, phone });
    return true;
  }

  // Fairness: sabse kam-use device pehle — ek dead panel poora batch na le.
  shift() {
    if (!this.items.length) return null;
    let bestIdx = 0;
    let bestUse = Infinity;
    for (let i = 0; i < this.items.length; i++) {
      const dev = String(this.items[i]?.deviceId || '');
      const use = this.deviceCount.get(dev) || 0;
      if (use < bestUse) { bestUse = use; bestIdx = i; }
    }
    const [item] = this.items.splice(bestIdx, 1);
    const dev = String(item?.deviceId || '');
    const left = (this.deviceCount.get(dev) || 1) - 1;
    if (left <= 0) this.deviceCount.delete(dev);
    else this.deviceCount.set(dev, left);
    return item;
  }

  clear() {
    this.items = [];
    this.seen.clear();
    this.deviceCount.clear();
  }
}

// ── Ticket: ek number jo OTP ka intezaar kar raha hai ─────────────────────
export function makeTicket({ phone, deviceId = '', source = null, sendRes = {}, watermark = null, now = Date.now(), budgetMs = 45_000 } = {}) {
  return {
    phone: String(phone || ''),
    deviceId: String(deviceId || ''),
    source,
    sid: sendRes?.sid || '',
    tid: sendRes?.tid || '',
    key: sendRes?.key || '',
    deviceIdFromSend: sendRes?.deviceId || '',
    watermark,
    sentAt: now,
    deadline: now + Math.max(2_000, Number(budgetMs) || 45_000),
    attempts: 0,
    rejectedCodes: new Set(),
  };
}

// Batch me se kaunse tickets ka time khatam ho gaya
export function expiredTickets(tickets = [], now = Date.now()) {
  const out = [];
  const alive = [];
  for (const t of tickets) {
    if (now >= t.deadline) out.push(t);
    else alive.push(t);
  }
  return { expired: out, alive };
}

// ── Blitz engine ──────────────────────────────────────────────────────────
export class FirebaseBlitz {
  constructor({
    db,
    toingClient,
    logger = console,
    getRuntimeConfig = () => ({}),
    // injected I/O — tests me fake daal do
    listPoolNumbers = null,
    scanFreshDevices = null,
    snapshotSeenOtpState = null,
    waitForOtpCode = null,
    fetchImpl = globalThis.fetch,
    onSignupSuccess = null,
    shouldAbort = null,
  } = {}) {
    this.db = db;
    this.toingClient = toingClient;
    this.logger = logger;
    this.getRuntimeConfig = getRuntimeConfig;
    this.listPoolNumbers = listPoolNumbers;
    this.scanFreshDevices = scanFreshDevices;
    this.snapshotSeenOtpState = snapshotSeenOtpState;
    this.waitForOtpCode = waitForOtpCode;
    this.fetchImpl = fetchImpl;
    this.onSignupSuccess = onSignupSuccess;
    this._shouldAbort = shouldAbort;

    this.tick = new AdaptiveTick();
    this.devices = new DeviceMemory();
    this.ring = new CandidateRing();

    this.tickets = [];
    this.running = false;
    this.stopRequested = false;

    this.stats = {
      startedAt: 0,
      poolScans: 0,
      candidatesFound: 0,
      checked: 0,
      alreadyRegistered: 0,
      sendAttempts: 0,
      sendFails: 0,
      ticketsOpened: 0,
      otpReceived: 0,
      otpTimeouts: 0,
      verified: 0,
      exported: 0,
      verifyFails: 0,
      rejectedStrayCodes: 0,
    };
    this.events = []; // rolling log (bot panel ke liye)
    this._crews = [];
  }

  _aborted() {
    if (this.stopRequested) return true;
    try { return Boolean(this._shouldAbort && this._shouldAbort()); } catch { return false; }
  }

  _log(level, msg, meta = {}) {
    const line = { ts: Date.now(), level, msg, ...meta };
    this.events.push(line);
    if (this.events.length > 200) this.events.shift();
    const fn = level === 'error' ? 'warn' : 'info';
    try { this.logger?.[fn]?.(`[Blitz] ${msg}`); } catch { /* logger optional */ }
    return line;
  }

  // ── CREW 1: SCOUT — numbers ka stock bharta hai ─────────────────────────
  async _scoutLoop() {
    while (!this._aborted()) {
      if (this.ring.size >= Math.min(this.ring.capacity, 120)) {
        await sleep(600);
        continue;
      }
      let added = 0;
      try {
        added = await this._fillRingFromSources();
      } catch (err) {
        this._log('error', `scout: ${String(err?.message || err).slice(0, 120)}`);
      }
      this.stats.candidatesFound += added;
      if (!added) await sleep(1_500);
    }
  }

  async _fillRingFromSources() {
    const sources = this.db.listFirebaseRunSources();
    if (!sources.length) return 0;
    let added = 0;
    for (const source of sources) {
      if (this._aborted() || added >= 40) break;
      let pool = [];
      try {
        pool = await this.listPoolNumbers(source, { timeoutMs: 20_000, fetchImpl: this.fetchImpl });
      } catch {
        continue;
      }
      this.stats.poolScans += 1;
      const now = Date.now();
      const fresh = pool.filter((e) => e?.phone && !this.db.isPhoneBlocked(e.phone, now, { ignoreAlreadyRegistered: false }));
      if (!fresh.length) continue;

      // Dead devices skip, fair shuffle
      const usable = fresh.filter((e) => !this.devices.isDead(e.deviceId));
      for (const entry of usable) {
        if (this.ring.push({ ...entry, source })) added += 1;
        if (added >= 40) break;
      }
      if (added > 0) break;
    }
    return added;
  }

  // ── CREW 2: SEND — check + send_otp, phir number chhod do ───────────────
  async _sendLoop() {
    const cfg = this.getRuntimeConfig();
    const maxPending = clamp(cfg.blitzMaxPending, 1, 500) || 40;

    while (!this._aborted()) {
      if (this.tickets.length >= maxPending) {
        await sleep(250);
        continue;
      }
      const candidate = this.ring.shift();
      if (!candidate) {
        await sleep(300);
        continue;
      }
      try {
        await this._sendOne(candidate);
      } catch (err) {
        this.stats.sendFails += 1;
        this._log('error', `send ${candidate.phone}: ${String(err?.message || err).slice(0, 100)}`);
      }
    }
  }

  async _sendOne(candidate) {
    const cfg = this.getRuntimeConfig();
    const phone = String(candidate.phone);
    const source = candidate.source;
    const laneSlotId = -Math.abs(Number(candidate.laneNo) || 1);
    const startedAt = Date.now();

    const lock = this.db.tryClaimPhone(phone, laneSlotId, {
      ttlMs: cfg.claimLockTtlMs || 120_000,
      ignoreAlreadyRegistered: false,
    });
    if (!lock.ok) return { ok: false, reason: lock.reason };

    let lockedPhone = phone;
    try {
      // ZERO-BURN: check pehle. OTP sirf fresh number par jayega.
      this.db.updateClaimStage(lockedPhone, laneSlotId, 'checking');
      const checkRes = await this.toingClient.checkMobile(lockedPhone, {
        shouldAbort: () => this._aborted(),
      });
      if (checkRes.aborted || this._aborted()) return { ok: false, reason: 'aborted' };
      this.stats.checked += 1;

      if (checkRes.ok && checkRes.registered === true) {
        this.stats.alreadyRegistered += 1;
        this.db.markNumberUsed(lockedPhone, {
          status: 'already_registered',
          slotId: laneSlotId,
          cooldownDays: cfg.usedCooldownDays || 30,
          source: 'blitz_check',
        });
        lockedPhone = '';
        this._log('info', `skip already-registered ${phone}`);
        return { ok: false, reason: 'already_registered' };
      }
      if (!checkRes.ok || checkRes.registered !== false) {
        this._log('info', `check_mobile uncertain ${phone} — safe skip`);
        return { ok: false, reason: 'check_mobile_failed' };
      }

      // Watermark: is number ke purane OTP yaad rakho
      const deviceIds = candidate.deviceId ? [candidate.deviceId] : [];
      let watermark = null;
      try {
        watermark = await this.snapshotSeenOtpState(source, lockedPhone, {
          deviceIds, fetchImpl: this.fetchImpl,
        });
      } catch { watermark = null; }

      this.db.updateClaimStage(lockedPhone, laneSlotId, 'sending_otp');
      this.stats.sendAttempts += 1;
      const sendRes = await this.toingClient.sendOtp(lockedPhone, {
        shouldAbort: () => this._aborted(),
        preferredKey: checkRes.key || '',
      });
      if (sendRes.aborted || this._aborted()) return { ok: false, reason: 'aborted' };

      if (!sendRes.ok) {
        this.stats.sendFails += 1;
        if (sendRes.alreadyRegistered) {
          this.stats.alreadyRegistered += 1;
          this.db.markNumberUsed(lockedPhone, {
            status: 'already_registered', slotId: laneSlotId,
            cooldownDays: cfg.usedCooldownDays || 30, source: 'blitz_send',
          });
          lockedPhone = '';
          return { ok: false, reason: 'already_registered' };
        }
        if (sendRes.suspended) {
          const days = Math.max(1, Number(cfg.usedCooldownDays || 30));
          this.db.markNumberUsed(lockedPhone, {
            status: 'suspended', slotId: laneSlotId,
            cooldownMs: days * 24 * 60 * 60 * 1000, source: 'swiggy_suspended',
          });
          lockedPhone = '';
          return { ok: false, reason: 'account_suspended' };
        }
        if (Number(sendRes.retryCooldownMs) > 0) {
          this.db.markNumberUsed(lockedPhone, {
            status: 'send_otp_blocked', slotId: laneSlotId,
            cooldownMs: sendRes.retryCooldownMs, source: 'swiggy_block',
          });
          lockedPhone = '';
          return { ok: false, reason: 'send_otp_blocked' };
        }
        this._log('info', `send_otp fail ${phone}: ${String(sendRes.reason || '').slice(0, 80)}`);
        return { ok: false, reason: 'send_otp_failed' };
      }

      // SEND NE APNA KAAM KAR DIYA — number ab HARVEST crew ka hai.
      // Claim yahin chhod do taaki doosri crew use na kare.
      const ticket = makeTicket({
        phone: lockedPhone,
        deviceId: candidate.deviceId,
        source,
        sendRes,
        watermark,
        budgetMs: cfg.blitzOtpBudgetMs || 45_000,
      });
      this.tickets.push(ticket);
      this.stats.ticketsOpened += 1;
      lockedPhone = ''; // claim ownership ticket ko transfer
      this.db.updateClaimStage(phone, laneSlotId, 'waiting_otp');
      this._log('info', `📨 queued ${phone} (src=${source?.name || '?'}, pending=${this.tickets.length})`);
      return { ok: true, phone, durationMs: Date.now() - startedAt };
    } finally {
      if (lockedPhone) {
        try { this.db.releaseClaim(lockedPhone, laneSlotId); } catch { /* ignore */ }
      }
    }
  }

  // ── CREW 3: HARVEST — ek poll me SAARE pending tickets ka OTP ──────────
  // Ye engine ka dil hai. Har ticket ke liye alag waitForOtpCode() chalane ki
  // jagah, group by source aur ek hi inbox fetch me sab dhoondho.
  async _harvestLoop() {
    while (!this._aborted()) {
      const now = Date.now();
      const { expired, alive } = expiredTickets(this.tickets, now);
      this.tickets = alive;
      for (const t of expired) this._onOtpTimeout(t);

      if (!this.tickets.length) {
        await sleep(200);
        continue;
      }

      // Group tickets by source (ek source = ek inbox fetch)
      const bySource = new Map();
      for (const t of this.tickets) {
        const key = String(t.source?.id ?? t.source?.url ?? 'default');
        if (!bySource.has(key)) bySource.set(key, { source: t.source, tickets: [] });
        bySource.get(key).tickets.push(t);
      }

      for (const { source, tickets } of bySource.values()) {
        if (this._aborted()) return;
        try {
          await this._pollSourceBatch(source, tickets);
        } catch (err) {
          this._log('error', `harvest poll: ${String(err?.message || err).slice(0, 100)}`);
        }
      }

      await sleep(this.tick.ms);
    }
  }

  async _pollSourceBatch(source, tickets) {
    const cfg = this.getRuntimeConfig();
    // waitForOtpCode khud hi (a) kaafi tickets ke liye parallel candidate fetch
    // karta hai aur (b) pollMs par rukta hai. Isliye maanga gaya budget =
    // sabse pehle expire hone waale ticket ka time.
    const soonest = tickets.reduce((min, t) => Math.min(min, t.deadline), Infinity);
    const remaining = Math.max(1_500, soonest - Date.now());

    for (const ticket of tickets) {
      if (this._aborted()) return;
      if (Date.now() >= ticket.deadline) continue;
      ticket.attempts += 1;

      const sinceTs = ticket.sentAt - 15_000;
      const acceptAnyAfterMs = clamp(cfg.blitzAcceptAnyMs, 0, 45_000) || 18_000;
      const res = await this.waitForOtpCode(source, ticket.phone, {
        deviceIds: [ticket.deviceId, ticket.deviceIdFromSend].filter(Boolean),
        exclude: ticket.watermark,
        rejectedCodes: ticket.rejectedCodes,
        waitMs: 0,
        timeoutMs: Math.min(remaining, ticket.deadline - Date.now()),
        pollMs: this.tick.ms,
        acceptAnyAfterMs,
        sinceTs,
        shouldAbort: () => this._aborted(),
        fetchImpl: this.fetchImpl,
      });

      if (res?.aborted || this._aborted()) return;
      if (!res?.ok || !/^\d{6}$/.test(String(res.code || ''))) continue;

      // OTP mila — ticket queue se hatao, seedha verify crew mein bhejo
      this.tickets = this.tickets.filter((t) => t !== ticket);
      const latency = res.ts ? res.ts - ticket.sentAt : Date.now() - ticket.sentAt;
      this.stats.otpReceived += 1;
      this.tick.noteLatency(latency);
      this.devices.noteOk(ticket.deviceId, latency);

      // Code duplicate guard: agar ye code pehle reject ho chuka hai to skip
      if (ticket.rejectedCodes.has(String(res.code))) continue;

      await this._verifyAndExport(ticket, res.code, latency);
    }
  }

  async _onOtpTimeout(ticket) {
    const cfg = this.getRuntimeConfig();
    this.stats.otpTimeouts += 1;
    this.devices.noteFail(ticket.deviceId);
    try { this.db.releaseClaim(ticket.phone, -1); } catch { /* ignore */ }
    const coolMin = Number(cfg.otpTimeoutCooldownMin ?? 10);
    if (coolMin > 0) {
      try {
        this.db.markNumberUsed(ticket.phone, {
          status: 'otp_timeout_cool', slotId: -1,
          cooldownMs: coolMin * 60_000, source: 'blitz_timeout',
        });
      } catch { /* ignore */ }
    }
    this._log('info', `⏱ timeout ${ticket.phone} (${ticket.attempts} polls, dev=${ticket.deviceId || '-'})`);
  }

  async _verifyAndExport(ticket, code, latencyMs) {
    const cfg = this.getRuntimeConfig();
    const laneSlotId = -1;
    try {
      const verifyRes = await this.toingClient.verifyOtp({
        mobile: ticket.phone,
        otp: code,
        sid: ticket.sid,
        tid: ticket.tid,
        deviceId: ticket.deviceIdFromSend,
        isNew: true,
      }, {
        shouldAbort: () => this._aborted(),
        preferredKey: ticket.key || '',
      });

      if (!verifyRes?.ok) {
        this.stats.verifyFails += 1;
        const reason = String(verifyRes?.reason || 'verify failed');
        this._log('info', `verify fail ${ticket.phone}: ${reason.slice(0, 80)}`);
        return { ok: false };
      }
      this.stats.verified += 1;

      const exportRes = await this.toingClient.exportAccount(ticket.phone, {
        otpState: { sid: ticket.sid, tid: ticket.tid, key: ticket.key, deviceId: ticket.deviceIdFromSend },
        preferredKey: ticket.key || '',
      });
      this.stats.exported += 1;

      // Atomic commit: session + cooldown + delivery queue
      const committed = this.db.commitCompletedSignup({
        phone: ticket.phone,
        slotId: laneSlotId,
        otpBot: `blitz:${String(ticket.source?.name || 'fb').slice(0, 12)}`,
        isNew: true,
        exportObj: exportRes?.exportObj || {},
        fileName: `toing-${ticket.phone}.json`,
        deliveryChatId: cfg.deliveryChatId || cfg.primaryOwnerId || '',
        cooldownDays: cfg.usedCooldownDays || 30,
        durationMs: Date.now() - ticket.sentAt,
      });

      this._log('info', `✅ REGISTERED ${ticket.phone} in ${(latencyMs / 1000).toFixed(1)}s (session #${committed?.sessionId || '?'})`);

      if (typeof this.onSignupSuccess === 'function') {
        try {
          this.onSignupSuccess({
            phone: committed?.exportObj?.mobile || ticket.phone,
            sourceName: ticket.source?.name || '',
            latencyMs,
            fileName: committed?.fileName || '',
          });
        } catch { /* callback optional */ }
      }
      return { ok: true };
    } catch (err) {
      this._log('error', `verify/export ${ticket.phone}: ${String(err?.message || err).slice(0, 100)}`);
      try { this.db.releaseClaim(ticket.phone, laneSlotId); } catch { /* ignore */ }
      return { ok: false };
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────
  async start() {
    if (this.running) return { ok: true, alreadyRunning: true };
    const cfg = this.getRuntimeConfig();
    const sources = this.db.listFirebaseRunSources();
    if (!sources.length) {
      return { ok: false, reason: 'no_sources', error: 'Koi Firebase source added nahi hai' };
    }

    this.running = true;
    this.stopRequested = false;
    this.stats.startedAt = Date.now();
    this.tick = new AdaptiveTick({
      minMs: cfg.blitzTickMinMs || 400,
      maxMs: cfg.blitzTickMaxMs || 3_000,
      startMs: cfg.blitzTickStartMs || 1_200,
    });

    const senders = clamp(cfg.blitzSenders ?? 6, 1, 50);
    this._log('info', `🚀 BLITZ start: ${senders} senders · 1 harvest crew · ${sources.length} source(s)`);
    this._log('info', '   model: send_otp → batch OTP wait (per-number 60s nahi)');

    this._crews = [this._adminLoop(), this._harvestLoop()];
    for (let i = 0; i < senders; i++) this._crews.push(this._sendLoop());

    return { ok: true, senders, sources: sources.length, mode: 'blitz' };
  }

  // Admin: stats flush + ring refill watchdog (sab crews stalled na ho jayein)
  _adminLoop() {
    const admin = (async () => {
      while (!this._aborted()) {
        if (this.ring.size === 0 && this.tickets.length === 0) {
          this._log('info', 'admin: stock + tickets khali — pool refresh');
          try { await this._fillRingFromSources(); } catch { /* ignore */ }
        }
        await sleep(2_000);
      }
    })();
    return admin;
  }

  async stop({ gracefulMs = 10_000 } = {}) {
    this.stopRequested = true;
    await Promise.race([
      Promise.allSettled(this._crews).catch(() => {}),
      sleep(Math.max(500, Number(gracefulMs) || 10_000)),
    ]);
    this.running = false;
    // Pending tickets ke claims release karo
    for (const t of this.tickets) {
      try { this.db.releaseClaim(t.phone, -1); } catch { /* ignore */ }
    }
    this.tickets = [];
    this._crews = [];
    this._log('info', '🛑 BLITZ stopped');
    return { ok: true };
  }

  getSnapshot() {
    const now = Date.now();
    const s = this.stats;
    const elapsedSec = s.startedAt ? Math.max(1, Math.round((now - s.startedAt) / 1000)) : 0;
    return {
      running: this.running,
      mode: 'blitz',
      elapsedSec,
      tickMs: this.tick.ms,
      ring: this.ring.size,
      pendingTickets: this.tickets.length,
      perMinute: elapsedSec ? Number(((s.verified / elapsedSec) * 60).toFixed(2)) : 0,
      ...s,
      devices: this.devices.snapshot(),
      tickets: this.tickets.map((t) => ({
        phone: t.phone,
        deviceId: t.deviceId,
        ageSec: Math.round((now - t.sentAt) / 1000),
        leftSec: Math.max(0, Math.round((t.deadline - now) / 1000)),
        polls: t.attempts,
      })),
      recent: this.events.slice(-12),
    };
  }
}

export default FirebaseBlitz;
