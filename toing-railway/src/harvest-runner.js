// ===== Active-Numbers Harvest Runner =====
//
// Owner ka manual flow automate karta hai:
//   /start  ->  "Active Numbers" button  ->  10 numbers ka page
//   ->  arrow (➡️) se next page  ->  ...  ->  poori list khatam
//   ->  cooldown waale numbers filter  ->  DB me save
//
// Ye module sirf flow control karta hai; Telegram I/O `slotClient` se aata hai
// (uske paas already entity connect, button click aur push-cache hai). Isliye
// ise turant test kiya ja sakta hai — ek fake slotClient pass karke.

import {
  extractNumbersFromText,
  findNextPageButtonIndex,
  isNextPageButton,
  isBackButton,
  findBackButtonIndex,
  parseHarvestPage,
  plainButtonText,
} from './number-harvest.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

// Panel me "Active Numbers" / "Live Numbers" jaisa button dhoondho.
const ACTIVE_PATTERNS = [
  /\bactive\s*numbers?\b/,
  /\blive\s*(?:indian\s*)?numbers?\b/,
  /\bnumbers?\s*list\b/,
  /\ball\s*numbers?\b/,
];

export function isActiveNumbersButton(text = '') {
  // Buttons small-caps Unicode me bhi aate hain ("ᴀᴄᴛɪᴠᴇ ɴᴜᴍʙᴇʀs") — plainButtonText
  // usse ASCII bana deta hai, isliye regex ASCII par hi kaam karte hain.
  const plain = plainButtonText(text);
  if (!plain) return false;
  if (/\b(new|change|another)\s+number\b/.test(plain)) return false;
  if (/\b(find|search|get|show)\s+number\b/.test(plain)) return false;
  // "WATCH SMS LIVE" me "live" hai — numbers ka button nahi hai.
  if (/\b(sms|otp|history|watch)\b/.test(plain)) return false;
  return ACTIVE_PATTERNS.some((re) => re.test(plain));
}

export function findActiveNumbersButtonIndex(buttons = []) {
  const list = Array.isArray(buttons) ? buttons : [];
  for (let i = 0; i < list.length; i++) {
    if (isActiveNumbersButton(list[i])) return i;
  }
  return -1;
}

// Screenshot-verified: panel me "TOTAL: 30148 · HOT: 1262 · PAGE 1/3015" aur
// numbered list "+91 72758 01064" hoti hai. Ye signature screen ko pehchanne
// ke liye use karte hain taaki purana WELCOME screen galti se na pakda jaye.
export function looksLikeNumbersPage(text = '') {
  const t = String(text || '');
  if (!t) return false;
  const hasPager = /\bPAGE\s*\d+\s*\/\s*\d+/i.test(t) || /\bTOTAL[:\s]/i.test(t);
  const hasList = /\d+\s*\.\s*\+?91[\s-]*\d{4,5}/.test(t)
    || (t.match(/\+?91[\s-]*[6-9]\d{4}[\s-]?\d{5}/g) || []).length >= 3;
  return hasPager || hasList;
}

// Page indicator "1/3015" — progress aur last-page detection ke liye.
export function parsePageIndicator(text = '') {
  const m = String(text || '').match(/\b(?:PAGE\s*)?(\d{1,4})\s*\/\s*(\d{1,4})\b/i);
  if (!m) return null;
  const page = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(page) || !Number.isFinite(total) || total < 1) return null;
  return { page, total, isLast: page >= total };
}

