// ===== Isolated Per-Slot Telegram MTProto Client =====
// Zero global singletons! Up to 50 instances run simultaneously in one Node process.
// Each instance owns its own TelegramClient, per-slot mutex, entity cache, and tracked card ID.

import { getOtpBotProfile, otpBotButtonRole, selectOtpBotScreenAction } from './otp-profiles.js';
import {
  candidateIsNew,
  messageDateMs,
  messageEditMs,
  messageId,
  messageSignature,
  messageText,
  normalizePhone10,
  isKnownOtpSender,
  isForeignProviderSender,
  parseTelegramNumberCard,
  parseTelegramOtpMessage,
  selectLatestFreshNumberCard,
} from './otp-parser.js';
import { isConnectionError } from './telegram-health.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

async function sleepInterruptibly(ms, shouldAbort) {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < end) {
    if (shouldAbort?.()) return;
    await sleep(Math.min(200, end - Date.now()));
  }
}

let teleprotoPromise = null;
export async function loadTeleproto() {
  if (!teleprotoPromise) {
    teleprotoPromise = Promise.all([
      import('teleproto'),
      import('teleproto/sessions'),
      import('teleproto/tl/generated/api.js'),
      import('teleproto/events').catch(() => ({})),
    ]).then(([main, sessions, apiMod, eventsMod]) => ({
      TelegramClient: main.TelegramClient,
      Logger: main.Logger || main.default?.Logger || null,
      StringSession: sessions.StringSession,
      apiMod,
      NewMessage: eventsMod?.NewMessage || null,
      EditedMessage: eventsMod?.EditedMessage || null,
    }));
  }
  return teleprotoPromise;
}

function accountMeLabel(user) {
  if (!user) return '';
  const username = user.username ? `@${user.username}` : '';
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  const phone = user.phone ? `+${String(user.phone).replace(/^\+/, '')}` : '';
  return [username || name, phone].filter(Boolean).join(' · ') || `id:${user.id}`;
}

function isIncomingMessage(message) {
  if (!message) return false;
  if (message.out === true) return false;
  return true;
}

function normalizeEntityIdStr(val) {
  if (val === undefined || val === null) return '';
  return String(val).trim().replace(/^-/, '');
}

function buttonText(button) {
  try { return String(button?.text || button?.button?.text || ''); } catch { return ''; }
}

async function getMessageButtons(message) {
  let rows;
  try { rows = message?.buttons; } catch {}
  if (!rows) {
    try {
      rows = typeof message?.getButtons === 'function' ? await message.getButtons() : null;
    } catch {}
  }
  if (!rows) rows = message?._buttons || (message?._buttonsFlat ? [message._buttonsFlat] : []);
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => (Array.isArray(row) ? row : [row])).filter(Boolean);
}

export class TelegramSlotClient {
  constructor({
    slotId,
    slotNo,
    label = '',
    session,
    apiId,
    apiHash,
    otpBotProfile = 'hathi',
    botPacer = null,
  } = {}) {
    this.slotId = Number(slotId);
    this.slotNo = Number(slotNo);
    this.label = String(label || `Slot-${slotNo}`);
    Object.defineProperty(this, '_session', { value: String(session || '').trim(), enumerable: false });
    this.apiId = Number(apiId) || 0;
    this.apiHash = String(apiHash || '').trim();
    this.profile = getOtpBotProfile(otpBotProfile);
    this.botPacer = botPacer || null;

    this.client = null;
    this.entity = null;
    this.inputEntity = null;
    this.entityUsername = '';
    this.meLabel = '';
    this.connected = false;
    this.trackedOtpMessageIds = [];
    this.currentCardMessageId = 0;
    this.currentPhone = '';
    this._lock = Promise.resolve();

    // Real-time MTProto push buffer (eliminates 95%+ of messages.GetHistory polling & FLOOD_WAITs!)
    this._pushedMessages = [];
    this._pushEpoch = 0;
    this._pushWaiters = new Set();
    this._pushActive = false;

    // Strict single-click state: once NEW NUMBER is clicked, NEVER click again until a new number
    // actually arrives (or pendingMaxWaitMs expires with total silence from the bot).
    this._pendingClaim = null;
  }

  _clearPushCache() {
    this._pushedMessages = [];
    this._pushEpoch += 1;
    this._pendingClaim = null;
    this._notifyPushWaiters();
  }

  _notifyPushWaiters() {
    if (!this._pushWaiters.size) return;
    const waiters = [...this._pushWaiters];
    this._pushWaiters.clear();
    for (const wake of waiters) {
      try { wake(true); } catch {}
    }
  }

  _hydratePushedMessage(msg) {
    if (!msg) return;
    if (this.inputEntity && !msg._inputChat) {
      try { msg._inputChat = this.inputEntity; } catch {}
    }
    if (this.inputEntity && !msg._inputSender) {
      try { msg._inputSender = this.inputEntity; } catch {}
    }
    if (this.client && !msg._client) {
      try { msg._client = this.client; } catch {}
    }
  }

  _mergeMessagesIntoCache(messages = [], { notify = false } = {}) {
    if (!Array.isArray(messages) || !messages.length) return;
    let changed = false;
    for (const msg of messages) {
      if (!isIncomingMessage(msg)) continue;
      this._hydratePushedMessage(msg);
      const id = messageId(msg);
      const existingIdx = id > 0 ? this._pushedMessages.findIndex((m) => messageId(m) === id) : -1;
      if (existingIdx >= 0) {
        const prev = this._pushedMessages[existingIdx];
        // Replace on edit or when fetched copy has fresher edit timestamp / text
        const prevEdit = messageEditMs(prev);
        const nextEdit = messageEditMs(msg);
        if (notify || nextEdit >= prevEdit || messageSignature(msg) !== messageSignature(prev)) {
          this._pushedMessages[existingIdx] = msg;
          changed = true;
        }
      } else {
        this._pushedMessages.unshift(msg);
        changed = true;
      }
    }
    if (changed) {
      // Keep newest-edited / newest-created messages at front so active screen is always index 0
      this._pushedMessages.sort((a, b) => {
        const tsDiff = Math.max(messageEditMs(b), messageDateMs(b)) - Math.max(messageEditMs(a), messageDateMs(a));
        if (tsDiff !== 0) return tsDiff;
        return messageId(b) - messageId(a);
      });
      if (this._pushedMessages.length > 15) {
        this._pushedMessages.length = 15;
      }
      if (notify) {
        this._pushEpoch += 1;
        this._notifyPushWaiters();
      }
    }
  }

  _ingestPushedMessage(msg) {
    if (!isIncomingMessage(msg)) return;
    this._mergeMessagesIntoCache([msg], { notify: true });
  }

  _attachPushHandlers(client, { NewMessage, EditedMessage } = {}) {
    if (!client || typeof client.addEventHandler !== 'function' || !NewMessage) {
      this._pushActive = false;
      return;
    }
    const onBotEvent = (event) => {
      try {
        const msg = event?.message;
        if (!msg || msg.out === true) return;
        const expectedId = normalizeEntityIdStr(this.entity?.id);
        if (!expectedId) return;
        const candidates = [
          normalizeEntityIdStr(msg.peerId?.userId),
          normalizeEntityIdStr(msg.chatId),
          normalizeEntityIdStr(msg.senderId),
        ].filter(Boolean);
        if (!candidates.includes(expectedId)) return;
        this._ingestPushedMessage(msg);
      } catch {}
    };
    try {
      client.addEventHandler(onBotEvent, new NewMessage({ incoming: true }));
      if (EditedMessage) {
        client.addEventHandler(onBotEvent, new EditedMessage({ incoming: true }));
      }
      this._pushActive = true;
    } catch {
      this._pushActive = false;
    }
  }

