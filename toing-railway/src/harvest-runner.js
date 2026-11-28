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
  parseHarvestPage,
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
  const plain = String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!plain) return false;
  if (/\b(new|change|another)\s+number\b/.test(plain)) return false;
  if (/\b(find|search|get|show)\s+number\b/.test(plain)) return false;
  return ACTIVE_PATTERNS.some((re) => re.test(plain));
}

export function findActiveNumbersButtonIndex(buttons = []) {
  const list = Array.isArray(buttons) ? buttons : [];
  for (let i = 0; i < list.length; i++) {
    if (isActiveNumbersButton(list[i])) return i;
  }
  return -1;
}

export class ActiveNumbersHarvester {
  constructor({
    db,
    slotClient,
    logger = console,
    pageWaitMs = 2_500,
    maxPages = 500,
    settleMs = 1_200,
    shouldAbort = null,
  } = {}) {
    this.db = db;
    this.slotClient = slotClient;
    this.logger = logger;
    this.pageWaitMs = Math.max(500, Number(pageWaitMs) || 2_500);
    this.maxPages = Math.max(1, Number(maxPages) || 500);
    this.settleMs = Math.max(200, Number(settleMs) || 1_200);
    this._shouldAbort = shouldAbort;
    this.abortRequested = false;
    this.progress = { running: false, page: 0, fetched: 0, kept: 0, filtered: 0, done: false, error: '' };
  }

  _aborted() {
    if (this.abortRequested) return true;
    try { return Boolean(this._shouldAbort && this._shouldAbort()); } catch { return false; }
  }

  stop() {
    this.abortRequested = true;
  }

  async _currentScreen() {
    // slotClient ke paas already screen reader hai (buttons + text + card).
    const client = this.slotClient;
    if (typeof client.readCurrentScreen === 'function') {
      return client.readCurrentScreen();
    }
    // Fallback for older clients: use the internal helpers it exposes.
    if (typeof client._latestScreenUnlocked === 'function') {
      return client._latestScreenUnlocked(6, { forceFetch: true });
    }
    throw new Error('slotClient me screen reader nahi mila');
  }

  async _clickIndex(index) {
    const screen = await this._currentScreen();
    const entry = screen?.entries?.[index];
    if (!entry) return { ok: false, reason: 'button-not-found' };
    const res = await this.slotClient._safeClickButton(entry);
    return { ok: Boolean(res?.clicked), reason: res?.reason || '' };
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

  // Poora harvest: /start -> Active Numbers -> arrow ... -> save
  async run({ sourceLabel = '' } = {}) {
    this.progress = { running: true, page: 0, fetched: 0, kept: 0, filtered: 0, done: false, error: '' };
    const pages = [];
    const seenNumbers = new Set();
    const seenSignatures = new Set();

    try {
      const started = await this._sendStart();
      if (!started) throw new Error('/start nahi bhej paya');
      await sleep(this.settleMs);
      if (this._aborted()) return this._finish(pages, sourceLabel, 'aborted');

      // Step 1: "Active Numbers" button dhoondh kar click karo.
      let screen = await this._currentScreen();
      let activeIdx = findActiveNumbersButtonIndex(screen?.buttons || []);
      if (activeIdx < 0) {
        // Kuch bots pehle menu page dikhate hain — ek baar /start ke baad retry.
        await sleep(this.pageWaitMs);
        screen = await this._currentScreen();
        activeIdx = findActiveNumbersButtonIndex(screen?.buttons || []);
      }
      if (activeIdx < 0) throw new Error('Active Numbers button nahi mila');
      await this._clickIndex(activeIdx);
      await sleep(this.pageWaitMs);

      // Step 2: page-by-page padho, arrow se aage badho.
      for (let pageNo = 1; pageNo <= this.maxPages; pageNo++) {
        if (this._aborted()) break;
        const current = await this._currentScreen();
        if (!current) break;

        const parsed = parseHarvestPage(current.text || '', current.buttons || []);
        // Loop guard: agar ek hi page baar baar aa raha hai to arrow kaam nahi
        // kar raha — us page ka data le kar ruk jao, warna infinite loop.
        const isRepeat = parsed.signature !== '' && seenSignatures.has(parsed.signature);
        if (isRepeat) {
          this.logger?.info?.(`[Harvest] page ${pageNo} repeat hua — arrow aage nahi badha, ruk raha hoon`);
          break;
        }
        seenSignatures.add(parsed.signature);

        for (const phone of parsed.numbers) {
          if (!seenNumbers.has(phone)) seenNumbers.add(phone);
        }
        pages.push({ pageNo, numbers: parsed.numbers });
        this.progress.page = pageNo;
        this.progress.fetched = seenNumbers.size;
        this.logger?.info?.(
          `[Harvest] page ${pageNo}: ${parsed.numbers.length} numbers (total unique ${seenNumbers.size})`
        );

        // Koi number nahi mila + next button bhi nahi => list khatam.
        if (!parsed.numbers.length && !parsed.hasNext) {
          pages.pop();
          this.progress.page = pageNo - 1;
          break;
        }
        if (!parsed.hasNext) break; // last page (arrow gone)

        const clicked = await this._clickIndex(parsed.nextIndex);
        if (!clicked.ok) {
          this.logger?.info?.(`[Harvest] arrow click fail (${clicked.reason}) — page ${pageNo} par ruk raha hoon`);
          break;
        }
        await sleep(this.pageWaitMs);
      }

      return this._finish(pages, sourceLabel, '');
    } catch (err) {
      const msg = String(err?.message || err || 'harvest failed').slice(0, 180);
      this.progress.done = true;
      this.progress.running = false;
      this.progress.error = msg;
      this.logger?.warn?.(`[Harvest] ❌ ${msg}`);
      return { ok: false, error: msg, ...this.progress, pages: pages.length };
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

    // Step 3: cooldown filter + save. `saveHarvestedNumbers` khud hi
    // isPhoneBlocked dekhta hai, isliye filter DB me persist hota hai.
    const saved = all.length
      ? this.db.saveHarvestedNumbers(all, { sourceLabel })
      : { saved: 0, kept: 0, filtered: 0, total: 0 };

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
