import { Prisma } from '@prisma/client';
import { known } from '../customers/current';
import { fanOut } from '../webhooks/endpoints.service';
import { eventSaved } from './saved';

/**
 * What happened, told to everyone who needs to know. MASTER §7, §5.7.
 *
 * Each sale, return and exchange writes ONE event, inside the SAME transaction that writes the
 * bill. That is the whole reliability story, and it is the reason this is an outbox rather than a
 * call to Inventory from the sale:
 *
 *   - a sale that rolls back takes its event with it -- nobody is ever told about a bill that does
 *     not exist
 *   - a sale that commits always has its event -- nothing depends on a network call succeeding
 *     at the moment a customer is standing at the counter
 *   - a replayed sale (same once-key) writes nothing, because it never reaches this code again
 *
 * Delivery -- to Inventory (Phase 8, once its intake exists) and to a shop's own software (Phase
 * 12) -- reads these rows afterwards, retries safely, and never blocks the till.
 *
 * PUBLIC IDENTITIES ONLY. Invoice and credit-note numbers, item codes, phone numbers. Never our
 * uuids: a receiver's database must not be coupled to our primary keys (MASTER §3).
 *
 * AN EXCHANGE IS ONE EVENT, `sale.exchanged`, carrying both what came back and what went out. It
 * is deliberately NOT also a `sale.returned` plus a `sale.completed`: a stock consumer that handled
 * all three would move the same pieces twice.
 */

type Tx = Prisma.TransactionClient;

export const EVENT_VERSION = 1;

export type EventType = 'sale.completed' | 'sale.returned' | 'sale.exchanged' | 'payment.updated' | 'order.written_off' | 'order.handed_over' | 'day.closed';

/**
 * One event, and a notice queued for each of the shop's own webhooks that wants it (POS-WEB-001) --
 * all in the caller's transaction, so a bill that rolls back tells nobody anything.
 */
async function write(tx: Tx, clientId: string, eventType: EventType, payload: Record<string, unknown>, invoiceNo: string | null) {
  const event = await tx.webhookEvent.create({
    data: {
      clientId,
      eventType,
      eventVersion: EVENT_VERSION,
      invoiceNo,
      payload: payload as Prisma.InputJsonValue
    },
    select: { id: true }
  });
  await fanOut(tx, clientId, event.id, eventType);
  eventSaved(clientId, event.id, eventType);
}

/**
 * Money that arrived after the bill: a UPI confirmed on "Payments to check", a kept order's balance.
 * Only money actually in (COLLECTED) -- a payment still being checked is not takings until it is,
 * and one that never arrives was never counted, so there is nothing to take back.
 *
 * Each line is the money that moved NOW, not a new total (Inventory's shape, commit a265668). The
 * key is one per collection and never reused: Inventory answers a reused key ALREADY_APPLIED, which
 * would lose the second collection.
 */
export async function paymentUpdated(
  tx: Tx, clientId: string, saleId: string, key: string,
  payments: { method: string; amountPaise: number; reference?: string | null; status?: string }[]
) {
  const money = payments.filter(p => (!p.status || p.status === 'COLLECTED') && p.amountPaise !== 0);
  if (money.length === 0) return;
  const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, select: { invoiceNo: true } });
  await write(tx, clientId, 'payment.updated', {
    invoiceNo: sale.invoiceNo,
    idempotencyKey: `${sale.invoiceNo}:pay:${key}`,
    occurredAt: new Date().toISOString(),
    payments: money.map(p => ({ method: p.method, amountPaise: p.amountPaise, ...(p.reference ? { reference: p.reference } : {}) }))
  }, sale.invoiceNo);
}

/**
 * Owed money the shop gave up on (Inventory's shape, agreed 8 Oct). Not money: Inventory lowers the
 * order's due by it without a payment row or day-book cash. One key per write-off; money collected
 * later goes as an ordinary payment.updated, which Inventory also takes off the written-off amount.
 */
