// ===== FIREBASE SSE STREAMING tests =====================================
// Naya tarika: polling ki jagah push. Ye tests SSE protocol aur stream
// lifecycle ko verify karte hain — bina network ke.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SseParser, FirebaseStream, STREAM_STATE,
} from '../src/firebase-stream.js';

// ── SSE parser ────────────────────────────────────────────────────────────
test('stream: SSE parser Firebase ke put/patch frames padhta hai', () => {
  const p = new SseParser();
  const events = p.push(
    'event: put\r\ndata: {"path":"/","data":{"devA":{"m1":{"body":"OTP 123456"}}}}\r\n\r\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'put');
  assert.equal(events[0].data.path, '/');
  assert.deepEqual(Object.keys(events[0].data.data), ['devA']);
});

test('stream: parser adhure frames ko buffer karta hai (chunk boundary)', () => {
  const p = new SseParser();
  // Chunk 1 — frame adhoora
  assert.equal(p.push('event: patch\ndata: {"path":"/devA/m1","data":{"body":"12').length, 0);
  // Chunk 2 — baaki
  const ev = p.push('3456"}}\n\n');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].event, 'patch');
  assert.equal(ev[0].data.data.body, '123456');
});

test('stream: keep-alive aur comment lines ignore hote hain', () => {
  const p = new SseParser();
  const events = p.push(': keep-alive\n\nevent: keep-alive\ndata: null\n\n');
  assert.equal(events.length, 1, 'sirf data wala frame aata hai');
  assert.equal(events[0].event, 'keep-alive');
  assert.equal(events[0].data, null);
});

test('stream: ek chunk me kai frames aayein to sab nikalte hain', () => {
  const p = new SseParser();
  const events = p.push(
    'event: put\ndata: {"path":"/","data":{"a":1}}\n\n'
    + 'event: patch\ndata: {"path":"/b","data":2}\n\n'
    + 'event: patch\ndata: {"path":"/c","data":3}\n\n',
  );
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((e) => e.event), ['put', 'patch', 'patch']);
});

// ── URL builder ───────────────────────────────────────────────────────────
test('stream: URL sahi banta hai (auth ke saath)', () => {
  const s = new FirebaseStream({
    source: { id: '1', name: 'p', url: 'https://x.firebaseio.com/', auth: 'tok123' },
    nodePath: 'messages',
  });
  assert.equal(s.url, 'https://x.firebaseio.com/messages.json?auth=tok123');

  const s2 = new FirebaseStream({
    source: { id: '2', name: 'q', url: 'https://y.firebaseio.com' },
    nodePath: '/messages/',
  });
  assert.equal(s2.url, 'https://y.firebaseio.com/messages.json');
});

// ── Live stream lifecycle ─────────────────────────────────────────────────
function makeSseFetch(frames, { status = 200, holdMs = 5_000 } = {}) {
  let closed = false;
  const encoder = new TextEncoder();
  const fetchImpl = async () => {
    let i = 0;
    const body = new ReadableStream({
      async start(controller) {
        const push = async () => {
          while (i < frames.length && !closed) {
            controller.enqueue(encoder.encode(frames[i++]));
            await new Promise((r) => setTimeout(r, 10));
          }
        };
        push().then(() => {
          setTimeout(() => { if (!closed) { try { controller.close(); } catch { /* ignore */ } } }, holdMs);
        });
      },
      cancel() { closed = true; },
    });
    return { ok: status === 200, status, body, text: async () => '' };
  };
  return { fetchImpl, close: () => { closed = true; } };
}

test('stream: live stream events onEvent tak pahunchate hain', async () => {
  const { fetchImpl } = makeSseFetch([
    'event: put\ndata: {"path":"/","data":{}}\n\n',
    'event: patch\ndata: {"path":"/devA/m1","data":{"body":"Your OTP is 445566"}}\n\n',
  ]);
  const got = [];
  const states = [];
  const stream = new FirebaseStream({
    source: { id: 'x', name: 'panel-x', url: 'https://x.firebaseio.com' },
    fetchImpl,
    onEvent: (s, ev) => got.push(ev),
    onStateChange: (s, st) => states.push(st),
    reconnectDelayMs: 50,
  });

  try {
    stream.start();
    await waitFor(() => got.length >= 2, { label: '2 events', timeoutMs: 3_000, ms: 20 });
  } finally {
    await stream.stop();
  }

  assert.equal(stream.state, STREAM_STATE.CLOSED);
  assert.ok(states.includes(STREAM_STATE.OPEN), 'OPEN state aana chahiye');
  assert.equal(got[1].data.data.body, 'Your OTP is 445566');
  assert.ok(stream.events >= 2);
});

test('stream: 401 par retry nahi karta — turant FAILED', async () => {
  let calls = 0;
  const stream = new FirebaseStream({
    source: { id: 'y', name: 'dead-auth', url: 'https://y.firebaseio.com' },
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: false,
        status: 401,
        body: null,
        text: async () => JSON.stringify({ error: 'Permission denied' }),
      };
    },
    reconnectDelayMs: 20,
  });

  stream.start();
  await waitFor(() => stream.state === STREAM_STATE.FAILED, { label: 'FAILED', timeoutMs: 2_000, ms: 20 });
  assert.equal(calls, 1, '401 par dobara try nahi hona chahiye');
  assert.match(stream.lastError, /401/);
  await stream.stop();
});

test('stream: network fail par reconnect karta hai', async () => {
  let calls = 0;
  const stream = new FirebaseStream({
    source: { id: 'z', name: 'flaky', url: 'https://z.firebaseio.com' },
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error('ECONNRESET');
      // 3rd attempt par bhi fail — bas reconnect count check karna hai
      throw new Error('ECONNRESET');
    },
    reconnectDelayMs: 10,
  });

  stream.start();
  await waitFor(() => stream.reconnects >= 2, { label: 'reconnects', timeoutMs: 3_000, ms: 20 });
  await stream.stop();
  assert.ok(calls >= 2, `reconnect hua (${calls} calls)`);
});

test('stream: isStale() purane connection ko pakadta hai', () => {
  const s = new FirebaseStream({ source: { url: 'https://a.firebaseio.com' } });
  s.state = STREAM_STATE.OPEN;
  s.connectedAt = Date.now();
  s.lastEventAt = Date.now();
  assert.equal(s.isStale(), false);
  s.lastEventAt = Date.now() - 200_000;
  s.connectedAt = Date.now() - 200_000;
  assert.equal(s.isStale(), true, '2 min se zyada khamosh = stale');
});

test('stream: snapshot panel ke liye useful info deta hai', () => {
  const s = new FirebaseStream({ source: { id: 's1', name: 'panel-one', url: 'https://a.firebaseio.com' } });
  s.state = STREAM_STATE.OPEN;
  s.events = 42;
  s.connectedAt = Date.now() - 5_000;
  s.lastEventAt = Date.now() - 1_000;
  const snap = s.snapshot();
  assert.equal(snap.name, 'panel-one');
  assert.equal(snap.state, STREAM_STATE.OPEN);
  assert.equal(snap.events, 42);
  assert.ok(snap.connectedSec >= 4);
  assert.ok(snap.lastEventSec >= 0);
});

async function waitFor(fn, { label = 'condition', timeoutMs = 5_000, ms = 25 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, ms));
  }
  throw new Error(`timeout waiting for ${label}`);
}
