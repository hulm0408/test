import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb, normalizeService } from '../src/db.js';

// ── Per-service cooldown ──────────────────────────────────────────────────
// Owner: "cooldown har ek service ka alag alag count hoga ... iska alag zero
// se and toing ka jitna hai use aage se"
//
// Matlab: Toing ka cooldown Blinkit ko block NAHI kar sakta, aur ulta bhi.
// Counter bhi alag: toing apne purane number se aage, blinkit 0 se.

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cool-svc-'));
  return new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'k' });
}

test('normalizeService: source strings se service infer hoti hai', () => {
  assert.equal(normalizeService('toing'), 'toing');
  assert.equal(normalizeService('toing_check'), 'toing');
  // Swiggy ka apna provider hai — 'swiggy' string ab usi par jaati hai.
  assert.equal(normalizeService('swiggy_block'), 'swiggy');
  assert.equal(normalizeService('SWG_send'), 'toing'); // swg = purana toing tag
  assert.equal(normalizeService('zepto'), 'zepto');   // 🛒 Zepto teesra provider
  assert.equal(normalizeService('blinkit'), 'blinkit');
  assert.equal(normalizeService('BLINKIT_SEND_OTP'), 'blinkit');
  assert.equal(normalizeService(''), 'toing');       // safe default
  assert.equal(normalizeService('engine'), 'toing'); // provider-neutral
});

test('Toing ka cooldown Blinkit ke number ko block NAHI karta', () => {
  const db = freshDb();
  const phone = '9811111111';

  // Toing par ye number cook ho gaya
  const marked = db.markNumberUsed(phone, {
    status: 'extracted', cooldownDays: 30, source: 'toing', service: 'toing',
  });
  assert.equal(marked.ok, true);
  assert.equal(marked.service, 'toing');

  // Toing par blocked
  assert.equal(db.isPhoneBlocked(phone, Date.now(), { service: 'toing' }), true);
  // Blinkit par fresh — claim milna chahiye
  assert.equal(db.isPhoneBlocked(phone, Date.now(), { service: 'blinkit' }), false);

  const claim = db.tryClaimPhone(phone, -1, { service: 'blinkit' });
  assert.equal(claim.ok, true, 'Blinkit par claim fail nahi hona chahiye');
  assert.equal(claim.service, 'blinkit');
  db.releaseClaim(phone, -1);

  // Aur Toing par claim abhi bhi blocked
  const toingClaim = db.tryClaimPhone(phone, -1, { service: 'toing' });
  assert.equal(toingClaim.ok, false);
  assert.equal(toingClaim.reason, 'cooldown');
  assert.equal(toingClaim.status, 'extracted');
});

test('Blinkit ka cooldown Toing ke number ko block NAHI karta (ulta bhi)', () => {
  const db = freshDb();
  const phone = '9822222222';

  db.markNumberUsed(phone, { status: 'extracted', cooldownDays: 30, source: 'blinkit', service: 'blinkit' });

  assert.equal(db.isPhoneBlocked(phone, Date.now(), { service: 'blinkit' }), true);
  assert.equal(db.isPhoneBlocked(phone, Date.now(), { service: 'toing' }), false);

  const claim = db.tryClaimPhone(phone, 1, { service: 'toing' });
  assert.equal(claim.ok, true);
});

test('Breakdown har service ka count alag deta hai', () => {
  const db = freshDb();
  // Toing: 2 numbers
  db.markNumberUsed('9833333331', { status: 'extracted', service: 'toing' });
  db.markNumberUsed('9833333332', { status: 'already_registered', service: 'toing' });
  // Blinkit: 1 number (bilkul zero se)
  db.markNumberUsed('9833333333', { status: 'extracted', service: 'blinkit' });

  const bd = db.getCooldownBreakdown();
  assert.equal(bd.byService.toing.total, 2, 'Toing ka apna counter');
  assert.equal(bd.byService.blinkit.total, 1, 'Blinkit apne zero se');
  assert.equal(bd.byService.toing.extracted, 1);
  assert.equal(bd.byService.toing.already_registered, 1);
  assert.equal(bd.byService.blinkit.extracted, 1);
  assert.equal(bd.byService.blinkit.already_registered, 0);
  // Grand total dono ka jod
  assert.equal(bd.total, 3);

  // Scoped query — sirf ek service
  const onlyToing = db.getCooldownBreakdown(Date.now(), { service: 'toing' });
  assert.equal(onlyToing.total, 2);
  const onlyBlinkit = db.getCooldownBreakdown(Date.now(), { service: 'blinkit' });
  assert.equal(onlyBlinkit.total, 1);
});

test('Clear ek service ka hota hai, doosri ka data safe rehta hai', () => {
  const db = freshDb();
  db.markNumberUsed('9844444441', { status: 'already_registered', service: 'toing' });
  db.markNumberUsed('9844444442', { status: 'already_registered', service: 'blinkit' });

  const removed = db.clearCooldownsByStatus(['already_registered'], { service: 'toing' });
  assert.equal(removed, 1, 'sirf Toing ka clear hua');

  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'toing' }).total, 0);
  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'blinkit' }).total, 1,
    'Blinkit ka data bachna chahiye');

  // clear-all bhi scoped
  const removedAll = db.clearCooldownsByStatus('all', { service: 'blinkit' });
  assert.equal(removedAll, 1);
  assert.equal(db.getCooldownBreakdown().total, 0);
});

