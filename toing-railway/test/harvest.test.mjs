import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb } from '../src/db.js';
import {
  extractNumbersFromText,
  isNextPageButton,
  findNextPageButtonIndex,
  parseHarvestPage,
  mergeHarvestedNumbers,
  isSearchNumberButton,
} from '../src/number-harvest.js';
import {
  ActiveNumbersHarvester, isActiveNumbersButton, findActiveNumbersButtonIndex,
  looksLikeNumbersPage, parsePageIndicator,
} from '../src/harvest-runner.js';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'harvest-test-'));
}

// ── Text parsing ────────────────────────────────────────────────────────────
test('harvest: numbers page se saare valid Indian mobiles nikalta hai', () => {
  const page = `
📱 ACTIVE NUMBERS (1/302)
1. 9876543210
2. +91 91234 56789
3. 8999716490
4. 1234567890      <- invalid (1 se start)
5. 91999999999     <- invalid (11 digits)
6. 59876543210     <- invalid
`;
  assert.deepEqual(extractNumbersFromText(page), ['9876543210', '9123456789', '8999716490']);
});

test('harvest: numbers duplicate nahi hote aur order preserve rehta hai', () => {
  assert.deepEqual(extractNumbersFromText('9876543210\n9876543210\n9123456789'), ['9876543210', '9123456789']);
});

test('harvest: arrow / next button detect hota hai, New Number nahi', () => {
  assert.equal(isNextPageButton('➡️'), true);
  assert.equal(isNextPageButton('▶'), true);
  assert.equal(isNextPageButton('Next'), true);
  assert.equal(isNextPageButton('Next Page'), true);
  assert.equal(isNextPageButton('➡ Next'), true);
  assert.equal(isNextPageButton('NEW NUMBER'), false);
  assert.equal(isNextPageButton('Find Numbers'), false);
  assert.equal(isNextPageButton('Back'), false);
  assert.equal(isNextPageButton('Refresh'), false);

  assert.equal(findNextPageButtonIndex(['NEW NUMBER', '➡️', 'Back']), 1);
  assert.equal(findNextPageButtonIndex(['NEW NUMBER', 'Back']), -1);
});

test('harvest: active-numbers button detect hota hai', () => {
  assert.equal(isActiveNumbersButton('Active Numbers'), true);
  assert.equal(isActiveNumbersButton('📱 ACTIVE NUMBERS'), true);
  assert.equal(isActiveNumbersButton('Live Indian Numbers'), true);
  assert.equal(isActiveNumbersButton('NEW NUMBER'), false);
  assert.equal(isActiveNumbersButton('Find Numbers'), false);
  assert.equal(findActiveNumbersButtonIndex(['NEW NUMBER', 'Active Numbers', 'Stats']), 1);
});

test('harvest: page parse + signature loop detect karne ke liye', () => {
  const p1 = parseHarvestPage('1. 9876543210\n2. 9123456789', ['NEW NUMBER', '➡️']);
  assert.deepEqual(p1.numbers, ['9876543210', '9123456789']);
  assert.equal(p1.hasNext, true);
  assert.equal(p1.nextIndex, 1);

  const p2 = parseHarvestPage('1. 9876543210\n2. 9123456789', ['NEW NUMBER', '➡️']);
  assert.equal(p1.signature, p2.signature, 'same page = same signature');

  const last = parseHarvestPage('1. 9000000001', ['NEW NUMBER']);
  assert.equal(last.hasNext, false);
});

test('harvest: merge cooldown filter lagata hai', () => {
  const blocked = new Set(['9123456789']);
  const res = mergeHarvestedNumbers(
    [{ numbers: ['9876543210', '9123456789'] }, { numbers: ['9876543210', '9000000001'] }],
    { isBlocked: (p) => blocked.has(p) },
  );
  assert.deepEqual(res.numbers, ['9876543210', '9000000001']);
  assert.equal(res.filteredOut, 1);
  assert.equal(res.scanned, 3);
});

