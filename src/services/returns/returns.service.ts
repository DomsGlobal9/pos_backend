import { Prisma, RefundMethod, PaymentMethod } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { isMeasured, qtyText, stepProblem, UNITS } from '../../utils/units';
import { maskPhone } from '../../utils/phone';
import { rupees } from '../money';
import { nextNumber } from '../invoice-series';
import { owedPaise, pretty } from '../payments';
import { grant } from '../approvals';
import { currentCustomerId, holdCustomer, known } from '../customers/current';
import { record, AuditEntry } from '../audit';
import { addCredit } from '../store-credit';
import { writeSale, getSale } from '../sale/sale.service';
import { shiftFor, drawerHolds } from '../shifts';
import { adjust, cameBack, StockChange } from '../stock';
import { saleReturned, saleExchanged } from '../events';
import { CreateExchangeInput, CreateReturnInput, RefundInput } from './returns.schema';
import { verifyQrPayments } from '../inventory-link/upi-qr.service';
import { verifyCardPayments } from '../card-machines/card-machines.service';
import { holdForSale, releaseHolds, confirmSaleHolds, creditToShow, walletIsInventorys, Hold } from '../inventory-link/holds.service';

/**
 * Returns and exchanges. POS-RET-001..007, POS-EXC-001..005, POS-APR-004/005, POS-PAY-015.
 *
 * A return is a CREDIT NOTE against one original bill: which lines, how many, why, and how the
 * money goes back. An exchange is a return whose credit pays for a new bill, with only the
 * difference changing hands. Both are one transaction -- the credit note, its number, the refund,
 * the store credit and (for an exchange) the new bill are written together or not at all.
 *
 * NOTHING IS EVER DELETED OR EDITED. POS-SALE-012. A bill that was wrong is corrected by a credit
 * note against it, never by changing it. The original stays exactly as the customer's paper says,
 * and the credit note sits beside it with its own number. That is what an accountant, a GST
 * officer and an argument at the counter all need to be able to see.
 *
 * WHAT A RETURNED PIECE IS WORTH is what was actually paid for it on that bill -- after its share
 * of any discount -- never today's tag price. A saree bought at 20% off comes back at 20% off.
 *
 * STOCK AND CRM ARE NOT TOUCHED (POS-RET-008, -009, POS-EXC-006: BLOCKED). A sale in the POS does
 * not move stock either -- the Inventory seam is Phase 8 and CRM is not started. The credit note
 * holds everything either will need: which line, which item, how many, when.
 */

type Tx = Prisma.TransactionClient;

const MONEY: RefundMethod[] = ['CASH', 'UPI', 'CARD'];
// A cleared cheque and an arrived transfer are money (10 Oct); one still waiting holds the return anyway.
const MONEY_PAID: PaymentMethod[] = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE'];

// ------------------------------------------------------------------------------------------------
// Pure arithmetic
// ------------------------------------------------------------------------------------------------

/**
 * Pieces `from`..`to` of a line of `qty` pieces that came to `total`.
 *
 * CUMULATIVE, not per piece. A line of 3 that came to Rs 100.00 is worth 33.33, 33.34, 33.33 --
 * and whichever order the pieces come back in, the three refunds add to exactly 100.00, because
 * each is "what the first N are worth" minus "what the first N-1 were worth". Rounding a per-piece
 * price and multiplying would refund 99.99 or 100.02 for the whole line, and a shop that returns a
 * whole bill must pay back exactly what it took.
 */
export function shareOf(total: number, qty: number, from: number, to: number): number {
  if (qty <= 0) return 0;
  return Math.round((total * to) / qty) - Math.round((total * from) / qty);
}

/**
 * The shop's return window. POS-RET-004.
 *
 * Whole 24-hour periods since the bill's own time, Inventory's count exactly (9 Oct), so both counters
 * agree: 7 is anything under 8 x 24 h old, 0 is within 24 hours. Late (a manager) only when past it.
 * Null is no limit. The money is the same either way: being late asks a manager, it never refuses.
 */
export function windowFor(soldAt: Date, days: number | null, now: Date = new Date()) {
  const daysSince = Math.floor((now.getTime() - soldAt.getTime()) / 86_400_000);
  return { days, daysSince, outside: days !== null && daysSince > days };
}

type Window = ReturnType<typeof windowFor>;

/**
 * Who needs a manager. MASTER §8: a cashier needs approval for any return, and nobody without the
 * right may take one back after the window.
 *
 * Outside the window, the one approval covers both -- a manager who allows a late return is
 * allowing the return. Asking for two PINs for one saree is theatre.
 */
/**
 * CASHIER'S REFUND LIMIT (3 Dec). Someone without the refund permission pays back up to the shop's
 * limit alone -- Inventory's "A salesperson may pay back up to", or the owner's own box on a POS-only
 * shop -- and above it a manager approves. No limit set: a manager approves every one of their returns
 * (the owner's decision: an empty box never means "anything goes" at this till). `backPaise` is the
 * value going back to the customer (store credit included; a points share is not money).
 */
export function approvalNeeded(actor: Actor, window: Window, backPaise = 0, staffMaxPaise: number | null = null): 'RETURN' | 'RETURN_OUTSIDE_WINDOW' | null {
  if (window.outside && !may(actor, PERMISSIONS.REFUND_OUTSIDE_WINDOW)) return 'RETURN_OUTSIDE_WINDOW';
  if (!may(actor, PERMISSIONS.REFUND) && (staffMaxPaise === null || backPaise > staffMaxPaise)) return 'RETURN';
  return null;
}

// ------------------------------------------------------------------------------------------------
// Reading a bill for a return
// ------------------------------------------------------------------------------------------------

