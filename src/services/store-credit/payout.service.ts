import { prisma } from '../../lib/prisma';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { rupees } from '../money';
import { record } from '../audit';
import { shiftFor, cashFigures } from '../shifts';
import { call } from '../inventory-link/client';

/**
 * PAY STORE CREDIT OUT IN MONEY, AT THE TILL (3 Dec, owner: "do the recommended things").
 *
 * A customer given store credit on a return asks for the money instead. Only someone who may refund (a manager
 * or the owner) does it: turning credit into cash is the one thing the "credit goes back as credit" rule exists
 * to stop a cashier doing alone.
 *
 *   - A shop connected to Inventory: the balance is Inventory's, so Inventory pays it out (POST
 *     /pos/v1/credit/payout, its own payOut: the store-credit refund rows become money rows on the same bills,
 *     and its Day Book sees the money leave). Until Inventory has that door, the till says to do it there.
 *   - A shop with no Inventory: from the till's own ledger, with the same guarded update a spend uses.
 *   - Cash comes out of the drawer open at this counter, as a "cash out" the drawer count expects. UPI does not
 *     touch the drawer. The till sends Inventory no drawer event: its refund rows are the record there.
 *
 * One press, one pay-out: the once-key is kept on the ledger row (and is Inventory's idempotency key).
 */
/**
 * The drawer must hold what is handed over, as a plain "cash out" must (3 Dec hunt: a Rs 5,000 pay-out went
 * through from a drawer that should hold Rs 500, leaving it expecting minus Rs 4,500). The shift row is locked,
 * so two pay-outs at once each see the other, and a close does not count the drawer halfway through one.
 */
async function drawerHolds(tx: any, shiftId: string, paise: number) {
  const rows = await tx.$queryRaw`SELECT opening_cash_paise FROM shifts WHERE id = ${shiftId} AND closed_at IS NULL FOR UPDATE` as { opening_cash_paise: number }[];
  if (!rows[0]) throw conflict('The drawer was closed just now. Open it again, or pay it out by UPI.', { code: 'NO_SHIFT' });
  const { expectedPaise } = await cashFigures(tx, shiftId, Number(rows[0].opening_cash_paise));
  if (paise > expectedPaise) {
    throw conflict(expectedPaise <= 0
      ? 'The drawer should be empty, so no cash can come out of it. Pay it out by UPI.'
      : `Only ${rupees(expectedPaise)} should be in the drawer. Pay out less, pay it by UPI, or record any extra cash as cash in first.`,
    { code: 'MORE_THAN_DRAWER', drawerPaise: Math.max(0, expectedPaise) });
  }
}

type PayOutInput = { amountPaise: number; method: 'CASH' | 'UPI'; reference?: string | null; onceKey: string; counterId?: string | null };

/**
 * The same press twice AT ONCE (a retry, a double tap): both pass the "done already?" look, Inventory pays once
 * (same idempotency key), and the second write meets the first's once-key. That second one is the same pay-out,
 * answered as a repeat -- not a server error (3 Dec hunt).
 */
export async function payOutCredit(actor: Actor, customerId: string, input: PayOutInput) {
  try {
    return await payOutOnce(actor, customerId, input);
  } catch (error: any) {
    if (error?.code !== 'P2002') throw error;
    const done = await prisma.storeCreditEntry.findUnique({ where: { onceKey: `payout:${input.onceKey}` } });
    if (!done || done.clientId !== actor.clientId || done.customerId !== customerId) throw error;
    return { replayed: true, paidOutPaise: -done.amountPaise, balancePaise: done.balanceAfterPaise };
  }
}

