// ===== FIREBASE SOURCE HEALTH ===========================================
// Permanent vs temporary errors. Purane engine files hata rahe hain, isliye
// ye chhota classifier apna alag module hai — sirf naye system ka dependency.

// PERMANENT (30 min quarantine — retry se sirf numbers jalte hain):
//   423 = database deactivated
//   401/403 = permission denied / auth mara hua
//   404 = galat URL / node exist nahi karta
//
// ⚠️ 402 = "peak connections limit" — ye TEMPORARY hai! DB poori tarah theek
// hai, bas bahut connections khule hain. Ise dead maan lena galat tha: 800
// panels me se kai 402 dete hain, aur unhe 30 min ke liye band karne se
// OTP aana band ho jata tha. Aise panel ko reconnect-with-backoff chahiye.
const DEAD_SOURCE_RE = /\b(423|401|403|404)\b|deactivated|permission[_ ]denied/i;

// Temporary — retry karo, quarantine mat karo.
const RETRYABLE_RE = /\b(402|429|500|502|503|504)\b|peak connections|too many|timeout|ETIMEDOUT|ECONNRESET|fetch failed/i;

export function isRetryableSourceError(message) {
  const text = String(message || '');
  if (!text) return false;
  if (isDeadSourceError(text)) return false; // permanent pehle
  return RETRYABLE_RE.test(text);
}

export const RETRYABLE_BACKOFF_MS = 30_000;

export function isDeadSourceError(message) {
  const text = String(message || '');
  if (!text) return false;
  if (DEAD_SOURCE_RE.test(text)) return true;
  return /deactivated|permission[\s_-]*denied/i.test(text);
}

export const DEAD_SOURCE_QUARANTINE_MS = 30 * 60_000;

export const PANEL_STATE = Object.freeze({
  LIVE: 'live',
  EMPTY: 'empty',
  DEAD_AUTH: 'dead_auth',
  DEAD_GONE: 'dead_gone',
  UNREACHABLE: 'unreachable',
});

const AUTH_DEAD_RE = /\b(401|403)\b|permission[_ ]denied|unauthori[sz]ed|forbidden/i;
const GONE_RE = /\b(423|404)\b|deactivated|not found|no such/i;

export function classifyPanelError(message) {
  const text = String(message || '');
  if (!text) return PANEL_STATE.UNREACHABLE;
  if (GONE_RE.test(text)) return PANEL_STATE.DEAD_GONE;
  if (AUTH_DEAD_RE.test(text)) return PANEL_STATE.DEAD_AUTH;
  return PANEL_STATE.UNREACHABLE;
}
