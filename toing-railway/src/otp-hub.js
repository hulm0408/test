// ===== OTP HUB ==========================================================
//
// YE SYSTEM KA DIL HAI.
//
// Problem: number aur OTP dono chahiye. Panel (Firebase) OTP deta hai par
// "kaunsa OTP kis number ka hai" khud nahi batata — messages sirf device-wise
// aate hain.
//
// Solution:
//   1. Panels par SSE stream kholo (ek connection per panel)
//   2. Jo bhi OTP message aaye, usme se phone + code nikaalo
//   3. Jo numbers "OTP ka intezaar" kar rahe hain unse match karo
//
// Match hone par turant callback — koi polling nahi, koi timeout nahi.

import { FirebaseStream, STREAM_STATE } from './firebase-stream.js';
import { parseForwarderDateTime } from './firebase-client.js';
import { normalizeFancyText } from './otp-profiles.js';

// SMS body me se 6-digit OTP nikaalo.
export function extractOtpCode(text) {
  const body = String(text ?? '');
  if (!body) return '';
  // "123456 is your OTP", "OTP: 123456", "code is 123456"
  const nearKeyword = body.match(/(?:otp|code|pin|password)\D{0,20}(\d{4,8})/i);
  if (nearKeyword) return nearKeyword[1];
  // Sirf ek 6-digit number
  const six = body.match(/(?<!\d)(\d{6})(?!\d)/);
  if (six) return six[1];
  const anyDigits = body.match(/(?<!\d)(\d{4,8})(?!\d)/);
  return anyDigits ? anyDigits[1] : '';
}

// SMS body me se 10-digit mobile number nikaalo.
// ⚠️ Panel card me number SPACED aata hai — "+91 79723 04127". Pehle sirf
// continuous digits match hote the, isliye hub number nahi pakadta tha aur
// us number ka OTP waiter se match nahi hota tha (OTP aake bhi "timeout").
export function extractPhone(text) {
  const raw = String(text ?? '');
  if (!raw) return '';
  // Panel small-caps unicode bhejta hai (ɴᴜᴍʙᴇʀ) — normalize karke dekho.
  const body = normalizeFancyText(raw);
  const patterns = [
    // Spaced/grouped: +91 79723 04127 / 79723-04127 / 7972304127
    /(?:\+?91[\s-]*)?(?<![\d])([6-9]\d{4})[\s-]?(\d{5})(?![\d])/,
    /(?<!\d)([6-9]\d{9})(?!\d)/,
  ];
  for (const re of patterns) {
    const m = body.match(re);
    if (m) return m[1] + (m[2] || '');
  }
  return '';
}

// Message node se text nikaalo (Firebase panels har shape me likhte hain).
export function messageText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node !== 'object') return '';
  return String(
    node.body ?? node.message ?? node.text ?? node.sms ?? node.msg
    ?? node.content ?? node.otpMessage ?? node.otp ?? node.code ?? '',
  );
}

export function messageTs(node, fallback = Date.now()) {
  if (!node || typeof node !== 'object') return fallback;
  const raw = node.timestamp ?? node.time ?? node.ts ?? node.date ?? node.dateTime ?? node.datetime ?? node.created_at ?? node.createdAt ?? node.serverTimestamp;
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1e12) return raw;
    if (raw > 1e9) return raw * 1000;
    return fallback;
  }
  const fwd = parseForwarderDateTime(raw);
  if (fwd !== null && Number.isFinite(fwd)) return fwd;
  const parsed = Date.parse(String(raw));
  return Number.isNaN(parsed) ? fallback : parsed;
}

// Ek Firebase "data" payload (put/patch) se messages ke flat entries banao.
// Shape: { devA: { m1: {body}, m2: {...} }, devB: {...} }
export function flattenMessages(data, basePath = '/') {
  const out = [];
  if (!data || typeof data !== 'object') return out;

  // Firebase panel shapes do tarah ke hote hain:
  //   messages/<deviceId>/<msgId>/ = {body}   -> device = pehla segment
  //   <deviceId>/<msgId>/          = {body}   -> device = parent segment
  // Isliye deviceId walk me hi pakad lete hain, path parse par nahi.
  const walk = (node, path, depth, deviceFromParent) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    const text = messageText(node);
    if (text) {
      out.push({ path, node, text, deviceId: deviceFromParent || '' });
      return;
    }
    const segs = String(path || '').split('/').filter(Boolean);
    // Agar base me `messages` prefix hai to uske baad wala segment device hai
    const msgIdx = segs.indexOf('messages');
    const deviceFromPath = msgIdx !== -1 && segs[msgIdx + 1] ? segs[msgIdx + 1] : '';

    for (const [k, v] of Object.entries(node)) {
      const nextPath = `${path}/${k}`.replace(/\/+/g, '/');
      // depth 0 = device level (jab path me messages prefix na ho)
      const device = deviceFromPath
        || (depth === 0 ? k : deviceFromParent);
      walk(v, nextPath, depth + 1, device);
    }
  };

  walk(data, basePath.replace(/\/+$/, '') || '/', 0, '');
  return out;
}

