/**
 * A sent bill's WhatsApp status only ever moves forward (QUEUED < SENDING < SENT < DELIVERED < READ). FAILED and
 * EXPIRED are final, except that a later delivered/read tick proves it arrived after all. Used by the service's
 * events and by the polling fallback; kept on its own so neither imports the other (engineering audit, 7 Dec).
 */
export const RANK: Record<string, number> = { QUEUED: 0, SENDING: 1, SENT: 2, DELIVERED: 3, READ: 4 };
export const FINAL = new Set(['FAILED', 'EXPIRED']);

/** The status to move to, or null when the incoming tick changes nothing. */
export function nextStatus(current: string, incoming: string): string | null {
  if (incoming === current) return null;
  if (FINAL.has(incoming)) return FINAL.has(current) || (RANK[current] ?? -1) >= RANK.DELIVERED ? null : incoming;
  if (!(incoming in RANK)) return null;
  if (FINAL.has(current)) return RANK[incoming] >= RANK.DELIVERED ? incoming : null;
  return RANK[incoming] > (RANK[current] ?? -1) ? incoming : null;
}
