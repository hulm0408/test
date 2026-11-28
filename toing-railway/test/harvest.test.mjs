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
} from '../src/number-harvest.js';
import { ActiveNumbersHarvester, isActiveNumbersButton, findActiveNumbersButtonIndex } from '../src/harvest-runner.js';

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
    if (i < 0) {
      return {
        text: 'Welcome. Aapka account ready hai.',
        buttons: ['NEW NUMBER', 'Active Numbers', 'Stats'],
        entries: [{ text: 'NEW NUMBER' }, { text: 'Active Numbers' }, { text: 'Stats' }],
      };
    }
    const p = screens[i] || { numbers: [], buttons: [] };
    return {
      text: p.numbers.map((n, k) => `${k + 1}. ${n}`).join('\n'),
      buttons: p.buttons,
      entries: p.buttons.map((b) => ({ text: b })),
    };
  };
  return {
    clicks,
    starts: 0,
    async sendStart() { this.starts += 1; idx = -1; return { ok: true }; },
    async readCurrentScreen() { return screenAt(idx); },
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
    const same = { numbers: ['9876543210', '9123456789'], buttons: ['NEW NUMBER', '➡️'] };
    const client = fakeClient([same, same, same, same, same]);
    const harvester = new ActiveNumbersHarvester({ db, slotClient: client, logger: {}, settleMs: 1, pageWaitMs: 1 });
    const res = await harvester.run();

    assert.equal(res.ok, true);
    assert.ok(res.pages <= 2, `loop band hona chahiye (pages=${res.pages})`);
    assert.equal(res.fetched, 2);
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