export class ActiveNumbersHarvester {
  constructor({
    db,
    slotClient,
    logger = console,
    pageWaitMs = 2_500,
    maxPages = 5000,
    settleMs = 1_200,
    shouldAbort = null,
    service = 'toing',
  } = {}) {
    this.db = db;
    this.slotClient = slotClient;
    this.logger = logger;
    this.pageWaitMs = Math.max(500, Number(pageWaitMs) || 2_500);
    this.maxPages = Math.max(1, Number(maxPages) || 5000);
    this.settleMs = Math.max(200, Number(settleMs) || 1_200);
    this._shouldAbort = shouldAbort;
    const svc = String(service || 'toing').toLowerCase();
    this.service = (svc === 'blinkit' || svc === 'blinkit_plus' || svc === 'flipkart' || svc === 'swiggy' || svc === 'zepto')
      ? svc : 'toing';
    this.abortRequested = false;
    this.lastSeenButtons = [];
    this.progress = { running: false, page: 0, totalPages: 0, fetched: 0, kept: 0, filtered: 0, done: false, error: '' };
  }

  _aborted() {
    if (this.abortRequested) return true;
    try { return Boolean(this._shouldAbort && this._shouldAbort()); } catch { return false; }
  }

  stop() {
    this.abortRequested = true;
  }

  async _currentScreen({ match = null } = {}) {
    // slotClient ke paas already screen reader hai (buttons + text + card).
    const client = this.slotClient;
    if (typeof client.readCurrentScreen === 'function') {
      return client.readCurrentScreen({ forceFetch: true, match });
    }
    // Fallback for older clients: use the internal helpers it exposes.
    if (typeof client._latestScreenUnlocked === 'function') {
      return client._latestScreenUnlocked(6, { forceFetch: true, match });
    }
    throw new Error('slotClient me screen reader nahi mila');
  }

  // Bot ko reply karne ka waqt do. Fixed sleep kaafi nahi tha — OTP bot 1-4s
  // le leta hai, aur jaldi padhne par purana screen mil jata hai.
  async _waitForScreen({ match = null, timeoutMs = null } = {}) {
    const budget = Math.max(this.pageWaitMs, Number(timeoutMs) || this.pageWaitMs);
    const deadline = Date.now() + budget;
    let last = null;
    for (;;) {
      if (this._aborted()) return last;
      last = await this._currentScreen({ match }).catch(() => null);
      if (last && (!match || (() => { try { return Boolean(match(last)); } catch { return false; } })())) {
        return last;
      }
      if (Date.now() >= deadline) return last;
      await sleep(400);
    }
  }

  // Cross-check: jo index humne compute kiya wo usi screen ke buttons ka hona
  // chahiye. Purane welcome screen ke buttons par click karna hi wo bug tha.
  async _clickIndex(index, { screen = null, expect = null, match = null } = {}) {
    let sc = screen;
    if (!sc) sc = match ? await this._waitForScreen({ match }) : await this._currentScreen();
    const entry = sc?.entries?.[index];
    if (!entry) return { ok: false, reason: 'button-not-found' };
    if (expect) {
      const label = String(entry.text || '');
      let ok = false;
      try { ok = Boolean(expect(label)); } catch { ok = false; }
      if (!ok) return { ok: false, reason: `label-mismatch:${label.slice(0, 40)}` };
    }
    const res = await this.slotClient._safeClickButton(entry);
    return { ok: Boolean(res?.clicked), reason: res?.reason || '' };
  }

  // Telegram flood-wait / network blip par ek click fail hone se poora 2-ghante
  // ka harvest nahi rukna chahiye — retry with backoff.
  async _clickWithRetry(index, opts = {}, { attempts = 3 } = {}) {
    let last = { ok: false, reason: 'no-attempt' };
    for (let i = 1; i <= attempts; i++) {
      if (this._aborted()) return { ok: false, reason: 'aborted' };
      last = await this._clickIndex(index, opts).catch((err) => ({ ok: false, reason: String(err?.message || err) }));
      if (last.ok) return last;
      if (i < attempts) await sleep(1_200 * i);
    }
    return last;
  }