  async _waitForPush(maxMs, shouldAbort, sinceEpoch) {
    if (this._pushEpoch !== sinceEpoch) return true;
    const budget = Math.max(0, Number(maxMs) || 0);
    if (budget <= 0 || shouldAbort?.()) return false;

    return new Promise((resolve) => {
      let done = false;
      const finish = (gotPush) => {
        if (done) return;
        done = true;
        this._pushWaiters.delete(onPush);
        clearTimeout(timer);
        if (abortPoll) clearInterval(abortPoll);
        resolve(gotPush);
      };
      const onPush = () => finish(true);
      this._pushWaiters.add(onPush);
      const timer = setTimeout(() => finish(this._pushEpoch !== sinceEpoch), budget);
      const abortPoll = typeof shouldAbort === 'function'
        ? setInterval(() => {
          if (shouldAbort()) finish(false);
        }, Math.min(200, Math.max(40, budget)))
        : null;
      // Re-check immediately in case a push raced before registering waiter
      if (this._pushEpoch !== sinceEpoch) finish(true);
    });
  }

  setBotProfile(profileId) {
    const next = getOtpBotProfile(profileId);
    if (next.id !== this.profile.id) {
      this.profile = next;
      this.entity = null;
      this.inputEntity = null;
      this.entityUsername = '';
      this.trackedOtpMessageIds = [];
      this.currentCardMessageId = 0;
      this._clearPushCache();
    }
    return this.profile;
  }

  // ── Solo hold: harvest / manual takeover ────────────────────────────────
  // Harvest ke dauran ye client sirf harvest ke liye reserve hota hai. Worker
  // jaisa bhi method call kare (claimFreshNumber / waitForOtp), wo yahin ruk
  // jata hai — warna worker usi Telegram session par "NEW NUMBER" tap karta
  // rehta hai (production bug: "baar baar new number par tap kar raha").
  async _acquireSolo(owner) {
    this._soloOwner = owner || 'solo';
    this._soloStartedAt = Date.now();
    while (this._soloBusy) {
      await new Promise((r) => setTimeout(r, 120));
    }
    this._soloBusy = true;
  }

  _releaseSolo() {
    this._soloBusy = false;
    this._soloOwner = '';
    const waiters = this._soloWaiters || [];
    this._soloWaiters = [];
    for (const fn of waiters) { try { fn(); } catch {} }
  }

  // Worker ke liye gate: solo hold ho to wait karo, phir bhi sirf tab chalo
  // jab tak wapas solo na ho jaye (ya release ho jaye).
  async _holdUnlessSolo(methodName = '') {
    if (!this._soloOwner) return;
    // NOTE: yahan `_soloBusy` check nahi karna. Harvest khud in methods ko
    // call hi nahi karta (wo readCurrentScreen / _safeClickButton / sendText
    // use karta hai) — agar yahan bypass rakha to worker harvest ke dauran
    // NEW NUMBER tap kar deta hai. Wahi production bug tha.
    // Worker call: harvest ke khatam hone tak intezaar, phir throw → worker
    // uska cycle abort karke aage badh jata hai.
    await new Promise((resolve) => {
      (this._soloWaiters = this._soloWaiters || []).push(resolve);
      const t = setInterval(() => {
        if (!this._soloOwner) { clearInterval(t); resolve(); }
      }, 400);
      if (typeof t.unref === 'function') t.unref();
      this._soloTimer = t;
    });
    const err = new Error(`slot solo-held tha, ${methodName} skip kiya`);
    err.code = 'SLOT_SOLO_HELD';
    throw err;
  }

  _withSlotLock(fn) {
    const prev = this._lock.catch(() => {});
    let release;
    const gate = new Promise((r) => { release = r; });
    this._lock = prev.then(() => gate);
    return prev.then(() => fn()).finally(() => release());
  }

