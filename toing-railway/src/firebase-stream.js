// ===== FIREBASE REST STREAMING (SSE) ====================================
//
// YE NAYA TARIKA HAI — polling ki jagah push.
//
// Firebase Realtime Database REST API EventSource/SSE support karta hai:
//   GET https://<db>.firebaseio.com/messages/<deviceId>.json
//   Accept: text/event-stream
//
// Server turant poora node bhejta hai (`put`), uske baad har badlaav
// (`patch`), aur beech me `keep-alive`. Matlab:
//
//   POLLING: har 1.5s par GET -> 40 numbers x 45s = 1200 requests, phir bhi
//            OTP ke baad 0-1.5s ka delay, aur timeout ka risk.
//   STREAMING: ek connection, OTP aaya to TURANT mila, 0 requests,
//              timeout ka koi concept nahi.
//
// Ek panel = ek connection. 60 numbers = 60 connections nahi, 1.

const KEEPALIVE_GRACE_MS = 120_000;

export const STREAM_STATE = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  OPEN: 'open',
  CLOSED: 'closed',
  FAILED: 'failed',
});

// SSE frame parser — Firebase frames:
//   event: put
//   data: {"path":"/","data":{...}}
//   (blank line)
export class SseParser {
  constructor() {
    this._buf = '';
  }

  // Text ka chunk do, poore events wapas milte hain.
  push(chunk) {
    this._buf += String(chunk ?? '');
    const events = [];
    let idx;
    // Frames blank line se alag hote hain (\n\n ya \r\n\r\n)
    while ((idx = this._buf.search(/\r?\n\r?\n/)) !== -1) {
      const raw = this._buf.slice(0, idx);
      this._buf = this._buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      const ev = parseFrame(raw);
      if (ev) events.push(ev);
    }
    return events;
  }

  reset() {
    this._buf = '';
  }
}

function parseFrame(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  let event = 'message';
  const dataLines = [];
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue; // comment / padding
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim();
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value.trim();
    else if (field === 'data') dataLines.push(value);
  }
  if (!dataLines.length) return null;
  const rawData = dataLines.join('\n');
  let data = null;
  try { data = JSON.parse(rawData); } catch { data = rawData; }
  return { event, data, at: Date.now() };
}

// Ek Firebase node par live connection.
export class FirebaseStream {
  constructor({
    source,
    nodePath = 'messages',
    fetchImpl = fetch,
    logger = null,
    onEvent = null,
    onStateChange = null,
    reconnectDelayMs = 2_000,
  } = {}) {
    this.source = source;
    this.nodePath = String(nodePath || 'messages');
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.onEvent = onEvent;
    this.onStateChange = onStateChange;
    this.reconnectDelayMs = reconnectDelayMs;

    this.state = STREAM_STATE.IDLE;
    this.lastEventAt = 0;
    this.connectedAt = 0;
    this.reconnects = 0;
    this.events = 0;
    this.lastError = '';
    this._abort = null;
    this._loop = null;
    this._stopped = false;
    this._parser = new SseParser();
    // Log spam rok — 800 panels x har 2s = Railway ka 500 logs/sec limit.
    // Ek hi error pehli baar + phir har 10th attempt par.
    this._lastLoggedErr = '';
    this._lastLoggedAt = 0;
  }

  _setState(state, error = '') {
    if (this.state === state && !error) return;
    this.state = state;
    if (error) this.lastError = error;
    try { this.onStateChange?.(this, state, error); } catch { /* ignore */ }
  }

  get url() {
    const base = String(this.source?.url || '').replace(/\/+$/, '');
    const path = this.nodePath.replace(/^\/+|\/+$/g, '');
    const suffix = path ? `/${path}.json` : '/.json';
    const auth = String(this.source?.auth || '').trim();
    return `${base}${suffix}${auth ? `?auth=${encodeURIComponent(auth)}` : ''}`;
  }

  // Connection kholo aur chalta raho (background me).
  start() {
    if (this._loop) return this;
    this._stopped = false;
    this._loop = this._run().catch((err) => {
      this._setState(STREAM_STATE.FAILED, String(err?.message || err).slice(0, 160));
    });
    return this;
  }

  async stop() {
    this._stopped = true;
    try { this._abort?.abort(); } catch { /* ignore */ }
    // Pending reconnect sleep ko turant jagao — warna stop() latakta hai
    try { this._wake?.(); } catch { /* ignore */ }
    try { await this._loop; } catch { /* ignore */ }
    this._loop = null;
    this._setState(STREAM_STATE.CLOSED);
  }

