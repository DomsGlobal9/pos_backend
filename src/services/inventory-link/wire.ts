import { Prisma } from '@prisma/client';
/**
 * The POS's outbox event, in the shape Inventory's POS endpoint reads. Contract §4 (as built,
 * Inventory commit e0ca93a -- found by the first real end-to-end run on 27 Sep).
 *
 * The outbox keeps the POS's own canonical event (MASTER §7), because a shop's own software will
 * read the same rows in Phase 12. Inventory is one consumer, and this is its dialect:
 *
 *   - FLAT, with `kind` -- not an envelope with `eventType` and `payload`
 *   - tax as basis points (`taxRateBps`, 500 = 5%) -- the POS line carries a percent
 *   - a return names the bill it reverses as `againstInvoiceNo`, and each line's worth as
 *     `lineTotalPaise`
 *   - an exchange is keyed `exchangeNo` (the new bill) and its outgoing lines are `sold`, not
 *     `taken`
 *
 * Payments: only money actually in (COLLECTED). A UPI still being checked is not takings until it
 * is -- and a payment's later life (a balance collected, a check resolved) is a `payment.updated`
 * event that does not exist yet (open item in the contract).
 */

/*
 * The till's events as stored (the outbox's JSON), read back here (engineering audit, 7 Dec 2026: was any).
 * Only what this file reads; an event carries more, which Inventory does not take.
 */
interface StoredLine {
  itemCode?: string; qty: number; lineTotalPaise?: number; amountPaise?: number; unitPricePaise?: number;
  discountPaise?: number; taxRate?: number | string | null; taxPaise?: number;
  offers?: { offerId: string; discountPaise: number }[];
}
interface StoredRefund { method: string; amountPaise: number; reference?: string | null }
interface StoredPayment { method: string; amountPaise: number; status?: string; reference?: string | null; holdId?: string | null; qrId?: string | null }
/** An outbox event as stored: the fields Inventory's dialect is built from. Others pass through on unknown kinds. */
export interface StoredEvent {
  invoiceNo?: string; quoteId?: string | null; couponCode?: string | null; occurredAt?: string;
  customer?: unknown; fulfilment?: string; promisedAt?: string | null;
  lines?: StoredLine[]; returned?: StoredLine[]; taken?: StoredLine[];
  totals?: { roundOffPaise?: number }; payments?: StoredPayment[]; refunds?: StoredRefund[];
  handedOverAt?: string; duePaise?: number; creditNoteNo?: string; originalInvoiceNo?: string; newInvoiceNo?: string;
  differencePaise?: number; idempotencyKey?: string; amountPaise?: number; reason?: string; by?: unknown;
  [other: string]: unknown;
}
type Refunds = { refund?: { method: string; reference?: string }; refunds?: { method: string; amountPaise: number; reference?: string }[] };

const line = (l: StoredLine) => ({
  itemCode: l.itemCode,
  qty: l.qty,
  lineTotalPaise: l.lineTotalPaise ?? l.amountPaise,
  ...(l.unitPricePaise !== undefined ? { unitPricePaise: l.unitPricePaise } : {}),
  ...(l.discountPaise !== undefined ? { discountPaise: l.discountPaise } : {}),
  ...(l.taxRate !== undefined && l.taxRate !== null ? { taxRateBps: Math.round(Number(l.taxRate) * 100) } : {}),
  ...(l.taxPaise !== undefined ? { taxPaise: l.taxPaise } : {}),
  ...(Array.isArray(l.offers) && l.offers.length ? { offers: l.offers.map(o => ({ offerId: o.offerId, discountPaise: o.discountPaise })) } : {})
});

/**
 * How the money went back, in Inventory's words (Inventory, 27 Sep): its day book shows refunds by
 * method, so a UPI refund filed as cash would make a drawer count wrong. One `refund` -- the largest,
 * when a refund was split -- plus the whole list. Store credit is Inventory's CREDIT; the part of an
 * exchange settled by the new goods is not money and is left out.
 */