  async _ensureConnectedUnlocked() {
    if (!this.apiId || !this.apiHash) {
      throw new Error('TELEGRAM_API_ID / TELEGRAM_API_HASH missing');
    }
    if (!this._session) {
      throw new Error('SESSION_INVALID: empty session');
    }

    if (this.client) {
      // If teleproto autoReconnect is mid-flight, wait briefly instead of tearing down!
      if (this.client._sender?.isReconnecting || this.client._sender?.isConnecting) {
        const waitEnd = Date.now() + 4_000;
        while (Date.now() < waitEnd) {
          if (this.client.connected && !this.client.disconnected) {
            this.connected = true;
            return this.client;
          }
          await sleep(150);
        }
      }

      if (this.connected && this.client.connected !== false && !this.client.disconnected) {
        return this.client;
      }

      // Reuse existing non-destroyed client via connect() before creating a brand-new instance
      if (!this.client._destroyed) {
        try {
          await Promise.race([
            this.client.connect(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT: MTProto reconnect timed out (15s)')), 15_000)),
          ]);
          if (this.client.connected && !this.client.disconnected) {
            this.connected = true;
            return this.client;
          }
        } catch {}
      }
    }

    await this._disconnectUnlocked();

    const { TelegramClient, StringSession, Logger, NewMessage, EditedMessage } = await loadTeleproto();
    const baseLogger = typeof Logger === 'function' ? new Logger('error') : undefined;
    const client = new TelegramClient(new StringSession(this._session), this.apiId, this.apiHash, {
      connectionRetries: 2,
      // requestRetries MUST be >= 2 so teleproto's floodWait & internal-error retry policies actually execute!
      requestRetries: 3,
      autoReconnect: true,
      reconnectRetries: 3,
      floodSleepThreshold: 10,
      // Push-driven bot updates (NewMessage + EditedMessage) cut messages.GetHistory RPCs by 95%+
      receiveUpdates: true,
      ...(baseLogger ? { baseLogger } : {}),
      deviceModel: `ToingWorker-${this.slotNo}`,
      systemVersion: process.version,
      appVersion: '2.0.0',
      langCode: 'en',
      systemLangCode: 'en',
    });

    // Silence per-client verbose logs if supported
    try { client.setLogLevel?.('error'); } catch {}

    await Promise.race([
      client.connect(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT: MTProto connect timed out (20s)')), 20_000)),
    ]);

    const authorized = await client.checkAuthorization().catch(() => false);
    if (!authorized) {
      try { await client.disconnect(); } catch {}
      throw new Error('AUTH_KEY_UNREGISTERED: Telegram session not authorized');
    }

    try {
      const me = await client.getMe();
      this.meLabel = accountMeLabel(me);
    } catch {}

    this.client = client;
    this.connected = true;
    this.entity = null;
    this.inputEntity = null;
    this.entityUsername = '';
    this._clearPushCache();
    this._attachPushHandlers(client, { NewMessage, EditedMessage });
    console.log(`[Slot #${this.slotNo}] 🔌 Connected (${this.meLabel || this.label}) | bot=@${this.profile.username}${this._pushActive ? ' | push=ON' : ''}`);
    return client;
  }

  async _ensureEntityUnlocked() {
    const client = await this._ensureConnectedUnlocked();
    if (this.entity && this.entityUsername === this.profile.username) {
      return this.entity;
    }
    this.entity = await client.getEntity(this.profile.username);
    this.entityUsername = this.profile.username;
    try {
      this.inputEntity = typeof client.getInputEntity === 'function'
        ? await client.getInputEntity(this.entity)
        : this.entity;
    } catch {
      this.inputEntity = this.entity;
    }
    return this.entity;
  }

  async _disconnectUnlocked() {
    const c = this.client;
    this.client = null;
    this.entity = null;
    this.inputEntity = null;
    this.entityUsername = '';
    this.connected = false;
    this._pushActive = false;
    this._clearPushCache();
    if (c) {
      try { await c.disconnect(); } catch {}
      try { await c.destroy?.(); } catch {}
    }
  }

  _invalidateIfConnectionError(err) {
    if (isConnectionError(err)) {
      this.connected = false;
      this.entity = null;
      this.inputEntity = null;
    }
  }

  async connect() {
    return this._withSlotLock(async () => {
      await this._ensureConnectedUnlocked();
      await this._ensureEntityUnlocked();
      return { ok: true, me: this.meLabel, botUsername: this.profile.username };
    });
  }

  async disconnect() {
    return this._withSlotLock(async () => {
      await this._disconnectUnlocked();
    });
  }

  async _fetchIncomingUnlocked(limit = 6) {
    try {
      const client = await this._ensureConnectedUnlocked();
      const entity = await this._ensureEntityUnlocked();
      const msgs = await client.getMessages(entity, { limit: Math.max(1, Number(limit) || 6) });
      const arr = (Array.isArray(msgs) ? msgs : [...(msgs || [])]).filter(isIncomingMessage);
      this._mergeMessagesIntoCache(arr, { notify: false });
      return arr;
    } catch (err) {
      this._invalidateIfConnectionError(err);
      throw err;
    }
  }

  async _getMessagesCachedOrFetchUnlocked({ limit = 6, forceFetch = false } = {}) {
    await this._ensureEntityUnlocked();
    if (!forceFetch && this._pushActive && this._pushedMessages.length > 0) {
      return this._pushedMessages.slice(0, Math.max(1, Number(limit) || 6));
    }
    return this._fetchIncomingUnlocked(limit);
  }

  _trackMessageId(id = 0) {
    const n = Number(id) || 0;
    if (!n) return;
    if (!this.trackedOtpMessageIds.includes(n)) {
      this.trackedOtpMessageIds.push(n);
      while (this.trackedOtpMessageIds.length > 6) this.trackedOtpMessageIds.shift();
    }
  }

  async _fetchTrackedUnlocked(knownMessages = []) {
    const known = new Set((knownMessages || []).map(messageId));
    const ids = [...new Set([...this.trackedOtpMessageIds, this.currentCardMessageId])]
      .map(Number)
      .filter((id) => id > 0 && !known.has(id))
      .slice(-6);
    if (!ids.length) return [];
    try {
      const client = await this._ensureConnectedUnlocked();
      const entity = await this._ensureEntityUnlocked();
      const extra = await client.getMessages(entity, { ids });
      const out = [];
      for (const m of (Array.isArray(extra) ? extra : [...(extra || [])])) {
        if (m && !known.has(messageId(m))) {
          out.push(m);
          known.add(messageId(m));
        }
      }
      this._mergeMessagesIntoCache(out, { notify: false });
      return out;
    } catch {
      return [];
    }
  }

  // Messages me se "screen" banao. IMPORTANT: pehla button-wala message return
  // karna galat tha — OTP bot ka purana WELCOME screen bhi buttons wala hota hai
  // (FIND NUMBER / ACTIVE NUMBERS / ...), isliye harvest "Active Numbers" na
  // milne par purane welcome screen par atak jata tha. Ab:
  //   1. `match` callback diya ho to pehle wohi screen dhoondho
  //   2. warna newest edited/bumped message jeetta hai (bot panel edit karta hai)
  async _screenFromMessages(messages = [], { match = null } = {}) {
    const scored = [];
    for (const message of messages) {
      const buttons = await getMessageButtons(message);
      const entries = buttons
        .map((button) => ({
          button,
          text: buttonText(button),
          role: otpBotButtonRole(buttonText(button), this.profile),
        }))
        .filter((e) => e.text);
      if (!entries.length) continue;
      const text = messageText(message);
      const screen = {
        message,
        text,
        entries,
        buttons: entries.map((e) => e.text),
        buttonRoles: entries.map((e) => e.role),
        card: parseTelegramNumberCard(text),
        freshness: Math.max(messageEditMs(message), messageDateMs(message)),
      };
      if (typeof match === 'function') {
        let ok = false;
        try { ok = Boolean(match(screen)); } catch { ok = false; }
        if (ok) return screen;
      }
      scored.push(screen);
    }
    if (!scored.length) return null;
    scored.sort((a, b) => (b.freshness || 0) - (a.freshness || 0));
    return scored[0];
  }

  // Public: current bot screen (text + buttons + parsed card) — harvest runner
  // aur UI dono isi se padhte hain, taaki parsing ek hi jagah rahe.
  async readCurrentScreen({ limit = 6, forceFetch = true, match = null } = {}) {
    return this._withSlotLock(async () => {
      const screen = await this._latestScreenUnlocked(limit, { forceFetch, match });
      if (!screen) return null;
      return {
        text: screen.text || '',
        buttons: screen.buttons || [],
        entries: screen.entries || [],
        card: screen.card || null,
        messageId: messageId(screen.message),
      };
    });
  }

  // Public: koi bhi plain text bhejo (search-number me phone type karne ke liye)
  async sendText(text) {
    const message = String(text || '').trim();
    if (!message) return { ok: false, error: 'empty text' };
    return this._withSlotLock(async () => {
      const client = await this._ensureConnectedUnlocked();
      const entity = await this._ensureEntityUnlocked();
      await client.sendMessage(entity, { message });
      return { ok: true };
    });
  }

  // Public: /start bhejo (harvest flow ka pehla step)
  async sendStart() {
    return this._withSlotLock(async () => {
      await this._sendStartUnlocked();
      return { ok: true };
    });
  }

  async _latestScreenUnlocked(limit = 6, { cachedMessages = null, forceFetch = false, match = null } = {}) {
    if (Array.isArray(cachedMessages) && cachedMessages.length > 0) {
      const cachedScreen = await this._screenFromMessages(cachedMessages, { match });
      if (cachedScreen) return cachedScreen;
    }
    const messages = await this._getMessagesCachedOrFetchUnlocked({ limit, forceFetch });
    const screen = await this._screenFromMessages(messages, { match });
    if (screen || forceFetch) return screen;
    // One fallback fetch if push cache had no interactive button screen
    const fresh = await this._fetchIncomingUnlocked(limit);
    return this._screenFromMessages(fresh, { match });
  }

  async _safeClickButton(entry, { timeoutMs = 4_500 } = {}) {
    const startedAt = Date.now();
    const clickTimeoutMs = Math.max(1_500, Number(timeoutMs) || 4_500);
    let timer = null;
    try {
      const clickPromise = Promise.resolve().then(() => entry.button.click({}));
      // Prevent unhandled rejection if soft timeout wins and Telegram rejects late
      clickPromise.catch(() => {});

      const raceResult = await Promise.race([
        clickPromise.then((answer) => ({ done: true, answer })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ done: false, softTimeout: true }), clickTimeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);

      if (!raceResult.done) {
        // Callback already sent to Telegram; don't freeze slot for 10s waiting on bot toast!
        this.botPacer?.noteBotSlow(this.profile.id);
        return { clicked: true, softTimeout: true, callbackMessage: 'click_soft_timeout' };
      }

      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > 2_800) {
        this.botPacer?.noteBotSlow(this.profile.id);
      } else if (elapsedMs < 2_000) {
        this.botPacer?.noteBotFast(this.profile.id);
      }
      return {
        clicked: true,
        callbackMessage: String(raceResult.answer?.message || '').trim().slice(0, 160),
      };
    } catch (err) {
      if (timer) clearTimeout(timer);
      const pool = `${err?.errorMessage || ''} ${err?.message || err || ''}`;
      if (/(BOT_RESPONSE_TIMEOUT|QUERY_ID_INVALID|MESSAGE_NOT_MODIFIED)/i.test(pool)) {
        // Callback reached Telegram; OTP bot simply took >5s to answer toast or card unchanged
        if (/BOT_RESPONSE_TIMEOUT/i.test(pool)) this.botPacer?.noteBotSlow(this.profile.id);
        return { clicked: true, softTimeout: true, callbackMessage: pool.trim().slice(0, 80) };
      }
      if (/(MESSAGE_ID_INVALID|BUTTON_INVALID|BUTTON_NOT_FOUND|DATA_INVALID)/i.test(pool)) {
        return { clicked: false, reason: pool.trim().slice(0, 80) };
      }
      this._invalidateIfConnectionError(err);
      throw err;
    }
  }

  async _clickLatestButtonUnlocked({ mode = 'claim', phone = '', cachedMessages = null } = {}) {
    const screen = await this._latestScreenUnlocked(6, { cachedMessages });
    if (!screen) return { ok: false, reason: 'no-latest-screen' };

    const action = selectOtpBotScreenAction([screen], {
      mode,
      phone,
      profileId: this.profile.id,
      cardPhoneOf: (t) => parseTelegramNumberCard(t)?.phone || '',
    });
    if (!action?.role || action.buttonIndex < 0) {
      return {
        ok: false,
        reason: action?.reason || 'no-matching-button',
        messageId: messageId(screen.message),
        cardPhone: screen.card?.phone || '',
      };
    }

    const entry = screen.entries[action.buttonIndex];
    const clickRes = await this._safeClickButton(entry);
    if (!clickRes.clicked) {
      return {
        ok: false,
        reason: clickRes.reason || 'button-click-invalid',
        messageId: messageId(screen.message),
        cardPhone: screen.card?.phone || '',
      };
    }
    return {
      ok: true,
      role: action.role,
      messageId: messageId(screen.message),
      screenSignature: messageSignature(screen.message),
      buttonText: entry.text,
      cardPhone: screen.card?.phone || '',
      callbackMessage: clickRes.callbackMessage || '',
      softTimeout: Boolean(clickRes.softTimeout),
    };
  }

  async _sendStartUnlocked() {
    const client = await this._ensureConnectedUnlocked();
    const entity = await this._ensureEntityUnlocked();
    await client.sendMessage(entity, { message: this.profile.startCommand || '/start' });
  }

  _parseBotCooldownToastMs(callbackMessage = '') {
    const raw = String(callbackMessage || '').trim();
    if (!raw) return 0;
    // Ignore transport soft-timeout / loading indicators — those mean the click IS processing!
    if (/^(click_soft_timeout|BOT_RESPONSE_TIMEOUT|QUERY_ID_INVALID|MESSAGE_NOT_MODIFIED)$/i.test(raw)) return 0;
    if (/(searching|finding|fetching|loading|getting|generating|please wait while)/i.test(raw)) return 0;
    if (!/(wait|slow|cooldown|too fast|try again|limit|seconds|\bsec\b|already)/i.test(raw)) return 0;
    const secMatch = raw.match(/\b(\d{1,2})\s*(?:s|sec|second|seconds)\b/i);
    if (secMatch) {
      return Math.min(10_000, Math.max(2_000, Number(secMatch[1]) * 1_000));
    }
    return 4_000;
  }

  // Claim ONE fresh phone number card from this slot's OTP bot.
  // STRICT SINGLE-CLICK RULE:
  //   1. Click NEW NUMBER AT MOST ONCE.
  //   2. NEVER click NEW NUMBER again while waiting for that click's new number to arrive
  //      (even across calls, up to pendingMaxWaitMs = 60s).
  //   3. The moment ANY new number card arrives (fresh OR already-seen/excluded), clear pending state
  //      and return IMMEDIATELY so SlotWorker takes the next decision — ZERO double-clicks!
  async claimFreshNumber({
    forceNew = false,
    excludePhones = new Set(),
    timeoutMs = 25_000,
    pendingMaxWaitMs = 60_000,
    shouldAbort = null,
  } = {}) {
    await this._holdUnlessSolo('claimFreshNumber');
    return this._withSlotLock(async () => {
      const budgetMs = Math.max(200, Number(timeoutMs) || 25_000);
      const maxPendingMs = Math.max(budgetMs, Number(pendingMaxWaitMs) || 60_000);
      const excludedPhonesSeen = [];

      // Single read (from push cache if warm -> 0 GetHistory RPCs; else 1 initial fetch)
      let latestMsgs = await this._getMessagesCachedOrFetchUnlocked({ limit: 6 });

      // Expire a genuinely dropped pending click only after maxPendingMs (default 60s of total silence)
      if (this._pendingClaim && (Date.now() - this._pendingClaim.clickedAt) >= maxPendingMs) {
        this._pendingClaim = null;
      }

      const evaluateArrival = (msgs, pending) => {
        const sel = selectLatestFreshNumberCard(msgs, {
          baselineSignatures: pending.baselineSignatures,
          excludePhones,
          ...pending.cursor,
        });
        if (sel.status === 'fresh') {
          this._pendingClaim = null;
          this.botPacer?.noteBotFast(this.profile.id);
          this.currentCardMessageId = messageId(sel.result.message);
          this.currentPhone = sel.result.card.phone;
          this._trackMessageId(this.currentCardMessageId);
          return {
            done: true,
            response: {
              ok: true,
              phone: sel.result.card.phone,
              card: sel.result.card,
              messageId: this.currentCardMessageId,
              reusedOnScreen: false,
              excludedPhonesSeen,
            },
          };
        }
        if (sel.status === 'excluded-latest' && sel.result?.card?.phone) {
          this._pendingClaim = null;
          this.botPacer?.noteBotFast(this.profile.id);
          const dupPhone = sel.result.card.phone;
          if (!excludedPhonesSeen.includes(dupPhone)) excludedPhonesSeen.push(dupPhone);
          // New number DID arrive (just already seen) -> return immediately so SlotWorker decides next step!
          return {
            done: true,
            response: {
              ok: false,
              reason: 'bot_returned_excluded',
              phone: dupPhone,
              arrivedNewCard: true,
              excludedPhonesSeen,
            },
          };
        }
        return { done: false, sel };
      };

      // 1. If a previous NEW NUMBER click is STILL pending, DO NOT click again — check & resume waiting!
      let lastEpoch = this._pushEpoch;
      if (this._pendingClaim) {
        const alreadyArrived = evaluateArrival(latestMsgs, this._pendingClaim);
        if (alreadyArrived.done) return alreadyArrived.response;
      } else {
        // 2. If forceNew=false, reuse an untouched fresh card ALREADY sitting on screen (0 clicks!)
        if (!forceNew) {
          const sel = selectLatestFreshNumberCard(latestMsgs, { excludePhones });
          if (sel.status === 'fresh') {
            this.currentCardMessageId = messageId(sel.result.message);
            this.currentPhone = sel.result.card.phone;
            this._trackMessageId(this.currentCardMessageId);
            return {
              ok: true,
              phone: sel.result.card.phone,
              card: sel.result.card,
              messageId: this.currentCardMessageId,
              reusedOnScreen: true,
              excludedPhonesSeen,
            };
          }
        }

        if (shouldAbort?.()) return { ok: false, aborted: true, excludedPhonesSeen };

        // 3. Yield politely to shared per-bot pacer so NEW NUMBER scans never starve active OTP REFRESH clicks
        if (this.botPacer) {
          const granted = await this.botPacer.acquire(this.profile.id, { priority: 'claim', shouldAbort });
          if (!granted) return { ok: false, aborted: true, excludedPhonesSeen };
        }

        // Capture push epoch + baseline BEFORE clicking so even a 30ms bot reply during click() is caught!
        lastEpoch = this._pushEpoch;
        let baselineSignatures = new Set(latestMsgs.map(messageSignature));
        let clicked = await this._clickLatestButtonUnlocked({ mode: 'claim', cachedMessages: latestMsgs });

        // If chat had no claim button yet (e.g. fresh chat before /start), send /start ONCE and click ONCE
        if (!clicked.ok) {
          const startEpoch = this._pushEpoch;
          await this._sendStartUnlocked();
          const gotStartPush = await this._waitForPush(Math.min(3_500, budgetMs), shouldAbort, startEpoch);
          if (shouldAbort?.()) return { ok: false, aborted: true, excludedPhonesSeen };
          latestMsgs = gotStartPush
            ? this._pushedMessages.slice(0, 6)
            : await this._fetchIncomingUnlocked(6);

          // Check if /start itself already showed an untouched fresh number card
          if (!forceNew) {
            const startSel = selectLatestFreshNumberCard(latestMsgs, { excludePhones });
            if (startSel.status === 'fresh') {
              this.currentCardMessageId = messageId(startSel.result.message);
              this.currentPhone = startSel.result.card.phone;
              this._trackMessageId(this.currentCardMessageId);
              return {
                ok: true,
                phone: startSel.result.card.phone,
                card: startSel.result.card,
                messageId: this.currentCardMessageId,
                reusedOnScreen: true,
                excludedPhonesSeen,
              };
            }
          }

          lastEpoch = this._pushEpoch;
          baselineSignatures = new Set(latestMsgs.map(messageSignature));
          clicked = await this._clickLatestButtonUnlocked({ mode: 'claim', cachedMessages: latestMsgs });
          if (!clicked.ok) {
            return { ok: false, reason: clicked.reason || 'no-claim-button', excludedPhonesSeen };
          }
        }

        // If the bot explicitly rejected our click with a cooldown toast ("Wait 5s"), respect it without hammering!
        const cooldownToastMs = this._parseBotCooldownToastMs(clicked.callbackMessage);
        if (cooldownToastMs > 0) {
          this.botPacer?.noteBotSlow(this.profile.id);
          await sleepInterruptibly(cooldownToastMs, shouldAbort);
          return {
            ok: false,
            aborted: Boolean(shouldAbort?.()),
            reason: 'bot_click_cooldown',
            pendingWait: true,
            waitedMs: cooldownToastMs,
            excludedPhonesSeen,
          };
        }

        // Click succeeded -> latch _pendingClaim so we NEVER click NEW NUMBER again until the new number arrives!
        this._pendingClaim = {
          clickedAt: Date.now(),
          baselineSignatures,
          cursor: {
            afterMessageId: clicked.messageId || 0,
            afterSignature: clicked.screenSignature || '',
            afterPhone: clicked.cardPhone || '',
          },
        };
      }

      // 4. STRICT SINGLE-WAIT LOOP: wait patiently until the new number card actually arrives (ZERO re-clicks!)
      const pending = this._pendingClaim;
      const waitEnd = Math.min(Date.now() + budgetMs, pending.clickedAt + maxPendingMs);
      const fallbackPollGapMs = this._pushActive ? 3_500 : 650;

      while (Date.now() < waitEnd) {
        if (shouldAbort?.()) return { ok: false, aborted: true, excludedPhonesSeen };

        const waitSlice = Math.min(fallbackPollGapMs, Math.max(0, waitEnd - Date.now()));
        const gotPush = this._pushActive
          ? await this._waitForPush(waitSlice, shouldAbort, lastEpoch)
          : false;

        if (shouldAbort?.()) return { ok: false, aborted: true, excludedPhonesSeen };

        let msgs;
        if (gotPush) {
          lastEpoch = this._pushEpoch;
          msgs = this._pushedMessages.slice(0, 8);
        } else {
          if (!this._pushActive && waitSlice > 0) {
            await sleepInterruptibly(waitSlice, shouldAbort);
            if (shouldAbort?.()) return { ok: false, aborted: true, excludedPhonesSeen };
          }
          msgs = await this._fetchIncomingUnlocked(5);
          lastEpoch = this._pushEpoch;
        }
        latestMsgs = msgs;

        const arrived = evaluateArrival(msgs, pending);
        if (arrived.done) return arrived.response;
      }

      // One final check right at waitEnd so a reply arriving at the final millisecond is never missed
      if (!shouldAbort?.()) {
        try {
          const finalMsgs = await this._fetchIncomingUnlocked(5);
          const arrived = evaluateArrival(finalMsgs, pending);
          if (arrived.done) return arrived.response;
        } catch {}
      }

      const waitedMs = Date.now() - pending.clickedAt;
      if (waitedMs < maxPendingMs) {
        // Still within pending window -> KEEP _pendingClaim alive so next call resumes waiting WITHOUT clicking again!
        return {
          ok: false,
          aborted: Boolean(shouldAbort?.()),
          reason: 'claim_waiting',
          pendingWait: true,
          waitedMs,
          excludedPhonesSeen,
        };
      }

      // Full maxPendingMs (60s) passed with total silence -> clear pending so a clean single retry is allowed
      this._pendingClaim = null;
      this.botPacer?.noteBotSlow(this.profile.id);
      return { ok: false, reason: 'claim_timeout', waitedMs, excludedPhonesSeen };
    });
  }

  // CRITICAL: Call BEFORE Toing send_otp so fast 1-2s OTPs are NEVER ignored!
  // Uses warm push cache when available (0 GetHistory RPCs!).
  async captureOtpWatermark(phone) {
    await this._holdUnlessSolo('captureOtpWatermark');
    return this._withSlotLock(async () => {
      const ts = Date.now();
      try {
        const recent = await this._getMessagesCachedOrFetchUnlocked({ limit: 8 });
        const tracked = this._pushActive ? [] : await this._fetchTrackedUnlocked(recent);
        const all = [...recent, ...tracked];
        const codes = new Set();
        const ids = new Set();
        let maxId = 0;
        for (const message of all) {
          const parsed = parseTelegramOtpMessage(message);
          ids.add(`tg:${messageId(message)}:${messageEditMs(message)}:${parsed?.signature || ''}`);
          if (parsed?.code) codes.add(parsed.code);
          maxId = Math.max(maxId, messageId(message));
        }
        return { codes: [...codes], ids: [...ids], ts, afterMs: ts, messageId: maxId };
      } catch (err) {
        return { codes: [], ids: [], ts, afterMs: ts, messageId: 0, error: String(err?.message || err).slice(0, 120) };
      }
    });
  }

  async _readOtpCandidatesUnlocked(phone, { forceFetch = false, provider = '' } = {}) {
    const cleanPhone = normalizePhone10(phone);
    const recent = await this._getMessagesCachedOrFetchUnlocked({ limit: 8, forceFetch });
    const tracked = forceFetch ? await this._fetchTrackedUnlocked(recent) : [];
    const messages = [...recent, ...tracked];

    const out = [];
    for (const message of messages) {
      const text = messageText(message);
      const digits = text.replace(/\D/g, '');
      if (/otp|sms|verif|passcode|\bcode\b/i.test(text) || (cleanPhone && digits.includes(cleanPhone))) {
        this._trackMessageId(messageId(message));
      }
      const parsed = parseTelegramOtpMessage(message);
      if (!parsed?.code) continue;
      if (parsed.phone && parsed.phone !== cleanPhone) continue;
      if (!parsed.phone && this.currentPhone && this.currentPhone !== cleanPhone) continue;
      // 🚫 Doosri service ka OTP card — is provider ke liye bilkul galat.
      // (Prod: Zepto ON tha par Blinkit ka `[CP-blnkit-S] OTP: 0412` chala gaya.)
      if (isForeignProviderSender(parsed.sender || '', provider)
        || isForeignProviderSender(text, provider)) continue;

      out.push({
        message,
        parsed,
        ts: Math.max(messageDateMs(message), messageEditMs(message)),
        messageId: messageId(message),
        phoneMatched: Boolean(parsed.phone && parsed.phone === cleanPhone),
        idKey: `tg:${messageId(message)}:${messageEditMs(message)}:${parsed.signature}`,
      });
    }
    out.sort((a, b) => Number(b.phoneMatched) - Number(a.phoneMatched));
    return out;
  }

  // Targeted refresh: prefers clicking REFRESH right on the cached active card (0 GetHistory RPCs!)
  async _refreshOtpChatUnlocked(phone, attempt = 1, shouldAbort = null) {
    const wanted = normalizePhone10(phone);
    const allowed = this.profile.refreshRoles || ['refresh'];

    // VIP fast-lane on shared per-bot pacer: REFRESH jumps ahead of all NEW NUMBER scans!
    if (this.botPacer) {
      const granted = await this.botPacer.acquire(this.profile.id, { priority: 'refresh', shouldAbort });
      if (!granted) return { ok: false, aborted: true };
    }

    const tryClickInMessages = async (messages) => {
      let fallbackEntry = null;
      for (const message of messages) {
        const buttons = await getMessageButtons(message);
        const entries = buttons
          .map((button) => ({
            button,
            text: buttonText(button),
            role: otpBotButtonRole(buttonText(button), this.profile),
          }))
          .filter((e) => e.text);
        if (!entries.length) continue;

        const cardPhone = parseTelegramNumberCard(messageText(message))?.phone || '';
        const matchEntry = entries.find((e) => allowed.includes(e.role));
        if (!matchEntry) continue;

        if (wanted && cardPhone && cardPhone !== wanted) {
          if (!fallbackEntry) fallbackEntry = matchEntry;
          continue;
        }
        const clickRes = await this._safeClickButton(matchEntry, { timeoutMs: 3_500 });
        if (clickRes.clicked) return { ok: true, via: 'click' };
      }
      if (fallbackEntry && attempt >= 2) {
        const clickRes = await this._safeClickButton(fallbackEntry, { timeoutMs: 3_500 });
        if (clickRes.clicked) return { ok: true, via: 'click-fallback' };
      }
      return null;
    };

    try {
      // 1. Try cached/pushed messages first -> ZERO messages.GetHistory RPCs!
      if (this._pushActive && this._pushedMessages.length > 0) {
        const cachedHit = await tryClickInMessages(this._pushedMessages.slice(0, 8));
        if (cachedHit) return cachedHit;
      }

      // 2. Only fetch history if push cache didn't contain a valid refresh button
      const recent = await this._fetchIncomingUnlocked(6);
      const tracked = await this._fetchTrackedUnlocked(recent);
      const fetchedHit = await tryClickInMessages([...tracked, ...recent]);
      if (fetchedHit) return fetchedHit;
    } catch (err) {
      this._invalidateIfConnectionError(err);
      throw err;
    }

    // Text fallback if button vanished
    const client = await this._ensureConnectedUnlocked();
    const entity = await this._ensureEntityUnlocked();
    await client.sendMessage(entity, { message: this.profile.refreshText || 'Refresh' });
    return { ok: true, via: 'text' };
  }

  async waitForOtp(phone, {
    baseline = null,
    timeoutMs = 30_000,
    refreshMs = 2_200,
    maxRefreshes = 5,
    acceptAnyAfterMs: acceptAnyOverrideMs = null,
    shouldAbort = null,
    // Active provider (toing / blinkit / zepto). Doosre brand ka OTP card
    // is flow me kabhi accept nahi hoga — ye prod bug tha.
    provider = '',
  } = {}) {
    await this._holdUnlessSolo('waitForOtp');
    return this._withSlotLock(async () => {
      this.botPacer?.markOtpWaitStart(this.profile.id);
      try {
        const cleanPhone = normalizePhone10(phone);
        const totalMs = Math.max(4_000, Number(timeoutMs) || 30_000);
        const baseRefreshMs = Math.max(900, Number(refreshMs) || 2_200);
        // Wait up to 18s (65% of budget) before falling back to untagged/non-Swiggy 6-digit SMS codes
        // so stray OTPs from other apps on shared SIMs don't cause false verify_failed drops.
        const acceptAnyAfterMs = Number.isFinite(Number(acceptAnyOverrideMs)) && Number(acceptAnyOverrideMs) >= 0
          ? Number(acceptAnyOverrideMs)
          : Math.min(18_000, Math.floor(totalMs * 0.65));
        const startedAt = Date.now();
        const deadline = startedAt + totalMs;

        const normBaseline = {
          ids: new Set(baseline?.ids || []),
          codes: new Set(baseline?.codes || []),
          rejectedCodes: new Set(baseline?.rejectedCodes || []),
          ts: Number(baseline?.ts) || startedAt,
          afterMs: Number(baseline?.afterMs || baseline?.ts) || startedAt,
          messageId: Number(baseline?.messageId) || 0,
        };

        let currentRefreshMs = baseRefreshMs;
        // Wait ~1.5s before first REFRESH so Swiggy SMS has a moment to arrive (push catches instant OTPs immediately!)
        let lastRefreshAt = startedAt - Math.floor(baseRefreshMs * 0.3);
        let lastFallbackFetchAt = startedAt;
        let lastEpoch = this._pushEpoch;
        let attempts = 0;
        let lastError = null;
        const fallbackFetchGapMs = this._pushActive ? 6_000 : 700;

        while (Date.now() < deadline) {
          if (shouldAbort?.()) return { ok: false, aborted: true, code: '' };
          const iterStart = Date.now();

          const needFallbackFetch = !this._pushActive || (iterStart - lastFallbackFetchAt >= fallbackFetchGapMs);
          if (needFallbackFetch) lastFallbackFetchAt = iterStart;

          try {
            const candidates = await this._readOtpCandidatesUnlocked(cleanPhone, { forceFetch: needFallbackFetch, provider });
            const fresh = candidates.filter((c) => candidateIsNew(c, normBaseline));
            // Brand match tolerant hai: `blnkit` (typo) aur `BLINKIT` dono
            // known sender hain. Pehle sirf swiggy|toing regex thi, isliye
            // Blinkit OTP prefer-list me kabhi nahi aata tha.
            const swiggy = fresh.find((c) =>
              isKnownOtpSender(c.parsed.sender || '') ||
              isKnownOtpSender(messageText(c.message) || '')
            );
            const chosen = swiggy || ((Date.now() - startedAt) >= acceptAnyAfterMs ? fresh[0] : null);
            if (chosen) {
              return {
                ok: true,
                code: chosen.parsed.code,
                sender: chosen.parsed.sender || '',
                elapsedMs: Date.now() - startedAt,
              };
            }
          } catch (err) {
            lastError = err;
            // Re-throw fatal / flood errors immediately so SlotWorker handles health properly
            if (/FLOOD_WAIT|PEER_FLOOD|AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED|CHAT_WRITE_FORBIDDEN/i.test(String(err?.message || err))) {
              throw err;
            }
          }

          if (shouldAbort?.() || Date.now() >= deadline) break;

          const now = Date.now();
          if (attempts < maxRefreshes && (now - lastRefreshAt >= currentRefreshMs)) {
            let refreshed = false;
            try {
              const res = await this._refreshOtpChatUnlocked(cleanPhone, attempts + 1, shouldAbort);
              refreshed = Boolean(res?.ok !== false);
            } catch (err) {
              lastError = err;
              if (/FLOOD_WAIT|PEER_FLOOD|AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED|CHAT_WRITE_FORBIDDEN/i.test(String(err?.message || err))) {
                throw err;
              }
            } finally {
              // Next refresh timer starts & count increments ONLY AFTER this refresh finishes
              lastRefreshAt = Date.now();
              if (refreshed) attempts += 1;
            }
          }

          const iterMs = Date.now() - iterStart;
          if (iterMs > 2_000) {
            // Cap refresh cadence at 3.0s so a 30s OTP wait ALWAYS fires 8-12 crisp refreshes (not 3!)
            currentRefreshMs = Math.min(3_000, Math.max(currentRefreshMs, Math.min(iterMs, 3_000)));
          } else if (iterMs < 800 && currentRefreshMs > baseRefreshMs) {
            currentRefreshMs = Math.max(baseRefreshMs, currentRefreshMs - 400);
          }

          // Sleep until either the next REFRESH tick OR an instant MTProto push (NewMessage / EditedMessage)!
          const untilRefresh = Math.max(150, (lastRefreshAt + currentRefreshMs) - Date.now());
          const untilFallback = Math.max(150, (lastFallbackFetchAt + fallbackFetchGapMs) - Date.now());
          const waitMs = Math.min(untilRefresh, untilFallback, Math.max(0, deadline - Date.now()));
          if (this._pushActive) {
            const gotPush = await this._waitForPush(waitMs, shouldAbort, lastEpoch);
            if (gotPush) {
              lastEpoch = this._pushEpoch;
              // Push arrived — postpone safety fallback fetch since push channel is actively delivering!
              lastFallbackFetchAt = Date.now();
            }
          } else {
            await sleepInterruptibly(Math.min(500, waitMs), shouldAbort);
          }
        }

        // One final forced read right at the deadline so an OTP that arrived at the last second isn't missed!
        if (!shouldAbort?.()) {
          try {
            const finalCandidates = await this._readOtpCandidatesUnlocked(cleanPhone, { forceFetch: true, provider });
            const fresh = finalCandidates.filter((c) => candidateIsNew(c, normBaseline));
            // Brand match tolerant hai: `blnkit` (typo) aur `BLINKIT` dono
            // known sender hain. Pehle sirf swiggy|toing regex thi, isliye
            // Blinkit OTP prefer-list me kabhi nahi aata tha.
            const swiggy = fresh.find((c) =>
              isKnownOtpSender(c.parsed.sender || '') ||
              isKnownOtpSender(messageText(c.message) || '')
            );
            const chosen = swiggy || fresh[0] || null;
            if (chosen) {
              return {
                ok: true,
                code: chosen.parsed.code,
                sender: chosen.parsed.sender || '',
                elapsedMs: Date.now() - startedAt,
              };
            }
            // Diagnostic: log why top recent message(s) were not accepted on timeout
            try {
              const rawMsgs = await this._getMessagesCachedOrFetchUnlocked({ limit: 3, forceFetch: false });
              const diag = rawMsgs.slice(0, 2).map((m) => {
                const txt = messageText(m);
                const p = parseTelegramOtpMessage(m);
                const ts = Math.max(messageDateMs(m), messageEditMs(m));
                const idKey = p?.code ? `tg:${messageId(m)}:${messageEditMs(m)}:${p.signature}` : '';
                const isNew = p?.code ? candidateIsNew({ message: m, parsed: p, ts, messageId: messageId(m), idKey }, normBaseline) : false;
                return {
                  id: messageId(m),
                  editMs: messageEditMs(m),
                  pPhone: p?.phone || '',
                  pSender: p?.sender || '',
                  pCode: p?.code || '',
                  via: p?.via || '',
                  foreign: p?.code ? (isForeignProviderSender(p.sender || '', provider) || isForeignProviderSender(txt, provider)) : false,
                  isNew,
                  snip: txt.replace(/\s+/g, ' ').slice(0, 140),
                };
              });
              console.warn(`[OTP_TIMEOUT_DIAG] phone=${cleanPhone} cur=${this.currentPhone} prov=${provider} afterMs=${normBaseline.afterMs} bCodes=${[...normBaseline.codes].join(',')} diag=${JSON.stringify(diag)}`);
            } catch {}
          } catch {}
        }

        return {
          ok: false,
          code: '',
          timeout: true,
          attempts,
          elapsedMs: Date.now() - startedAt,
          error: lastError ? String(lastError?.message || lastError).slice(0, 160) : `OTP timeout (${Math.round(totalMs / 1000)}s)`,
        };
      } finally {
        this.botPacer?.markOtpWaitEnd(this.profile.id);
      }
    });
  }
}

// ── Interactive Phone Login (for /addaccount inside Telegram bot) ───────────
// Completely independent temporary TelegramClient — NEVER pauses or blocks running slots!
export function normalizeTelegramLoginPhone(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const hadPlus = raw.startsWith('+');
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (hadPlus) return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : '';
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^0[6-9]\d{9}$/.test(digits)) return `+91${digits.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return '';
}

export function formatCodeDeliverySummary(info = {}) {
  const type = String(info?.type || 'unknown').toLowerCase();
  const nextType = String(info?.nextType || '').toLowerCase();
  const length = Number(info?.length) || 5;

  let channelLine = '';
  let tipLine = '';

  switch (type) {
    case 'app':
      channelLine = `📲 <b>Telegram App</b> me code bheja gaya hai (<code>${length}-digit</code> — spare account ke <b>"Telegram"</b> official chat me check karo, SMS me nahi!)`;
      tipLine = nextType
        ? `<i>App open nahi hai? Neeche <b>🔄 Resend (${nextType.toUpperCase()})</b> daba sakte ho — ya <b>/addqr</b> se 3 sec me QR scan kar lo.</i>`
        : `<i>Tip: Spare account kisi phone/desktop Telegram me login hona chahiye, ya <b>/addqr</b> use karo.</i>`;
      break;
    case 'sms':
      channelLine = `📩 <b>SMS</b> par code bheja gaya hai (<code>${length}-digit</code>).`;
      tipLine = `<i>⚠️ Agar 30s me SMS na aaye: Telegram custom API ID par aksar SMS block/delay karta hai. Is number ko pehle phone ke official Telegram app me login kar lo (phir code turant app me aayega), ya <b>/addqr</b> se QR scan karo!</i>`;
      break;
    case 'call':
    case 'flashcall':
    case 'missedcall':
      channelLine = `📞 <b>Phone Call</b> par code aa raha hai (<code>${type}</code>).`;
      tipLine = `<i>Call me bole gaye / last digits code ke roop me bhejo.</i>`;
      break;
    case 'fragment':
      channelLine = `💎 <b>Fragment</b> par code bheja gaya hai${info?.url ? ` (${info.url})` : ''}.`;
      tipLine = `<i>Fragment par aaya code paste karo.</i>`;
      break;
    default:
      channelLine = `📩 Code bheja gaya hai (channel: <code>${type}</code>).`;
      tipLine = `<i>Agar code na mile to /cancel karke <b>/addqr</b> try karo.</i>`;
  }

  return { type, nextType, channelLine, tipLine };
}

export function qrLoginUrlFromToken(token) {
  const buf = Buffer.isBuffer(token) ? token : Buffer.from(token || '');
  return `tg://login?token=${buf.toString('base64url')}`;
}