  // Interruptible sleep — stop() isse turant jagata hai.
  _waiter(ms) {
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

  async _run() {
    while (!this._stopped) {
      this._setState(STREAM_STATE.CONNECTING);
      this._parser.reset();
      this._abort = typeof AbortController === 'function' ? new AbortController() : null;
      let ok = false;
      try {
        const res = await this.fetchImpl(this.url, {
          headers: { Accept: 'text/event-stream' },
          signal: this._abort?.signal,
        });

        if (!res?.ok) {
          const txt = await res?.text?.().catch(() => '') || '';
          // 401/403/423/404 = permanent; retry ka koi fayda nahi.
          // ⚠️ 402 (peak connections) yahan NAHI hai — wo temporary hai,
          // retry se theek ho jata hai. Ise permanent maanna hi kai panel
          // hamesha ke liye band kar deta tha.
          if (/\b(401|403|404|423)\b/.test(`${res?.status || ''} ${txt}`)) {
            this._setState(STREAM_STATE.FAILED, `HTTP ${res.status} ${txt.slice(0, 120)}`.trim());
            return;
          }
          throw new Error(`HTTP ${res?.status || 0} ${txt.slice(0, 100)}`.trim());
        }

        this._setState(STREAM_STATE.OPEN);
        this._lastLoggedErr = '';
        this.connectedAt = Date.now();
        this.lastEventAt = Date.now();
        ok = true;

        // body: ReadableStream (undici) ya async iterator — dono handle karo
        await this._consume(res);
        if (this._stopped) break;
        // Server ne stream band kar di — reconnect
        throw new Error('stream closed by server');
      } catch (err) {
        if (this._stopped) break;
        const msg = String(err?.message || err).slice(0, 160);
        if (/abort/i.test(msg)) break;
        this.lastError = msg;
        this._setState(STREAM_STATE.CONNECTING, msg);
      }

      if (this._stopped) break;
      this.reconnects += 1;
      // Exponential-ish backoff with a cap. Pehle 3x par ruk jata tha, isliye
      // 402 (peak connections) wale panel har 6s me hammer karte rehte the.
      const delay = Math.min(30_000, this.reconnectDelayMs * Math.min(8, this.reconnects));
      await this._waiter(delay);
      if (this._stopped) break;
      if (!ok) this._logReconnect();
    }
    this._setState(STREAM_STATE.CLOSED);
  }

  // Reconnect log ko throttle karo. Wajah badli ho to turant bolo.
  //
  // ⚠️ Per-stream throttle kaafi nahi tha: 983 panels ek saath fail hote hain,
  // to per-stream dedupe ke baad bhi ek hi second me ~983 lines jaati thi
  // (Railway: "rate limit of 500 logs/sec reached ... Messages dropped").
  // Isliye ek GLOBAL budget: 60s window me sirf pehle RECONNECT_LOG_BUDGET
  // panels naam se log hote hain, baaki chup-chaap count hote hain aur window
  // ke ant me ek summary line aati hai.
  _logReconnect() {
    const now = Date.now();
    const same = this.lastError === this._lastLoggedErr;
    if (same && now - this._lastLoggedAt < 120_000) return;
    this._lastLoggedErr = this.lastError;
    this._lastLoggedAt = now;

    const g = FirebaseStream._globalReconnect;
    if (now - g.windowStart > 60_000) {
      const suppressed = g.suppressed;
      g.windowStart = now;
      g.count = 0;
      g.suppressed = 0;
      if (suppressed > 0) {
        this.logger?.info?.(`[Stream] ${suppressed} aur panels reconnect ho rahe hain (chhupaye gaye)`);
      }
    }
    g.count += 1;
    if (g.count > FirebaseStream._RECONNECT_LOG_BUDGET) {
      g.suppressed += 1;
      return;
    }
    this.logger?.warn?.(
      `[Stream] ${this.source?.name || 'panel'} reconnect #${this.reconnects}: ${this.lastError}`
    );
  }

  async _consume(res) {
    const body = res.body;

    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this._stopped) break;
          this._handleChunk(decoder.decode(value, { stream: true }));
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      return;
    }

    if (body && typeof body[Symbol.asyncIterator] === 'function') {
      const decoder = new TextDecoder();
      for await (const chunk of body) {
        if (this._stopped) break;
        this._handleChunk(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
      }
      return;
    }

    // Fallback: poora text ek saath
    const text = await res.text?.();
    if (text) this._handleChunk(text);
  }

  _handleChunk(chunk) {
    for (const ev of this._parser.push(chunk)) {
      this.events += 1;
      this.lastEventAt = Date.now();
      try { this.onEvent?.(this, ev); } catch (err) {
        this.logger?.warn?.(`[Stream] handler error: ${String(err?.message || err).slice(0, 120)}`);
      }
    }
  }

  // Stream zinda hai?
  // ⚠️ Sirf OPEN stream hi "stale" ho sakta hai. CONNECTING/CLOSED/FAILED ko
  // stale maan lena hi 816-stream churn ki jad thi: watchdog har 30s me
  // connect ho rahe streams ko band karke naye banata rehta tha.
  isStale(now = Date.now()) {
    if (this.state !== STREAM_STATE.OPEN) return false;
    return now - Math.max(this.lastEventAt, this.connectedAt) > KEEPALIVE_GRACE_MS;
  }

  // Isse turant band karke wapas connect karo (purana object hi rehta hai).
  restart() {
    if (this._stopped) return false;
    try { this._abort?.abort(); } catch { /* ignore */ }
    return true;
  }

  snapshot() {
    return {
      name: String(this.source?.name || this.source?.id || '?'),
      id: String(this.source?.id || ''),
      state: this.state,
      nodePath: this.nodePath,
      events: this.events,
      reconnects: this.reconnects,
      connectedSec: this.connectedAt ? Math.round((Date.now() - this.connectedAt) / 1000) : 0,
      lastEventSec: this.lastEventAt ? Math.round((Date.now() - this.lastEventAt) / 1000) : 0,
      error: this.lastError.slice(0, 140),
    };
  }
}

// Global reconnect-log budget: ek 60s window me itne panels hi naam se log honge.
FirebaseStream._RECONNECT_LOG_BUDGET = 5;
FirebaseStream._globalReconnect = { windowStart: Date.now(), count: 0, suppressed: 0 };

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)).unref?.());
}