export const WAIT_STATE = Object.freeze({
  WAITING: 'waiting',
  MATCHED: 'matched',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
});

// ── OTP HUB ──────────────────────────────────────────────────────────────
export class OtpHub {
  constructor({
    db = null,
    logger = null,
    fetchImpl = fetch,
    onOtp = null,
    onPanelDead = null,
    waitTimeoutMs = 120_000,
    seenTtlMs = 600_000,
  } = {}) {
    this.db = db;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.onOtp = onOtp;
    this.onPanelDead = onPanelDead;
    this.waitTimeoutMs = waitTimeoutMs;
    this.seenTtlMs = seenTtlMs;

    this.streams = new Map(); // sourceKey -> FirebaseStream
    this.waiters = new Map(); // phone -> [{ resolve, since, deviceIds }]
    this.waitersByDevice = new Map(); // deviceId -> [{ resolve, since, phone, deviceIds }]
    this.seen = new Map(); // messageKey -> at (duplicate rok)
    this.stats = {
      streams: 0, open: 0, events: 0, messages: 0,
      codes: 0, matched: 0, unmatched: 0, waiters: 0, timeouts: 0,
    };
    this.recent = []; // last N OTPs (panel ke liye)
    // Dead-panel dedupe: har panel ek hi baar count hota hai, log 30s me ek line.
    this._deadPanels = new Set();
    this._deadReasons = new Map();
    this._deadFlushTimer = null;
    this._deadPending = 0;
  }

  // Panels ke liye ek ya zyada stream kholo.
  startPanels(sources = []) {
    for (const source of sources) {
      const key = String(source?.id ?? source?.url ?? '');
      if (!key || this.streams.has(key)) continue;
      this._openStream(source, key);
    }
    return this.streams.size;
  }