async function loadBill(db: Tx | typeof prisma, actor: Actor, saleId: string) {
  const sale = await db.sale.findFirst({
    where: { id: saleId, clientId: actor.clientId },
    select: {
      id: true, invoiceNo: true, createdAt: true, status: true, kind: true, fulfilment: true,
      totalPaise: true, roundOffPaise: true, customerId: true,
      customer: { select: { id: true, name: true, phone: true, storeCreditPaise: true } },
      lines: {
        select: {
          id: true, itemId: true, description: true, hsn: true, qty: true, unitPricePaise: true,
          taxRate: true, lineTotalPaise: true, cgstPaise: true, sgstPaise: true, igstPaise: true, soldBy: true, unitFactor: true,
          // So the return screen can take a SCAN of the piece coming back, not only a tap. minCut: cloth comes
          // back in the same steps it was cut in (16 Nov).
          item: { select: { code: true, barcode: true, sku: true, minCut: true, cutReturnable: true } }
        }
      },
      payments: { select: { method: true, amountPaise: true, status: true, points: true, holdNote: true } },
      returns: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, creditNoteNo: true, totalPaise: true, roundOffPaise: true, refundMethod: true, createdAt: true,
          exchangeSaleId: true,
          lines: { select: { saleLineId: true, qty: true } },
          refunds: { select: { method: true, amountPaise: true } }
        }
      }
    }
  });
  if (!sale) throw notFound('That bill was not found.');
  // An erased customer is nobody here: the piece comes back as on a walk-in's bill, and any credit goes to whoever is
  // standing there now -- it was refused before, to a customer who no longer exists (10 Dec).
  const customer = known(sale.customer);
  return { ...sale, customer, customerId: customer ? sale.customerId : null };
}

type Bill = Awaited<ReturnType<typeof loadBill>>;

function returnedQty(bill: Bill) {
  const out = new Map<string, number>();
  for (const r of bill.returns) {
    for (const line of r.lines) out.set(line.saleLineId, (out.get(line.saleLineId) ?? 0) + line.qty);
  }
  return out;
}

/**
 * Why a bill cannot take a return at all, in words a cashier can act on. Null when it can.
 */
function blockedReason(bill: Bill): { code: string; message: string } | null {
  if (bill.status === 'RETURNED') {
    return { code: 'ALL_RETURNED', message: 'Everything on this bill has already been returned.' };
  }
  if (bill.status === 'PENDING_SYNC') {
    return { code: 'NOT_SYNCED', message: 'This bill has not reached the server yet. Try again once it has.' };
  }
  /*
   * A payment still being checked might never have arrived. Refunding it now could pay out money
   * the shop never received -- so the check comes first, on Payment checks.
   */
  /*
   * A balance written off was never paid. Taking the goods back would refund it as store credit --
   * money the customer never gave -- so a bill with a write-off takes no return or exchange.
   */
  if (bill.payments.some(p => p.status === 'WRITTEN_OFF')) {
    return { code: 'WRITTEN_OFF', message: 'Part of this bill was written off as never paid, so it cannot be returned or exchanged. A manager can sort it out with the customer.' };
  }
  if (bill.payments.some(p => p.status === 'NEEDS_CHECKING')) {
    return {
      code: 'PAYMENT_BEING_CHECKED',
      message: 'A payment on this bill is still being checked. Settle it on Payment checks first, so nothing is refunded that never arrived.'
    };
  }
  /*
   * A kept order with money still owed. Cancelling one fairly means working out what to do with
   * the advance and the debt together, which is a different decision from a return -- recorded as
   * open in FEATURES under POS-SALE-012 rather than guessed at here.
   */
  const owed = owedPaise(bill.totalPaise, bill.payments);
  if (owed > 0) {
    return {
      code: 'MONEY_OWED',
      message: `${rupees(owed)} is still owed on this bill. Collect it before anything comes back.`
    };
  }
  return null;
}

/**
 * How much of this bill may still go back as MONEY.
 *
 * Only what was paid in money, less what has already gone back as money. Store credit spent on a
 * bill and exchange credit both come back as store credit -- otherwise returning a saree bought with
 * credit is a way to turn credit into cash, and an exchange then a return is a way to turn a "no
 * cash refunds on exchanges" shop into one that gives them.
 */
function moneyRefundable(bill: Bill) {
  const paid = bill.payments
    .filter(p => p.status === 'COLLECTED' && MONEY_PAID.includes(p.method))
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const refunded = bill.returns
    .flatMap(r => r.refunds)
    .filter(r => MONEY.includes(r.method))
    .reduce((sum, r) => sum + r.amountPaise, 0);
  return Math.max(0, paid - refunded);
}

/**
 * How much of this bill may still go back onto its gift voucher(s) (16 Oct): what vouchers paid,
 * less what has gone back onto them. Voucher money never goes back as cash (moneyRefundable leaves it
 * out); Inventory puts it back on the vouchers that paid, an expired one given 30 more days.
 */
function voucherRefundable(bill: Bill) {
  const paid = bill.payments
    .filter(p => p.status === 'COLLECTED' && p.method === 'VOUCHER')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  const back = bill.returns.flatMap(r => r.refunds).filter(r => r.method === 'VOUCHER').reduce((sum, r) => sum + r.amountPaise, 0);
  return Math.max(0, paid - back);
}

/**
 * THE POINTS SHARE OF A RETURN. Contract §10.5, Inventory's own rule (loyalty.service shareOfBill),
 * copied exactly because the two sides must split the same way or the customer is refunded twice.
 *
 * Points spent on returned goods come back AS POINTS -- Inventory gives them back itself on the
 * return -- so the till refunds only the MONEY share, the return's value less this. Cumulative and
 * floored to whole points: upTo(x) = floor(used x min(x, T) / T), and this return gets
 * upTo(before + this) - upTo(before). The odd point waits for the last return, so a bill returned
 * piece by piece gives back exactly the points it took.
 *
 *   used    points actually spent on the bill: POINTS rows whose hold Inventory settled
 *   T       the bill as Inventory holds it: the lines' totals, no round-off
 *   before  the value of this bill's earlier returns, round-off excluded
 */
export function pointsShare(bill: Bill, valuePaise: number): { points: number; paise: number } {
  const spent = bill.payments.filter(p => p.method === 'POINTS' && p.status === 'COLLECTED' && !p.holdNote && (p.points ?? 0) > 0);
  const used = spent.reduce((n, p) => n + (p.points ?? 0), 0);
  if (used === 0 || valuePaise <= 0) return { points: 0, paise: 0 };
  const paidPaise = spent.reduce((n, p) => n + p.amountPaise, 0);
  const T = bill.lines.reduce((n, l) => n + l.lineTotalPaise, 0);
  if (T <= 0) return { points: 0, paise: 0 };
  const before = bill.returns.reduce((n, r) => n + (r.totalPaise - (r.roundOffPaise ?? 0)), 0);
  const upTo = (x: number) => Math.floor((used * Math.min(x, T)) / T);
  const points = upTo(before + valuePaise) - upTo(before);
  return { points, paise: Math.min(valuePaise, Math.round((points * paidPaise) / used)) };
}

