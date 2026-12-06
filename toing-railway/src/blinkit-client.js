// ===== ⚡ BLINKIT PRO CLIENT ==============================================
//
// Blinkit Pro (storelex.store/webapp) — Toing ka twin, same pipeline me.
//
// Toing aur Blinkit ka kaam ek hi hai: number do → OTP bheja jaye → OTP
// verify karo → session JSON nikalo. Bas endpoints aur payload alag hain.
// Isliye ye class `ToingClient` jaisa HI interface deta hai:
//
//   checkMobile(mobile)   → { ok, registered, isNew }
//   sendOtp(mobile)       → { ok, sid, tid, deviceId, alreadyRegistered }
//   verifyOtp({...})      → { ok, data }
//   exportAccount(mobile) → { ok, exportObj }
//
// OTP engine aur slot workers dono isi interface par chalte hain, isliye
// `otpProvider = blinkit` set karte hi poori pipeline Blinkit ban jati hai —
// engine code me ek line bhi badalne ki zaroorat nahi.
//
// ⚠️ OWNER KA RULE: Blinkit send-otp already-registered number par
// "Account Found / Found <phone> registered" signal deta hai. Us number par
// OTP bekar jata hai — isliye Default SKIP. Isi ko owner ne explicitly kaha:
// "blinkit me already registered number default skip rahega".
//
// Auth: har request me header `x-user-key: <BLKP-...>`. Key kabhi log nahi.

const DEFAULTS = {
  baseUrl: 'https://storelex.store/webapp',
  accessKey: 'BLKP-SP08-IYFV-BISB-Y5KL',
};

const TRANSIENT_RE = /(expecting value|timed?\s*out|timeout|socket|econnreset|etimedout|enotfound|fetch failed|network)/i;