// VOUCHER (16 Oct): back onto the gift voucher(s) that paid the bill; Inventory finds which.
const REFUND: Record<string, string> = { CASH: 'CASH', UPI: 'UPI', CARD: 'CARD', STORE_CREDIT: 'CREDIT', VOUCHER: 'VOUCHER' };
function exchangeRefundOf(refunds: StoredRefund[] | undefined): Refunds {
  const base: Refunds = refundOf(refunds);
  if (!base.refunds) return base;
  const money = base.refunds.filter(r => r.method !== 'CREDIT').sort((a, b) => b.amountPaise - a.amountPaise)[0];
  return money ? { ...base, refund: { method: money.method, ...(money.reference ? { reference: money.reference } : {}) } } : base;
}

function refundOf(refunds: StoredRefund[] | undefined): Refunds {
  const list = (refunds ?? [])
    .filter(r => REFUND[r.method] && r.amountPaise > 0)
    .map(r => ({ method: REFUND[r.method], amountPaise: r.amountPaise, ...(r.reference ? { reference: r.reference } : {}) }));
  if (list.length === 0) return {};
  const main = [...list].sort((a, b) => b.amountPaise - a.amountPaise)[0];
  return { refund: { method: main.method, ...(main.reference ? { reference: main.reference } : {}) }, refunds: list };
}

const collected = (payments: StoredPayment[] | undefined) =>
  (payments ?? []).filter(p => !p.status || p.status === 'COLLECTED').map(p => ({ method: p.method, amountPaise: p.amountPaise, ...(p.reference ? { reference: p.reference } : {}), ...(p.holdId ? { holdId: p.holdId } : {}), ...(p.qrId ? { qrId: p.qrId } : {}) }));

