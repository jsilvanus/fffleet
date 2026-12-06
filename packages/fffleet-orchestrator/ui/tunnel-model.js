// Pure helpers for the worker tunnels table (no DOM), so they can be tested in Node. Loaded by app.js.

/**
 * What the table shows for one enrolment from GET /v1/tunnels.
 * `status` is the one word the operator needs: revoked beats everything, then connected, then offline.
 * Only a non-revoked enrolment can be revoked from the page.
 * @param {{ id: string, port: number, fingerprint: string, keyExpiresAt: string, keyExpired: boolean, graceUntil: string | null, revoked: boolean, createdAt: string, connected: boolean }} t
 */
export function describeTunnel(t) {
  let status;
  if (t.revoked) status = 'revoked';
  else if (t.connected) status = 'connected';
  else status = 'offline';
  return {
    id: t.id,
    port: t.port,
    fingerprint: t.fingerprint,
    status,
    keyExpires: t.keyExpired ? `expired ${formatTime(t.keyExpiresAt)}` : formatTime(t.keyExpiresAt),
    revocable: !t.revoked,
  };
}

/** Short local time for the table; falls back to the raw value if it is not a date. */
export function formatTime(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}