// ⚡ Already-registered signal — boolean flags aur text dono.
// Blinkit ke response shapes badalte hain, isliye dono taraf dekhte hain.
export function detectAlreadyRegistered(data) {
  if (!data || typeof data !== 'object') return false;

  // ⚠️ SABSE PEHLE: agar sid/tid/device_id mila to OTP PAAKKA bheja gaya hai.
  // Us response me `exists`/`registered` jaisa koi benign field ho bhi to
  // already-registered nahi maan sakte. Prod me `exists: true` akela hi
  // trigger tha, isliye numbers jhooth-much already-registered ban rahe the
  // (ek bhi account nahi bana).
  const hasOtpSession = Boolean(
    data.sid || data.tid || data.device_id || data.deviceId || data.session_id,
  );
  if (hasOtpSession) return false;

  // Sirf strong, explicit flags. `exists` / `user_exists` / `phone_exists`
  // hata diye — wo normal success payload me bhi aate hain.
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
    .replace(/BLKP-[A-Z0-9-]+/gi, '***')
    .replace(/"otp"\s*:\s*"\d+"/gi, '"otp":"***"')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function failReason(data, status) {
  const d = data?.detail ?? data?.error ?? data?.message ?? data?.raw;
  let msg = Array.isArray(d) ? (d[0]?.msg || JSON.stringify(d)) : String(d || '');
  if (!msg) {
    msg = (status === 401 || status === 403)
      ? 'Blinkit access key reject ho gayi'
      : (status ? `Blinkit server error (HTTP ${status})` : 'Blinkit server se jawab nahi aaya');
  }
  return cleanText(msg, 200);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export class BlinkitClient {
  constructor({
    mode = 'pro',
    baseUrl = DEFAULTS.baseUrl,
    accessKey = DEFAULTS.accessKey,
    targetAccountsLimit = 0,
    forceSms = null,
    skipAlreadyRegistered = null,
    fetchImpl = null,
    logger = null,
    timeouts = {},
    concurrency = 12,
    getAccessKey = null,
    getBaseUrl = null,
  } = {}) {
    this.mode = String(mode || 'pro').toLowerCase() === 'plus' ? 'plus' : 'pro';
    this.providerName = this.mode === 'plus' ? 'blinkit_plus' : 'blinkit';
    this.baseUrl = String(baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
    this._staticAccessKey = String(accessKey || DEFAULTS.accessKey).trim();
    this._getAccessKey = typeof getAccessKey === 'function' ? getAccessKey : null;
    this._getBaseUrl = typeof getBaseUrl === 'function' ? getBaseUrl : null;
    this.forceSms = forceSms === null ? (this.mode === 'plus') : Boolean(forceSms);
    this.skipAlreadyRegistered = skipAlreadyRegistered === null ? (this.mode !== 'plus') : Boolean(skipAlreadyRegistered);
    this.targetAccountsLimit = Math.max(0, Number(targetAccountsLimit || (this.mode === 'plus' ? 200 : 0)));
    this.lastAccountCount = 0;
    this._lastCountAt = 0;
    this.liveMobiles = new Set();
    this.accessKey = this._resolveKey();
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.logger = logger;
    this.concurrency = Math.max(1, Math.min(30, Number(concurrency) || 16));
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
    this.metrics = {
      requests: 0, ok: 0, failed: 0, rateLimited: 0,
      sendOtp: 0, verifyOtp: 0, exportOk: 0, alreadyRegistered: 0,
    };
    this._keyValid = null; // null = pata nahi, true/false = checked
  }

  // Har request se pehle current key — setting badalte hi live ho jati hai.
  _resolveKey() {
    let k = '';
    try {
      if (this._getAccessKey) k = String(this._getAccessKey() || '').trim();
    } catch { /* ignore */ }
    return k || this._staticAccessKey || DEFAULTS.accessKey;
  }

  // Key badli to cache (validate_key ka result) reset — warna purani key ka
  // "valid ✅" nayi key par bhi maan liya jata.
  refreshKey() {
    const next = this._resolveKey();
    if (next !== this.accessKey) {
      this.accessKey = next;
      this._keyValid = null;
    }
    return this.accessKey;
  }

  _log(level, msg) {
    try { this.logger?.[level]?.(`[Blinkit] ${msg}`); } catch { /* ignore */ }
  }

  // ── concurrency gate (Toing ke semaphore jaisa) ─────────────────────────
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

  _resolveBaseUrl() {
    let b = '';
    try {
      if (this._getBaseUrl) b = String(this._getBaseUrl() || '').trim();
    } catch { /* ignore */ }
    return (b || this.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
  }

  async _request(path, { method = 'POST', body, timeoutMs = 25_000, retries = 1 } = {}) {
    // Live key — panel se key badli to agli request nayi key se jayegi.
    this.refreshKey();
    const url = `${this._resolveBaseUrl()}${path}`;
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
            'x-user-key': this.accessKey,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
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
        const msg = cleanText(err?.name === 'AbortError' ? `Blinkit ${timeoutMs / 1000}s me respond nahi hua` : (err?.message || err), 160);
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
    return { ok: false, status: 0, data: { error: 'Blinkit request fail' } };
  }

  // ── key preflight ───────────────────────────────────────────────────────
  // Key valid hai ya nahi — OTP bhejne se pehle. Ek hi baar check hota hai.
  async validateKey() {
    this.refreshKey();
    if (this._keyValid === true) return { ok: true, valid: true, cached: true };
    return this._slot(async () => {
      const res = await this._request(
        `/api/auth/validate_key/${encodeURIComponent(this.accessKey)}`,
        { method: 'GET', timeoutMs: this.timeouts.validateMs, retries: 0 },
      );
      const valid = res.ok && res.data?.valid === true;
      // Network error par key ko invalid mat maano — send-otp khud bata dega.
      if (res.status === 0) return { ok: false, valid: null, reason: failReason(res.data, 0) };
      this._keyValid = valid;
      return {
        ok: valid,
        valid,
        userId: res.data?.user_id ?? null,
        reason: valid ? '' : failReason(res.data, res.status),
      };
    });
  }

  // ── checkMobile ─────────────────────────────────────────────────────────
  // Blinkit ke paas alag check_mobile endpoint nahi hai. Registered status
  // send-otp ke response se hi milta hai, isliye yahan "pata nahi" lautte
  // hain — engine tab `unknown` mode me send-otp karta hai aur wahi signal
  // dekh kar skip karta hai.
  async checkMobile(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true, registered: null, isNew: false };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, registered: null, isNew: false, error: 'invalid mobile' };
    return {
      ok: true,
      registered: null, // unknown — send-otp decide karega
      isNew: null,
      key: '',
      message: 'blinkit: registration send-otp par decide hoti hai',
    };
  }

  // ── sendOtp ─────────────────────────────────────────────────────────────
  async sendOtp(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };

    const key = await this.validateKey();
    if (key.valid === false) {
      return { ok: false, keyInvalid: true, reason: key.reason || 'Blinkit access key invalid' };
    }

    const reqBody = this.forceSms ? { mobile: phone, force_sms: true } : { mobile: phone };
    let res = await this._slot(() => this._request('/api/login/send-otp', {
      method: 'POST',
      body: reqBody,
      timeoutMs: this.timeouts.sendMs,
      retries: 2,
    }));

    this.metrics.sendOtp += 1;

    if (this.skipAlreadyRegistered && detectAlreadyRegistered(res.data)) {
      this.metrics.alreadyRegistered += 1;
      return {
        ok: false,
        alreadyRegistered: true,
        skip: true,
        status: res.status,
        reason: 'Blinkit: number already registered — OTP nahi bheja, skip',
      };
    }

    if (this.forceSms && res.ok && res.data?.success && res.data?.is_old && res.data?.sms_sent === false) {
      res = await this._slot(() => this._request('/api/login/send-otp', {
        method: 'POST',
        body: { mobile: phone, force_sms: true },
        timeoutMs: this.timeouts.sendMs,
      }));
    }

    if (!res.ok || res.data?.success === false) {
      return {
        ok: false,
        status: res.status,
        keyInvalid: res.status === 401 || res.status === 403,
        retryCooldownMs: res.status === 429 ? 5_000 : (res.status >= 500 ? 3_000 : 0),
        reason: failReason(res.data, res.status),
      };
    }

    if (res.data?.sms_sent === false) {
      return {
        ok: false,
        status: res.status,
        reason: 'Blinkit: sms_sent=false (OTP SMS trigger nahi hua)',
      };
    }

    return {
      ok: true,
      isNew: !res.data?.is_old,
      sid: String(res.data?.sid || ''),
      tid: String(res.data?.tid || ''),
      deviceId: String(res.data?.device_id || res.data?.deviceId || ''),
      mobile: phone,
    };
  }

  // ── verifyOtp ───────────────────────────────────────────────────────────
  async verifyOtp({ mobile, otp, sid, tid, deviceId } = {}, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    const body = { mobile: phone, otp: String(otp || '') };
    if (sid) body.sid = sid;
    if (tid) body.tid = tid;
    if (deviceId) body.device_id = deviceId;

    const res = await this._slot(() => this._request('/api/login/verify-otp', {
      method: 'POST',
      body,
      timeoutMs: this.timeouts.verifyMs,
    }));
    this.metrics.verifyOtp += 1;

    if (!res.ok || res.data?.success === false) {
      const reason = failReason(res.data, res.status);
      // OTP galat/expire — engine isi number par retry nahi karta
      return { ok: false, status: res.status, otpRejected: /otp|invalid|expire/i.test(reason), reason };
    }

    // Session link (Zepto family) — export me sathe jata hai
    const link = String(
      res.data?.link || res.data?.session_link || res.data?.sessionLink
      || res.data?.url || res.data?.redirect_url || '',
    ).trim();

    return { ok: true, data: res.data, link };
  }

  async checkFlat50Coupon(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true, eligible: null };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, eligible: null, reason: 'invalid mobile' };
    this.refreshKey();
    const key = encodeURIComponent(this.accessKey);

    // food.thehidden.shop/blinkit probes `offer50` asynchronously; do at most 2 quick checks (1.5s max)
    // outside _slot() so sendOtp/verifyOtp never queue, and let pruneNonOffer50Accounts() sweep any stragglers.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (shouldAbort?.()) return { ok: false, aborted: true, eligible: null };
      if (attempt > 0) await sleep(1_500);
      const resAcc = await this._request(
        `/api/login/accounts/${key}`,
        { method: 'GET', timeoutMs: this.timeouts.exportMs, retries: 1 },
      );
      if (resAcc.ok && Array.isArray(resAcc.data?.accounts)) {
        this.pruneNonOffer50Accounts(resAcc.data.accounts).catch(() => {});
        const match = resAcc.data.accounts.find((a) => normPhone(a?.mobile || a?.phone) === phone);
        if (match && typeof match.offer50 === 'boolean') {
          const eligible = match.offer50 === true;
          return {
            ok: true,
            eligible,
            promo: eligible ? 50 : 0,
            reason: eligible ? '₹50 OFF @ ₹199 active (offer50=true)' : 'No ₹50 OFF @ ₹199 (offer50=false)',
            raw: match,
          };
        }
      }
    }

    return { ok: false, eligible: null, reason: 'offer50 probe pending' };
  }

  async pruneNonOffer50Accounts(accounts = []) {
    if (this.mode !== 'plus' || this._pruningOffer50 || !Array.isArray(accounts)) return 0;
    const bad = accounts
      .filter((a) => a && a.offer50 === false)
      .map((a) => normPhone(a.mobile || a.phone))
      .filter(Boolean);
    if (!bad.length) return 0;
    this._pruningOffer50 = true;
    let removed = 0;
    try {
      for (const phone of bad.slice(0, 15)) {
        const res = await this.deleteAccount(phone);
        if (res?.ok) removed += 1;
      }
      if (removed > 0) {
        console.log(`[BLINKIT_PLUS] 🧹 Auto-pruned ${removed} non-offer50 account(s)`);
      }
    } finally {
      this._pruningOffer50 = false;
    }
    return removed;
  }

  async deleteAccount(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };
    this.refreshKey();

    const res = await this._request(
      `/api/login/account/${encodeURIComponent(phone)}`,
      { method: 'DELETE', timeoutMs: this.timeouts.validateMs, retries: 1 },
    );
    this.liveMobiles?.delete(phone);
    if (!res.ok || res.data?.success === false) {
      return { ok: false, status: res.status, reason: failReason(res.data, res.status) };
    }
    return { ok: true, data: res.data };
  }

  hasLiveAccount(mobile) {
    const p = normPhone(mobile);
    return Boolean(p && this.liveMobiles?.has(p));
  }

  _syncLiveMobiles(accounts = []) {
    const next = new Set();
    for (const a of accounts) {
      const p = normPhone(a?.mobile || a?.phone);
      if (p) next.add(p);
    }
    this.liveMobiles = next;
  }

  isTargetReached() {
    return this.targetAccountsLimit > 0 && this.lastAccountCount >= this.targetAccountsLimit;
  }

  async getAccountCount({ force = false } = {}) {
    if (!force && (Date.now() - this._lastCountAt) < 2_500 && this.lastAccountCount > 0) {
      return this.lastAccountCount;
    }
    this.refreshKey();
    const key = encodeURIComponent(this.accessKey);
    const res = await this._slot(() => this._request(
      `/api/login/accounts/${key}`,
      { method: 'GET', timeoutMs: this.timeouts.exportMs, retries: 1 },
    ));
    if (res.ok && Array.isArray(res.data?.accounts)) {
      this._syncLiveMobiles(res.data.accounts);
      this.lastAccountCount = res.data.accounts.length;
      this._lastCountAt = Date.now();
      this.pruneNonOffer50Accounts(res.data.accounts).catch(() => {});
    }
    return this.lastAccountCount;
  }

  // ── exportAccount ───────────────────────────────────────────────────────
  // food.thehidden.shop/blinkit: GET /api/login/accounts/<key> -> session_data.access_token
  async exportAccount(mobile, { otpState = {}, shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    this.refreshKey();
    const key = encodeURIComponent(this.accessKey);

    if (this.mode === 'plus') {
      const resAcc = await this._slot(() => this._request(
        `/api/login/accounts/${key}`,
        { method: 'GET', timeoutMs: this.timeouts.exportMs, retries: 3 },
      ));

      if (resAcc.ok && Array.isArray(resAcc.data?.accounts)) {
        this._syncLiveMobiles(resAcc.data.accounts);
        this.lastAccountCount = resAcc.data.accounts.length;
        this._lastCountAt = Date.now();
        this.pruneNonOffer50Accounts(resAcc.data.accounts).catch(() => {});
        const match = resAcc.data.accounts.find((a) => normPhone(a?.mobile || a?.phone) === phone);
        if (match && typeof match === 'object') {
          const sess = (match.session_data && typeof match.session_data === 'object') ? match.session_data : {};
          const merged = { ...match, ...sess, mobile: phone };
          this.metrics.exportOk += 1;
          return {
            ok: true,
            fallback: false,
            accountCount: this.lastAccountCount,
            exportObj: this._shapeExport(merged, phone, otpState),
          };
        }
      }
    }

    // Fallback: /api/login/export
    const res = await this._slot(() => this._request(
      `/api/login/export?mobile=${encodeURIComponent(phone)}`,
      { method: 'GET', timeoutMs: this.timeouts.exportMs, retries: 2 },
    ));

    if (res.ok) {
      const raw = res.data?.accounts ?? res.data?.export ?? res.data;
      const pick = Array.isArray(raw)
        ? (raw.find((a) => normPhone(a?.mobile || a?.phone) === phone) || raw[0])
        : raw;

      if (pick && typeof pick === 'object') {
        const sess = (pick.session_data && typeof pick.session_data === 'object') ? pick.session_data : {};
        const merged = { ...pick, ...sess, mobile: phone };
        this.metrics.exportOk += 1;
        return {
          ok: true,
          fallback: false,
          accountCount: this.lastAccountCount,
          exportObj: this._shapeExport(merged, phone, otpState),
        };
      }
    }

    return {
      ok: true,
      fallback: true,
      accountCount: this.lastAccountCount,
      reason: cleanText(res.data?.error || res.data?.detail || `export HTTP ${res.status}`, 140),
      exportObj: this._shapeExport({}, phone, otpState),
    };
  }

  // Blinkit session ka asli token `access_token` me aata hai
  // (owner ne confirm kiya: "v2::bbdfe733-..." shape). Baaki keys fallback
  // hain — API ne kabhi `token`/`user_token` bola to wahan se bhi le lenge,
  // par file me sirf `access_token` hi jayega.
  _extractAccessToken(raw, otpState = {}) {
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

  _shapeExport(raw, phone, otpState = {}) {
    const token = this._extractAccessToken(raw, otpState);
    return {
      mobile: normPhone(raw.mobile || raw.phone || phone),
      access_token: token,
      provider: 'blinkit',
      ...(raw.name || raw.customer_name || raw.userName ? { name: String(raw.name || raw.customer_name || raw.userName).trim() } : {}),
      ...(raw.device_id || raw.deviceId || otpState.deviceId ? { device_id: String(raw.device_id || raw.deviceId || otpState.deviceId).trim() } : {}),
      ...(raw.customer_id || raw.customerId || raw.user_id || raw.userId ? { user_id: String(raw.customer_id || raw.customerId || raw.user_id || raw.userId).trim() } : {}),
    };
  }

  // ⚠️ Dashboard (`buildDashboard`) `stats.semaphore.active/limit` aur
  // `rateLimited429` padhta hai — Toing ke shape par. Blinkit se different
  // shape lautne par dashboard har render par crash ho raha tha:
  //   "Cannot read properties of undefined (reading 'active')"
  // Isliye yahan bhi WAHI shape milta hai, plus apne extra counters.
  // (Contract: har provider ka getStats() dashboard-compatible hona chahiye.)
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
      // Blinkit-specific (dashboard ignore karta hai)
      provider: 'blinkit',
      keyValid: this._keyValid,
      sendOtp: this.metrics.sendOtp,
      verifyOtp: this.metrics.verifyOtp,
      exportOk: this.metrics.exportOk,
      alreadyRegistered: this.metrics.alreadyRegistered,
    };
  }
}

// Provider registry — engine/slots `otpProvider` se client chunte hain.
export const PROVIDERS = Object.freeze({
  toing: 'toing',
  blinkit: 'blinkit',
  blinkit_plus: 'blinkit_plus',
});

export function isKnownProvider(name) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, String(name || '').toLowerCase());
}