export async function loginInteractiveSession({
  apiId,
  apiHash,
  forceSMS = false,
  callbacks,
  shouldAbort = null,
} = {}) {
  if (!apiId || !apiHash) {
    throw new Error('TELEGRAM_API_ID / TELEGRAM_API_HASH env me set karo (my.telegram.org).');
  }
  const { TelegramClient, StringSession, Logger } = await loadTeleproto();
  const baseLogger = typeof Logger === 'function' ? new Logger('error') : undefined;
  const client = new TelegramClient(new StringSession(''), Number(apiId), String(apiHash), {
    connectionRetries: 3,
    requestRetries: 2,
    autoReconnect: true,
    receiveUpdates: false,
    ...(baseLogger ? { baseLogger } : {}),
    deviceModel: 'Desktop',
    systemVersion: 'Linux',
    appVersion: '5.10.0',
    langCode: 'en',
    systemLangCode: 'en',
  });
  try { client.setLogLevel?.('error'); } catch {}

  const checkAbort = () => {
    if (shouldAbort?.()) throw new Error('Login cancelled');
  };

  try {
    let phoneUsed = '';
    await client.start({
      // CRITICAL: Default forceSMS=false! Telegram sends instant in-app code
      // (SentCodeTypeApp) when logged into any Telegram app. Previously forceSMS=true
      // called auth.ResendCode immediately, cancelling the App code and requesting
      // SMS which Telegram drops on third-party my.telegram.org API IDs.
      forceSMS: Boolean(forceSMS),
      phoneNumber: async () => {
        checkAbort();
        const raw = await callbacks.phoneNumber();
        checkAbort();
        phoneUsed = normalizeTelegramLoginPhone(raw);
        if (!phoneUsed) throw new Error('Valid phone number daalo (e.g. +919876543210)');
        return phoneUsed;
      },
      phoneCode: async (isCodeViaApp, info) => {
        checkAbort();
        console.log(
          `[TelegramLogin] Code sent for ${phoneUsed}: type=${info?.type || (isCodeViaApp ? 'app' : 'unknown')}`
          + ` nextType=${info?.nextType || 'none'} timeout=${info?.timeout || 0}s`
        );
        const raw = await callbacks.phoneCode(isCodeViaApp, info);
        checkAbort();
        const code = String(raw || '').replace(/[\s-]+/g, '').trim();
        if (!code) throw new Error('OTP code khali hai');
        return code;
      },
      emailVerification: typeof callbacks?.emailVerification === 'function'
        ? async (emailInfo) => {
          checkAbort();
          const raw = await callbacks.emailVerification(emailInfo);
          checkAbort();
          return String(raw || '').trim();
        }
        : undefined,
      password: async (hint) => {
        checkAbort();
        const raw = await callbacks.password(hint);
        checkAbort();
        return String(raw || '');
      },
      onError: async (err) => {
        console.warn('[TelegramLogin] Step error:', String(err?.message || err).slice(0, 180));
        if (shouldAbort?.()) return true;
        if (typeof callbacks.onError === 'function') return Boolean(await callbacks.onError(err));
        return false;
      },
    });

    checkAbort();
    const session = String(client.session?.save?.() || '').trim();
    if (!session) throw new Error('Session string khali mili');
    let me = '';
    try { me = accountMeLabel(await client.getMe()); } catch {}
    return { ok: true, session, me, phone: phoneUsed };
  } finally {
    try { await client.disconnect(); } catch {}
    try { await client.destroy?.(); } catch {}
  }
}

