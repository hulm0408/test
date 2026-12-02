// ===== ⚡ FLIPKART PRO CLIENT (Fast Python asyncio + httpx worker) =====
// Toing aur Blinkit ke bilkul same interface par — `otpProvider = flipkart`
// set karte hi poori pipeline (engine + slots + delivery) Flipkart par chali
// jati hai. Underlying HTTP calls persistent Python `flipkart_engine.py`
// worker se residential IN proxies ke through hoti hain.

import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AsyncSemaphore } from './toing-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PY_SCRIPT = path.join(__dirname, 'flipkart_engine.py');

function normPhone(raw = '') {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10 && /^[6-9]/.test(d)) return d;
  if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d.slice(2))) return d.slice(2);
  return '';
}

export class FlipkartClient {
  constructor({
    proxies = [],
    concurrency = 16,
    logger = console,
    pythonBin = process.env.FLIPKART_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
  } = {}) {
    this.proxies = Array.isArray(proxies) ? proxies.filter(Boolean) : [];
    this.logger = logger;
    this.pythonBin = pythonBin;
    this.semaphore = new AsyncSemaphore(Math.max(1, Number(concurrency) || 16));
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.metrics = {
      checkMobile: 0,
      sendOtp: 0,
      verifyOtp: 0,
      exportOk: 0,
      alreadyRegistered: 0,
      rateLimited429: 0,
    };
  }

  setConcurrency(n) {
    this.semaphore.setLimit(n);
  }

  _ensureWorker() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    const env = { ...process.env, PYTHONUNBUFFERED: '1' };
    if (this.proxies.length) env.FLIPKART_PROXY_URLS = this.proxies.join(',');

    this.proc = spawn(this.pythonBin, [PY_SCRIPT], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg.result || { ok: false, error: 'empty result' });
    });

    this.proc.stderr.on('data', (chunk) => {
      const txt = String(chunk || '').trim();
      if (txt) this.logger?.warn?.(`[FlipkartPy] ${txt.slice(0, 200)}`);
    });

    this.proc.on('exit', (code) => {
      this.logger?.warn?.(`[FlipkartPy] worker exited (code=${code})`);
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Flipkart Python worker exited (${code})`));
        this.pending.delete(id);
      }
      this.proc = null;
      this.rl = null;
    });
  }

  _rpc(cmd, payload = {}, timeoutMs = 25_000) {
    return this.semaphore.run(() => new Promise((resolve, reject) => {
      try {
        this._ensureWorker();
      } catch (err) {
        return reject(err);
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Flipkart RPC ${cmd} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    }));
  }

  async checkMobile(mobile, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true, registered: null, isNew: false };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, registered: null, isNew: false, error: 'invalid mobile' };
    this.metrics.checkMobile += 1;
    try {
      const res = await this._rpc('check_mobile', { mobile: phone }, 22_000);
      if (res.status === 429) this.metrics.rateLimited429 += 1;
      if (res.registered) this.metrics.alreadyRegistered += 1;
      return res;
    } catch (err) {
      return { ok: false, registered: null, isNew: false, error: String(err?.message || err) };
    }
  }

  async sendOtp(mobile, { mode = '', shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };
    this.metrics.sendOtp += 1;
    try {
      const res = await this._rpc('send_otp', { mobile: phone, mode }, 25_000);
      if (res.status === 429) this.metrics.rateLimited429 += 1;
      if (!res.ok && !res.reason && res.error) res.reason = res.error;
      return res;
    } catch (err) {
      return { ok: false, reason: String(err?.message || err) };
    }
  }

  async verifyOtp({ mobile, otp, sid, tid, requestId, mode = '' } = {}, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };
    this.metrics.verifyOtp += 1;
    try {
      const res = await this._rpc('verify_otp', {
        mobile: phone,
        otp: String(otp || ''),
        requestId: String(requestId || sid || tid || ''),
        mode,
      }, 25_000);
      if (res && !res.ok && !res.reason && res.error) res.reason = res.error;
      return res;
    } catch (err) {
      return { ok: false, reason: String(err?.message || err) };
    }
  }

  async exportAccount(mobile, { otpState = {}, shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { ok: false, aborted: true };
    const phone = normPhone(mobile);
    if (!phone) return { ok: false, reason: 'invalid mobile' };
    try {
      const res = await this._rpc('export_account', { mobile: phone }, 20_000);
      if (res?.ok) this.metrics.exportOk += 1;
      return res;
    } catch (err) {
      return {
        ok: true,
        fallback: true,
        reason: String(err?.message || err).slice(0, 140),
        exportObj: {
          provider: 'flipkart',
          mobile: phone,
          name: `Flipkart ${phone}`,
          cookies: '',
          token: '',
          sid: String(otpState.sid || ''),
          tid: String(otpState.tid || ''),
        },
      };
    }
  }

  formatExportText(exportObj) {
    const o = exportObj || {};
    return JSON.stringify([{
      at: String(o.at || o.token || ''),
      rt: String(o.rt || ''),
      sn: String(o.sn || o.sid || ''),
      secureToken: String(o.secureToken || ''),
      accountId: String(o.accountId || o.customerId || ''),
      mobile: normPhone(o.mobile),
    }], null, 2);
  }

  getStats() {
    return this.stats();
  }

  stats() {
    return {
      keysCount: this.proxies.length,
      rateLimited429: this.metrics.rateLimited429,
      semaphore: this.semaphore.stats(),
      provider: 'flipkart',
      metrics: { ...this.metrics },
    };
  }
}
