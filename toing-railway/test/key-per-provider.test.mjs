import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ToingDb } from '../src/db.js';
import { BlinkitClient } from '../src/blinkit-client.js';

// ── Key per provider ──────────────────────────────────────────────────────
// Owner: "agar key set karu then option ayega blinkit aur toing ka then jo
// choose karke jispar key dalunga wo key save hojayega"
//
// Matlab: key sirf USI provider par save ho jis par user ne daali.
// Doosri service ki key bilkul nahi chhuni chahiye.
// Pehle `/setkey` hamesha `toingAccessKeys` par jata tha — Blinkit ON hone
// par bhi key ghalat jagah save hoti thi.

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-svc-'));
  return new ToingDb({ dbPath: path.join(dir, 'db.sqlite'), dataDir: dir, encryptionKey: 'k' });
}

const BLKP = 'BLKP-AAAA-BBBB-CCCC-DDDD';
const TNG = 'TNG-1111-2222-3333';

// bot-ui.js ke saveProviderKey ka logic (client-independent, DB-level check)
function saveProviderKey(db, provider, rawText) {
  const svc = String(provider || '').toLowerCase() === 'blinkit' ? 'blinkit' : 'toing';
  const keys = String(rawText || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!keys.length) return { ok: false, reason: 'no_key', service: svc };

  if (svc === 'blinkit') {
    const key = keys[0];
    if (!/^BLKP-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/i.test(key)) {
      return { ok: false, reason: 'bad_format', service: svc, key };
    }
    db.setSetting('blinkitAccessKey', key);
    return { ok: true, service: svc, count: 1, key };
  }
  db.setSetting('toingAccessKeys', keys);
  return { ok: true, service: svc, count: keys.length, key: keys[0] };
}

test('Blinkit key chuni to SIRF blinkitAccessKey save hoti hai', () => {
  const db = freshDb();
  db.setSetting('toingAccessKeys', [TNG]);

  const res = saveProviderKey(db, 'blinkit', BLKP);
  assert.equal(res.ok, true);
  assert.equal(res.service, 'blinkit');
  assert.equal(db.getSetting('blinkitAccessKey', ''), BLKP);
  // Toing ki key bilkul nahi chhui
  assert.deepEqual(db.getSetting('toingAccessKeys', []), [TNG]);
});

test('Toing key chuni to SIRF toingAccessKeys badalti hai', () => {
  const db = freshDb();
  db.setSetting('blinkitAccessKey', BLKP);

  const newToing = 'TNG-9999-8888-7777';
  const res = saveProviderKey(db, 'toing', newToing);
  assert.equal(res.ok, true);
  assert.equal(res.service, 'toing');
  assert.deepEqual(db.getSetting('toingAccessKeys', []), [newToing]);
  // Blinkit key safe
  assert.equal(db.getSetting('blinkitAccessKey', ''), BLKP);
});

test('Toing par multiple keys (comma) chalte hain', () => {
  const db = freshDb();
  const res = saveProviderKey(db, 'toing', `${TNG},TNG-4444-5555-6666`);
  assert.equal(res.count, 2);
  assert.deepEqual(db.getSetting('toingAccessKeys', []), [TNG, 'TNG-4444-5555-6666']);
});

test('Blinkit key ka format galat ho to REJECT — silently save nahi', () => {
  const db = freshDb();
  db.setSetting('blinkitAccessKey', BLKP);

  for (const bad of ['TNG-1111-2222-3333', 'BLKP-XX', 'hello', 'BLKP-AAA-BBB-CCC-DDD']) {
    const res = saveProviderKey(db, 'blinkit', bad);
    assert.equal(res.ok, false, `${bad} reject hona chahiye`);
    assert.equal(res.reason, 'bad_format');
  }
  // Purani key waisi hi rahe
  assert.equal(db.getSetting('blinkitAccessKey', ''), BLKP);
});

test('Blinkit key lowercase me bhi accept hoti hai', () => {
  const db = freshDb();
  const res = saveProviderKey(db, 'blinkit', 'blkp-aaaa-bbbb-cccc-dddd');
  assert.equal(res.ok, true);
});

// ── Live key: restart ke bina agli request nayi key se ────────────────────
test('BlinkitClient live key — getAccessKey badalte hi agli request nayi key', async () => {
  const seen = [];
  const fetchImpl = async (url, opts = {}) => {
    seen.push(opts.headers?.['x-user-key'] || '');
    return { ok: true, status: 200, text: async () => '{"sid":"s"}' };
  };

  let currentKey = BLKP;
  const client = new BlinkitClient({
    fetchImpl,
    accessKey: BLKP,
    getAccessKey: () => currentKey,
  });

  await client.sendOtp('9812345678');
  assert.equal(seen.at(-1), BLKP);

  // Key badli (jaise /setkey se)
  currentKey = 'BLKP-9999-8888-7777-6666';
  await client.sendOtp('9812345679');
  assert.equal(seen.at(-1), 'BLKP-9999-8888-7777-6666', 'restart ke bina nayi key use honi chahiye');
});

test('Key badalne par validate cache reset hoti hai', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{"valid":true}' });
  let currentKey = BLKP;
  const client = new BlinkitClient({ fetchImpl, accessKey: BLKP, getAccessKey: () => currentKey });

  const first = await client.validateKey();
  assert.equal(first.valid, true);
  assert.equal(client._keyValid, true);

  currentKey = 'BLKP-9999-8888-7777-6666';
  client.refreshKey();
  assert.equal(client._keyValid, null, 'nayi key par purana "valid" nahi maan sakte');
  assert.equal(client.accessKey, currentKey);
});

test('getAccessKey empty de to static key par fallback', async () => {
  const seen = [];
  const client = new BlinkitClient({
    fetchImpl: async (url, opts = {}) => {
      seen.push(opts.headers?.['x-user-key']);
      return { ok: true, status: 200, text: async () => '{"sid":"s"}' };
    },
    accessKey: BLKP,
    getAccessKey: () => '',
  });
  await client.sendOtp('9812345680');
  assert.equal(seen.at(-1), BLKP);
});

// ── UI wiring ─────────────────────────────────────────────────────────────
test('UI: key panel dono provider dikhata hai aur per-provider save karta hai', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/bot-ui.js', import.meta.url), 'utf8');

  assert.match(src, /buildKeyPanel/, 'key panel hona chahiye');
  assert.match(src, /key_pick_toing/, 'Toing choose button');
  assert.match(src, /key_pick_blinkit/, 'Blinkit choose button');
  assert.match(src, /saveProviderKey/, 'per-provider save helper');
  // Blinkit key alag setting me jaati hai
  assert.match(src, /setSetting\('blinkitAccessKey'/);
  // /setkey provider arg leta hai (teeno: toing / blinkit / zepto)
  assert.match(src, /\(toing\|blinkit\|swiggy\|zepto\)/, '/setkey provider arg parse kare');
  // 🛒 Zepto bhi teesra provider — key alag setting me, panel me button bhi
  assert.match(src, /key_pick_zepto/, 'Zepto choose button');
  assert.match(src, /setSetting\('zeptoAccessKey'/, 'Zepto key apni setting me jaye');
  // Key kabhi poora chat me wapas nahi
  assert.match(src, /maskKey/, 'key masked dikhni chahiye');
});