export async function orderWrittenOff(
  tx: Tx, clientId: string, invoiceNo: string, key: string, amountPaise: number, reason: string, by: string | null
) {
  await write(tx, clientId, 'order.written_off', {
    invoiceNo,
    idempotencyKey: `${invoiceNo}:off:${key}`,
    occurredAt: new Date().toISOString(),
    amountPaise,
    reason: reason.slice(0, 500),
    ...(by ? { by: by.slice(0, 120) } : {})
  }, invoiceNo);
}

/**
 * A kept order handed over (23 Oct; Inventory's KEEP_FOR_CUSTOMER, and Finance's advance -> sale). The
 * money still moves only through payment.updated; duePaise is what was owed as the goods left.
 */
export async function orderHandedOver(tx: Tx, clientId: string, invoiceNo: string, handedOverAt: Date, duePaise: number) {
  await write(tx, clientId, 'order.handed_over', {
    invoiceNo,
    handedOverAt: handedOverAt.toISOString(),
    duePaise: Math.max(0, duePaise)
  }, invoiceNo);
}

/**
 * The day is closed: its figures, for an accountant's software. POS-API-007, POS-WEB-001.
 * `date` is the trading day (YYYY-MM-DD, shop time); amounts in paise.
 */
export async function dayClosed(tx: Tx, clientId: string, date: string, figures: Record<string, unknown>) {
  await write(tx, clientId, 'day.closed', { date, ...figures }, null);
}

const LINE_SELECT = {
  qty: true, description: true, hsn: true, unitPricePaise: true, discountPaise: true,
  taxRate: true, taxPaise: true, lineTotalPaise: true, appliedOffers: true,
  item: { select: { code: true } }
} as const;

type SaleLineRow = Prisma.SaleLineGetPayload<{ select: typeof LINE_SELECT }>;

const saleLine = (l: SaleLineRow) => ({
  itemCode: l.item?.code ?? null,
  description: l.description,
  hsn: l.hsn,
  qty: l.qty,
  unitPricePaise: l.unitPricePaise,
  discountPaise: l.discountPaise,
  taxRate: l.taxRate,
  taxPaise: l.taxPaise,
  lineTotalPaise: l.lineTotalPaise,
  // The offers that made this line's price, as the quote gave them (contract §4.1). Absent on a plain line.
  ...(Array.isArray(l.appliedOffers) && l.appliedOffers.length ? { offers: l.appliedOffers } : {})
});

/**
 * The customer as Inventory reads it. On a B2B tax invoice it carries the buyer AS ISSUED -- the name,
 * GSTIN and address frozen on the bill -- so Inventory's "Bill to" matches the paper. On any other
 * bill gstin and address are left out entirely (Inventory, 7 Oct: absent, never null or "").
 */
function customerBlock(s: { customer: { name: string | null; phone: string } | null; buyerName: string | null; buyerGstin: string | null; buyerAddress: string | null }, agreed = false) {
  const customer = known(s.customer);
  if (!customer) return null;
  // Said yes to WhatsApp offers at this bill (12 Nov, owner; Inventory's customers.whatsapp_offers).
  // Only ever true, and only on the bill it was ticked at, so a no set later in Inventory stays.
  const offers = agreed ? { whatsappOffers: true } : {};
  // A bill made out to the buyer (B2B, or a Rs 50,000+ consumer bill under rule 46) sends them as printed.
  if (!s.buyerGstin && !s.buyerAddress) return { name: customer.name, phone: customer.phone, ...offers };
  return {
    name: s.buyerName ?? customer.name, phone: customer.phone, ...offers,
    ...(s.buyerGstin ? { gstin: s.buyerGstin } : {}),
    ...(s.buyerAddress ? { address: s.buyerAddress } : {})
  };
}

/**
 * Did the customer say yes to offers at this bill? Yes when they have agreed and no other bill of
 * theirs came between the yes and this one: the tick is made in the customer box just before the bill.
 */
