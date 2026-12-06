// ===== 🍔 SWIGGY PRO WEB CLIENT (storelex.store/swiggy_web) =====
// Toing, Blinkit aur Flipkart ke bilkul same interface par — `otpProvider = swiggy`
// set karte hi poori pipeline Swiggy par chali jati hai.
//
// Special Swiggy rule (owner):
//   • Koi bhi `SWG-...` key runtime par set kar sakte hain (default: SWG-WZEY-9089-69ZS).
//   • Agar number already registered hai (`isNew === false`):
//       1) Login OTP verify karo
//       2) Delete OTP bhejo (/api/accounts/{mobile}/delete/start -> wait OTP -> /delete/confirm)
//       3) Same number par fresh login/signup OTP bhej kar verify + export karo!

import { AsyncSemaphore } from './toing-client.js';

function normPhone(raw = '') {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10 && /^[6-9]/.test(d)) return d;
  if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d.slice(2))) return d.slice(2);
  return '';
}

function cleanText(s = '', max = 180) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function failReason(data, status) {
  const d = data?.detail ?? data?.error ?? data?.message;
  let msg = Array.isArray(d) ? (d[0]?.msg || JSON.stringify(d)) : String(d || '');
  if (!msg) {
    msg = (status === 401 || status === 403)
      ? 'Swiggy access key reject ho gayi'
      : (status ? `Swiggy server error (HTTP ${status})` : 'Swiggy server se jawab nahi aaya');
  }
  return cleanText(msg, 180);
}

export class SwiggyClient {
  constructor({
    getBaseUrl = () => 'https://storelex.store/swiggy_web',
    getAccessKey = () => 'SWG-WZEY-9089-69ZS',
    concurrency = 60,
    logger = console,
    fetchImpl = fetch,
  } = {}) {
    this.getBaseUrl = typeof getBaseUrl === 'function' ? getBaseUrl : () => String(getBaseUrl || 'https://storelex.store/swiggy_web');
    this.getAccessKey = typeof getAccessKey === 'function' ? getAccessKey : () => String(getAccessKey || '');
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.semaphore = new AsyncSemaphore(Math.max(1, Number(concurrency) || 60));
    this.metrics = {
      checkMobile: 0,
      sendOtp: 0,
      verifyOtp: 0,
      deleteStart: 0,
      deleteConfirm: 0,
      exportOk: 0,
      alreadyRegistered: 0,
      rateLimited429: 0,
    };
  }

  setConcurrency(n) {
    this.semaphore.setLimit(n);
  }

  refreshKey() {
    // Key is read dynamically from getAccessKey() on every request
  }

  _baseUrl() {
    return String(this.getBaseUrl?.() || 'https://storelex.store/swiggy_web').replace(/\/+$/, '');
  }

  _keys() {
    const raw = String(this.getAccessKey?.() || '').trim();
    if (!raw) return [];
    return raw.split(/[\s,;]+/).map((k) => k.trim()).filter(Boolean);
  }

  _key(preferredKey = '') {
    if (preferredKey) return String(preferredKey).trim();
    const list = this._keys();
    if (!list.length) return '';
    this._keyCursor = ((this._keyCursor || 0) + 1) % list.length;
    return list[this._keyCursor];
  }

