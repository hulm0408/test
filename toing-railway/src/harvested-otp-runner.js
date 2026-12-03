// ===== Harvested-number OTP try loop =====
//
// Owner ka flow (jo ab bot khud karta hai):
//   /start  ->  "Search Number" (ya Find Numbers) button  ->  number type
//   ->  "Send OTP"  ->  15s tak OTP ka wait
//   ->  OTP aa gaya  ->  success (harvested_numbers.status = 'done')
//   ->  15s me nahi aaya  ->  /start se reset  ->  agla number  ->  repeat
//
// Har attempt ke baad bot state zaroor reset hoti hai (/start), kyunki OTP bot
// ka screen pichhle number par atka rehta hai — warna agli search galat card
// par chali jaati hai.

import { extractNumbersFromText } from './number-harvest.js';
import { otpLengthRange } from './otp-parser.js';
import { isSearchNumberButton } from './number-harvest.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

// "Search Number" / "Find Numbers" / "Get Numbers" button dhoondho.
export function findSearchButtonIndex(buttons = []) {
  const list = Array.isArray(buttons) ? buttons : [];
  for (let i = 0; i < list.length; i++) {
    if (isSearchNumberButton(list[i])) return i;
  }
  return -1;
}

// "Send OTP" / "Get OTP" button (bot ka OTP trigger).
export function findSendOtpButtonIndex(buttons = []) {
  const list = Array.isArray(buttons) ? buttons : [];
  for (let i = 0; i < list.length; i++) {
    const plain = String(list[i] || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (/\b(send|get|request|resend)\b.*\botp\b/.test(plain)) return i;
    if (/\botp\b.*\b(send|bhejo)\b/.test(plain)) return i;
  }
  return -1;
}

export class HarvestedOtpRunner {
  constructor({
    db,
    slotClient,
    logger = console,
    otpTimeoutMs = 15_000,
    stepWaitMs = 1_500,
    settleMs = 1_200,
    shouldAbort = null,
    service = 'toing',
  } = {}) {
    this.db = db;
    this.slotClient = slotClient;
    this.logger = logger;
    this.otpTimeoutMs = Math.max(5_000, Number(otpTimeoutMs) || 15_000);
    this.stepWaitMs = Math.max(300, Number(stepWaitMs) || 1_500);
    this.settleMs = Math.max(200, Number(settleMs) || 1_200);
    this._shouldAbort = shouldAbort;
    const svc = String(service || 'toing').toLowerCase();
    this.service = (svc === 'blinkit' || svc === 'flipkart' || svc === 'swiggy' || svc === 'zepto')
      ? svc : 'toing';
    this.abortRequested = false;
    this.stats = { tried: 0, succeeded: 0, timedOut: 0, failed: 0, skipped: 0 };
  }

  _aborted() {
    if (this.abortRequested) return true;
    try { return Boolean(this._shouldAbort && this._shouldAbort()); } catch { return false; }
  }

  stop() {
    this.abortRequested = true;
  }

  // Welcome screen par bhi buttons hote hain — isliye jab kisi khaas button ki
  // talash ho to `match` pass karo, warna purana screen mil sakta hai.
  async _screen({ match = null } = {}) {
    if (typeof this.slotClient.readCurrentScreen === 'function') {
      return this.slotClient.readCurrentScreen({ forceFetch: true, match });
    }
    throw new Error('slotClient me screen reader nahi mila');
  }

  async _click(index, { screen = null, expect = null, match = null } = {}) {
    const sc = screen || (match ? await this._screen({ match }) : await this._screen());
    const entry = sc?.entries?.[index];
    if (!entry) return { ok: false, reason: 'button-not-found' };
    if (expect && !expect(String(entry.text || ''))) {
      return { ok: false, reason: `label-mismatch:${String(entry.text || '').slice(0, 40)}` };
    }
    const res = await this.slotClient._safeClickButton(entry);
    return { ok: Boolean(res?.clicked), reason: res?.reason || '' };
  }

  async _reset() {
    if (typeof this.slotClient.sendStart === 'function') {
      await this.slotClient.sendStart();
    } else if (typeof this.slotClient._sendStartUnlocked === 'function') {
      await this.slotClient._sendStartUnlocked();
    }
    await sleep(this.settleMs);
  }

  // Bot ko reply ka waqt do — fixed sleep se purana screen padh liya jata tha.
  async _waitForScreen({ match = null, timeoutMs = null } = {}) {
    const budget = Math.max(this.stepWaitMs, Number(timeoutMs) || this.stepWaitMs);
    const deadline = Date.now() + budget;
    let last = null;
    for (;;) {
      if (this._aborted()) return last;
      last = await this._screen({ match }).catch(() => null);
      if (last) {
        let ok = true;
        if (match) { try { ok = Boolean(match(last)); } catch { ok = false; } }
        if (ok) return last;
      }
      if (Date.now() >= deadline) return last;
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  // Ek number par poora flow: /start -> search -> type -> send OTP -> 15s wait.
  async tryOne(phone) {
    const clean = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!clean) return { ok: false, reason: 'invalid_phone' };
    this.stats.tried += 1;

    try {
      // 1. Reset bot state — pichhla number/screen clear ho jaye.
      await this._reset();
      if (this._aborted()) return { ok: false, reason: 'aborted' };

      // 2. "Search Number" / "Find Numbers" button.
      const hasSearchBtn = (sc) => findSearchButtonIndex(sc?.buttons || []) >= 0;
      let screen = await this._waitForScreen({ match: hasSearchBtn });
      let searchIdx = findSearchButtonIndex(screen?.buttons || []);
      if (searchIdx < 0) {
        this.stats.failed += 1;
        return { ok: false, reason: 'search_button_not_found' };
      }
      const clicked = await this._click(searchIdx, { screen, expect: isSearchNumberButton });
      if (!clicked.ok) {
        this.stats.failed += 1;
        return { ok: false, reason: 'search_click_failed' };
      }
      await sleep(this.stepWaitMs);

      // 3. Number type karo (bot text input maangta hai).
      if (typeof this.slotClient.sendText !== 'function') {
        this.stats.failed += 1;
        return { ok: false, reason: 'no_send_text' };
      }
      await this.slotClient.sendText(clean);
      await sleep(this.stepWaitMs);
      if (this._aborted()) return { ok: false, reason: 'aborted' };

      // 4. OTP trigger — "Send OTP" button. Kuch bots search ke baad khud bhej
      //    dete hain, isliye button na mile to bhi aage badhte hain.
      screen = await this._screen();
      const sendIdx = findSendOtpButtonIndex(screen?.buttons || []);
      if (sendIdx >= 0) {
        await this._click(sendIdx, { screen });
        await sleep(this.stepWaitMs);
      }

      // 5. 15s tak OTP ka wait.
      const code = await this._waitForOtp(clean);
      if (code) {
        this.stats.succeeded += 1;
        this.db.markHarvestedResult(clean, { status: 'done' });
        this.logger?.info?.(`[Harvest-OTP] ✅ ${clean} -> OTP ${code}`);
        return { ok: true, phone: clean, code };
      }

      this.stats.timedOut += 1;
      this.db.markHarvestedResult(clean, { status: 'otp_fail', error: 'otp_timeout_15s' });
      this.logger?.info?.(`[Harvest-OTP] ❌ ${clean} -> ${this.otpTimeoutMs / 1000}s me OTP nahi aaya`);
      return { ok: false, reason: 'otp_timeout', phone: clean };
    } catch (err) {
      this.stats.failed += 1;
      const msg = String(err?.message || err || 'try failed').slice(0, 160);
      this.logger?.warn?.(`[Harvest-OTP] ⚠️ ${clean}: ${msg}`);
      try { this.db.markHarvestedResult(clean, { status: 'error', error: msg }); } catch {}
      return { ok: false, reason: 'error', error: msg };
    }
  }

  async _waitForOtp(phone) {
    // slotClient ke paas already OTP wait hai (push cache + REFRESH clicks).
    if (typeof this.slotClient.waitForOtp === 'function') {
      try {
        const res = await this.slotClient.waitForOtp(phone, {
          timeoutMs: this.otpTimeoutMs,
          refreshMs: 2_200,
          acceptAnyAfterMs: Math.min(10_000, Math.floor(this.otpTimeoutMs * 0.7)),
          shouldAbort: () => this._aborted(),
        });
        if (res?.ok && res.code) return String(res.code);
        return '';
      } catch {
        return '';
      }
    }
    // Fallback: screen text se code nikaalo. Length provider ke hisaab se —
    // Blinkit 4-digit, Toing 6-digit. Hardcoded 6 se Blinkit OTP chhoot jata tha.
    const { min, max } = otpLengthRange(this.provider || this.getRuntimeConfig?.().otpProvider);
    const codeRe = new RegExp(`(?<!\\d)\\d{${min === max ? min : `${min},${max}`}}(?!\\d)`);
    const deadline = Date.now() + this.otpTimeoutMs;
    while (Date.now() < deadline) {
      if (this._aborted()) return '';
      const screen = await this._screen().catch(() => null);
      const match = String(screen?.text || '').match(codeRe);
      if (match && !/^(?:19|20)\d{2}$/.test(match[0])) return match[0];
      await sleep(1_500);
    }
    return '';
  }

  // Harvested pool se n numbers try karo (default: sab).
  async run({ limit = 0, includeFailed = false } = {}) {
    const pool = this.db.listHarvestedPool({
      limit: limit > 0 ? limit : 10_000,
      includeFailed,
      service: this.service,
    });
    const results = [];
    for (const row of pool) {
      if (this._aborted()) break;
      const res = await this.tryOne(row.phone);
      results.push(res);
    }
    return { ok: true, ...this.stats, results };
  }
}

export { extractNumbersFromText };