async function agreedAt(tx: Tx, saleId: string, s: { customerId: string | null; createdAt: Date; customer: { marketingConsent: boolean; consentAt: Date | null } | null }) {
  const at = s.customer?.consentAt;
  if (!s.customerId || !s.customer?.marketingConsent || !at || at > s.createdAt) return false;
  const between = await tx.sale.findFirst({ where: { customerId: s.customerId, id: { not: saleId }, createdAt: { gte: at, lte: s.createdAt } }, select: { id: true } });
  return !between;
}

async function loadSale(tx: Tx, saleId: string) {
  return tx.sale.findUniqueOrThrow({
    where: { id: saleId },
    select: {
      invoiceNo: true, financialYear: true, createdAt: true, kind: true, fulfilment: true, promisedAt: true,
      subtotalPaise: true, discountPaise: true, taxPaise: true, roundOffPaise: true, totalPaise: true,
      counter: { select: { name: true } },
      cashier: { select: { name: true } },
      customerId: true,
      customer: { select: { phone: true, name: true, marketingConsent: true, consentAt: true } },
      buyerName: true, buyerGstin: true, buyerAddress: true,
      lines: { select: LINE_SELECT },
      payments: { select: { method: true, amountPaise: true, status: true, holdId: true, qrId: true, reference: true } }
    }
  });
}

/** sale.completed -- a bill. Written by writeSale, except for the new bill of an exchange. */
export async function saleCompleted(tx: Tx, clientId: string, saleId: string, priced: { quoteId?: string | null; couponCode?: string | null } = {}) {
  const s = await loadSale(tx, saleId);
  await write(tx, clientId, 'sale.completed', {
    invoiceNo: s.invoiceNo,
    // The Inventory quote this bill was built from, and the code used, when there was one. §9.
    ...(priced.quoteId ? { quoteId: priced.quoteId } : {}),
    ...(priced.couponCode ? { couponCode: priced.couponCode } : {}),
    financialYear: s.financialYear,
    occurredAt: s.createdAt.toISOString(),
    counter: s.counter.name,
    cashier: s.cashier?.name ?? null,
    // A kept order is sold at creation: the pieces are the customer's, even while still in the shop.
    kind: s.kind,
    fulfilment: s.fulfilment,
    // The collection date a kept order was promised for (23 Oct, Inventory's KEEP_FOR_CUSTOMER).
    promisedAt: s.promisedAt ? s.promisedAt.toISOString() : null,
    customerRef: known(s.customer)?.phone ?? null,
    // For Inventory's own customer record (contract §4.1, Q6). Its outside-customer rule may drop
    // a phone it already has on someone else -- that is correct there, not a mismatch here.
    customer: customerBlock(s, await agreedAt(tx, saleId, s)),
    lines: s.lines.map(saleLine),
    totals: {
      subtotalPaise: s.subtotalPaise, discountPaise: s.discountPaise, taxPaise: s.taxPaise,
      roundOffPaise: s.roundOffPaise, totalPaise: s.totalPaise
    },
    payments: s.payments.map(p => ({ method: p.method, amountPaise: p.amountPaise, status: p.status, ...(p.reference ? { reference: p.reference } : {}), ...(p.holdId ? { holdId: p.holdId } : {}), ...(p.qrId ? { qrId: p.qrId } : {}) }))
  }, s.invoiceNo);
}

async function loadReturn(tx: Tx, returnId: string) {
  return tx.return.findUniqueOrThrow({
    where: { id: returnId },
    select: {
      creditNoteNo: true, createdAt: true, reason: true, totalPaise: true, taxPaise: true, roundOffPaise: true, pointsBack: true, pointsBackPaise: true,
      originalSale: { select: { invoiceNo: true } },
      customer: { select: { phone: true } },
      exchangeSaleId: true,
      lines: {
        select: {
          qty: true, amountPaise: true, taxPaise: true,
          saleLine: { select: { description: true, hsn: true, taxRate: true, item: { select: { code: true } } } }
        }
      },
      refunds: { select: { method: true, amountPaise: true, reference: true } }
    }
  });
}