/**
 * THE STORE-CREDIT SHARE OF A RETURN (3 Dec). Inventory's own rule (counter-return.service creditShare),
 * copied exactly because Inventory writes the refund split the till sends without re-checking it: of the
 * money going back, the part the customer had paid with store credit goes back as store credit, whatever
 * the cashier chose. In proportion to how the bill was paid, cumulative over its returns, floored --
 * the same arithmetic as the points share. Exchange credit (goods paid with goods) and points are not money.
 */
/** The three figures creditShare works from -- also handed to the exchange screen, whose leftover is its own. */
export function creditBasis(bill: Bill) {
  const paid = bill.payments.filter(p => p.status === 'COLLECTED');
  return {
    creditPaise: paid.filter(p => p.method === 'CREDIT').reduce((n, p) => n + p.amountPaise, 0),
    wholePaise: paid.filter(p => p.method !== 'POINTS' && p.method !== 'EXCHANGE').reduce((n, p) => n + p.amountPaise, 0),
    beforePaise: bill.returns.reduce((n, r) => n + r.refunds.reduce((m, f) => m + f.amountPaise, 0), 0)
  };
}

export function creditShare(bill: Bill, moneyPaise: number): number {
  if (moneyPaise <= 0) return 0;
  const { creditPaise: credit, wholePaise: whole, beforePaise: before } = creditBasis(bill);
  if (credit <= 0 || whole <= 0) return 0;
  const upTo = (x: number) => Math.floor((credit * Math.max(0, Math.min(whole, x))) / whole);
  return Math.min(moneyPaise, Math.max(0, upTo(before + moneyPaise) - upTo(before)));
}

export interface ComputedLine {
  saleLineId: string;
  itemId: string | null;
  description: string;
  hsn: string | null;
  qty: number;
  unitPricePaise: number;
  taxRate: number;
  amountPaise: number;
  taxPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
}

export interface ComputedReturn {
  lines: ComputedLine[];
  taxPaise: number;
  roundOffPaise: number;
  totalPaise: number;
  /** After this, nothing on the bill is left to return. */
  final: boolean;
}

/** Work out a return against a bill. Throws with the exact reason when a line cannot come back. */
function compute(bill: Bill, requested: { saleLineId: string; qty: number }[]): ComputedReturn {
  const seen = new Set<string>();
  for (const r of requested) {
    if (seen.has(r.saleLineId)) throw badRequest('The same line is listed twice. Send it once with the full quantity.');
    seen.add(r.saleLineId);
  }

  const already = returnedQty(bill);
  const byId = new Map(bill.lines.map(l => [l.id, l]));
  const lines: ComputedLine[] = [];

  for (const r of requested) {
    const line = byId.get(r.saleLineId);
    if (!line) throw badRequest('One of those lines is not on this bill.', { code: 'NOT_ON_BILL' });

    const before = already.get(line.id) ?? 0;
    const remaining = line.qty - before;
    // POS-RET-002. Never more than is left -- the one rule that stops the same saree coming back twice.
    if (r.qty > remaining) {
      const q = (n: number) => qtyText(n, line.soldBy, line.unitFactor);
      throw conflict(
        remaining === 0
          ? `${line.description} has already been returned.`
          : isMeasured(line.soldBy)
            ? `Only ${q(remaining)} of ${line.description} can still come back. ${q(before)} already has.`
            : `Only ${remaining} of ${line.description} can still come back. ${before} already ${before === 1 ? 'has' : 'have'}.`,
        { code: 'MORE_THAN_REMAINING', saleLineId: line.id, remainingQty: remaining }
      );
    }

    // Cut cloth comes back only where the owner allows it (Inventory's tick on the product, 16 Nov): said
    // here, so the return is never written only for Inventory to refuse it and stop the shop's queue.
    if (isMeasured(line.soldBy) && line.item?.cutReturnable === false) {
      throw conflict(`Cut cloth cannot be returned: ${line.description}. To allow it, tick "Cut cloth can be returned" on the product in Inventory (or in the Boutique app, for a shop it runs).`, { code: 'NOT_RETURNABLE', saleLineId: line.id });
    }
    // Cloth comes back in steps of its cut, or all that is left of it (16 Nov).
    if (r.qty !== remaining) {
      const step = stepProblem(line.description, r.qty, line.soldBy, line.unitFactor, line.item?.minCut ?? null);
      if (step) throw badRequest(step, { code: 'NOT_A_STEP', saleLineId: line.id });
    }

    const after = before + r.qty;
    const cgst = shareOf(line.cgstPaise, line.qty, before, after);
    const sgst = shareOf(line.sgstPaise, line.qty, before, after);
    const igst = shareOf(line.igstPaise, line.qty, before, after);
    lines.push({
      saleLineId: line.id,
      itemId: line.itemId,
      description: line.description,
      hsn: line.hsn,
      qty: r.qty,
      unitPricePaise: line.unitPricePaise,
      taxRate: line.taxRate,
      amountPaise: shareOf(line.lineTotalPaise, line.qty, before, after),
      taxPaise: cgst + sgst + igst,
      cgstPaise: cgst,
      sgstPaise: sgst,
      igstPaise: igst
    });
  }

  const asked = new Map(requested.map(r => [r.saleLineId, r.qty]));
  const final = bill.lines.every(l => (already.get(l.id) ?? 0) + (asked.get(l.id) ?? 0) >= l.qty);

  /*
   * The bill's round-off comes back with the LAST piece, and only then. Every return before it
   * refunds exactly what its pieces were worth; the one that empties the bill adds the paise that
   * rounding took or gave, so the credit notes for a whole bill add up to what the customer paid.
   */
  const roundOffPaise = final ? bill.roundOffPaise : 0;
  const linesTotal = lines.reduce((sum, l) => sum + l.amountPaise, 0);

  return {
    lines,
    taxPaise: lines.reduce((sum, l) => sum + l.taxPaise, 0),
    roundOffPaise,
    totalPaise: linesTotal + roundOffPaise,
    final
  };
}

async function shopSettings(db: Tx | typeof prisma, clientId: string) {
  const settings = await db.shopSettings.findUnique({
    where: { clientId },
    select: { returnWindowDays: true, returnStaffMaxPaise: true, creditNotePrefix: true, enabledPaymentMethods: true }
  });
  return {
    returnStaffMaxPaise: settings?.returnStaffMaxPaise ?? null,
    // From Inventory when linked (null = no limit); 7 for a shop that has never said.
    returnWindowDays: settings ? settings.returnWindowDays : 7,
    creditNotePrefix: settings?.creditNotePrefix ?? 'CN',
    enabledPaymentMethods: settings?.enabledPaymentMethods ?? []
  };
}