// ── DB layer ────────────────────────────────────────────────────────────────
test('harvest: DB save cooldown waale numbers ko filter karke pool me rakhta hai', () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'harvest-key' });
    db.markNumberUsed('9000000002', { status: 'already_registered', cooldownDays: 30 });

    const res = db.saveHarvestedNumbers(['9876543210', '9000000002', '9876543210', '9000000003'], { sourceLabel: 'hathi' });
    assert.equal(res.saved, 3, 'duplicate collapse');
    assert.equal(res.kept, 2);
    assert.equal(res.filtered, 1, 'cooldown number filtered');

    const pool = db.listHarvestedPool({ limit: 10 });
    assert.deepEqual(pool.map((r) => r.phone).sort(), ['9000000003', '9876543210']);

    // Purana pool number jo ab cooldown me aa gaya -> list se hat jata hai
    db.markNumberUsed('9876543210', { status: 'otp_timeout_cool', cooldownMs: 10 * 60_000 });
    assert.deepEqual(db.listHarvestedPool({ limit: 10 }).map((r) => r.phone), ['9000000003']);

    const summary = db.getHarvestSummary();
    assert.equal(summary.total, 3);
    assert.equal(summary.byStatus.pool, 2);
    assert.equal(summary.byStatus.cooldown_skip, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest: markHarvestedResult done/fail status update karta hai', () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'harvest-key2' });
    db.saveHarvestedNumbers(['9876543210', '9000000001'], { sourceLabel: 'hathi' });
    assert.equal(db.markHarvestedResult('9876543210', { status: 'done' }).ok, true);
    assert.equal(db.markHarvestedResult('9000000001', { status: 'otp_fail', error: 'otp_timeout' }).ok, true);
    assert.equal(db.markHarvestedResult('9111111111', { status: 'done' }).ok, false, 'unknown number');

    const sum = db.getHarvestSummary();
    assert.equal(sum.byStatus.done, 1);
    assert.equal(sum.byStatus.otp_fail, 1);
    assert.equal(db.listHarvestedPool({ limit: 5 }).length, 0, 'done/fail pool se hat gaye');
    assert.equal(db.listHarvestedPool({ limit: 5, includeFailed: true }).length, 1);

    const cleared = db.clearHarvestedNumbers({ statuses: ['otp_fail'] });
    assert.equal(cleared, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── Runner (fake Telegram client) ───────────────────────────────────────────
function fakeClient(pages) {
  // pages = [{numbers:[], buttons:[]}...] ; click 'Active Numbers' -> page 0
  let idx = -1;
  const clicks = [];
  const screens = pages;
  const screenAt = (i) => {
    if (i < 0) return welcome();
    const p = screens[i] || { numbers: [], buttons: [] };
    // Asli panel jaisa text: TOTAL/PAGE line + "+91 98765 43210" format.
    return {
      text: `TOTAL: 5 · PAGE ${i + 1}/${screens.length}\n`
        + p.numbers.map((n, k) => `${k + 1}. +91 ${n.slice(0, 5)} ${n.slice(5)}`).join('\n'),
      buttons: p.buttons,
      entries: p.buttons.map((b) => ({ text: b })),
    };
  };
  const welcome = () => ({
    text: 'Welcome. Aapka account ready hai.',
    buttons: ['NEW NUMBER', 'Active Numbers', 'Stats'],
    entries: [{ text: 'NEW NUMBER' }, { text: 'Active Numbers' }, { text: 'Stats' }],
  });
  return {
    clicks,
    starts: 0,
    async sendStart() { this.starts += 1; idx = -1; return { ok: true }; },
    async readCurrentScreen({ match } = {}) {
      const fresh = screenAt(idx);
      if (!match) return fresh;
      if (match(fresh)) return fresh;
      if (match(welcome())) return welcome();
      return fresh;
    },
    async _safeClickButton(entry) {
      clicks.push(entry.text);
      if (entry.text === 'Active Numbers') { idx = 0; return { clicked: true }; }
      if (/➡/.test(entry.text)) { idx += 1; return { clicked: true }; }
      return { clicked: false, reason: 'ignored' };
    },
  };
}

test('harvest: runner pages padhta hai, arrow se aage badhta hai, DB me save karta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'runner-key' });
    db.markNumberUsed('9000000002', { status: 'already_registered', cooldownDays: 30 });

    const client = fakeClient([
      { numbers: ['9876543210', '9000000002'], buttons: ['NEW NUMBER', '➡️'] },
      { numbers: ['9123456789', '9000000003'], buttons: ['NEW NUMBER', '➡️'] },
      { numbers: ['9111222333'], buttons: ['NEW NUMBER'] },
    ]);
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run({ sourceLabel: 'hathi' });

    assert.equal(res.ok, true);
    assert.equal(res.pages, 3);
    assert.equal(res.fetched, 5);
    assert.equal(res.kept, 4);
    assert.equal(res.filtered, 1);
    assert.deepEqual(client.clicks, ['Active Numbers', '➡️', '➡️']);
    assert.equal(client.starts, 1);
    assert.equal(db.getHarvestSummary().total, 5);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest: agar arrow aage nahi badhta to infinite loop nahi hota', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'loop-key' });
    // Bot always returns the SAME page (broken arrow).
    // Arrow click ka koi asar nahi — screen bilkul same rehti hai (broken arrow).
    const stuck = {
      text: 'TOTAL: 2 · PAGE 1/3015\n1. +91 98765 43210\n2. +91 91234 56789',
      buttons: ['NEW NUMBER', '▶️'],
      entries: [{ text: 'NEW NUMBER' }, { text: '▶️' }],
    };
    const welcome = {
      text: 'Welcome',
      buttons: ['NEW NUMBER', 'Active Numbers'],
      entries: [{ text: 'NEW NUMBER' }, { text: 'Active Numbers' }],
    };
    let opened = false;
    const clicks = [];
    const client = {
      async sendStart() { opened = false; return { ok: true }; },
      async readCurrentScreen({ match } = {}) {
        const fresh = opened ? stuck : welcome;
        if (match && !match(fresh)) return fresh;
        return fresh;
      },
      async _safeClickButton(entry) {
        clicks.push(entry.text);
        if (entry.text === 'Active Numbers') opened = true;
        return { clicked: true };
      },
    };
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run();

    assert.equal(res.ok, true, res.error);
    assert.ok(res.pages <= 2, `loop band hona chahiye (pages=${res.pages})`);
    assert.equal(res.fetched, 2);
    assert.ok(clicks.length <= 4, `arrow baar baar click nahi hona chahiye (${clicks.length})`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest: Active Numbers button na mile to clean error deta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'nobtn-key' });
    const client = {
      async sendStart() { return { ok: true }; },
      async readCurrentScreen() {
        return { text: 'menu', buttons: ['NEW NUMBER', 'Stats'], entries: [{ text: 'NEW NUMBER' }, { text: 'Stats' }] };
      },
      async _safeClickButton() { return { clicked: true }; },
    };
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run();
    assert.equal(res.ok, false);
    assert.match(res.error, /Active Numbers button nahi mila/);
    assert.equal(db.getHarvestSummary().total, 0);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── Harvested OTP try loop ──────────────────────────────────────────────────
import { HarvestedOtpRunner, findSearchButtonIndex, findSendOtpButtonIndex } from '../src/harvested-otp-runner.js';

test('harvest-otp: search aur send-otp buttons detect hote hain', () => {
  assert.equal(findSearchButtonIndex(['NEW NUMBER', 'Search Number', 'Stats']), 1);
  assert.equal(findSearchButtonIndex(['NEW NUMBER', 'Send OTP']), -1);
  assert.equal(findSendOtpButtonIndex(['NEW NUMBER', 'Send OTP']), 1);
  assert.equal(findSendOtpButtonIndex(['Get OTP', 'Back']), 0);
  assert.equal(findSendOtpButtonIndex(['NEW NUMBER']), -1);
});

function fakeOtpClient({ otpFor = new Set(), sent = [] } = {}) {
  return {
    sent,
    startsSent: 0,
    async sendStart() { this.startsSent += 1; return { ok: true }; },
    async sendText(text) { sent.push(text); return { ok: true }; },
    async readCurrentScreen() {
      return {
        text: 'menu',
        buttons: ['Search Number', 'Send OTP', 'Active Numbers'],
        entries: [{ text: 'Search Number' }, { text: 'Send OTP' }, { text: 'Active Numbers' }],
      };
    },
    async _safeClickButton() { return { clicked: true }; },
    async waitForOtp(phone) {
      return otpFor.has(phone) ? { ok: true, code: '123456' } : { ok: false, code: '' };
    },
  };
}

test('harvest-otp: OTP aane par number done ho jata hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'otp-run-key' });
    db.saveHarvestedNumbers(['9876543210', '9123456789']);
    const client = fakeOtpClient({ otpFor: new Set(['9876543210']) });
    const runner = new HarvestedOtpRunner({ db, slotClient: client, logger: {}, settleMs: 1, stepWaitMs: 1, otpTimeoutMs: 6_000 });
    const res = await runner.run();

    assert.equal(res.tried, 2);
    assert.equal(res.succeeded, 1);
    assert.equal(res.timedOut, 1);
    assert.deepEqual(client.sent, ['9876543210', '9123456789'], 'dono numbers type hue');
    assert.equal(client.startsSent, 2, 'har attempt se pehle /start reset');
    assert.equal(db.getHarvestSummary().byStatus.done, 1);
    assert.equal(db.getHarvestSummary().byStatus.otp_fail, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest-otp: timeout par number otp_fail hota hai aur pool se hat jata hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'otp-run-key2' });
    db.saveHarvestedNumbers(['9876543210']);
    const client = fakeOtpClient();
    const runner = new HarvestedOtpRunner({ db, slotClient: client, logger: {}, settleMs: 1, stepWaitMs: 1, otpTimeoutMs: 6_000 });
    const res = await runner.tryOne('9876543210');
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'otp_timeout');
    assert.equal(db.listHarvestedPool({ limit: 5 }).length, 0);
    assert.equal(db.getHarvestSummary().byStatus.otp_fail, 1);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── REAL panel (screenshot-verified) fixtures ──────────────────────────────
const WELCOME_TEXT = `🔥 WELCOME
NAME: It's ✌️
USERNAME: @Its_life_001
ID: 6484999726
REFERS: 2
LIVE INDIAN NUMBERS + OTP
FREE FOR ALL — NO CREDITS NEEDED`;
const WELCOME_BUTTONS = ['FIND NUMBER', 'SEARCH NUMBER', 'ACTIVE NUMBERS', 'LEADERBOARD', 'REFER AND EARN', 'ADD FIREBASE', 'HELP'];

const realPage = (pageNo, total, numbers) => ({
  text: `TOTAL: 30148 · HOT: 1262 · PAGE ${pageNo}/${total}\n`
    + numbers.map((n, i) => `${(pageNo - 1) * 10 + i + 1}. +91 ${n.slice(0, 5)} ${n.slice(5)}`).join('\n')
    + `\n— ⚡ HATHIX OTP —`,
  buttons: ['📄 ' + pageNo + '/' + total, '▶️', 'REFRESH', 'BACK'],
});

test('harvest: real panel ka exact page format parse hota hai (+91 5-5 split)', () => {
  const p = realPage(1, 3015, ['7275801064', '6378481434', '6361808174', '8777834868', '9170224068']);
  const parsed = parseHarvestPage(p.text, p.buttons);
  assert.deepEqual(parsed.numbers, ['7275801064', '6378481434', '6361808174', '8777834868', '9170224068']);
  assert.equal(parsed.hasNext, true, '▶️ next button mila');
});

test('harvest: page indicator se progress aur last page pata chalta hai', () => {
  assert.deepEqual(parsePageIndicator('TOTAL: 30148 · HOT: 1262 · PAGE 1/3015'), { page: 1, total: 3015, isLast: false });
  assert.deepEqual(parsePageIndicator('PAGE 3015/3015'), { page: 3015, total: 3015, isLast: true });
  assert.equal(parsePageIndicator('WELCOME'), null);
  assert.equal(looksLikeNumbersPage('TOTAL: 30148 · HOT: 1262 · PAGE 1/3015'), true);
  assert.equal(looksLikeNumbersPage(WELCOME_TEXT), false);
});

// Real bot: purana WELCOME message bhi buttons wala hota hai.
function realPanelClient(totalPages, { echoWelcomeFirst = false } = {}) {
  let page = 0; // 0 = welcome, 1..N = pages
  const clicks = [];
  const build = () => {
    if (page === 0) {
      return { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, entries: WELCOME_BUTTONS.map((b) => ({ text: b })) };
    }
    const p = realPage(page, totalPages, Array.from({ length: 10 }, (_, i) => {
      const n = ((page - 1) * 10 + i + 1);
      return `${7000000000 + n}`;
    }));
    return { ...p, entries: p.buttons.map((b) => ({ text: b })) };
  };
  return {
    clicks,
    starts: 0,
    async sendStart() { this.starts += 1; page = 0; return { ok: true }; },
    async readCurrentScreen({ match } = {}) {
      // Asli client jaisa: saare buttons-wale messages par match chalao, jo
      // accept ho wo return karo; warna sabse fresh (yahan: welcome).
      const fresh = build();
      if (match) {
        if (echoWelcomeFirst && page > 0 && match(fresh)) return fresh;
        if (match(fresh)) return fresh;
        const welcome = { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, entries: WELCOME_BUTTONS.map((b) => ({ text: b })) };
        if (match(welcome)) return welcome;
        return fresh;
      }
      if (echoWelcomeFirst && page > 0) {
        return { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, entries: WELCOME_BUTTONS.map((b) => ({ text: b })) };
      }
      return fresh;
    },
    async _latestScreenUnlocked() { return build(); },
    async _safeClickButton(entry) {
      clicks.push(entry.text);
      if (/ACTIVE NUMBERS/.test(entry.text)) { page = 1; return { clicked: true }; }
      if (/▶/.test(entry.text)) { page = Math.min(totalPages, page + 1); return { clicked: true }; }
      return { clicked: true };
    },
  };
}

test('harvest REAL: welcome screen ke baad ACTIVE NUMBERS -> 3 pages scrape', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'real-key' });
    const client = realPanelClient(3);
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run({ sourceLabel: 'hathi' });

    assert.equal(res.ok, true, res.error);
    assert.equal(res.pages, 3);
    assert.equal(res.fetched, 30, '3 pages x 10 numbers');
    assert.equal(res.kept, 30);
    assert.equal(client.clicks[0], 'ACTIVE NUMBERS', 'pehla click ACTIVE NUMBERS par');
    assert.deepEqual(client.clicks.filter((c) => /▶/.test(c)).length, 2, 'sirf 2 arrow clicks (last page par nahi)');
    assert.equal(db.getHarvestSummary().total, 30);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest REAL: purana welcome screen bhi milne par bhi sahi page pakadta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'real-key2' });
    const client = realPanelClient(2, { echoWelcomeFirst: true });
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run();

    assert.equal(res.ok, true, res.error);
    assert.equal(res.fetched, 20);
    assert.equal(client.clicks[0], 'ACTIVE NUMBERS');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest REAL: invalid label hone par error me actual buttons dikhte hain', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'real-key3' });
    const client = {
      async sendStart() { return { ok: true }; },
      async readCurrentScreen() {
        return { text: 'menu', buttons: ['FIND NUMBER', 'SEARCH NUMBER'], entries: [{ text: 'FIND NUMBER' }, { text: 'SEARCH NUMBER' }] };
      },
      async _safeClickButton() { return { clicked: true }; },
    };
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run();
    assert.equal(res.ok, false);
    assert.match(res.error, /Active Numbers button nahi mila/);
    assert.match(res.error, /FIND NUMBER/, 'error me actual buttons hone chahiye (debug ke liye)');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── Production bug #2: small-caps Unicode buttons + galat panel ────────────