  // Harvest beech me toota (session drop / panel badal gaya) to numbers page
  // dobara kholo aur `targetPage` tak arrow se fast-forward karo — taaki poora
  // list phir se shuru na karna pade.
  async _resumeTo(targetPage, hasActiveBtn, isNumbers) {
    if (this._aborted()) return null;
    this.logger?.info?.(`[Harvest] resume try — page ${targetPage} tak fast-forward`);
    let screen = await this._waitForScreen({ match: hasActiveBtn, timeoutMs: this.pageWaitMs });
    if (!screen) screen = await this._recoverToWelcome(hasActiveBtn);
    const idx = findActiveNumbersButtonIndex(screen?.buttons || []);
    if (idx < 0) return null;
    await this._clickWithRetry(idx, { screen, expect: isActiveNumbersButton });
    let current = await this._waitForScreen({ match: isNumbers, timeoutMs: this.pageWaitMs * 2 });
    if (!isNumbers(current)) return null;

    let hops = 0;
    const hopLimit = this.maxPages + 50;
    for (;;) {
      if (this._aborted()) return null;
      const ind = parsePageIndicator(current?.text || '');
      if (!ind || ind.page >= targetPage) return current;
      const nextIdx = findNextPageButtonIndex(current.buttons || []);
      if (nextIdx < 0) return current;
      if (++hops > hopLimit) return null;
      const clicked = await this._clickWithRetry(nextIdx, { screen: current, expect: (l) => isNextPageButton(l) });
      if (!clicked.ok) return null;
      const advanced = await this._waitForPageAdvance(ind.page, this.pageWaitMs * 2,
        parseHarvestPage(current.text || '', current.buttons || []).signature);
      if (!advanced) return null; // arrow dead — caller break kar dega
      current = advanced;
      if (hops % 50 === 0) {
        this.progress.page = parsePageIndicator(current.text || '')?.page || this.progress.page;
        this.logger?.info?.(`[Harvest] fast-forward: page ${this.progress.page}`);
      }
    }
  }

  async _sendStart() {
    if (typeof this.slotClient._sendStartUnlocked === 'function') {
      await this.slotClient._sendStartUnlocked();
      return true;
    }
    if (typeof this.slotClient.sendStart === 'function') {
      await this.slotClient.sendStart();
      return true;
    }
    return false;
  }

  // Bot kabhi welcome par nahi hota — kisi purane panel me atka rehta hai
  // (production me: "ɴᴇᴡ ɴᴜᴍʙᴇʀ | ʀᴇꜰʀᴇsʜ | sᴍs ʜɪsᴛᴏʀʏ | ᴡᴀᴛᴄʜ sᴍs ʟɪᴠᴇ | ʙᴀᴄᴋ").
  // Us panel me BACK dabao, aur '/start' bhi bhejo — jab tak ACTIVE NUMBERS na mile.
  async _recoverToWelcome(hasActiveBtn, { rounds = 4 } = {}) {
    for (let i = 1; i <= rounds; i++) {
      if (this._aborted()) return null;
      const screen = await this._currentScreen().catch(() => null);
      const buttons = screen?.buttons || [];
      if (buttons.length) this.lastSeenButtons = buttons;
      const backIdx = findBackButtonIndex(buttons);
      if (backIdx >= 0) {
        this.logger?.info?.(`[Harvest] galat panel — BACK dabaya (${buttons.join(' | ').slice(0, 90)})`);
        await this._clickIndex(backIdx, { screen, expect: isBackButton });
      } else {
        this.logger?.info?.(`[Harvest] galat panel — /start dobara (${buttons.join(' | ').slice(0, 90)})`);
        await this._sendStart();
      }
      await sleep(this.settleMs);
      const found = await this._waitForScreen({ match: hasActiveBtn, timeoutMs: this.pageWaitMs });
      if (found?.buttons?.length) this.lastSeenButtons = found.buttons;
      if (found && findActiveNumbersButtonIndex(found.buttons || []) >= 0) return found;
    }
    return null;
  }

