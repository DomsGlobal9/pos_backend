/**
 * What the till sends goes at once: a bill is handed to Inventory and CRM as soon as it is saved, not on the next
 * pass. Kept apart from live.service (the screens' messages), which nearly every service imports: the senders
 * import notify, so notify's file must not import the senders (engineering audit, 7 Dec: a 6-file import cycle).
 */
import { prisma } from '../../lib/prisma';
import { drain } from '../inventory-link/delivery.service';
import { sendCrm } from '../crm/crm.service';
import { notify } from './live.service';

const sending = new Set<string>();
const sendAgain = new Set<string>();

/** Send this shop's waiting news now: to Inventory, then to CRM. Never two at once for one shop. */
export function sendNow(clientId: string) {
  if (sending.has(clientId)) { sendAgain.add(clientId); return; }
  sending.add(clientId);
  void (async () => {
    try {
      const link = await prisma.inventoryLink.findUnique({ where: { clientId }, select: { connected: true, blockedSequence: true } });
      if (link?.connected && link.blockedSequence === null) {
        const r = await drain(clientId, 20);
        if (r.sent) notify(clientId, 'inventory-link');
      }
      for (let i = 0; i < 3; i++) {
        const c = await sendCrm(clientId);
        if (c.sent || c.setAside) notify(clientId, 'inventory-link');
        if (c.outcome !== 'SENT' && c.outcome !== 'SET_ASIDE') break;
      }
    } catch (error) {
      // The timed passes pick it up; a failed instant send loses nothing.
      console.error(`[live] sending now for ${clientId} failed:`, (error as Error).message);
    } finally {
      sending.delete(clientId);
      if (sendAgain.delete(clientId)) sendNow(clientId);
    }
  })();
}
