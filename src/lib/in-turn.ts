/**
 * One at a time for the same thing, in the order they came; different things do not wait for each other.
 *
 * 10 Dec: Inventory's switch, its key doctor and the Console can call POS's door for one client at the same moment.
 * Each call reads what is there and then acts on it, with a call to Inventory in between, so two that overlapped
 * undid each other: switching a client off while an older "on" was still running left the shop ON.
 *
 * `names` is everything the work touches (a shop's old and new id). It waits for whoever holds any of them; since a
 * caller joins all its lines in one step, two callers can never each wait for the other. Within this server: while a
 * deploy swaps servers, for about a minute, two calls could still meet on different ones.
 */
const tails = new Map<string, Promise<unknown>>();

export async function inTurn<T>(names: string[], work: () => Promise<T>): Promise<T> {
  const keys = [...new Set(names.filter(Boolean))];
  const ahead = Promise.allSettled(keys.map(k => tails.get(k)));
  const mine = ahead.then(work);
  const done = mine.then(() => undefined, () => undefined);
  for (const k of keys) tails.set(k, done);
  try { return await mine; }
  finally { for (const k of keys) if (tails.get(k) === done) tails.delete(k); }
}