// ------------------------------------------------------------------------------------------------
// WF-RETURN-01: what can come back
// ------------------------------------------------------------------------------------------------

/**
 * Everything the return screen needs before anyone touches it. POS-RET-001, -002, -004.
 *
 * Whether the bill can take a return at all, and if not why; each line with how many can still
 * come back; the window; whether this person will need a manager; and how much can go back as
 * money. The screen shows all of it up front, so nobody fills in a return only to be refused.
 */
export async function eligibility(actor: Actor, saleId: string) {
  const [bill, settings] = await Promise.all([
    loadBill(prisma, actor, saleId),
    shopSettings(prisma, actor.clientId)
  ]);
  const already = returnedQty(bill);
  const window = windowFor(bill.createdAt, settings.returnWindowDays);
  const blocked = blockedReason(bill);

  return {
    saleId: bill.id,
    invoiceNo: bill.invoiceNo,
    soldAt: bill.createdAt,
    totalPaise: bill.totalPaise,
    blocked,
    window,
    // Before the lines are chosen: whether a manager is needed whatever comes back. A cashier with a limit
    // is told it instead (approvalAbovePaise), and the screen compares it with what the return comes to.
    approvalNeeded: approvalNeeded(actor, window, 0, settings.returnStaffMaxPaise),
    approvalAbovePaise: !may(actor, PERMISSIONS.REFUND) && settings.returnStaffMaxPaise !== null ? settings.returnStaffMaxPaise : null,
    moneyRefundablePaise: moneyRefundable(bill),
    voucherRefundablePaise: voucherRefundable(bill),
    customer: bill.customer && {
      id: bill.customer.id,
      name: bill.customer.name,
      phoneMasked: maskPhone(bill.customer.phone),
      // Inventory's balance for a connected shop (null: it did not answer), never a stale copy (3 Dec).
      storeCreditPaise: await creditToShow(actor, bill.customer.id, bill.customer.storeCreditPaise)
    },
    refundMethods: [
      // Nothing paid in money (all store credit, exchange credit or voucher): no money way to offer (3 Dec).
      ...(moneyRefundable(bill) > 0 ? MONEY.filter(m => settings.enabledPaymentMethods.length === 0 || settings.enabledPaymentMethods.includes(m as PaymentMethod)) : []),
      'STORE_CREDIT' as const,
      ...(voucherRefundable(bill) > 0 ? ['VOUCHER' as const] : [])
    ],
    lines: bill.lines.map(line => {
      const returned = already.get(line.id) ?? 0;
      return {
        saleLineId: line.id,
        itemId: line.itemId,
        itemCode: line.item?.code ?? null,
        barcode: line.item?.barcode ?? null,
        // 28 Dec: the old sticker's code, so a piece brought back with it is matched to its bill line.
        sku: line.item?.sku ?? null,
        description: line.description,
        qty: line.qty,
        returnedQty: returned,
        remainingQty: line.qty - returned,
        lineTotalPaise: line.lineTotalPaise,
        // Cloth (16 Nov): quantities above are in base units (cm); the screen shows metres and steps by minCut.
        unit: isMeasured(line.soldBy) ? { soldBy: line.soldBy, short: UNITS[line.soldBy]?.short ?? 'unit', factor: line.unitFactor, minCut: line.item?.minCut ?? null, returnable: line.item?.cutReturnable !== false } : null
      };
    }),
    returns: bill.returns.map(r => ({
      id: r.id,
      creditNoteNo: r.creditNoteNo,
      totalPaise: r.totalPaise,
      refundMethod: r.refundMethod,
      exchangeSaleId: r.exchangeSaleId,
      createdAt: r.createdAt
    }))
  };
}

/**
 * The exact figure for a selection, before anything is written. The screen shows this as the
 * refund, so what the cashier tells the customer is what the credit note will say.
 */
export async function quote(actor: Actor, saleId: string, lines: { saleLineId: string; qty: number }[]) {
  const bill = await loadBill(prisma, actor, saleId);
  const blocked = blockedReason(bill);
  if (blocked) throw conflict(blocked.message, { code: blocked.code });
  const computed = compute(bill, lines);
  const share = pointsShare(bill, computed.totalPaise - computed.roundOffPaise);
  // What goes back as points, and what the till actually refunds in money.
  const moneyBackPaise = computed.totalPaise - share.paise;
  // creditBackPaise: what goes back as store credit by itself, whatever way is chosen (3 Dec).
  return { ...computed, pointsBack: share.points, pointsBackPaise: share.paise, moneyBackPaise, creditBackPaise: creditShare(bill, moneyBackPaise), creditBasis: creditBasis(bill) };
}

// ------------------------------------------------------------------------------------------------
// Recording a return or an exchange
// ------------------------------------------------------------------------------------------------

const linesKey = (lines: { saleLineId: string; qty: number }[]) =>
  lines.map(l => `${l.saleLineId}:${l.qty}`).sort().join('|');

type Mode =
  | { kind: 'RETURN'; input: CreateReturnInput }
  | { kind: 'EXCHANGE'; input: CreateExchangeInput };

export async function createReturn(actor: Actor, saleId: string, input: CreateReturnInput) {
  return run(actor, saleId, { kind: 'RETURN', input });
}

export async function createExchange(actor: Actor, saleId: string, input: CreateExchangeInput) {
  return run(actor, saleId, { kind: 'EXCHANGE', input });
}