  // Poora harvest: /start -> Active Numbers -> arrow ... -> save
  //
  // Screenshot-verified flow:
  //   WELCOME screen: [FIND NUMBER] [SEARCH NUMBER] [ACTIVE NUMBERS] ...
  //   numbers page : "TOTAL: 30148 · HOT: 1262 · PAGE 1/3015" + numbered list
  //                  + [◀] [1/3015] [▶️] + [REFRESH] [BACK]
  async run({ sourceLabel = '' } = {}) {
    this.progress = { running: true, page: 0, totalPages: 0, fetched: 0, kept: 0, filtered: 0, done: false, error: '' };
    const pages = [];
    const seenNumbers = new Set();
    const seenSignatures = new Set();
    let pageNo = 0;

    try {
      const started = await this._sendStart();
      if (!started) throw new Error('/start nahi bhej paya');
      await sleep(this.settleMs);
      if (this._aborted()) return this._finish(pages, sourceLabel, 'aborted');

      // Step 1: WELCOME screen par "ACTIVE NUMBERS" button dhoondho.
      // Yahan `match` zaroori hai: welcome screen bhi buttons wala hai, isliye
      // "jis screen par ACTIVE NUMBERS button hai" wahi chahiye.
      const hasActiveBtn = (sc) => findActiveNumbersButtonIndex(sc?.buttons || []) >= 0;
      let screen = await this._waitForScreen({ match: hasActiveBtn });
      if (!screen || findActiveNumbersButtonIndex(screen.buttons || []) < 0) {
        // Bot kisi purane panel me atka ho sakta hai — BACK + /start se
        // welcome par wapas lao, phir button dhoondho.
        screen = await this._recoverToWelcome(hasActiveBtn);
      }
      const activeIdx = findActiveNumbersButtonIndex(screen?.buttons || []);
      if (activeIdx < 0) {
        const seen = (screen?.buttons || this.lastSeenButtons || []).join(' | ') || '(koi button nahi)';
        throw new Error(
          'Active Numbers button nahi mila (BACK + /start ke baad bhi). '
          + `Screen par ye buttons the: ${seen}`,
        );
      }

      const isNumbers = (sc) => Boolean(sc) && (
        looksLikeNumbersPage(sc.text) || findNextPageButtonIndex(sc.buttons || []) >= 0
      );

      // Step 2: ACTIVE NUMBERS click — agar numbers page na khule to dobara
      // click karo (production me yahi fail hua tha: click hua par read me
      // purana welcome screen aa gaya).
      let current = null;
      for (let attempt = 1; attempt <= 3 && !current; attempt++) {
        await this._clickIndex(activeIdx, {
          screen: attempt === 1 ? screen : null,
          expect: isActiveNumbersButton,
          match: attempt === 1 ? null : hasActiveBtn,
        });
        const got = await this._waitForScreen({ match: isNumbers });
        if (isNumbers(got) && looksLikeNumbersPage(got.text)) { current = got; break; }
        this.logger?.info?.(`[Harvest] ACTIVE NUMBERS click ke baad numbers page nahi mila (try ${attempt}/3)`);
        await this._sendStart();
        const again = await this._waitForScreen({ match: hasActiveBtn });
        if (again) {
          const idx = findActiveNumbersButtonIndex(again.buttons || []);
          if (idx >= 0) {
            await this._clickIndex(idx, { screen: again, expect: isActiveNumbersButton });
          }
        }
        current = null;
      }
      if (!current) {
        const seen = (await this._currentScreen().catch(() => null))?.buttons?.join(' | ') || '(koi button nahi)';
        throw new Error(`numbers page khula hi nahi. Screen par ye buttons the: ${seen}`);
      }

      // Step 3: page-by-page padho, ▶️ se aage badho.
      let stallStreak = 0;
      let lastIndicator = null;
      for (pageNo = 1; pageNo <= this.maxPages; pageNo++) {
        if (this._aborted()) break;

        // Stale screen (purana welcome) aa gaya to page parse karne se pehle
        // dobara wait karo — warna 0 numbers wala page save ho jata hai.
        if (!looksLikeNumbersPage(current.text || '') && findNextPageButtonIndex(current.buttons || []) < 0) {
          const again = await this._waitForScreen({ match: isNumbers, timeoutMs: this.pageWaitMs * 2 });
          if (isNumbers(again)) current = again;
          else break;
        }

        const parsed = parseHarvestPage(current.text || '', current.buttons || []);
        const indicator = parsePageIndicator(current.text || '');

        // Wahi page dobara = arrow aage nahi badha (bot slow / click miss).
        // Page signature (numbers + buttons) compare karte hain: agar poora page
        // identical hai to click kaam nahi kar raha — turant ruk jao, warna
        // 3015 baar ek hi page save ho jayega.
        const samePage = seenSignatures.has(parsed.signature) && parsed.numbers.length > 0;
        const sameIndicator = lastIndicator && indicator && indicator.page === lastIndicator.page;
        if (samePage || sameIndicator) stallStreak += 1;
        else if (parsed.numbers.length === 0 && !indicator) stallStreak += 1;
        else stallStreak = 0;

        if (stallStreak >= 2) {
          this.logger?.info?.(`[Harvest] page ${indicator?.page ?? pageNo} dobara aaya — arrow kaam nahi kar raha, ruk raha hoon`);
          break;
        }
        lastIndicator = indicator || lastIndicator;
        if (parsed.signature) seenSignatures.add(parsed.signature);

        const effectivePage = indicator ? indicator.page : pageNo;
        const freshPhones = parsed.numbers.filter((phone) => !seenNumbers.has(phone));
        for (const phone of freshPhones) seenNumbers.add(phone);
        pages.push({ pageNo: effectivePage, numbers: parsed.numbers });

        // INCREMENTAL SAVE: 3015 pages ~1-2 ghante lete hain. Agar beech me
        // network/session toota, to jo pages padh liye wo DB me already honge.
        // Har page turant save karte hain (dupes SQL upsert se handle hote hain).
        if (freshPhones.length) {
          const partial = this.db.saveHarvestedNumbers(freshPhones, { sourceLabel, service: this.service });
          this.progress.kept = (this.progress.kept || 0) + (partial.kept || 0);
          this.progress.filtered = (this.progress.filtered || 0) + (partial.filtered || 0);
        }

        this.progress.page = effectivePage;
        this.progress.totalPages = indicator?.total || 0;
        this.progress.fetched = seenNumbers.size;
        this.logger?.info?.(
          `[Harvest] page ${effectivePage}${indicator ? `/${indicator.total}` : ''}: `
          + `${parsed.numbers.length} numbers (unique ${seenNumbers.size})`
        );

        // List khatam: page indicator last page par + koi next button nahi.
        if (indicator?.isLast) break;
        if (!parsed.numbers.length && !parsed.hasNext) break;
        if (!parsed.hasNext) break;

        // Reset stall counter se pehle click karo.
        const clicked = await this._clickWithRetry(parsed.nextIndex, {
          screen: current, expect: (label) => isNextPageButton(label),
        });
        if (!clicked.ok) {
          this.logger?.info?.(`[Harvest] arrow click fail (${clicked.reason})`);
          // Ek resume try — session blip ho sakta hai.
          const resumed = await this._resumeTo(effectivePage + 1, hasActiveBtn, isNumbers);
          if (!resumed) break;
          current = resumed;
          continue;
        }
        // Agla page aane ka intezaar — page number badalne par hi aage badho.
        const prevPage = indicator?.page ?? null;
        const advanced = await this._waitForPageAdvance(prevPage, this.pageWaitMs * 2, parsed.signature);
        if (!advanced) {
          stallStreak += 1;
          if (stallStreak >= 2) {
            this.logger?.info?.('[Harvest] arrow ne page aage nahi badhaya — resume try');
            // Aakhri koshish: numbers page dobara kholo aur aage fast-forward.
            const resumed = await this._resumeTo(effectivePage + 1, hasActiveBtn, isNumbers);
            if (!resumed) {
              this.logger?.info?.('[Harvest] resume bhi fail — jitne pages mile wo save hain, ruk raha hoon');
              break;
            }
            stallStreak = 0;
            current = resumed;
            continue;
          }
          await sleep(this.pageWaitMs);
          current = await this._currentScreen();
          if (!current) break;
          continue;
        }
        stallStreak = 0;
        current = advanced;
      }

      return this._finish(pages, sourceLabel, '');
    } catch (err) {
      const msg = String(err?.message || err || 'harvest failed').slice(0, 220);
      this.progress.done = true;
      this.progress.running = false;
      this.progress.error = msg;
      this.logger?.warn?.(`[Harvest] ❌ ${msg}`);
      return { ok: false, error: msg, ...this.progress, pages: pages.length };
    }
  }