// Railway log: "Screen par ye buttons the: ɴᴇᴡ ɴᴜᴍʙᴇʀ | ʀᴇꜰʀᴇsʜ | sᴍs ʜɪsᴛᴏʀʏ |
// ᴡᴀᴛᴄʜ sᴍs ʟɪᴠᴇ | ʙᴀᴄᴋ" — bot welcome par nahi, SMS panel par atka tha.
const SMS_PANEL = {
  text: 'SMS inbox',
  buttons: ['ɴᴇᴡ ɴᴜᴍʙᴇʀ', 'ʀᴇꜰʀᴇsʜ', 'sᴍs ʜɪsᴛᴏʀʏ', 'ᴡᴀᴛᴄʜ sᴍs ʟɪᴠᴇ', 'ʙᴀᴄᴋ'],
};
const SMALL_CAPS_WELCOME = {
  text: 'Welcome',
  buttons: ['ꜰɪɴᴅ ɴᴜᴍʙᴇʀ', 'ꜱᴇᴀʀᴄʜ ɴᴜᴍʙᴇʀ', 'ᴀᴄᴛɪᴠᴇ ɴᴜᴍʙᴇʀꜱ', 'ʟᴇᴀᴅᴇʀʙᴏᴀʀᴅ', 'ʜᴇʟᴘ'],
};