async function run(actor: Actor, saleId: string, mode: Mode) {
  const { input } = mode;

  const existing = await findByOnceKey(input.onceKey);
  if (existing) return replay(actor, existing, saleId, input.lines);

  const pendingAudit: AuditEntry[] = [];
  const saleAudit: AuditEntry[] = [];

  /*
   * THE EXCHANGE'S NEW BILL, LIKE ANY SALE (contract §10, Inventory 7 Oct): points and store credit
   * on it are held in Inventory first, confirmed the moment it commits, and let go if it does not.
   * Inventory settles them from sale.exchanged exactly as from sale.completed (live 7 Oct, 76339ac).
   * A shop with no Inventory gets no holds and spends its own store credit, as on a sale.
   */
  const holds = await holdsForExchange(actor, saleId, mode);

  try {
    const returnId = await prisma.$transaction(async (tx) => {
      /*
       * THE LOCK. Two cashiers returning the same saree at the same moment each read "1 left to
       * return" and each refund it. Reading what is left and writing the credit note have to be one
       * step, so the bill row is locked first and everything below is read after it.
       *
       * The customer before the bill (10 Dec): a CRM join takes them in that order too, and the credit this gives
       * must land on the person they are when it is saved.
       */
      const whose = await tx.sale.findFirst({ where: { id: saleId, clientId: actor.clientId }, select: { customerId: true } });
      for (const c of new Set([whose?.customerId, input.customerId])) if (c) await holdCustomer(tx, actor.clientId, c);
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM sales WHERE id = ${saleId} AND client_id = ${actor.clientId} FOR UPDATE`;
      if (locked.length === 0) throw notFound('That bill was not found.');

      const [bill, settings] = await Promise.all([
        loadBill(tx, actor, saleId),
        shopSettings(tx, actor.clientId)
      ]);

      const blocked = blockedReason(bill);
      if (blocked) throw conflict(blocked.message, { code: blocked.code });

      const computed = compute(bill, input.lines);
      const share = pointsShare(bill, computed.totalPaise - computed.roundOffPaise);
      // A bill paid partly in points, exchanged: its points share goes back AS POINTS (Inventory, from
      // its own shareOfBill), so only the money share pays towards the new bill.
      const moneyBackPaise = computed.totalPaise - share.paise;
      const window = windowFor(bill.createdAt, settings.returnWindowDays);

      const { approvalId, approvedById } = await approveReturn(tx, actor, input, { bill, settings, window, computed, moneyBackPaise }, pendingAudit);

      // --- whose store credit, if it comes to that ---------------------------------------------
      const customerId = await resolveCustomer(tx, actor, bill, input.customerId);

      const created = await writeCreditNote(tx, actor, mode, { bill, settings, computed, share, customerId, approvalId, approvedById });

      const exchanged = await writeExchangeBill(tx, actor, mode, { customerId, moneyBackPaise, holds, saleAudit, returnId: created.id });
      const { refunds, exchangeInvoiceNo, exchangeQuoteId, goingOut } = exchanged;

      await refundLeftover(tx, actor, mode, { bill, settings, customerId, returnId: created.id, moneyBackPaise, exchangeApplied: exchanged.exchangeApplied }, exchanged.leftover, refunds);

      await writeRefundRows(tx, actor, mode, created.id, refunds);

      /*
       * The pieces come back into the shop's count (and, for an exchange, the new ones go out) in
       * ONE ordered pass. Then one event: sale.exchanged for an exchange, sale.returned otherwise
       * -- never both, or a stock consumer would move the same pieces twice. POS-RET-008 / EXC-006
       * are the delivery of these to Inventory.
       */
      await adjust(tx, actor.clientId, [
        ...cameBack(computed.lines.map(l => ({ itemId: l.itemId, qty: l.qty }))),
        ...goingOut
      ]);
      if (mode.kind === 'EXCHANGE') await saleExchanged(tx, actor.clientId, created.id, { quoteId: exchangeQuoteId });
      else await saleReturned(tx, actor.clientId, created.id);

      // Everything is back: the bill says so. A partly returned bill stays as it was -- its
      // credit notes carry the detail.
      if (computed.final) {
        await tx.sale.update({ where: { id: bill.id }, data: { status: 'RETURNED' } });
      }

      pendingAudit.push({
        action: mode.kind === 'EXCHANGE' ? 'exchange.created' : 'return.created',
        detail: {
          invoiceNo: bill.invoiceNo,
          totalPaise: computed.totalPaise,
          reason: input.reason,
          pieces: computed.lines.reduce((sum, l) => sum + l.qty, 0),
          refunds: refunds.map(r => ({ method: r.method, amountPaise: r.amountPaise })),
          outsideWindow: window.outside,
          ...(exchangeInvoiceNo ? { newInvoiceNo: exchangeInvoiceNo } : {})
        }
      });

      return created.id;
    }, { timeout: 30_000, maxWait: 15_000 });

    const note = await getReturn(actor, returnId);
    // The new bill's holds confirmed now, before the receipt; the loop retries any that fail.
    const holdNotes = holds.length && note.exchangeSale ? await confirmSaleHolds(actor.clientId, note.exchangeSale.id) : [];

    // Committed. Now the audit trail may say so.
    for (const entry of pendingAudit) await record(actor, { ...entry, subject: note.creditNoteNo });
    for (const entry of saleAudit) await record(actor, { ...entry, subject: note.exchangeSale?.invoiceNo ?? null });

    return {
      replayed: false,
      creditNote: note,
      sale: note.exchangeSale ? await getSale(actor, note.exchangeSale.id) : null,
      ...(holdNotes.length ? { notes: holdNotes } : {})
    };
  } catch (error) {
    // Lost the race with the same key: the other request recorded it, and that is the answer.
    const winner = await findByOnceKey(input.onceKey).catch(() => null);
    if (winner) return replay(actor, winner, saleId, input.lines);
    await releaseHolds(actor.clientId, holds);
    throw error;
  }
}

/*
 * THE STEPS OF A RETURN OR AN EXCHANGE (engineering audit, 7 Dec 2026: run's transaction was one 253-line block,
 * complexity 39). Each runs inside run()'s transaction, after the bill is locked, in the same order as before, and
 * refuses with the same words.
 */
type Refund = { method: RefundMethod; amountPaise: number; reference: string | null };
type ReturnSettings = Awaited<ReturnType<typeof shopSettings>>;

/**
 * THE EXCHANGE'S NEW BILL, LIKE ANY SALE (contract §10, Inventory 7 Oct): points and store credit
 * on it are held in Inventory first, confirmed the moment it commits, and let go if it does not.
 * Inventory settles them from sale.exchanged exactly as from sale.completed (live 7 Oct, 76339ac).
 * A shop with no Inventory gets no holds and spends its own store credit, as on a sale.
 */
async function holdsForExchange(actor: Actor, saleId: string, mode: Mode): Promise<Hold[]> {
  const { input } = mode;
  let holds: Hold[] = [];
  if (mode.kind === 'EXCHANGE' && mode.input.newSale.payments?.length) {
    mode.input.newSale.payments = await verifyCardPayments(actor.clientId, await verifyQrPayments(actor.clientId, mode.input.newSale.payments));
  }
  if (mode.kind === 'EXCHANGE') {
    const owner = await prisma.sale.findFirst({ where: { id: saleId, clientId: actor.clientId }, select: { customerId: true } });
    holds = await holdForSale(actor, {
      onceKey: `${input.onceKey}:sale`,
      customerId: owner?.customerId ?? (mode.input as any).customerId,
      payments: mode.input.newSale.payments ?? []
    });
  }

  return holds;
}

/** POS-APR-004, -005: a manager's yes when the return needs one -- outside the window, or over a cashier's limit. */
async function approveReturn(
  tx: Tx, actor: Actor, input: Mode['input'],
  ctx: { bill: Bill; settings: ReturnSettings; window: ReturnType<typeof windowFor>; computed: ComputedReturn; moneyBackPaise: number },
  pendingAudit: AuditEntry[]
) {
  const { bill, settings, window, computed, moneyBackPaise } = ctx;
  // --- POS-APR-004, -005 ------------------------------------------------------------------
  const need = approvalNeeded(actor, window, moneyBackPaise, settings.returnStaffMaxPaise);
  let approvalId: string | null = null;
  let approvedById: string | null = null;
  const approvalDetail = {
    invoiceNo: bill.invoiceNo,
    totalPaise: computed.totalPaise,
    daysSince: window.daysSince,
    windowDays: window.days,
    staffMaxPaise: settings.returnStaffMaxPaise
  };

  if (need) {
    if (!input.approval) {
      throw forbidden(
        need === 'RETURN_OUTSIDE_WINDOW'
          ? `This bill is ${window.daysSince} days old and the shop takes returns for ${window.days}. A manager needs to approve it.`
          : settings.returnStaffMaxPaise !== null
            ? `A cashier pays back up to ${rupees(settings.returnStaffMaxPaise)} alone, and this return is ${rupees(moneyBackPaise)}. A manager needs to approve it.`
            : 'A manager needs to approve this return.',
        { code: 'APPROVAL_REQUIRED', kind: need, ...approvalDetail }
      );
    }
    const granted = await grant(actor, {
      kind: need,
      pin: input.approval.pin,
      reason: input.approval.reason,
      detail: approvalDetail
    }, tx);
    approvalId = granted.id;
    approvedById = granted.approvedBy.id;
    pendingAudit.push({
      action: 'approval.granted',
      detail: {
        kind: need,
        reason: granted.reason,
        approvedBy: granted.approvedBy.name,
        approvedById: granted.approvedBy.id,
        ...approvalDetail
      }
    });
  } else if (window.outside) {
    // Allowed on their own authority -- still worth a line for the owner.
    pendingAudit.push({ action: 'approval.granted', detail: { kind: 'RETURN_OUTSIDE_WINDOW', byOwnAuthority: true, ...approvalDetail } });
  }
  return { approvalId, approvedById };
}

/** POS-RET-006: the credit note, numbered in its own series inside this transaction. */
async function writeCreditNote(
  tx: Tx, actor: Actor, mode: Mode,
  ctx: { bill: Bill; settings: ReturnSettings; computed: ComputedReturn; share: { points: number; paise: number }; customerId: string | null; approvalId: string | null; approvedById: string | null }
) {
  const { bill, settings, computed, share, customerId, approvalId, approvedById } = ctx;
  // --- POS-RET-006. The credit note's own series, inside this transaction: no gaps. -------
  const allocated = await nextNumber(tx, actor.clientId, 'CREDIT_NOTE', settings.creditNotePrefix);

  const { input } = mode;
  const created = await tx.return.create({
    data: {
      clientId: actor.clientId,
      creditNoteNo: allocated.number,
      financialYear: allocated.financialYear,
      originalSaleId: bill.id,
      cashierId: actor.kind === 'USER' ? actor.id : null,
      reason: input.reason,
      refundMethod: mode.kind === 'EXCHANGE' ? 'EXCHANGE' : mode.input.refund.method,
      totalPaise: computed.totalPaise,
      taxPaise: computed.taxPaise,
      roundOffPaise: computed.roundOffPaise,
      pointsBack: share.points,
      pointsBackPaise: share.paise,
      customerId,
      approvedById,
      onceKey: input.onceKey,
      lines: {
        create: computed.lines.map(l => ({
          saleLineId: l.saleLineId,
          qty: l.qty,
          amountPaise: l.amountPaise,
          taxPaise: l.taxPaise,
          cgstPaise: l.cgstPaise,
          sgstPaise: l.sgstPaise,
          igstPaise: l.igstPaise
        }))
      }
    },
    select: { id: true }
  });

  if (approvalId) {
    await tx.approval.update({ where: { id: approvalId }, data: { returnId: created.id } });
  }
  return created;
}

/** POS-EXC-001..005: an exchange's new bill, paid first by what came back. Says what is left to give back. */
async function writeExchangeBill(
  tx: Tx, actor: Actor, mode: Mode,
  ctx: { customerId: string | null; moneyBackPaise: number; holds: Hold[]; saleAudit: AuditEntry[]; returnId: string }
) {
  const { input } = mode;
  const { customerId, moneyBackPaise, holds, saleAudit, returnId } = ctx;
  // --- POS-EXC-001..005. The new bill, paid first by what came back. -----------------------
  const refunds: { method: RefundMethod; amountPaise: number; reference: string | null }[] = [];
  // The points share goes back as points, by Inventory. The till refunds the money share only.
  let leftover = moneyBackPaise;
  let exchangeApplied = 0;
  let exchangeInvoiceNo: string | null = null;
  let exchangeQuoteId: string | null = null;
  let goingOut: StockChange[] = [];

  if (mode.kind === 'EXCHANGE') {
    const written = await writeSale(tx, actor, {
      ...mode.input.newSale,
      onceKey: `${input.onceKey}:sale`,
      // The new bill belongs to the same person, unless the original had nobody on it.
      customerId: customerId ?? undefined,
      approval: input.approval
    }, saleAudit, { exchangeCreditPaise: moneyBackPaise, holds });

    exchangeInvoiceNo = written.invoiceNo;
    exchangeQuoteId = written.quoteId;
    goingOut = written.stockChanges;
    await tx.return.update({ where: { id: returnId }, data: { exchangeSaleId: written.saleId } });
    if (written.appliedCreditPaise > 0) {
      refunds.push({ method: 'EXCHANGE', amountPaise: written.appliedCreditPaise, reference: null });
    }
    leftover = moneyBackPaise - written.appliedCreditPaise;
    exchangeApplied = written.appliedCreditPaise;
  }
  return { refunds, leftover, exchangeApplied, exchangeInvoiceNo, exchangeQuoteId, goingOut };
}

/** POS-RET-007, POS-PAY-015: whatever is left goes back -- voucher part, credit share, then the chosen way. */
async function refundLeftover(
  tx: Tx, actor: Actor, mode: Mode,
  ctx: { bill: Bill; settings: ReturnSettings; customerId: string | null; returnId: string; moneyBackPaise: number; exchangeApplied: number },
  leftover: number, refunds: Refund[]
) {
  const { bill, settings, customerId, returnId, moneyBackPaise, exchangeApplied } = ctx;
  // --- POS-RET-007, POS-PAY-015. Whatever is left goes back. -------------------------------
  /*
   * An exchange of a voucher-paid bill goes the same way as a return (3 Dec, Inventory 98d034f): the voucher
   * part first, the credit share, then the chosen way. Inventory records an exchange's refunds[] exactly as
   * sent when they add up to the leftover, so a voucher + money split is fine there now.
   */
  if (leftover > 0) {
    const refund: RefundInput | undefined = mode.input.refund;
    if (!refund) {
      throw badRequest(
        `What came back is worth ${rupees(leftover)} more than the new bill. Choose how to give that back.`,
        { code: 'REFUND_METHOD_REQUIRED', leftoverPaise: leftover }
      );
    }

    /*
     * VOUCHER MONEY GOES BACK ONTO THE VOUCHER FIRST, whatever else is chosen (live 19 Oct: a walk-in's
     * bill paid ₹600 by voucher and ₹2,100 cash could not be returned at all -- the voucher capped at
     * ₹600, cash at ₹2,100, and store credit needs a customer). The chosen way covers the rest.
     */
    const room = voucherRefundable(bill);
    if (refund.method === 'VOUCHER' && room === 0) throw badRequest('This bill was not paid with a gift voucher, so nothing can go back onto one.', { code: 'NOT_PAID_BY_VOUCHER' });
    if (refund.method === 'VOUCHER' && leftover > room) {
      throw conflict(`${rupees(room)} goes back onto the gift voucher by itself. Choose how the other ${rupees(leftover - room)} goes back: cash, UPI, card or store credit.`,
        { code: 'REFUND_OVER_VOUCHER', voucherRefundablePaise: room, wantedPaise: leftover });
    }
    const ontoVoucher = Math.min(leftover, room);
    if (ontoVoucher > 0) {
      refunds.push({ method: 'VOUCHER', amountPaise: ontoVoucher, reference: null });
      leftover -= ontoVoucher;
    }

    /*
     * WHAT CREDIT PAID GOES BACK AS CREDIT, BY ITSELF (3 Dec, live on sphl): like the voucher above. Money
     * goes back only up to what was paid in money; the rest -- paid with store or exchange credit --
     * becomes store credit whatever way was chosen, instead of refusing the whole return. Inventory records
     * the split exactly as sent, so the till must never send more money back than came in as money.
     */
    if (leftover > 0 && refund.method !== 'STORE_CREDIT' && customerId) {
      // On what actually goes back: the whole money share on a return, the LEFTOVER after the new goods on an
      // exchange -- Inventory's exchange works its creditShare on the leftover (pos-exchange.service), and the
      // till's credit note must say what Inventory's books say (3 Dec).
      const backAsCredit = Math.min(leftover, creditShare(bill, mode.kind === 'EXCHANGE' ? moneyBackPaise - exchangeApplied : moneyBackPaise));
      if (backAsCredit > 0) {
        await addCredit(tx, actor, customerId, backAsCredit, { returnId: returnId });
        refunds.push({ method: 'STORE_CREDIT', amountPaise: backAsCredit, reference: null });
        leftover -= backAsCredit;
      }
    }

    if (leftover > 0 && refund.method === 'STORE_CREDIT') {
      if (!customerId) {
        throw badRequest('Store credit is kept against a phone number. Add the customer first.', {
          code: 'CUSTOMER_REQUIRED'
        });
      }
      await addCredit(tx, actor, customerId, leftover, { returnId: returnId });
      refunds.push({ method: 'STORE_CREDIT', amountPaise: leftover, reference: null });
    } else if (leftover > 0) {
      checkMoneyRefund(bill, settings.enabledPaymentMethods, refund, leftover);
      refunds.push({ method: refund.method, amountPaise: leftover, reference: refund.reference?.trim() || null });
    }
  }
}

/** The refund rows, against the drawer open at this counter; cash must be in it. */
async function writeRefundRows(tx: Tx, actor: Actor, mode: Mode, returnId: string, refunds: Refund[]) {
  if (refunds.length > 0) {
    // A cash refund comes out of the drawer open at this counter. POS-SHIFT-005.
    const shiftId = await shiftFor(
      tx, actor, mode.kind === 'EXCHANGE' ? mode.input.newSale.counterId : mode.input.counterId
    );
    // The cash handed back must be in that drawer, as for any cash out (owner, 3 Dec). Refused, nothing is written.
    const cashBack = refunds.filter(r => r.method === 'CASH').reduce((sum, r) => sum + r.amountPaise, 0);
    if (cashBack > 0 && shiftId) await drawerHolds(tx, shiftId, cashBack, 'Give it back by UPI or as store credit.');
    await tx.returnRefund.createMany({
      data: refunds.map(r => ({ clientId: actor.clientId, returnId: returnId, shiftId, ...r }))
    });
  }
}

/**
 * Whose store credit. The bill's own customer if it has one -- credit for a bill goes to the
 * person on it, not to whoever is standing at the counter. A bill with nobody on it takes the
 * customer given now.
 */
async function resolveCustomer(tx: Tx, actor: Actor, bill: Bill, given?: string) {
  // A customer since joined into another by a CRM merge (19 Nov) is that other one: a screen opened, or a
  // return queued offline, before the merge still lands on the kept customer and never on the empty copy.
  if (given) given = await currentCustomerId(tx, actor.clientId, given);
  if (bill.customerId) {
    if (given && given !== await currentCustomerId(tx, actor.clientId, bill.customerId)) {
      throw badRequest('This bill already belongs to a customer, and any credit goes to them.', {
        code: 'DIFFERENT_CUSTOMER'
      });
    }
    return currentCustomerId(tx, actor.clientId, bill.customerId);
  }
  if (!given) return null;
  const found = await tx.customer.findFirst({
    where: { id: given, clientId: actor.clientId, deletedAt: null },
    select: { id: true }
  });
  if (!found) throw notFound('That customer was not found. Look them up again.');
  return found.id;
}

function checkMoneyRefund(bill: Bill, enabled: PaymentMethod[], refund: RefundInput, amountPaise: number) {
  const method = refund.method as PaymentMethod;
  if (enabled.length > 0 && !enabled.includes(method)) {
    throw badRequest(`This shop is not set up to give refunds by ${pretty(method)}.`);
  }
  if ((method === 'UPI' || method === 'CARD') && !(refund.reference ?? '').trim()) {
    throw badRequest(`Add the ${pretty(method)} refund reference.`, { code: 'REFERENCE_REQUIRED', method });
  }
  const cap = moneyRefundable(bill);
  if (amountPaise > cap) {
    throw conflict(
      cap === 0
        ? 'Nothing on this bill was paid in money, so this can only go back as store credit.'
        : `Only ${rupees(cap)} of this bill was paid in money, so ${rupees(amountPaise)} cannot go back as ${pretty(method)}. Give it as store credit.`,
      { code: 'REFUND_OVER_MONEY_PAID', moneyRefundablePaise: cap, wantedPaise: amountPaise }
    );
  }
}

async function findByOnceKey(onceKey: string) {
  return prisma.return.findUnique({
    where: { onceKey },
    select: {
      id: true, clientId: true, originalSaleId: true, creditNoteNo: true,
      lines: { select: { saleLineId: true, qty: true } }
    }
  });
}

async function replay(
  actor: Actor,
  existing: NonNullable<Awaited<ReturnType<typeof findByOnceKey>>>,
  saleId: string,
  lines: { saleLineId: string; qty: number }[]
) {
  // A key from another shop is somebody else's return, and says nothing about this one.
  if (existing.clientId !== actor.clientId) throw conflict('That return key is already in use. Start the return again.');
  if (existing.originalSaleId !== saleId || linesKey(existing.lines) !== linesKey(lines)) {
    throw conflict(
      `This return was already recorded as ${existing.creditNoteNo}. Start a new return for anything else.`,
      { code: 'RETURN_ALREADY_RECORDED', returnId: existing.id, creditNoteNo: existing.creditNoteNo }
    );
  }
  const note = await getReturn(actor, existing.id);
  return {
    replayed: true,
    creditNote: note,
    sale: note.exchangeSale ? await getSale(actor, note.exchangeSale.id) : null
  };
}

// ------------------------------------------------------------------------------------------------
// The credit note, as it prints
// ------------------------------------------------------------------------------------------------

/** One credit note. POS-RET-006. Read from what was saved, never recomputed. */
export async function getReturn(actor: Actor, returnId: string) {
  const row = await prisma.return.findFirst({
    where: { id: returnId, clientId: actor.clientId },
    select: {
      id: true, creditNoteNo: true, financialYear: true, createdAt: true, reason: true,
      refundMethod: true, totalPaise: true, taxPaise: true, roundOffPaise: true, approvedById: true, pointsBack: true, pointsBackPaise: true,
      cashier: { select: { id: true, name: true } },
      customer: { select: { id: true, name: true, phone: true, storeCreditPaise: true } },
      // The buyer the bill was made out to: a credit note to a registered buyer names them too (Rule 53).
      originalSale: { select: { id: true, invoiceNo: true, createdAt: true, documentKind: true, buyerName: true, buyerGstin: true, buyerAddress: true } },
      exchangeSale: { select: { id: true, invoiceNo: true, totalPaise: true } },
      lines: {
        select: {
          qty: true, amountPaise: true, taxPaise: true, cgstPaise: true, sgstPaise: true, igstPaise: true,
          saleLine: { select: { id: true, description: true, hsn: true, unitPricePaise: true, taxRate: true, soldBy: true, unitFactor: true } }
        }
      },
      refunds: { orderBy: { createdAt: 'asc' }, select: { method: true, amountPaise: true, reference: true } }
    }
  });
  if (!row) throw notFound('That credit note was not found.');

  const [approver, shop] = await Promise.all([
    row.approvedById
      ? prisma.user.findFirst({ where: { id: row.approvedById, clientId: actor.clientId }, select: { name: true } })
      : null,
    prisma.shopSettings.findUnique({
      where: { clientId: actor.clientId },
      select: { shopName: true, gstin: true, address: true, phone: true, logoUrl: true, receiptFooter: true }
    })
  ]);

  return {
    id: row.id,
    creditNoteNo: row.creditNoteNo,
    financialYear: row.financialYear,
    createdAt: row.createdAt,
    reason: row.reason,
    refundMethod: row.refundMethod,
    totalPaise: row.totalPaise,
    taxPaise: row.taxPaise,
    roundOffPaise: row.roundOffPaise,
    pointsBack: row.pointsBack,
    pointsBackPaise: row.pointsBackPaise,
    cashier: row.cashier,
    approvedBy: approver?.name ?? null,
    customer: known(row.customer) && {
      id: row.customer!.id,
      name: row.customer!.name,
      phoneMasked: maskPhone(row.customer!.phone),
      // In full for the till's own staff, to send the credit note on WhatsApp. Never on a public page.
      phone: row.customer!.phone,
      // Inventory's balance for a connected shop (null: it did not answer), never a stale copy (3 Dec) --
      // plus this note's own credit while Inventory has not applied it yet (it applies in seconds, and the
      // screen right after "Record return" must not say the credit is not there).
      storeCreditPaise: await (async () => {
        if (!(await walletIsInventorys(actor.clientId))) return row.customer!.storeCreditPaise;   // the till's own: already has it
        const shown = await creditToShow(actor, row.customer!.id, row.customer!.storeCreditPaise);
        if (shown === null) return null;
        // 20 Dec: this used to add the note's own credit while the settlement was not marked APPLIED. But the
        // till only learns "applied" by asking, a little after Inventory has already counted it -- so in that
        // gap Inventory's balance already held the credit and the page said 4,598 for a 2,299 return. The
        // till cannot tell the two cases apart, so until Inventory has confirmed, it says nothing (left out).
        const applied = await prisma.inventorySettlement.findFirst({ where: { clientId: actor.clientId, invoiceNo: row.creditNoteNo, status: 'APPLIED' }, select: { id: true } });
        return applied ? shown : null;
      })()
    },
    originalSale: row.originalSale,
    exchangeSale: row.exchangeSale,
    lines: row.lines.map(l => ({
      saleLineId: l.saleLine.id,
      description: l.saleLine.description,
      hsn: l.saleLine.hsn,
      unitPricePaise: l.saleLine.unitPricePaise,
      taxRate: l.saleLine.taxRate,
      qty: l.qty,
      // How it was sold (16 Nov): qty is in cm on a METRE line.
      soldBy: l.saleLine.soldBy,
      unitFactor: l.saleLine.unitFactor,
      amountPaise: l.amountPaise,
      taxPaise: l.taxPaise,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise
    })),
    refunds: row.refunds,
    shop: shop ?? null
  };
}
