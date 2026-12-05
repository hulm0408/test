// ===== 🌐 ZEPTO PRO CLIENT ================================================
//
// Zepto Pro (storelex.store/zzbot) — Toing/Blinkit ka teesra twin, usi
// pipeline me. Interface bilkul same hai:
//
//   checkMobile(mobile)   → { ok, registered, isNew }
//   sendOtp(mobile)       → { ok, sid, tid, deviceId }
//   verifyOtp({...})      → { ok, data }
//   exportAccount(mobile) → { ok, exportObj }
//
// Isliye `otpProvider = zepto` set karte hi poori pipeline (engine + slots)
// Zepto ban jati hai — engine/slot code me ek line bhi badalne ki zarurat nahi.
//
// 📡 LIVE API CONTRACT (storelex.store/zzbot/openapi.json se):
//   1. POST /api/login/otp                     { mobile }
//   2. POST /api/login/verify                  { mobile, otp }
//   3. POST /api/accounts/{mobile}/export       (body nahi)
//
// ⚠️ Zepto me Blinkit/Toing jaise `sid` / `tid` / `device_id` NAHI hain —
//    spec me sirf `{ mobile }` aur `{ mobile, otp }` bodies hain. Hum inhe
//    response se uthate hain (agar kabhi aaye) aur warna blank chhod dete
//    hain; verify body me sirf tab bhejte hain jab mile.
//
// ⚠️ OWNER KA RULE (Blinkit jaisa): already-registered number par OTP bekar
//    jata hai — default SKIP. Zepto ka send-otp response isi shape me signal
//    deta hai.
//
// Auth: har request me header `x-user-key: <ZEPTO key>`. Key kabhi log nahi.

const DEFAULTS = {
  baseUrl: 'https://storelex.store/zzbot',
  // 🛒 Owner ki di hui built-in ZPT key — Blinkit ke BLKP ki tarah. Provider
  // ON karte hi OTP jaye; /setkey se override ho sakti hai.
  accessKey: 'ZPT-BW9Z-PLMB-1H1W-9HSD',
};

const TRANSIENT_RE = /(expecting value|timed?\s*out|timeout|socket|econnreset|etimedout|enotfound|fetch failed|network|server\s*\d{3})/i;

// Already-registered detection — Blinkit wala hi contract, bas Zepto ke
// response shapes. `sid` aana = OTP PAAKKA bheja gaya -> kabhi skip nahi.
export function detectZeptoAlreadyRegistered(data) {
  if (!data || typeof data !== 'object') return false;

  const hasOtpSession = Boolean(
    data.sid || data.tid || data.device_id || data.deviceId || data.session_id
    || data.otp_sent || data.otpSent || data.request_id,
  );
  if (hasOtpSession) return false;

  for (const k of ['registered', 'account_found', 'already_registered', 'is_registered']) {
    if (data[k] === true) return true;
  }

  const text = [
    data.message, data.detail, data.error, data.status, data.raw,
    data.title, data.heading, data.msg, data.response,
  ].filter(Boolean).join(' ');
  if (!text) return false;

  const low = text.toLowerCase();
  return /account found|already registered|found\s+\d{10}\s+registered|registered\.?\s*click|existing account|login.*instead/.test(low);
}