  async _post(path, body, { preferredKey = '', timeoutMs = 25_000, retries = 2 } = {}) {
    const key = this._key(preferredKey);
    if (!key) {
      return { ok: false, status: 401, data: { detail: 'Swiggy access key set nahi hai' } };
    }
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(`${this._baseUrl()}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-user-key': key,
            Accept: 'application/json',
          },
          body: body === undefined ? '{}' : JSON.stringify(body),
          signal: ctrl.signal,
        });
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch { data = { raw: text }; }
        if (res.status === 429) this.metrics.rateLimited429 += 1;
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          const backoffMs = 250 * (attempt + 1) + Math.floor(Math.random() * 150);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        return { ok: res.ok, status: res.status, data, key };
      } catch (err) {
        lastErr = err;
        if (attempt < retries) {
          const backoffMs = 250 * (attempt + 1) + Math.floor(Math.random() * 150);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      ok: false,
      status: 0,
      data: {
        detail: lastErr?.name === 'AbortError'
          ? `Swiggy server ${Math.round(timeoutMs / 1000)}s me respond nahi hua`
          : cleanText(lastErr?.message || 'Swiggy request fail', 160),
      },
    };
  }

  async validateKey(preferredKey = '') {
    const res = await this.semaphore.run(() => this._post('/api/auth/check_mobile', { mobile: '9999999999' }, { preferredKey, timeoutMs: 12_000, retries: 0 }));
    if (res.status === 401 || res.status === 403) {
      return { ok: false, valid: false, reason: failReason(res.data, res.status) };
    }
    return { ok: res.ok, valid: res.ok, reason: res.ok ? '' : failReason(res.data, res.status) };
  }

  async checkMobile(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true, registered: null, isNew: false };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, registered: null, isNew: false, error: 'invalid mobile' };

    this.metrics.checkMobile += 1;
    const res = await this.semaphore.run(() => this._post('/api/auth/check_mobile', { mobile: phone }, { timeoutMs: 15_000 }));
    if (!res.ok || res.data?.success === false) {
      return {
        ok: false,
        registered: null,
        isNew: false,
        status: res.status,
        error: failReason(res.data, res.status),
      };
    }

    const registered = Boolean(res.data?.registered);
    if (registered) this.metrics.alreadyRegistered += 1;
    return {
      ok: true,
      registered,
      isNew: !registered,
      key: res.key || '',
      message: registered ? 'Swiggy: already registered (login -> delete -> relogin)' : 'Swiggy: fresh number',
    };
  }

  async sendOtp(mobile, { preferredKey = '', shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };

    this.metrics.sendOtp += 1;
    const res = await this.semaphore.run(() => this._post('/api/auth/send_otp', { mobile: phone }, { preferredKey, timeoutMs: 25_000, retries: 2 }));
    if (!res.ok || res.data?.success === false) {
      const reason = failReason(res.data, res.status);
      const suspended = /(suspend|deactivat|permanently\s*block|account\s*locked)/i.test(reason);
      const rateBlocked = res.status === 429 || /(too\s*many\s*otp|daily\s*limit|try\s*again.*hour|limit\s*exceed|otp\s*limit)/i.test(reason);
      return {
        ok: false,
        status: res.status,
        keyInvalid: res.status === 401 || res.status === 403,
        suspended,
        retryCooldownMs: rateBlocked ? (/(hour|limit)/i.test(reason) ? 3 * 3600_000 : 60_000) : 0,
        reason,
      };
    }

    return {
      ok: true,
      sid: String(res.data?.sid || ''),
      tid: String(res.data?.tid || ''),
      deviceId: String(res.data?.device_id || res.data?.deviceId || ''),
      key: res.key || preferredKey || '',
      mobile: phone,
    };
  }

  async verifyOtp({ mobile, otp, sid, tid, deviceId, isNew = true } = {}, { preferredKey = '', shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };

    this.metrics.verifyOtp += 1;
    const res = await this.semaphore.run(() => this._post('/api/auth/verify_otp', {
      mobile: phone,
      otp: String(otp || ''),
      sid: String(sid || ''),
      tid: String(tid || ''),
      device_id: String(deviceId || ''),
      is_new: Boolean(isNew),
    }, { preferredKey, timeoutMs: 25_000 }));

    if (!res.ok || res.data?.success === false) {
      const reason = failReason(res.data, res.status);
      return {
        ok: false,
        status: res.status,
        otpRejected: /(invalid|incorrect|wrong|otp|expire|mismatch)/i.test(reason),
        reason,
      };
    }

    return { ok: true, data: res.data };
  }

  async deleteStart(mobile, { preferredKey = '', shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };

    this.metrics.deleteStart += 1;
    const res = await this.semaphore.run(() => this._post(`/api/accounts/${encodeURIComponent(phone)}/delete/start`, {}, { preferredKey, timeoutMs: 25_000 }));
    if (!res.ok || res.data?.success === false) {
      const reason = failReason(res.data, res.status);
      console.warn(`[Swiggy] deleteStart fail ${phone} (HTTP ${res.status}): ${reason}`);
      return { ok: false, status: res.status, reason };
    }
    return { ok: true, data: res.data };
  }

  async deleteConfirm(mobile, otp, { preferredKey = '', shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };

    this.metrics.deleteConfirm += 1;
    const res = await this.semaphore.run(() => this._post(`/api/accounts/${encodeURIComponent(phone)}/delete/confirm`, {
      otp: String(otp || '').trim(),
    }, { preferredKey, timeoutMs: 25_000 }));
    if (!res.ok || res.data?.success === false) {
      const reason = failReason(res.data, res.status);
      console.warn(`[Swiggy] deleteConfirm fail ${phone} (HTTP ${res.status}): ${reason}`);
      return {
        ok: false,
        status: res.status,
        otpRejected: /(invalid|incorrect|wrong|otp|expire|mismatch)/i.test(reason),
        reason,
      };
    }
    return { ok: true, data: res.data };
  }

  async removeAccount(mobile, { preferredKey = '' } = {}) {
    const phone = normPhone(mobile);
    if (!phone) return { ok: false };
    const key = this._key(preferredKey);
    if (!key) return { ok: false };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12_000);
      try {
        const res = await this.fetchImpl(`${this._baseUrl()}/api/accounts/${encodeURIComponent(phone)}`, {
          method: 'DELETE',
          headers: { 'x-user-key': key },
          signal: ctrl.signal,
        });
        return { ok: res.ok, status: res.status };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { ok: false };
    }
  }

  async exportAccount(mobile, { otpState = {}, preferredKey = '', shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };

    const res = await this.semaphore.run(() => this._post(`/api/accounts/${encodeURIComponent(phone)}/export`, undefined, {
      preferredKey,
      timeoutMs: 30_000,
      retries: 3,
    }));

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
          exportObj: {
            provider: 'swiggy',
            mobile: normPhone(pick.mobile || pick.phone || phone),
            name: String(pick.name || pick.customer_name || `Swiggy ${phone}`).trim(),
            token: String(pick.token || pick.access_token || '').trim(),
            sid: String(pick.sid || otpState.sid || '').trim(),
            tid: String(pick.tid || otpState.tid || '').trim(),
            deviceId: String(pick.deviceId || pick.device_id || otpState.deviceId || '').trim(),
            customerId: String(pick.customerId || pick.customer_id || '').trim(),
          },
        };
      }
    }

    return {
      ok: true,
      fallback: true,
      reason: failReason(res.data, res.status),
      exportObj: {
        provider: 'swiggy',
        mobile: phone,
        name: `Swiggy ${phone}`,
        token: '',
        sid: String(otpState.sid || ''),
        tid: String(otpState.tid || ''),
        deviceId: String(otpState.deviceId || ''),
        customerId: '',
      },
    };
  }

  getStats() {
    return this.stats();
  }

  stats() {
    return {
      keysCount: this._key() ? 1 : 0,
      rateLimited429: this.metrics.rateLimited429,
      semaphore: this.semaphore.stats(),
      provider: 'swiggy',
      metrics: { ...this.metrics },
    };
  }
}
