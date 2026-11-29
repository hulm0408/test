// ===== FIREBASE SOURCE HEALTH ===========================================
// Permanent vs temporary errors. Purane engine files hata rahe hain, isliye
// ye chhota classifier apna alag module hai — sirf naye system ka dependency.

// 423 = deactivated, 401/402/403 = auth/quota/permission. Ye PERMANENT hain:
// retry karne se sirf numbers jalte hain.
const DEAD_SOURCE_RE = /\b(423|deactivated|permission[_ ]denied|402|401|403)\b|firebase\s+(423|401|402|403)\b/i;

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