function normPhone(val = '') {
  const d = String(val || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
}

function cleanText(v, max = 180) {
  return String(v ?? '')
    .replace(/ZPTO-[A-Z0-9-]+/gi, '***')
    .replace(/"[a-z_]*otp"\s*:\s*"\d+"/gi, '"otp":"***"')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function failReason(data, status) {
  const d = data?.detail ?? data?.error ?? data?.message ?? data?.raw;
  let msg = Array.isArray(d) ? (d[0]?.msg || JSON.stringify(d)) : String(d || '');
  if (!msg) {
    msg = (status === 401 || status === 403)
      ? 'Zepto access key reject ho gayi'
      : (status ? `Zepto server error (HTTP ${status})` : 'Zepto server se jawab nahi aaya');
  }
  return cleanText(msg, 200);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export class ZeptoClient {
  constructor({
    baseUrl = DEFAULTS.baseUrl,
    accessKey = DEFAULTS.accessKey,
    // Built-in ZPT key (Blinkit ke BLKP jaisa). `builtinKey: ''` se band kar
    // sakte hain (tests + "key hi nahi chahiye" case).
    builtinKey = DEFAULTS.accessKey,
    fetchImpl = null,
    logger = null,
    timeouts = {},
    concurrency = 12,
    getAccessKey = null,
    getBaseUrl = null,
  } = {}) {
    this.baseUrl = String(baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
    // Live key/baseUrl — panel se badalte hi agli request nayi key se.
    this._staticAccessKey = String(accessKey || '').trim();
    this._builtinAccessKey = String(builtinKey ?? '').trim();
    this._getAccessKey = typeof getAccessKey === 'function' ? getAccessKey : null;
    this._getBaseUrl = typeof getBaseUrl === 'function' ? getBaseUrl : null;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.logger = logger;
    this.concurrency = Math.max(1, Number(concurrency) || 12);
    this.timeouts = {
      validateMs: 15_000,
      checkMs: 20_000,
      sendMs: 25_000,
      verifyMs: 25_000,
      exportMs: 30_000,
      ...timeouts,
    };
    this._active = 0;
    this._queue = [];
    this._otpSessionQueues = new Map();
    this.metrics = {
      requests: 0, ok: 0, failed: 0, rateLimited: 0,
      sendOtp: 0, verifyOtp: 0, exportOk: 0, alreadyRegistered: 0,
    };
    this._keyValid = null;
    this.accessKey = this._resolveKey();
  }

  _resolveKey() {
    let k = '';
    try {
      if (this._getAccessKey) k = String(this._getAccessKey() || '').trim();
    } catch { /* ignore */ }
    return k || this._staticAccessKey || this._builtinAccessKey;
  }

  _resolveBaseUrl() {
    let b = '';
    try {
      if (this._getBaseUrl) b = String(this._getBaseUrl() || '').trim();
    } catch { /* ignore */ }
    return (b || this.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
  }

  // Key badli to validate cache reset — warna purani key ka "valid ✅" nayi
  // key par bhi maan liya jata.
  refreshKey() {
    const next = this._resolveKey();
    if (next !== this.accessKey) {
      this.accessKey = next;
      this._keyValid = null;
    }
    return this.accessKey;
  }

  _log(level, msg) {
    try { this.logger?.[level]?.(`[Zepto] ${msg}`); } catch { /* ignore */ }
  }

  // ── OTP session lock (per x-user-key) ─────────────────────────────────────
  // storelex.store/zzbot /api/login/verify takes ONLY { otp } (no mobile),
  // so the server keeps ONE pending login number per x-user-key. Serializing
  // sendOtp -> waitForOtp -> verifyOtp per key prevents parallel slots from
  // overwriting each other's pending number ("Failed to verify OTP.").
  async acquireOtpSessionLock({ shouldAbort = null } = {}) {
    const key = this.refreshKey() || 'default';
    const prev = this._otpSessionQueues.get(key) || Promise.resolve();
    let releaseFn;
    const next = new Promise((resolve) => { releaseFn = resolve; });
    const chained = prev.then(() => next, () => next);
    this._otpSessionQueues.set(key, chained);
    await prev;
    if (shouldAbort?.()) {
      releaseFn();
      if (this._otpSessionQueues.get(key) === chained) this._otpSessionQueues.delete(key);
      return null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseFn();
      if (this._otpSessionQueues.get(key) === chained) {
        this._otpSessionQueues.delete(key);
      }
    };
  }

  // ── concurrency gate ─────────────────────────────────────────────────────
  async _slot(fn) {
    if (this._active >= this.concurrency) {
      await new Promise((resolve) => this._queue.push(resolve));
    }
    this._active += 1;
    try {
      return await fn();
    } finally {
      this._active -= 1;
      const next = this._queue.shift();
      if (next) next();
    }
  }

  async _request(path, { method = 'POST', body, timeoutMs = 25_000, retries = 1 } = {}) {
    this.refreshKey();
    const base = this._resolveBaseUrl();
    const url = `${base}${path}`;

    for (let attempt = 0; attempt <= retries; attempt++) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = setTimeout(() => { try { ctrl?.abort(); } catch { /* ignore */ } }, timeoutMs);
      try {
        this.metrics.requests += 1;
        const res = await this.fetchImpl(url, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            // Zepto ka key. Na ho to bhi request jaati hai — server batayega.
            'x-user-key': this.accessKey,
          },
          body: body === undefined ? '{}' : JSON.stringify(body),
          signal: ctrl?.signal,
        });
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = JSON.parse(text); } catch { data = { raw: cleanText(text, 200) }; }
        if (res.status === 429) this.metrics.rateLimited += 1;
        if (res.ok) this.metrics.ok += 1; else this.metrics.failed += 1;

        // Transient → retry
        if (!res.ok && attempt < retries && (res.status >= 500 || res.status === 429)) {
          await sleep(600 * (attempt + 1));
          continue;
        }
        return { ok: res.ok, status: res.status, data };
      } catch (err) {
        const msg = cleanText(
          err?.name === 'AbortError'
            ? `Zepto ${timeoutMs / 1000}s me respond nahi hua`
            : (err?.message || err),
          160,
        );
        if (attempt < retries && TRANSIENT_RE.test(msg)) {
          await sleep(600 * (attempt + 1));
          continue;
        }
        this.metrics.failed += 1;
        return { ok: false, status: 0, data: { error: msg } };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, status: 0, data: { error: 'Zepto request fail' } };
  }

  // ── key preflight ────────────────────────────────────────────────────────
  // Zepto spec me validate_key endpoint nahi hai. Isliye "key set hai ya
  // nahi" check karte hain — value ka sach server hi batayega (401/403).
  async validateKey() {
    this.refreshKey();
    if (this._keyValid === true) return { ok: true, valid: true, cached: true };
    if (!this.accessKey) {
      this._keyValid = false;
      return { ok: false, valid: false, reason: 'Zepto access key set nahi hai' };
    }
    this._keyValid = true;
    return { ok: true, valid: true, userId: null };
  }

  // ── checkMobile ──────────────────────────────────────────────────────────
  // Zepto spec me check_mobile endpoint nahi hai — registration send-otp ke
  // jawab se pata chalti hai (Blinkit jaisa hi).
  async checkMobile(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true, registered: null, isNew: false };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, registered: null, isNew: false, error: 'invalid mobile' };
    return {
      ok: true,
      registered: null, // unknown — send-otp decide karega
      isNew: null,
      key: '',
      message: 'zepto: registration send-otp par decide hoti hai',
    };
  }

  // ── sendOtp ──────────────────────────────────────────────────────────────
  async sendOtp(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };
    if (!this.accessKey) {
      return { ok: false, keyInvalid: true, reason: 'Zepto access key set nahi hai — /setkey se daalo' };
    }

    const res = await this._slot(() => this._request('/api/login/otp', {
      method: 'POST',
      body: { mobile: phone },
      timeoutMs: Math.min(this.timeouts.sendMs, 8_000),
      retries: 0,
    }));

    this.metrics.sendOtp += 1;

    // OWNER RULE: already registered → OTP bekar, number SKIP.
    if (detectZeptoAlreadyRegistered(res.data)) {
      this.metrics.alreadyRegistered += 1;
      return {
        ok: false,
        alreadyRegistered: true,
        skip: true,
        status: res.status,
        reason: 'Zepto: number already registered — OTP nahi bheja, skip',
      };
    }

    if (!res.ok || res.data?.success === false) {
      return {
        ok: false,
        status: res.status,
        keyInvalid: res.status === 401 || res.status === 403,
        retryCooldownMs: res.status === 429 ? 5_000 : 0,
        reason: failReason(res.data, res.status),
      };
    }

    // Zepto spec me sid/tid nahi — agar response me ho to le lo, warna blank.
    return {
      ok: true,
      sid: String(res.data?.sid || res.data?.session_id || ''),
      tid: String(res.data?.tid || res.data?.transaction_id || ''),
      deviceId: String(res.data?.device_id || res.data?.deviceId || ''),
      mobile: phone,
    };
  }

  // ── verifyOtp ────────────────────────────────────────────────────────────
  // Spec: { mobile, otp } — bas. sid/tid tabhi bhejte hain jab mile hon.
  async verifyOtp({ mobile, otp, sid, tid, deviceId } = {}, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    const body = { mobile: phone, otp: String(otp || '') };
    // Zepto verify body me extra fields spec se bahar hain — sirf tab bhejo
    // jab server ne send-otp me diye hon.
    if (sid) body.sid = sid;
    if (tid) body.tid = tid;
    if (deviceId) body.device_id = deviceId;

    const res = await this._slot(() => this._request('/api/login/verify', {
      method: 'POST',
      body,
      timeoutMs: this.timeouts.verifyMs,
    }));
    this.metrics.verifyOtp += 1;

    if (!res.ok || res.data?.success === false) {
      const reason = failReason(res.data, res.status);
      return { ok: false, status: res.status, otpRejected: /otp|invalid|expire/i.test(reason), reason };
    }

    const link = String(
      res.data?.link || res.data?.session_link || res.data?.sessionLink
      || res.data?.url || res.data?.redirect_url || '',
    ).trim();

    return { ok: true, data: res.data, link };
  }

  // ── exportAccount ────────────────────────────────────────────────────────
  // POST /api/accounts/{mobile}/export  (body nahi, GET bhi nahi — spec POST)
  async exportAccount(mobile, { otpState = {}, shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);

    const res = await this._slot(() => this._request(
      `/api/accounts/${encodeURIComponent(phone)}/export`,
      { method: 'POST', body: undefined, timeoutMs: this.timeouts.exportMs, retries: 3 },
    ));

    if (res.ok) {
      const raw = res.data?.export ?? res.data;
      const pick = Array.isArray(raw)
        ? (raw.find((a) => normPhone(a?.mobile || a?.phone) === phone) || raw[0])
        : raw;

      if (pick && typeof pick === 'object') {
        this.metrics.exportOk += 1;
        return {
          ok: true,
          fallback: false,
          exportObj: this._shapeExport(pick, phone, otpState),
        };
      }
    }

    // Export fail par bhi verified session ki entry rakhni hai? NAHI —
    // Zepto me session ka poora sach export response me hai. Bina token
    // ke file bekaar hai, isliye fallback false.
    return {
      ok: false,
      fallback: false,
      reason: cleanText(res.data?.error || res.data?.detail || `export HTTP ${res.status}`, 140),
    };
  }

  // Zepto session ka token — export me `access_token`/`token` shapes.
  _extractAccessToken(raw = {}, otpState = {}) {
    const pick = [
      raw.access_token, raw.accessToken, raw.token, raw.user_token,
      raw.userToken, raw.auth_token, raw.session_token,
      raw.session?.access_token, raw.session?.token,
      otpState.accessToken, otpState.token,
    ];
    for (const v of pick) {
      const t = String(v ?? '').trim();
      if (t) return t;
    }
    return '';
  }

  _shapeExport(raw = {}, phone, otpState = {}) {
    return {
      provider: 'zepto',
      mobile: normPhone(raw.mobile || raw.phone || phone),
      name: String(raw.name || raw.customer_name || raw.userName || raw.first_name || '').trim(),
      token: this._extractAccessToken(raw, otpState),
      sid: String(raw.sid || raw.session_id || otpState.sid || '').trim(),
      tid: String(raw.tid || raw.transaction_id || otpState.tid || '').trim(),
      deviceId: String(raw.deviceId || raw.device_id || otpState.deviceId || '').trim(),
      customerId: String(
        raw.customerId || raw.customer_id || raw.user_id || raw.userId || otpState.customerId || '',
      ).trim(),
    };
  }

  // Dashboard contract — Toing/Blinkit jaisa hi shape.
  getStats() {
    return {
      requests: this.metrics.requests,
      rateLimited429: this.metrics.rateLimited,
      networkErrors: this.metrics.failed,
      semaphore: {
        active: this._active,
        queued: this._queue.length,
        limit: this.concurrency,
      },
      keysCount: this.accessKey ? 1 : 0,
      provider: 'zepto',
      sendOtp: this.metrics.sendOtp,
      verifyOtp: this.metrics.verifyOtp,
      exportOk: this.metrics.exportOk,
      alreadyRegistered: this.metrics.alreadyRegistered,
    };
  }
}

export const ZEPTO_DEFAULTS = DEFAULTS;