// ── QR Code Login (for /addqr — ZERO SMS / OTP headaches!) ──────────────────
export async function loginQrSession({ apiId, apiHash, callbacks, abortSignal = null } = {}) {
  if (!apiId || !apiHash) {
    throw new Error('TELEGRAM_API_ID / TELEGRAM_API_HASH env me set karo (my.telegram.org).');
  }
  const { TelegramClient, StringSession, Logger } = await loadTeleproto();
  const baseLogger = typeof Logger === 'function' ? new Logger('error') : undefined;
  // receiveUpdates MUST be true for QR login so UpdateLoginToken arrives immediately on scan!
  const client = new TelegramClient(new StringSession(''), Number(apiId), String(apiHash), {
    connectionRetries: 3,
    requestRetries: 2,
    autoReconnect: true,
    receiveUpdates: true,
    ...(baseLogger ? { baseLogger } : {}),
    deviceModel: 'Desktop',
    systemVersion: 'Linux',
    appVersion: '5.10.0',
    langCode: 'en',
    systemLangCode: 'en',
  });
  try { client.setLogLevel?.('error'); } catch {}

  try {
    await client.connect();
    await client.signInUserWithQrCode(
      { apiId: Number(apiId), apiHash: String(apiHash) },
      {
        abortSignal: abortSignal || undefined,
        qrCode: async ({ token, expires }) => {
          const url = qrLoginUrlFromToken(token);
          await callbacks.qrCode({ url, token, expires });
        },
        password: async (hint) => {
          const raw = await callbacks.password(hint);
          return String(raw || '');
        },
        onError: async (err) => {
          console.warn('[TelegramQrLogin] Error:', String(err?.message || err).slice(0, 180));
          if (abortSignal?.aborted) return true;
          if (typeof callbacks.onError === 'function') return Boolean(await callbacks.onError(err));
          return false;
        },
      }
    );

    const session = String(client.session?.save?.() || '').trim();
    if (!session) throw new Error('QR login ke baad session khali mili');
    let me = '';
    let phone = '';
    try {
      const user = await client.getMe();
      me = accountMeLabel(user);
      if (user?.phone) phone = `+${String(user.phone).replace(/^\+/, '')}`;
    } catch {}
    return { ok: true, session, me, phone };
  } finally {
    try { await client.disconnect(); } catch {}
    try { await client.destroy?.(); } catch {}
  }
}
