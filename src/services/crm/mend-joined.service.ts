import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { systemActor } from '../../types/actor';
import { record } from '../audit';
import { notify } from '../live/live.service';
import { walletIsInventorys } from '../inventory-link/holds.service';
import { takeCustomers, whenTillsAreDone } from '../customers/current';
import { moveOnto, Moved } from './events.service';

/**
 * BILLS AND STORE CREDIT LEFT ON A CUSTOMER WHO WAS JOINED INTO ANOTHER (10 Dec).
 *
 * From 19 Nov to 10 Dec a till serving somebody at the moment CRM joined them into another record saved to the joined
 * one: the bill, or the store credit, stayed where no screen shows it and the customer could not spend it. Nothing
 * new is left there now (customers/current.ts, holdCustomer). This brings home what already was.
 *
 * - One join at a time: somebody joined into B, and B into C, goes to B and then to C, and each join's own record gets
 *   what was moved for it -- so CRM undoing either one still puts everything back.
 * - A shop connected to Inventory: its store credit and points are Inventory's, which joins them itself. The figure
 *   here is only a copy, and adding a copy to a copy would invent money. There the bills move and the money does not.
 * - Found nothing: does nothing. Safe to run again, and at the same time on two servers.
 */
export async function mendJoined(onlyShop?: string): Promise<{ customers: number; bills: number; returns: number; creditPaise: number }> {
  const sum = { customers: 0, bills: 0, returns: 0, creditPaise: 0 };
  const wallet = new Map<string, boolean>();
  // Each pass moves everything one join along; a chain of joins is followed as far as tills follow one.
  for (let pass = 0; pass < 5; pass++) {
    let moved = 0;
    for (const s of await stranded(onlyShop)) {
      if (!wallet.has(s.clientId)) wallet.set(s.clientId, await walletIsInventorys(s.clientId));
      try {
        const m = await whenTillsAreDone(tx => bringHome(tx, s.clientId, s.id, !wallet.get(s.clientId)));
        if (!m) continue;
        moved++;
        sum.customers++; sum.bills += m.sales.length; sum.returns += m.returns.length; sum.creditPaise += m.creditPaise;
        notify(s.clientId, 'customers', 'sales');
      } catch (error) {
        // One that will not move (a till busy with them for seconds on end) never holds up the rest: the next run has it.
        console.error(`[crm] could not bring home what was left on a joined customer (${s.clientId}):`, (error as Error).message);
      }
    }
    if (!moved) break;
  }
  return sum;
}

/** Joined customers who still have something that can move: never those left alone on purpose, who would fill the list. */
async function stranded(onlyShop?: string) {
  const shop = onlyShop ? Prisma.sql`AND c.client_id = ${onlyShop}` : Prisma.empty;
  return prisma.$queryRaw<{ id: string; clientId: string }[]>`
    SELECT c.id, c.client_id AS "clientId" FROM customers c
      JOIN customers k ON k.id = c.merged_into_id AND k.deleted_at IS NULL
     WHERE c.merged_into_id IS NOT NULL AND c.deleted_at IS NULL ${shop}
       AND (((c.store_credit_paise > 0 OR c.loyalty_points > 0) AND NOT EXISTS (SELECT 1 FROM inventory_links l WHERE l.client_id = c.client_id AND l.connected))
            OR EXISTS (SELECT 1 FROM sales s WHERE s.customer_id = c.id)
            OR EXISTS (SELECT 1 FROM returns r WHERE r.customer_id = c.id)
            OR EXISTS (SELECT 1 FROM held_bills h WHERE h.client_id = c.client_id AND h.payload->'customer'->>'id' = c.id))
     ORDER BY c.created_at LIMIT 500`;
}

async function bringHome(tx: Prisma.TransactionClient, clientId: string, id: string, money: boolean): Promise<Moved | null> {
  const first = await tx.customer.findFirst({ where: { id, clientId }, select: { mergedIntoId: true } });
  if (!first?.mergedIntoId) return null;                     // undone in CRM since: theirs again
  await takeCustomers(tx, clientId, [id, first.mergedIntoId]);
  // Read again now that both are held.
  const d = await tx.customer.findFirst({ where: { id, clientId, deletedAt: null }, select: { id: true, mergedIntoId: true, storeCreditPaise: true, loyaltyPoints: true } });
  const kept = d?.mergedIntoId === first.mergedIntoId ? await tx.customer.findFirst({ where: { id: first.mergedIntoId, clientId, deletedAt: null }, select: { id: true } }) : null;
  if (!d || !kept) return null;                              // the one they were joined into has been erased: left alone
  const m = await moveOnto(tx, clientId, d, kept.id, money);
  if (!m.sales.length && !m.returns.length && !m.heldBills.length && !m.creditPaise && !m.points) return null;

  // Onto the join's own record, or undoing the join would leave these behind.
  const join = await tx.crmCustomerMerge.findFirst({ where: { clientId, droppedCustomerId: d.id, keptCustomerId: kept.id, undoneAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true, moved: true } });
  if (join) {
    const was = (join.moved ?? {}) as Partial<Moved> & Record<string, unknown>;
    await tx.crmCustomerMerge.update({ where: { id: join.id }, data: { moved: {
      ...was, sales: [...(was.sales ?? []), ...m.sales], returns: [...(was.returns ?? []), ...m.returns], heldBills: [...(was.heldBills ?? []), ...m.heldBills],
      creditPaise: (was.creditPaise ?? 0) + m.creditPaise, points: (was.points ?? 0) + m.points
    } as Prisma.InputJsonValue } });
  }
  await record(systemActor(clientId), { action: 'customer.merged', subject: kept.id, detail: { by: 'POS, bringing over what was left behind', droppedCustomerId: d.id, sales: m.sales.length, returns: m.returns.length, creditPaise: m.creditPaise, points: m.points } });
  return m;
}

let started = false;
/** Three minutes after the server starts (a deploy's old server is gone by then), and once a day. */
export function startMendJoined(firstMs = 3 * 60_000, everyMs = 24 * 60 * 60_000) {
  if (started) return;
  started = true;
  const pass = () => mendJoined()
    .then(r => { if (r.customers) console.log(`[crm] brought home what was left on ${r.customers} joined customers: ${r.bills} bills, ${r.returns} returns, Rs ${r.creditPaise / 100} of store credit`); })
    .catch(e => console.error('[crm] looking for what was left on joined customers failed:', (e as Error).message));
  setTimeout(pass, firstMs).unref();
  setInterval(pass, everyMs).unref();
}