test('Same number dono services me alag-alag cooldown rakh sakta hai', () => {
  const db = freshDb();
  const phone = '9855555555';

  db.markNumberUsed(phone, { status: 'otp_timeout_cool', cooldownMs: 10 * 60_000, service: 'toing' });
  db.markNumberUsed(phone, { status: 'extracted', cooldownDays: 30, service: 'blinkit' });

  const t = db.getUsedNumber(phone, { service: 'toing' });
  const b = db.getUsedNumber(phone, { service: 'blinkit' });
  assert.equal(t.status, 'otp_timeout_cool');
  assert.equal(t.service, 'toing');
  assert.equal(b.status, 'extracted');
  assert.equal(b.service, 'blinkit');
  // Ek doosre ka status overwrite nahi hua
  assert.notEqual(t.cooldownUntil, b.cooldownUntil);
});

test('commitCompletedSignup provider ke hisaab se hi cooldown lagata hai', () => {
  const db = freshDb();
  const phone = '9866666666';

  db.commitCompletedSignup({
    phone, slotId: -1, isNew: true, cooldownDays: 30,
    exportObj: { provider: 'blinkit', mobile: phone, access_token: 'v2::tok' },
    fileName: `blinkit-${phone}.json`,
  });

  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'blinkit' }).total, 1);
  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'toing' }).total, 0,
    'Blinkit ka JSON Toing counter nahi badha sakta');
  // Toing par number abhi bhi fresh
  assert.equal(db.tryClaimPhone(phone, 1, { service: 'toing' }).ok, true);
});

test('Purani DB (phone-only PK) migrate hoti hai — legacy rows toing ke rahenge', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cool-mig-'));
  const dbPath = path.join(dir, 'db.sqlite');

  // Purana schema jaisa production me hai
  {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE used_numbers (
        phone TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'extracted',
        account_key TEXT NOT NULL DEFAULT '',
        slot_id INTEGER NOT NULL DEFAULT 0,
        extracted_at INTEGER NOT NULL,
        cooldown_until INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'toing'
      );
      CREATE INDEX idx_used_numbers_cooldown ON used_numbers(cooldown_until);
    `);
    const now = Date.now();
    const ins = raw.prepare(`INSERT INTO used_numbers (phone, status, account_key, slot_id, extracted_at, cooldown_until, source)
      VALUES (?, ?, '', 0, ?, ?, ?)`);
    ins.run('9877777771', 'extracted', now, now + 86_400_000, 'toing');
    ins.run('9877777772', 'seed', now, now + 86_400_000, 'seed');
    raw.close();
  }

  const db = new ToingDb({ dbPath, dataDir: dir, encryptionKey: 'k' });

  // Purane numbers Toing me aage chalte hain (zero se nahi)
  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'toing' }).total, 2,
    'legacy rows toing counter me aage chalne chahiye');
  // Blinkit bilkul zero se
  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'blinkit' }).total, 0);

  // Blinkit par wahi numbers fresh
  assert.equal(db.isPhoneBlocked('9877777771', Date.now(), { service: 'blinkit' }), false);
  assert.equal(db.isPhoneBlocked('9877777771', Date.now(), { service: 'toing' }), true);

  // Naya insert composite PK par kaam kare (ek hi phone, dono services)
  db.markNumberUsed('9877777771', { status: 'extracted', service: 'blinkit' });
  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'blinkit' }).total, 1);
  assert.equal(db.getCooldownBreakdown(Date.now(), { service: 'toing' }).total, 2);
});

test('Migration idempotent hai — dobara boot par data safe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cool-mig2-'));
  const dbPath = path.join(dir, 'db.sqlite');

  const db1 = new ToingDb({ dbPath, dataDir: dir, encryptionKey: 'k' });
  db1.markNumberUsed('9888888881', { status: 'extracted', service: 'toing' });
  db1.markNumberUsed('9888888882', { status: 'extracted', service: 'blinkit' });
  const before = db1.getCooldownBreakdown();

  // Naya instance = naya boot (migration dobara chalti hai)
  const db2 = new ToingDb({ dbPath, dataDir: dir, encryptionKey: 'k' });
  const after = db2.getCooldownBreakdown();

  assert.equal(after.byService.toing.total, before.byService.toing.total);
  assert.equal(after.byService.blinkit.total, before.byService.blinkit.total);
});

// ── UI: Blinkit ON ho to panel me Toing ka zikr NAHI ──────────────────────
// Owner: "jab blinkit toggle on kardu uska data base alag hoga toing se uska
// koi lena dena nahi ki konsa cooldown hai ... usme likhne ki bhi zarurat nahi
// ki ye toing me tha"
//
// Matlab: cooldown panel + provider panel SIRF active provider dikhate hain.
// Cross-service comparison line ("Toing: N, Blinkit: M") nahi honi chahiye.
test('Cooldown panel me doosri service ka counter/compare nahi hota', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/bot-ui.js', import.meta.url), 'utf8');

  // Scope switch (service toggle) hata diya gaya
  assert.equal(/cooldownScope/.test(src), false, 'cooldownScope helper nahi hona chahiye');
  assert.equal(/cool_scope_/.test(src), false, 'service-switch button nahi hona chahiye');

  // Cooldown breakdown sirf active service ke liye query hoti hai
  assert.match(src, /getCooldownBreakdown\(Date\.now\(\), \{ service: svc \}\)/,
    'breakdown active service par scoped hona chahiye');

  // Cross-service lines gone
  assert.equal(/Cooldown per service/.test(src), false);
  assert.equal(/dono me same/.test(src), false);
  assert.equal(/Toing par blocked number Blinkit par fresh/.test(src), false);
  assert.equal(/Per-service cooldown breakdown/.test(src), false);

  // Har clear action apni active service ka data hi clear karta hai
  const clears = src.match(/clearCooldownsByStatus\([^)]*\{ service: [^}]*\}/g) || [];
  assert.ok(clears.length >= 3, `clear calls scoped hone chahiye (mila: ${clears.length})`);
});