/** "YYYY-MM-DD" in the shop's time, for a date stored at local midnight. */
const localDay = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export function toInventory(eventType: string, stored: StoredEvent | Prisma.JsonValue): Record<string, unknown> {
  // The outbox's JSON is what events.service wrote: read back as the event it is -- the one place this is said.
  const payload = (stored ?? {}) as StoredEvent;
  if (eventType === 'sale.completed') {
    return {
      kind: 'sale.completed',
      invoiceNo: payload.invoiceNo,
      ...(payload.quoteId ? { quoteId: payload.quoteId } : {}),
      ...(payload.couponCode ? { couponCode: payload.couponCode } : {}),
      occurredAt: payload.occurredAt,
      customer: payload.customer ?? null,
      // Kept for the customer, or taken now (23 Oct): Inventory filed every till bill as TAKEN_NOW.
      // A credit sale's goods leave at once, so it is TAKEN_NOW; only a kept order still waiting is kept.
      handover: payload.fulfilment === 'WAITING' || payload.fulfilment === 'READY' ? 'KEEP_FOR_CUSTOMER' : 'TAKEN_NOW',
      promisedAt: typeof payload.promisedAt === 'string' ? localDay(payload.promisedAt) : null,
      lines: (payload.lines ?? []).map(line),
      totals: { roundOffPaise: payload.totals?.roundOffPaise ?? 0 },
      payments: collected(payload.payments)
    };
  }
  if (eventType === 'order.handed_over') {
    return { kind: 'order.handed_over', invoiceNo: payload.invoiceNo, handedOverAt: payload.handedOverAt, duePaise: payload.duePaise ?? 0 };
  }
  if (eventType === 'sale.returned') {
    return {
      kind: 'sale.returned',
      creditNoteNo: payload.creditNoteNo,
      againstInvoiceNo: payload.originalInvoiceNo,
      occurredAt: payload.occurredAt,
      lines: (payload.lines ?? []).map(line),
      totals: { roundOffPaise: payload.totals?.roundOffPaise ?? 0 },
      ...refundOf(payload.refunds)
    };
  }
  if (eventType === 'sale.exchanged') {
    /*
     * An exchange's leftover is split by INVENTORY (3 Dec): it reads the one `refund.method` and works its own
     * store-credit share on the rest (pos-exchange.service). So the method sent is the way the cashier gave
     * money back -- never the till's own store-credit line, which "largest" could pick when the two are equal,
     * and Inventory would then have given the whole leftover as credit.
     */
    return {
      kind: 'sale.exchanged',
      creditNoteNo: payload.creditNoteNo,
      againstInvoiceNo: payload.originalInvoiceNo,
      newInvoiceNo: payload.newInvoiceNo,
      ...(payload.quoteId ? { quoteId: payload.quoteId } : {}),
      occurredAt: payload.occurredAt,
      customer: payload.customer ?? null,
      /*
       * `exchangeNo` and `sold` are Inventory's names, and neither is in the contract (§4.3 says
       * `taken`, idempotent on creditNoteNo). Found 5 Oct by reading Inventory's own code: without
       * exchangeNo it answers BAD_PAYLOAD, which stops the shop's queue at the first exchange and
       * every sale behind it. Both suites missed it -- the POS's stand-in waved any `kind` through
       * and Inventory's suite sends its own names.
       *
       * The NEW bill is the number sent, not the credit note: Inventory files the order it creates
       * under `externalOrderId = exchangeNo`, so newInvoiceNo keeps a payment.updated collected
       * later against that bill able to find its order. delivery.service asks /events/status for
       * the same number.
       */
      exchangeNo: payload.newInvoiceNo,
      returned: (payload.returned ?? []).map(line),
      sold: (payload.taken ?? []).map(line),
      // As on sale.completed (Inventory, 12 Oct): the new bill's round-off.
      totals: { roundOffPaise: payload.totals?.roundOffPaise ?? 0 },
      differencePaise: payload.differencePaise,
      payments: collected(payload.payments),
      // New goods cheaper than what came back: the rest was given back, and how.
      ...exchangeRefundOf(payload.refunds)
    };
  }
  if (eventType === 'payment.updated') {
    // Inventory takes CASH, UPI, CARD, POINTS, CREDIT, and BANK_TRANSFER / CHEQUE once arrived or
    // cleared (10 Oct). A line in anything else is not money it counts (BALANCE and EXCHANGE are
    // bookkeeping) and is left out.
    const methods = ['CASH', 'UPI', 'CARD', 'POINTS', 'CREDIT', 'BANK_TRANSFER', 'CHEQUE'];
    return {
      kind: 'payment.updated',
      invoiceNo: payload.invoiceNo,
      idempotencyKey: payload.idempotencyKey,
      occurredAt: payload.occurredAt,
      payments: (payload.payments ?? []).filter(p => methods.includes(p.method))
    };
  }
  if (eventType === 'order.written_off') {
    return {
      kind: 'order.written_off', invoiceNo: payload.invoiceNo, idempotencyKey: payload.idempotencyKey,
      occurredAt: payload.occurredAt, amountPaise: payload.amountPaise, reason: payload.reason,
      ...(payload.by ? { by: payload.by } : {})
    };
  }
  return { kind: eventType, ...payload };
}

/**
 * Inventory answers `{ success, data: { answer, detail?, warnings?, orderNumber?, reference? } }`.
 * A sale is answered `202 { answer: ACCEPTED, reference }` and applied moments later; its ending
 * is read from `GET /events/status`, whose `status` is QUEUED, RUNNING, APPLIED or REJECTED.
 */
export function readAnswer(body: unknown): {
  answer: string | null; detail: string | null; warnings: string[]; orderNumber: string | null; reference: string | null
} {
  // Inventory's reply, read field by field: any of it may be missing (an error page, a proxy, an older Inventory).
  const reply = (body && typeof body === 'object' ? body : {}) as { data?: Record<string, unknown>; details?: { code?: unknown }; message?: unknown };
  const data = reply.data && typeof reply.data === 'object' ? reply.data : {};
  const text = (...v: unknown[]) => (v.find(x => x !== undefined && x !== null) ?? null) as string | null;
  return {
    reference: typeof data.reference === 'string' ? data.reference : null,
    answer: text(data.answer, data.status, reply.details?.code),
    detail: text(data.detail, reply.message),
    warnings: Array.isArray(data.warnings) ? data.warnings.filter((w: unknown): w is string => typeof w === 'string') : [],
    orderNumber: text(data.orderNumber)
  };
}