  // Arrow click ke baad naya page aaya ya nahi — page indicator/text badalne par.
  // Agla page aaya ya nahi — signature badalne par bhi aage badh jate hain
  // (kuch bots page number text nahi badalte, sirf list badalte hain).
  async _waitForPageAdvance(prevPage, timeoutMs, prevSignature = '') {
    const deadline = Date.now() + Math.max(1_000, Number(timeoutMs) || 5_000);
    for (;;) {
      if (this._aborted()) return null;
      const screen = await this._currentScreen().catch(() => null);
      if (screen) {
        const ind = parsePageIndicator(screen.text || '');
        const sig = parseHarvestPage(screen.text || '', screen.buttons || []).signature;
        if (!ind && !looksLikeNumbersPage(screen.text)) {
          // purani (welcome) screen abhi bhi dikh rahi hai — wait karo
        } else if (ind && prevPage != null && ind.page > prevPage) {
          return screen;
        } else if (!ind && looksLikeNumbersPage(screen.text) && sig && sig !== prevSignature) {
          return screen;
        } else if (ind && prevPage == null) {
          return screen;
        }
      }
      if (Date.now() >= deadline) return null;
      await sleep(350);
    }
  }

  _finish(pages, sourceLabel, error) {
    const all = [];
    const seen = new Set();
    for (const page of pages) {
      for (const phone of page.numbers) {
        if (seen.has(phone)) continue;
        seen.add(phone);
        all.push(phone);
      }
    }

    // Pages already incrementally save ho chuke hain (loop ke andar). Yahan
    // sirf totals recompute karte hain — dobara save karne se `harvested_at`
    // reset ho jata aur kept/filtered double count hote.
    let saved = { saved: 0, kept: this.progress.kept || 0, filtered: this.progress.filtered || 0, total: 0 };
    try {
      const summary = typeof this.db.getHarvestSummary === 'function' ? this.db.getHarvestSummary() : null;
      if (summary) saved = { ...saved, total: Number(summary.total || 0) };
    } catch { /* totals best-effort */ }

    this.progress.done = true;
    this.progress.running = false;
    this.progress.fetched = all.length;
    this.progress.kept = saved.kept;
    this.progress.filtered = saved.filtered;
    this.progress.saved = saved.saved;
    this.progress.totalInDb = saved.total;
    if (error === 'aborted') this.progress.error = 'owner ne stop kiya';
    return {
      ok: !this.progress.error,
      pages: pages.length,
      fetched: all.length,
      kept: saved.kept,
      filtered: saved.filtered,
      totalInDb: saved.total,
      numbers: all,
      error: this.progress.error,
    };
  }
}

// Utility: harvested pool se ek number "try" karne layak hai ya nahi.
export function pickNextHarvested(db, { limit = 1, now = Date.now() } = {}) {
  const rows = db.listHarvestedPool({ limit, now });
  return rows[0]?.phone || '';
}

export { extractNumbersFromText };
