import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isDeadSourceError,
  isRetryableSourceError,
  classifyPanelError,
  PANEL_STATE,
} from '../src/firebase-source-health.js';

// Ye rules production logs (2026-11-29) se aaye hain. Inhe todna mat:
// galat classification se ya to panel hamesha ke liye band ho jata hai,
// ya dead panel par numbers jalte rehte hain.

test('423 deactivated = permanently dead', () => {
  const msg = "HTTP 423 The Firebase database 'x-default-rtdb' has been deactivated.";
  assert.equal(isDeadSourceError(msg), true);
  assert.equal(isRetryableSourceError(msg), false);
  assert.equal(classifyPanelError(msg), PANEL_STATE.DEAD_GONE);
});

test('401 permission denied = dead (auth mara hua)', () => {
  const msg = 'HTTP 401 Permission denied';
  assert.equal(isDeadSourceError(msg), true);
  assert.equal(classifyPanelError(msg), PANEL_STATE.DEAD_AUTH);
});

test('404 galat URL = dead', () => {
  assert.equal(isDeadSourceError('HTTP 404 Not Found'), true);
});

test('402 peak connections = TEMPORARY, dead nahi', () => {
  const msg = "HTTP 402 The Firebase database 'pani-1da70-default-rtdb' has reached its peak connections limit.";
  assert.equal(isDeadSourceError(msg), false, '402 ko dead maanna galat hai — DB theek hai');
  assert.equal(isRetryableSourceError(msg), true);
});

test('network glitch = retryable, dead nahi', () => {
  for (const msg of ['fetch failed', 'ETIMEDOUT', 'ECONNRESET', 'HTTP 503']) {
    assert.equal(isDeadSourceError(msg), false, msg);
    assert.equal(isRetryableSourceError(msg), true, msg);
  }
});

test('dead check retryable se pehle aata hai', () => {
  // 423 + "timeout" dono ho to permanent hi jeetega.
  const msg = 'HTTP 423 deactivated (timeout while reading)';
  assert.equal(isDeadSourceError(msg), true);
  assert.equal(isRetryableSourceError(msg), false);
});