async function payOutOnce(actor: Actor, customerId: string, input: PayOutInput) {
  if (actor.kind !== 'USER' || !may(actor, PERMISSIONS.REFUND)) {
    throw forbidden('A manager pays store credit out in money. Ask the manager or the owner.', { code: 'NOT_PERMITTED' });
  }
  const paise = input.amountPaise;
  if (!Number.isInteger(paise) || paise <= 0 || paise > 10_000_000) throw badRequest('Type the amount to pay out, in rupees.', { code: 'BAD_AMOUNT' });
  if (input.method !== 'CASH' && input.method !== 'UPI') throw badRequest('Pay it out in cash or by UPI.', { code: 'BAD_METHOD' });
  const reference = (input.reference ?? '').trim();
  if (input.method === 'UPI' && !reference) throw badRequest('Add the UPI reference of the money sent.', { code: 'REFERENCE_REQUIRED' });
  if (!/^[A-Za-z0-9-]{8,64}$/.test(input.onceKey ?? '')) throw badRequest('Reload the page and try again.', { code: 'BAD_KEY' });
  const onceKey = `payout:${input.onceKey}`;

  const done = await prisma.storeCreditEntry.findUnique({ where: { onceKey } });
  if (done) {
    if (done.clientId !== actor.clientId || done.customerId !== customerId) throw conflict('That pay-out key is already used. Try again.');
    return { replayed: true, paidOutPaise: -done.amountPaise, balancePaise: done.balanceAfterPaise };
  }

  const customer = await prisma.customer.findFirst({
    where: { id: customerId, clientId: actor.clientId, deletedAt: null }, select: { id: true, name: true, phone: true, storeCreditPaise: true }
  });
  if (!customer) throw notFound('That customer was not found.');

  // Cash comes out of a drawer: checked before Inventory is asked, so nothing is paid out that the drawer cannot show.
  const shiftId = input.method === 'CASH' ? await prisma.$transaction(tx => shiftFor(tx, actor, input.counterId ?? null)) : null;
  if (input.method === 'CASH' && !shiftId) {
    throw conflict('Open the drawer first: cash paid out comes out of it. Or pay it out by UPI.', { code: 'NO_SHIFT' });
  }
  // Before Inventory is asked: nothing is paid out there that this drawer cannot hand over.
  if (shiftId) await prisma.$transaction(tx => drawerHolds(tx, shiftId, paise));

  const link = await prisma.inventoryLink.findUnique({ where: { clientId: actor.clientId } });
  const how = input.method === 'CASH' ? 'cash' : 'UPI';
  const note = `Paid out in ${how}`;
  let balance: number;

  if (link?.connected) {
    const reply = await call(link, 'POST', '/credit/payout', {
      customerRef: customer.phone, amountPaise: paise, method: input.method, ...(reference ? { reference } : {}),
      idempotencyKey: input.onceKey, approvedBy: { name: actor.name ?? 'Manager' }
    }, 20_000);
    if (reply.kind === 'UNREACHABLE' || reply.status >= 500) throw conflict('Inventory did not answer, so nothing was paid out. Try again in a moment.', { code: 'INVENTORY_UNREACHABLE' });
    if (reply.status === 404 && !reply.body?.data?.answer) {
      throw conflict('Paying out from the till needs Inventory\'s next update. For now, pay it out in Inventory: the customer\'s page → Pay out in money.', { code: 'PAYOUT_NOT_AVAILABLE' });
    }
    const data = reply.body?.data ?? {};
    if (reply.status !== 200) throw conflict(String(data.detail ?? reply.body?.message ?? 'Inventory did not pay that out.'), { code: data.answer ?? 'PAYOUT_REFUSED' });
    balance = Number.isInteger(data.balancePaise) ? data.balancePaise : Math.max(0, customer.storeCreditPaise - paise);

    await prisma.$transaction(async tx => {
      // The till's copy follows Inventory's figure; the ledger row is the till's record of what it handed over.
      await tx.customer.update({ where: { id: customer.id }, data: { storeCreditPaise: Math.max(0, balance) } });
      await tx.storeCreditEntry.create({ data: { clientId: actor.clientId, customerId: customer.id, amountPaise: -paise, balanceAfterPaise: Math.max(0, balance), byId: actor.id, note, onceKey } });
      if (shiftId) await tx.cashMovement.create({ data: { clientId: actor.clientId, shiftId, direction: 'OUT', amountPaise: paise, reason: `Store credit paid out · ${customer.name ?? customer.phone.slice(-4)}`, byId: actor.id, onceKey } });
    });
  } else {
    balance = await prisma.$transaction(async tx => {
      if (shiftId) await drawerHolds(tx, shiftId, paise);
      const rows = await tx.$queryRaw<{ balance: number }[]>`
        UPDATE customers SET store_credit_paise = store_credit_paise - ${paise}, updated_at = (now() AT TIME ZONE 'UTC')
         WHERE id = ${customer.id} AND client_id = ${actor.clientId} AND deleted_at IS NULL AND store_credit_paise >= ${paise}
     RETURNING store_credit_paise AS balance`;
      if (!rows.length) {
        throw conflict(customer.storeCreditPaise > 0
          ? `This customer has only ${rupees(customer.storeCreditPaise)} of store credit.`
          : 'This customer has no store credit to pay out.', { code: 'NOT_ENOUGH_CREDIT', availablePaise: customer.storeCreditPaise });
      }
      const after = Number(rows[0].balance);
      await tx.storeCreditEntry.create({ data: { clientId: actor.clientId, customerId: customer.id, amountPaise: -paise, balanceAfterPaise: after, byId: actor.id, note, onceKey } });
      if (shiftId) await tx.cashMovement.create({ data: { clientId: actor.clientId, shiftId, direction: 'OUT', amountPaise: paise, reason: `Store credit paid out · ${customer.name ?? customer.phone.slice(-4)}`, byId: actor.id, onceKey } });
      return after;
    });
  }

  await record(actor, { action: 'credit.paid_out', subject: customer.id, detail: { amountPaise: paise, method: input.method, reference: reference || null, balancePaise: balance } });
  return { replayed: false, paidOutPaise: paise, balancePaise: balance };
}