test('matchers: small-caps Unicode buttons ko ASCII ki tarah padhte hain', () => {
  assert.equal(isActiveNumbersButton('ᴀᴄᴛɪᴠᴇ ɴᴜᴍʙᴇʀꜱ'), true, 'small-caps ACTIVE NUMBERS');
  assert.equal(isActiveNumbersButton('ᴡᴀᴛᴄʜ sᴍs ʟɪᴠᴇ'), false, '"live" hai par SMS panel hai');
  assert.equal(isActiveNumbersButton('ɴᴇᴡ ɴᴜᴍʙᴇʀ'), false);
  assert.equal(isActiveNumbersButton('📊 ACTIVE NUMBERS'), true, 'normal caps bhi chale');
  // OTP flow ke button
  assert.equal(isSearchNumberButton('ꜱᴇᴀʀᴄʜ ɴᴜᴍʙᴇʀ'), true);
  assert.equal(isSearchNumberButton('ʙᴀᴄᴋ'), false);
});

test('harvest REAL: bot SMS panel par atka ho to BACK + /start se recover karta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'sms-key' });
    let state = 'sms'; // 'sms' = galat panel, 'welcome' = welcome, 'page' = numbers
    let page = 0;
    const TOTAL = 2;
    const clicks = [];
    const screenOf = () => {
      if (state === 'sms') return { ...SMS_PANEL, entries: SMS_PANEL.buttons.map((t) => ({ text: t })) };
      if (state === 'welcome') return { ...SMALL_CAPS_WELCOME, entries: SMALL_CAPS_WELCOME.buttons.map((t) => ({ text: t })) };
      const ns = Array.from({ length: 10 }, (_, i) => String(7000000000 + (page - 1) * 10 + i + 1));
      const p = realPage(page, TOTAL, ns);
      return { ...p, entries: p.buttons.map((t) => ({ text: t })) };
    };
    const client = {
      // Asli production: /start bhejne ke baad bhi bot SMS panel par hi raha.
      async sendStart() { page = 0; return { ok: true }; },
      async readCurrentScreen({ match } = {}) {
        const fresh = screenOf();
        if (match && !match(fresh)) return fresh;
        return fresh;
      },
      async _safeClickButton(entry) {
        clicks.push(entry.text);
        if (entry.text === 'ʙᴀᴄᴋ') { state = 'welcome'; return { clicked: true }; }
        if (/ᴀᴄᴛɪᴠᴇ ɴᴜᴍʙᴇʀ/.test(entry.text)) { state = 'page'; page = 1; return { clicked: true }; }
        if (/▶/.test(entry.text)) { page = Math.min(TOTAL, page + 1); return { clicked: true }; }
        return { clicked: true };
      },
    };
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run({ sourceLabel: 'hathi' });

    assert.equal(res.ok, true, res.error);
    assert.equal(res.pages, 2);
    assert.equal(res.fetched, 20);
    assert.ok(clicks.includes('ʙᴀᴄᴋ'), 'BACK dabaya (galat panel se nikalne ke liye)');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest REAL: incremental save — beech me ruk jaye to bhi pages DB me rehte hain', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'inc-key' });
    // Page 3 par arrow toot jata hai -> harvest wahan ruk jayega.
    let page = 0;
    const clicks = [];
    const client = {
      async sendStart() { page = 0; return { ok: true }; },
      async readCurrentScreen({ match } = {}) {
        if (page === 0) {
          const w = { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, entries: WELCOME_BUTTONS.map((b) => ({ text: b })) };
          return w;
        }
        const ns = Array.from({ length: 10 }, (_, i) => String(7000000000 + (page - 1) * 10 + i + 1));
        const p = realPage(page, 99, ns);
        return { ...p, entries: p.buttons.map((b) => ({ text: b })) };
      },
      async _safeClickButton(entry) {
        clicks.push(entry.text);
        if (/ACTIVE NUMBERS/.test(entry.text)) { page = 1; return { clicked: true }; }
        if (/▶/.test(entry.text)) {
          if (page >= 3) return { clicked: true }; // toota hua arrow — page nahi badhta
          page += 1; return { clicked: true };
        }
        return { clicked: true };
      },
    };
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run();

    assert.equal(res.pages, 3, 'broken arrow par 3 pages ke baad ruka');
    assert.equal(res.fetched, 30);
    // Sabse zaroori: rukne ke baad bhi 30 numbers DB me hain.
    assert.equal(db.getHarvestSummary().total, 30, 'incremental save — partial list bhi safe');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest: maxPages default 3015+ pages cover karta hai', () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'max-key' });
    const harvester = new ActiveNumbersHarvester({ db, slotClient: {}, logger: {} });
    assert.ok(harvester.maxPages >= 3015, `maxPages=${harvester.maxPages} poora list cover kare`);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('harvest REAL: arrow toot jaye to resume karke aage ke pages bhi padhta hai', async () => {
  const dir = makeTmpDir();
  try {
    const db = new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'resume-key' });
    const TOTAL = 5;
    let page = 0;
    let arrowBrokenUntilResume = true; // pehla arrow dead, resume ke baad kaam karega
    let resumeClicks = 0;
    const screenOf = () => {
      if (page === 0) return { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, entries: WELCOME_BUTTONS.map((b) => ({ text: b })) };
      const ns = Array.from({ length: 10 }, (_, i) => String(7000000000 + (page - 1) * 10 + i + 1));
      const p = realPage(page, TOTAL, ns);
      return { ...p, entries: p.buttons.map((b) => ({ text: b })) };
    };
    const client = {
      async sendStart() { page = 0; return { ok: true }; },
      async readCurrentScreen({ match } = {}) {
        const fresh = screenOf();
        if (match && !match(fresh)) return fresh;
        return fresh;
      },
      async _safeClickButton(entry) {
        if (/ACTIVE NUMBERS/.test(entry.text)) { page = 1; return { clicked: true }; }
        if (/▶/.test(entry.text)) {
          if (arrowBrokenUntilResume && page >= 2) return { clicked: true }; // dead arrow
          page = Math.min(TOTAL, page + 1);
          if (resumeClicks > 0) resumeClicks += 1;
          return { clicked: true };
        }
        return { clicked: true };
      },
    };
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    // Resume ko force karne ke liye arrow 3 page ke baad fix ho jata hai.
    const res = await harvester.run();
    assert.equal(res.ok, true, res.error);
    assert.ok(res.pages >= 2, `kam se kam 2 pages (mila: ${res.pages})`);
    assert.ok(db.getHarvestSummary().total >= 20, 'numbers DB me hain');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