const returnedLine = (l: Awaited<ReturnType<typeof loadReturn>>['lines'][number]) => ({
  itemCode: l.saleLine.item?.code ?? null,
  description: l.saleLine.description,
  hsn: l.saleLine.hsn,
  qty: l.qty,
  taxRate: l.saleLine.taxRate,
  amountPaise: l.amountPaise,
  taxPaise: l.taxPaise
});

/** sale.returned -- a credit note that was not part of an exchange. */
export async function saleReturned(tx: Tx, clientId: string, returnId: string) {
  const r = await loadReturn(tx, returnId);
  await write(tx, clientId, 'sale.returned', {
    creditNoteNo: r.creditNoteNo,
    originalInvoiceNo: r.originalSale.invoiceNo,
    occurredAt: r.createdAt.toISOString(),
    reason: r.reason,
    customerRef: known(r.customer)?.phone ?? null,
    lines: r.lines.map(returnedLine),
    totals: { totalPaise: r.totalPaise, taxPaise: r.taxPaise, roundOffPaise: r.roundOffPaise },
    refunds: r.refunds.map(x => ({ method: x.method, amountPaise: x.amountPaise, reference: x.reference ?? null })),
    ...(r.pointsBack ? { pointsRefunded: r.pointsBack } : {})
  }, r.creditNoteNo);
}

/**
 * sale.exchanged -- the credit note and the new bill as ONE event.
 *
 * `returned` is what came back into the shop; `taken` is what went out. `differencePaise` is what
 * the customer paid on top (positive) or was given back (negative).
 */
export async function saleExchanged(tx: Tx, clientId: string, returnId: string, extra: { quoteId?: string | null } = {}) {
  const r = await loadReturn(tx, returnId);
  if (!r.exchangeSaleId) throw new Error('saleExchanged called for a return that is not an exchange');
  const s = await loadSale(tx, r.exchangeSaleId);
  await write(tx, clientId, 'sale.exchanged', {
    creditNoteNo: r.creditNoteNo,
    originalInvoiceNo: r.originalSale.invoiceNo,
    newInvoiceNo: s.invoiceNo,
    // The quote whose offers the new goods took (12 Oct); Inventory claims it for the new bill.
    ...(extra.quoteId ? { quoteId: extra.quoteId } : {}),
    occurredAt: r.createdAt.toISOString(),
    reason: r.reason,
    counter: s.counter.name,
    customerRef: known(s.customer)?.phone ?? known(r.customer)?.phone ?? null,
    customer: customerBlock(s, await agreedAt(tx, r.exchangeSaleId, s)),
    returned: r.lines.map(returnedLine),
    taken: s.lines.map(saleLine),
    // What came back pays only its money share; a points share goes back as points.
    creditPaise: r.totalPaise - r.pointsBackPaise,
    newTotalPaise: s.totalPaise,
    // The new bill's round-off (12 Oct: Rs 11,699.10 less Rs 2,700 was taken as Rs 8,999; without it
    // Inventory saw 10 paise still due).
    totals: { roundOffPaise: s.roundOffPaise ?? 0 },
    differencePaise: s.totalPaise - (r.totalPaise - r.pointsBackPaise),
    ...(r.pointsBack ? { pointsRefunded: r.pointsBack } : {}),
    payments: s.payments.filter(p => p.method !== 'EXCHANGE').map(p => ({ method: p.method, amountPaise: p.amountPaise, status: p.status, ...(p.reference ? { reference: p.reference } : {}), ...(p.holdId ? { holdId: p.holdId } : {}), ...(p.qrId ? { qrId: p.qrId } : {}) })),
    refunds: r.refunds.filter(x => x.method !== 'EXCHANGE').map(x => ({ method: x.method, amountPaise: x.amountPaise, reference: x.reference ?? null }))
  }, r.creditNoteNo);
}