  // Ek dead panel = ek count, ek reason. Log sirf throttled aggregate.
  _recordDead(source, key, error) {
    const reason = String(error || 'unknown').slice(0, 80);
    if (this._deadPanels.has(key)) {
      // Same panel dobara fail — pehle se known, koi log nahi.
      this._deadReasons.set(key, reason);
      return;
    }
    this._deadPanels.add(key);
    this._deadReasons.set(key, reason);
    this._deadPending += 1;
    if (this._deadFlushTimer) return;
    this._deadFlushTimer = setTimeout(() => {
      this._deadFlushTimer = null;
      const added = this._deadPending;
      this._deadPending = 0;
      if (added <= 0) return;
      const byReason = new Map();
      for (const r of this._deadReasons.values()) {
        byReason.set(r, (byReason.get(r) || 0) + 1);
      }
      const top = [...byReason.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      const parts = top.map(([r, n]) => `${n}× ${r}`).join(' | ');
      this.logger?.warn?.(
        `[OTP-Hub] ${this._deadPanels.size} panel DEAD (+${added} naye) — ${parts}`,
      );
    }, 30000);
    if (this._deadFlushTimer.unref) this._deadFlushTimer.unref();
  }

  // Panel dead list (dashboard/health ke liye)
  getDeadPanelCount() {
    return this._deadPanels ? this._deadPanels.size : 0;
  }

  _openStream(source, key, { quiet = false } = {}) {
    const stream = new FirebaseStream({
      source,
      nodePath: String(source?.messagesPath || 'messages').trim() || 'messages',
      fetchImpl: this.fetchImpl,
      logger: this.logger,
      onEvent: (s, ev) => this._handleEvent(source, ev),
      onStateChange: (s, state, error) => {
        if (state === STREAM_STATE.OPEN) this.stats.open += 1;
        if (state === STREAM_STATE.FAILED) {
          this.stats.dead = (this.stats.dead || 0) + 1;
          // ⚠️ Yahan pehle har panel ke liye har retry par ek line chhapti thi.
          // 983 panels × repeat = ~740 lines / 40s -> Railway ka 500 logs/sec
          // cap hit, "Messages dropped: 266". Ab sirf count karte hain aur
          // 30s me ek aggregate line. (Spam = bug, per standing requirement.)
          this._recordDead(source, key, error);
          try { this.onPanelDead?.(source, error); } catch { /* ignore */ }
        }
      },
    });
    stream.start();
    this.streams.set(key, stream);
    this.stats.streams = this.streams.size;
    if (!quiet) {
      this.logger?.info?.(`[OTP-Hub] stream khula — ${source?.name || key} (${this.streams.size} total)`);
    }
    return stream;
  }

  async stopPanels() {
    const all = [...this.streams.values()];
    this.streams.clear();
    await Promise.allSettled(all.map((s) => s.stop()));
  }

  // Dynamic on-demand stream: ensure SSE stream is open for `source`, evicting
  // the oldest idle stream if `maxStreams` is reached.
  ensurePanelStream(source, { maxStreams = 180 } = {}) {
    const key = String(source?.id ?? source?.url ?? '');
    if (!key) return null;
    if (this.streams.has(key)) {
      const existing = this.streams.get(key);
      // Touch for LRU order
      this.streams.delete(key);
      this.streams.set(key, existing);
      if (existing.state === STREAM_STATE.FAILED) {
        existing.restart();
      }
      return existing;
    }

    if (this.streams.size >= maxStreams) {
      const busySources = new Set();
      for (const list of this.waiters.values()) {
        for (const w of list) {
          if (w.sourceKey) busySources.add(w.sourceKey);
        }
      }
      let evictKey = '';
      for (const k of this.streams.keys()) {
        if (!busySources.has(k)) { evictKey = k; break; }
      }
      if (!evictKey) evictKey = this.streams.keys().next().value || '';
      if (evictKey) {
        const old = this.streams.get(evictKey);
        this.streams.delete(evictKey);
        try { old?.stop?.().catch(() => {}); } catch { /* ignore */ }
      }
    }

    return this._openStream(source, key, { quiet: true });
  }

  async ensurePanelStreamReady(source, { maxStreams = 180, waitMs = 2_500 } = {}) {
    const stream = this.ensurePanelStream(source, { maxStreams });
    if (!stream) return false;
    if (stream.state === STREAM_STATE.OPEN) return true;
    if (stream.state === STREAM_STATE.FAILED) return false;
    const deadline = Date.now() + Math.max(200, Number(waitMs) || 2_500);
    while (Date.now() < deadline) {
      if (stream.state === STREAM_STATE.OPEN) return true;
      if (stream.state === STREAM_STATE.FAILED || stream.state === STREAM_STATE.CLOSED) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    return stream.state === STREAM_STATE.OPEN;
  }

  // Naya stream add hote hi chalu karo (source baad me add hua ho).
  syncPanels(sources = []) {
    const wanted = new Set();
    let opened = 0;
    for (const source of sources) {
      const key = String(source?.id ?? source?.url ?? '');
      if (!key) continue;
      wanted.add(key);
      if (!this.streams.has(key)) {
        this._openStream(source, key, { quiet: true });
        opened += 1;
      }
    }
    if (opened > 0) {
      // Ek line — 800 panels ke liye 800 lines nahi (Railway 500 logs/sec).
      this.logger?.info?.(`[OTP-Hub] +${opened} naye stream khule (total ${this.streams.size})`);
    }
    // Hatt gaye sources band karo
    for (const [key, stream] of [...this.streams.entries()]) {
      if (wanted.has(key)) continue;
      this.streams.delete(key);
      stream.stop().catch(() => {});
    }
    return this.streams.size;
  }

  // Is number ka OTP chahiye — promise jo match hone par resolve hota hai.
  waitForOtp(phone, { deviceIds = [], timeoutMs = null, since = Date.now(), provider = '', sourceKey = '' } = {}) {
    const key = String(phone || '').trim();
    if (!key) return Promise.resolve({ ok: false, reason: 'no_phone' });

    this.stats.waiters += 1;
    const waitMs = Math.max(1_000, Number(timeoutMs) || this.waitTimeoutMs);
    const cleanDeviceIds = (deviceIds || []).map((d) => String(d || '').split('#')[0].trim()).filter(Boolean);

    return new Promise((resolve) => {
      const waiter = {
        phone: key,
        deviceIds: cleanDeviceIds,
        since,
        provider: String(provider || '').toLowerCase(),
        sourceKey: String(sourceKey || ''),
        settled: false,
        resolve: (result) => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(timer);
          const list = this.waiters.get(key) || [];
          const rem = list.filter((w) => w !== waiter);
          if (rem.length) this.waiters.set(key, rem); else this.waiters.delete(key);
          for (const did of cleanDeviceIds) {
            const dlist = this.waitersByDevice.get(did) || [];
            const drem = dlist.filter((w) => w !== waiter);
            if (drem.length) this.waitersByDevice.set(did, drem); else this.waitersByDevice.delete(did);
          }
          resolve(result);
        },
      };

      const timer = setTimeout(() => {
        this.stats.timeouts += 1;
        waiter.resolve({ ok: false, reason: 'timeout', phone: key, timeoutMs: waitMs });
      }, waitMs);

      if (!this.waiters.has(key)) this.waiters.set(key, []);
      this.waiters.get(key).push(waiter);
      for (const did of cleanDeviceIds) {
        if (!this.waitersByDevice.has(did)) this.waitersByDevice.set(did, []);
        this.waitersByDevice.get(did).push(waiter);
      }
    });
  }

  cancelWaiter(phone, reason = 'cancelled') {
    const key = String(phone || '').trim();
    const list = this.waiters.get(key);
    if (!list?.length) return 0;
    let count = 0;
    for (const w of [...list]) {
      count += 1;
      w.resolve({ ok: false, reason, phone: key });
    }
    return count;
  }

  // SSE event aaya — OTP nikaalo aur match karo.
  _handleEvent(source, ev) {
    this.stats.events += 1;

    const payload = ev?.data;
    if (!payload || typeof payload !== 'object') return;

    // put/patch dono: { path, data }
    const eventPath = String(payload.path || '/');
    let data = payload.data;
    if (data === null || data === undefined) return;

    // Initial SSE snapshot at '/' can contain 10,000+ historical SMS across hundreds of devices.
    // Skip completely if nobody is waiting, or narrow to devices that actually have active waiters.
    if (eventPath === '/' && typeof data === 'object' && !Array.isArray(data)) {
      if (this.waiters.size === 0) return;
      if (this.waitersByDevice.size > 0) {
        const filtered = {};
        for (const did of this.waitersByDevice.keys()) {
          if (Object.prototype.hasOwnProperty.call(data, did)) filtered[did] = data[did];
        }
        if (!Object.keys(filtered).length) return;
        data = filtered;
      }
    }

    const isSnapshot = eventPath === '/' && String(ev?.event || 'put').toLowerCase() === 'put';
    const entries = flattenMessages(data, eventPath);
    for (const entry of entries) {
      this._handleMessage(source, entry, { isSnapshot });
    }
  }

  _handleMessage(source, entry, { isSnapshot = false } = {}) {
    const text = entry.text;
    const code = extractOtpCode(text);
    if (!code) return;

    this.stats.messages += 1;

    // Duplicate rok — same MESSAGE dobara na aaye.
    // ⚠️ Key me phone bhi chahiye: do alag numbers ka same 6-digit code
    // (ya code na milne par same path) ek doosre ko "duplicate" nahi banana
    // chahiye. Prod me isi se ek number ka OTP silently drop ho jata tha.
    const phoneInText = extractPhone(text);
    const msgKey = `${source?.id || ''}|${entry.path}|${phoneInText || 'x'}|${code}`;
    const now = Date.now();
    const seenAt = this.seen.get(msgKey);
    if (seenAt && now - seenAt < this.seenTtlMs) return;
    this.seen.set(msgKey, now);
    if (this.seen.size > 5_000) this._pruneSeen(now);

    this.stats.codes += 1;

    const phone = extractPhone(text);
    const ts = messageTs(entry.node, isSnapshot ? 0 : now);
    if (isSnapshot && (!ts || ts < now - 120_000)) return;

    // Device id entry se (flattenMessages ne parent key se pakda hai)
    const deviceId = entry.deviceId || pathDeviceId(entry.path);

    let matched = false;
    let matchedPhone = phone || '';
    if (phone && this.waiters.has(phone)) {
      for (const waiter of [...(this.waiters.get(phone) || [])]) {
        if (waiter.since && ts && ts + 1_000 < waiter.since) continue;
        matched = true;
        this.stats.matched += 1;
        waiter.resolve({
          ok: true,
          phone,
          code,
          ts,
          deviceId,
          sourceId: String(source?.id || ''),
          sourceName: String(source?.name || ''),
          body: text.slice(0, 200),
          messagePath: entry.path,
        });
      }
    }

    // Device-ID fallback match: Swiggy/Blinkit SMS body me phone number nahi hota,
    // isliye Firebase deviceId se waiter match karna zaroori hai!
    const cleanDevId = String(deviceId || '').split('#')[0].trim();
    if (!matched && cleanDevId && this.waitersByDevice.has(cleanDevId)) {
      const lowText = String(text || '').toLowerCase();
      for (const waiter of [...(this.waitersByDevice.get(cleanDevId) || [])]) {
        if (waiter.since && ts && ts + 1_000 < waiter.since) continue;
        if (waiter.provider === 'swiggy') {
          if (!/^\d{6}$/.test(String(code || ''))) continue;
          if (/(blinkit|zepto|zomato|flipkart|amazon|meesho|nykaa|myntra|paytm|phonepe|gpay)/i.test(lowText) && !/swiggy/i.test(lowText)) continue;
        } else if (waiter.provider === 'blinkit_plus' || waiter.provider === 'blinkit') {
          if (!/^\d{4,6}$/.test(String(code || ''))) continue;
          if (/(swiggy|zepto|zomato|flipkart)/i.test(lowText) && !/blinkit|grofers/i.test(lowText)) continue;
        }
        matched = true;
        matchedPhone = waiter.phone || matchedPhone;
        this.stats.matched += 1;
        waiter.resolve({
          ok: true,
          phone: waiter.phone,
          code,
          ts,
          deviceId: cleanDevId,
          sourceId: String(source?.id || ''),
          sourceName: String(source?.name || ''),
          body: text.slice(0, 200),
          messagePath: entry.path,
        });
      }
    }

    if (!matched) {
      this.stats.unmatched += 1;
      // Recent list — panel me dikhane ke liye (unmatched bhi, debugging)
      this.recent.push({
        at: now,
        phone: phone || '',
        code,
        deviceId,
        sourceName: String(source?.name || ''),
        matched: false,
        body: text.slice(0, 120),
      });
      if (this.recent.length > 40) this.recent.shift();
      return;
    }

    this.recent.push({
      at: now,
      phone: matchedPhone,
      code,
      deviceId,
      sourceName: String(source?.name || ''),
      matched: true,
      body: text.slice(0, 120),
    });
    if (this.recent.length > 40) this.recent.shift();

    this.logger?.info?.(`[OTP-Hub] ✅ OTP mila ${phone} → ${code} (${source?.name || ''}, ${deviceId || '-'})`);
    try { this.onOtp?.({ phone, code, deviceId, source, ts }); } catch { /* ignore */ }
  }

  _pruneSeen(now) {
    for (const [k, at] of this.seen) {
      if (now - at > this.seenTtlMs) this.seen.delete(k);
      else break; // Map insertion order = time order
    }
  }

  // Stale streams ko band karke dobara kholo.
  // Sirf wo stream restart karo jo WAQAI stale hai (OPEN tha aur 2 min se
  // koi event/keep-alive nahi aaya).
  //
  // ⚠️ Pehle yahan streams ko delete karke naya object banaya jata tha — har
  // 30s me 40-800 stream "khula" log karta tha aur Firebase par connection
  // churn hota tha. Ab usi object ko abort karke wapas connect karte hain.
  revalidateStreams(_sources = []) {
    let restarted = 0;
    for (const stream of this.streams.values()) {
      if (!stream.isStale()) continue;
      if (stream.state === STREAM_STATE.FAILED) continue; // permanently dead
      if (stream.restart()) restarted += 1;
    }
    return restarted;
  }

  get waitingCount() {
    let n = 0;
    for (const list of this.waiters.values()) n += list.length;
    return n;
  }

  snapshot() {
    const streams = [...this.streams.values()].map((s) => s.snapshot());
    const open = streams.filter((s) => s.state === STREAM_STATE.OPEN).length;
    const failed = streams.filter((s) => s.state === STREAM_STATE.FAILED).length;
    return {
      streams: streams.length,
      open,
      failed,
      waiting: this.waitingCount,
      events: this.stats.events,
      messages: this.stats.messages,
      codes: this.stats.codes,
      matched: this.stats.matched,
      unmatched: this.stats.unmatched,
      timeouts: this.stats.timeouts,
      panels: streams.sort((a, b) => b.events - a.events).slice(0, 12),
      recent: this.recent.slice(-8).reverse(),
    };
  }
}

// "messages/devA/m1" -> "devA", "/devA/m1" (relative to messages.json) -> "devA"
export function pathDeviceId(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  // messages/<deviceId>/...
  if (parts.length >= 2 && parts[0] === 'messages') return parts[1];
  if (parts.length >= 3 && parts[1] === 'messages') return parts[2];
  return parts.length >= 1 ? parts[0] : '';
}

export { STREAM_STATE };
