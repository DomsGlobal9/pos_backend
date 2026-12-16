/**
 * "An event was just written": for whoever wants to act on it at once (16 Dec, owner: a bill goes to Inventory the
 * moment it is saved, not at the next 15-second pass). The sender subscribes when the server starts its loop; a script
 * or a test that never starts it hears nothing, and sends only when it asks.
 *
 * Told while the bill's transaction is still open: the listener must wait for it to be saved (or rolled back) itself.
 * Its own file, so the events code does not import the sender, which imports what writes the events.
 */
type Listener = (clientId: string, eventId: string, eventType: string) => void;
let listener: Listener | null = null;

export function onEventSaved(l: Listener | null) { listener = l; }

export function eventSaved(clientId: string, eventId: string, eventType: string) {
  // Never lets the bill fail: whatever the listener does happens after, and on its own.
  try { listener?.(clientId, eventId, eventType); } catch { /* the 15-second pass still sends it */ }
}
