import { Prisma } from '@prisma/client';
import { currentCustomerId } from '../customers/current';
import { prisma } from '../../lib/prisma';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { stepProblem } from '../../utils/units';
import { Actor } from '../../types/actor';
import { priceBasket, BasketLine } from '../basket';
import { forSale } from '../items';
import { nextNumber } from '../invoice-series';
import { applyPercent } from '../money';
import { planPayments, duplicateReferences, duplicateMessage, owedPaise, CASH_LIMIT_PAISE } from '../payments';
import { grant, attachToSale } from '../approvals';
import { record, AuditEntry } from '../audit';
import { spendCredit } from '../store-credit';
import { shiftFor } from '../shifts';
import { adjust, sold, StockChange } from '../stock';
import { saleCompleted } from '../events';
import { newReceiptToken, receiptUrl } from '../../utils/receiptLink';
import { may, PERMISSIONS } from '../../types/actor';
import { CompleteSaleInput } from './sale.schema';
import { heldQuote, quoteBasket, COULD_NOT_CHECK } from '../inventory-link/quote.service';
import { holdForSale, releaseHolds, confirmSaleHolds, Hold } from '../inventory-link/holds.service';
import { verifyQrPayments } from '../inventory-link/upi-qr.service';
import { verifyCardPayments } from '../card-machines/card-machines.service';

/** Rule 46: an unregistered customer's name and address on a tax invoice of this taxable value or more. */
const LARGE_B2C_PAISE = 5_000_000;
import { documentKindFor, chargesGst } from '../shop/gst-document';

/**
 * Completing a sale.
 *
 * ONE TRANSACTION. The number, the bill, its lines and the money are all written together or not at
 * all. Split into separate requests -- write the order, then the payment -- a dropped connection
 * between any two leaves a shop with goods gone and no money recorded, or a number burned on a bill
 * that does not exist. Inventory's counter sale is built the same way and for the same reason.
 *
 * Inside it, in this order:
 *   1. the prices, re-read from the database (never from the browser)
 *   2. the basket priced -- discounts, tax taken back out, rounding
 *   3. the payments checked against the bill it actually came to
 *   4. the invoice number, taken with the increment that IS the read
 *   5. the sale, its lines and its payments
 *
 * THE SAME SALE TWICE. The till makes one onceKey per basket. Pressing Complete twice, a retry
 * after a timeout, and the offline outbox flushing the same bill all find or become the one sale:
 * the second attempt gets the first sale back, never a second bill, a second number or a second
 * payment. The same key with a DIFFERENT basket is refused -- that is a bug or a stale screen, and
 * guessing which basket was meant charges somebody wrongly.
 */

const basketKey = (lines: { itemId: string; qty: number }[]) =>
  lines.map(l => `${l.itemId}:${l.qty}`).sort().join('|');

/*
 * ONE COMPLETE PER BILL AT A TIME (17 Nov, security audit pos-run-1). Points, store credit and gift
 * vouchers are held in Inventory under the bill's once-key. Two requests with the same key in flight
 * together got the SAME hold, and if one failed it let that hold go while the other was still about
 * to spend it -- so the bill closed as paid and the customer's balance never came off. A second
 * Complete for a key already being saved now WAITS for the first to finish before it takes any hold,
 * then runs as usual -- so it gets the saved bill back as a replay (a device retrying hard on a flaky
 * line still ends with one bill and no errors), or, if the first failed, tries afresh on its own.
 */
const completing = new Map<string, Promise<unknown>>();

export async function completeSale(actor: Actor, input: CompleteSaleInput) {
  // Selling is a permission like any other (17 Nov audit hardening): every role holds it today, but a
  // role made later without it must not be able to sell.
  if (!may(actor, PERMISSIONS.SELL)) throw forbidden('You cannot make bills. Ask the owner.', { code: 'NOT_PERMITTED' });
  const flightKey = `${actor.clientId}:${input.onceKey}`;
  // Queue behind whoever holds this key (each waiter re-checks, so a burst runs strictly one by one).
  while (completing.has(flightKey)) {
    await completing.get(flightKey)!.catch(() => undefined);
  }
  const run = completeSaleOnce(actor, input);
  completing.set(flightKey, run);
  try {
    return await run;
  } finally {
    if (completing.get(flightKey) === run) completing.delete(flightKey);
  }
}

async function completeSaleOnce(actor: Actor, input: CompleteSaleInput) {
  // A credit sale is a kept order handed over at once: everything a kept order does, it does.
  if (input.payLater) input = { ...input, kind: 'KEPT' };
  // A customer joined into another by CRM since this sale was rung up (an offline sale): the kept one.
  if (input.customerId) input = { ...input, customerId: await currentCustomerId(prisma, actor.clientId, input.customerId) };
  const existing = await findByOnceKey(actor.clientId, input.onceKey);
  if (existing) return replay(actor, existing, input);

  const isKept = input.kind === 'KEPT';

  /*
   * A KEPT ORDER NEEDS A CUSTOMER. POS-ORD-001.
   *
   * The one place in the POS where a customer is required, and the reason is practical rather
   * than a rule for its own sake: the shop is holding goods for somebody and may be owed money by
   * them. "The lady in the green saree" is not someone you can hand a blouse to next Saturday.
   *
   * An ordinary sale still never needs one. That rule does not bend.
   */
  if (isKept && !input.customerId) {
    throw badRequest('Choose who this is being kept for. A kept order needs a customer.', {
      code: 'CUSTOMER_REQUIRED'
    });
  }

  if (input.promisedAt) {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    // A date that has already passed is a typo, not a promise.
    if (input.promisedAt < startOfToday) {
      throw badRequest('The collection date has already passed. Choose today or later.');
    }
  }

  let holds: Hold[] = [];
  try {
    /*
     * AUDIT ENTRIES ARE COLLECTED HERE AND WRITTEN ONLY AFTER THE SALE COMMITS.
     *
     * The first version wrote them from inside the transaction using the global client -- which
     * is NOT part of the transaction -- so a sale that failed on its payment rolled back while its
     * audit row stayed, recording a discount that was never given on a sale that does not exist.
     * Caught by a test written to check exactly that. An audit trail that records things which did
     * not happen is worse than none, because people believe it.
     */
    const pendingAudit: AuditEntry[] = [];

    /*
     * POINTS AND STORE CREDIT ARE HELD BEFORE ANYTHING IS WRITTEN (contract §10). A refusal stops
     * the sale here with Inventory's own sentence, and the cashier takes the rest another way. If
     * the write below fails, whatever was held is let go -- unless another press of the same bill
     * won the race, in which case the hold is that bill's and stays.
     */
    /*
     * A QUOTE THIS SERVER NO LONGER HOLDS -- it restarted (every deploy does), or the quote outlived
     * its 15 minutes. The screen still shows the offer price and the cashier has taken that money; going
     * on at the tag price refused the sale ("Rs 300 still to pay") for a reason nobody at the counter
     * could see (found on the live till, 7 Oct). So ask Inventory again for this same basket, once,
     * before giving up. Only if that fails too does the bill go at the shop's own prices.
     */
    if (input.quoteId && !heldQuote(actor.clientId, input.quoteId)) {
      const again = await quoteBasket(actor, {
        lines: input.lines.map(l => ({ itemId: l.itemId, qty: l.qty })),
        ...(input.customerId ? { customerId: input.customerId } : {}),
        ...(input.couponCode ? { couponCode: input.couponCode } : {})
      });
      if (again.ok) input = { ...input, quoteId: again.quote.quoteId };
    }

    // Self-confirming UPI: asked of Inventory here, never taken from the screen (PLAN-payments Step 2).
    input = { ...input, payments: await verifyCardPayments(actor.clientId, await verifyQrPayments(actor.clientId, input.payments)) };
    holds = await holdForSale(actor, input);

    const written = await prisma.$transaction(
      async (tx) => writeSale(tx, actor, input, pendingAudit, { holds }),
      { timeout: 30_000, maxWait: 15_000 }
    );

    // Committed: confirm the holds NOW, before the receipt is shown. The loop retries any that fail.
    const holdNotes = holds.length ? await confirmSaleHolds(actor.clientId, written.saleId) : [];
    const notes = [...written.notes, ...holdNotes];

    const made = await getSale(actor, written.saleId);

    // Committed. Now, and only now, the audit trail may say it happened.
    for (const entry of pendingAudit) {
      await record(actor, { ...entry, subject: made.invoiceNo });
    }

    return { replayed: false, sale: made, ...(notes.length ? { notes } : {}) };
  } catch (error: any) {
    /*
     * Lost a race with the same onceKey: the other request made the sale, and that IS the answer.
     * Losing this race is not an error -- it is the unique constraint doing exactly its job.
     */
    const winner = await findByOnceKey(actor.clientId, input.onceKey).catch(() => null);
    if (winner) return replay(actor, winner, input);
    await releaseHolds(actor.clientId, holds);
    throw error;
  }
}

export interface WriteSaleOptions {
  /**
   * An exchange's credit: what the goods brought back came to. POS-EXC-004.
   *
   * It pays for the new bill first; the payments sent cover only what is left. When the credit is
   * more than the new bill, nothing is paid and the caller refunds the rest.
   */
  exchangeCreditPaise?: number;
  /** Points and store credit already held in Inventory for this sale (contract §10). */
  holds?: Hold[];
}

export interface WrittenSale {
  saleId: string;
  invoiceNo: string;
  totalPaise: number;
  /** How much of the exchange credit this bill used. Zero outside an exchange. */
  appliedCreditPaise: number;
  /** Inventory's quote whose offers this bill took, for the exchange's event. Null when none applied. */
  quoteId: string | null;
  /**
   * In an exchange, the stock this bill takes out -- NOT yet applied. The exchange applies it
   * together with the pieces coming back, in one ordered pass (see services/stock), and writes one
   * `sale.exchanged` event instead of a `sale.completed`.
   */
  stockChanges: StockChange[];
  /** Plain lines for the cashier that are not errors: offers that could not be checked, mostly. */
  notes: string[];
}

/**
 * Steps 1 to 5, inside a transaction the CALLER owns.
 *
 * Split out of completeSale for the exchange (Phase 6): the new bill of an exchange is an ordinary
 * sale in every way -- the same prices from the database, the same discount limit and approvals,
 * the same numbering -- and it has to commit together with the credit note that pays for part of
 * it. One function, so an exchange can never price a saree differently from the counter.
 */
export async function writeSale(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: CompleteSaleInput,
  pendingAudit: AuditEntry[],
  options: WriteSaleOptions = {}
): Promise<WrittenSale> {
  const isKept = input.kind === 'KEPT';
  const exchange = options.exchangeCreditPaise !== undefined;
  if (exchange && isKept) {
    throw badRequest('An exchange is settled at the counter. It cannot be kept for later.');
  }

  /*
   * STORE CREDIT NEEDS TO KNOW WHOSE. POS-PAY-016. Checked before anything is priced, so the
   * cashier hears it before a PIN is asked for.
   */
  const creditPaise = input.payments
    .filter(p => p.method === 'CREDIT')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  if (creditPaise > 0 && !input.customerId) {
    throw badRequest('Store credit belongs to a customer. Add the customer to the bill first.', {
      code: 'CUSTOMER_REQUIRED'
    });
  }

  // 1. Prices from the database. The browser sent ids and quantities and nothing else.
  const { items, basket, overridden } = await basketFromItems(tx, actor, input);

  const settings = await tx.shopSettings.findUnique({ where: { clientId: actor.clientId }, select: SALE_SETTINGS });

  /*
   * WHAT THIS BILL IS, fixed now from the registration at this moment. A Bill of Supply or a
   * receipt charges no GST on anything, so no tax is worked out of the price -- otherwise the
   * bill would be headed right and still record tax the shop never collected, which then flows
   * into the GST report and the GSTR-1 export.
   */
  const documentKind = documentKindFor(settings?.gstRegistration, settings?.gstin);
  if (!chargesGst(documentKind)) for (const line of basket) line.taxRate = 0;

  /*
   * A BILL TOO BIG TO WRITE DOWN. Money is stored as whole paise in 32-bit columns, so a bill over
   * about Rs 2.1 crore does not fit -- and the first version answered a mistyped "1000000 pieces"
   * with a raw 500 (found by check-nasty-ui, 7 Oct). Refused here in words, before anything else.
   */
  const tagsPaise = basket.reduce((n, l) => n + l.unitPricePaise * l.qty, 0);
  if (tagsPaise > MAX_BILL_PAISE) {
    throw badRequest('A bill this large cannot be taken in one go. Check the quantities, or split it across bills.', { code: 'BILL_TOO_LARGE' });
  }

  // 2a. The offers, from Inventory's quote -- the one pricing engine. Contract §9.
  const offered = applyQuote(actor.clientId, input, basket, items, new Set(overridden.map(o => o.code)));
  if (offered.quoteId) {
    pendingAudit.push({ action: 'sale.offers_applied', detail: { quoteId: offered.quoteId, offersPaise: offered.offersPaise, couponCode: offered.couponCode } });
  }

  // 2.
  const priced = priceBasket(basket, {
    billDiscountPaise: input.billDiscountPaise,
    interState: input.interState
  });

  // What needs a manager, and their yes (or the seller's own authority) for each.
  const approvalIds = await approveWhatNeedsAManager(tx, actor, input, pendingAudit, { priced, offered, overridden, settings });

  // 3. The payments, against the bill as it was actually priced here.
  const { planned, applied } = await settlePayments(tx, actor, input, pendingAudit, approvalIds, { priced, settings, exchange, isKept, options });

  // What the customer still owes once these payments are in. A payment still being checked is
  // not owed -- see owedPaise for why that matters. Exchange credit is in hand.
  const owed = owedPaise(priced.totalPaise, [
    ...planned,
    ...(applied > 0 ? [{ amountPaise: applied, status: 'COLLECTED' as const }] : [])
  ]);

  const { buyer, notes: buyerNotes } = await buyerOnBill(tx, actor, input, priced, documentKind);
  const { salesperson, notes: staffNote } = await salespersonOnBill(tx, actor, input);

  // 4. Inside this transaction, deliberately: a sale that fails takes its number with it, so
  // the series never gains a gap.
  const allocated = await nextNumber(tx, actor.clientId, 'INVOICE', settings?.invoicePrefix ?? 'INV');

  // The drawer this bill's cash goes into. POS-SHIFT-002, -005. Null when no shift is open on
  // the counter -- the sale still goes through, and the day close reports the cash separately.
  const shiftId = await shiftFor(tx, actor, input.counterId);

  // 5.
  // When it really happened -- the device's time for a sale saved during an outage. The bill
  // and its payments share it, so the day close puts the cash on the same day as the bill.
  const when = soldAt(input.madeOfflineAt);
  const sale = await tx.sale.create({
    data: {
      clientId: actor.clientId,
      invoiceNo: allocated.number,
      financialYear: allocated.financialYear,
      counterId: input.counterId,
      cashierId: actor.kind === 'USER' ? actor.id : null,
      shiftId,
      customerId: input.customerId ?? null,
      salespersonId: salesperson?.id ?? null,
      salespersonName: salesperson ? (salesperson.name ?? 'Staff') : null,
      kind: isKept ? 'KEPT' : 'COMPLETE',
      // The money view. A kept order with nothing owed is still kept -- it just is not due.
      status: owed > 0 ? 'BALANCE_DUE' : 'COMPLETED',
      // The goods view. A counter sale leaves with the customer; a kept order waits; a credit
      // sale leaves now, with what is owed written on it.
      fulfilment: isKept && !input.payLater ? 'WAITING' : 'HANDED_OVER',
      handedOverAt: isKept && !input.payLater ? null : new Date(),
      handedOverById: isKept && !input.payLater ? null : (actor.kind === 'USER' ? actor.id : null),
      ...(input.payLater && owed > 0 ? { handoverDuePaise: owed } : {}),
      promisedAt: input.promisedAt ?? null,
      note: input.note ?? null,
      subtotalPaise: priced.subtotalPaise,
      discountPaise: priced.discountPaise,
      taxPaise: priced.taxPaise,
      roundOffPaise: priced.roundOffPaise,
      totalPaise: priced.totalPaise,
      savedPaise: priced.savedPaise,
      documentKind,
      // Frozen with the bill: a reprint after the owner changes the shop's details shows what was given.
      seller: settings ? { shopName: settings.shopName, address: settings.address, phone: settings.phone, gstin: settings.gstin } : undefined,
      ...buyer,
      onceKey: input.onceKey,
      // The digital receipt's address, made now so the paper receipt can carry it. POS-RCPT-009.
      receiptToken: newReceiptToken(),
      madeOfflineAt: input.madeOfflineAt ?? null,
      createdAt: when,
      lines: { create: saleLineRows(priced, items, offered, input) }
    },
    select: { id: true }
  });

  // The approvals that authorised this sale now point at it. An approval with no sale is a
  // manager's yes for something that never happened, and being able to see those matters.
  await attachToSale(tx, approvalIds, sale.id);

  await writePayments(tx, actor, sale.id, input, { planned, applied, shiftId, when, holds: options.holds });

  /*
   * Store credit comes off the customer's balance HERE, in the same transaction as the bill,
   * with the balance check inside the UPDATE. If it is not there, the whole sale rolls back --
   * number, lines and all -- and the cashier is told how much there really is.
   */
  // Held in Inventory instead (a connected shop): Inventory owns the balance, and the till's
  // own figure is only a cache, refreshed from the wallet. Spending it here too would be twice.
  const creditHeld = options.holds?.some(h => h.kind === 'CREDIT');
  if (creditPaise > 0 && !creditHeld) {
    await spendCredit(tx, actor, input.customerId!, creditPaise, { saleId: sale.id });
    pendingAudit.push({ action: 'store_credit.spent', detail: { amountPaise: creditPaise } });
  }

  /*
   * The pieces leave the shop's count, and the event is written -- both inside this
   * transaction, so a sale that rolls back neither moves stock nor tells anyone. An exchange
   * hands both jobs to its caller (see WrittenSale.stockChanges).
   */
  const stockChanges = sold(priced.lines.map(l => ({ itemId: l.ref, qty: l.qty })));
  if (!exchange) {
    await adjust(tx, actor.clientId, stockChanges);
    await saleCompleted(tx, actor.clientId, sale.id, { quoteId: offered.quoteId, couponCode: offered.couponCode });
  }

  return {
    quoteId: offered.quoteId,
    saleId: sale.id,
    invoiceNo: allocated.number,
    totalPaise: priced.totalPaise,
    appliedCreditPaise: applied,
    stockChanges: exchange ? stockChanges : [],
    notes: [...offered.notes, ...buyerNotes, ...staffNote]
  };
}

/*
 * THE STEPS OF writeSale (engineering audit, 7 Dec 2026: it was one 510-line block). Each runs inside the
 * caller's transaction, in the same order as before, and refuses with the same words.
 */

const SALE_SETTINGS = {
  invoicePrefix: true, enabledPaymentMethods: true, manualDiscountMaxPercent: true, gstRegistration: true, gstin: true,
  shopName: true, address: true, phone: true
} satisfies Prisma.ShopSettingsSelect;
type SaleSettings = Prisma.ShopSettingsGetPayload<{ select: typeof SALE_SETTINGS }> | null;
type SaleItems = Awaited<ReturnType<typeof forSale>>;
type Priced = ReturnType<typeof priceBasket>;
type Offered = ReturnType<typeof applyQuote>;
type Overridden = { code: string; wasPaise: number; nowPaise: number }[];

/** 1. The lines priced from the database, and any price a person deliberately changed. */
async function basketFromItems(tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput) {
  const items = await forSale(tx, actor.clientId, input.lines.map(l => l.itemId));

  const overridden: Overridden = [];

  const basket: BasketLine[] = input.lines.map(line => {
    const item = items.get(line.itemId);
    if (!item) {
      throw notFound('One of the items on this bill is no longer in the item list. Take it off and try again.');
    }
    if (!item.active) {
      throw conflict(`${item.name} is no longer sold. Take it off the bill.`);
    }
    // Cloth is cut in steps of its smallest cut (16 Nov); said here before Inventory refuses the bill.
    const step = stepProblem(item.name, line.qty, item.soldBy, item.unitFactor, item.minCut);
    if (step) throw badRequest(step, { code: 'NOT_A_STEP', itemId: item.id });

    /*
     * The tag price wins unless somebody deliberately overrode it. That default is the whole
     * defence: a browser can only change a price by saying so out loud, in a field that
     * demands a permission, a reason and a manager.
     */
    let unitPricePaise = item.pricePaise;
    if (line.overridePricePaise !== undefined && line.overridePricePaise !== item.pricePaise) {
      overridden.push({
        code: item.code, wasPaise: item.pricePaise, nowPaise: line.overridePricePaise
      });
      unitPricePaise = line.overridePricePaise;
    }

    return {
      ref: item.id,
      description: [item.name, item.colour, item.size].filter(Boolean).join(', '),
      hsn: item.hsn,
      qty: line.qty,
      unitPricePaise,
      taxRate: item.taxRate,
      lineDiscountPaise: line.lineDiscountPaise
    };
  });
  return { items, basket, overridden };
}

/**
 * WHAT NEEDS A MANAGER. POS-SELL-015, -016, -017. Returns the approvals granted, to attach to the sale.
 *
 * Two separate things, and a bill can need both:
 *
 *   - a discount larger than the shop's cashier limit (POS-SET-005)
 *   - any price override at all
 *
 * The limit is a percentage of what the bill comes to AFTER the offers -- the order Inventory
 * keeps (offers first, then a hand discount on what is left; owner's decision 14 Oct). It is
 * checked against the bill as priced here, never against the figure the screen was showing.
 */
async function approveWhatNeedsAManager(
  tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput, pendingAudit: AuditEntry[],
  bill: { priced: Priced; offered: Offered; overridden: Overridden; settings: SaleSettings }
): Promise<string[]> {
  const { priced, offered, overridden, settings } = bill;
  const limitPercent = settings?.manualDiscountMaxPercent ?? 0;
  const allowedDiscount = applyPercent(priced.subtotalPaise - offered.offersPaise, limitPercent);
  /*
   * MEASURED ON THE MANUAL PART ONLY (contract §9). An automatic offer is not a cashier giving
   * money away: a shop with a 10% limit running "10% off" must never ask for a manager's PIN.
   * priced.discountPaise holds both, so the offers' share comes out before the comparison.
   */
  const manualDiscountPaise = priced.discountPaise - offered.offersPaise;
  const discountOverLimit = manualDiscountPaise > allowedDiscount;

  const needs: { kind: 'DISCOUNT_OVER_LIMIT' | 'PRICE_OVERRIDE' | 'PAY_LATER'; detail: Prisma.InputJsonObject }[] = [];
  /*
   * A CREDIT SALE IS THE SHOP LENDING (udhaar). Whatever is left owing when the goods leave needs
   * someone allowed to lend -- a manager's PIN for a cashier -- and is recorded either way.
   */
  const owingNow = input.payLater ? priced.totalPaise - input.payments.reduce((n, p) => n + p.amountPaise, 0) : 0;
  if (owingNow > 0) {
    /*
     * One credit sale per customer at a time (17 Nov, security audit pos-run-1). Their dues and limit
     * were read outside this transaction with nothing locked, so two credit sales sent together each
     * saw the other's debt as absent and both slipped under the limit with no manager. The customer
     * row is locked first and everything below is read through the same transaction, so the second
     * waits for the first and then counts it.
     */
    if (input.customerId) {
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${input.customerId} AND client_id = ${actor.clientId} FOR UPDATE`;
    }
    // What they owe already, on other bills (10 Oct): the manager is lending more to someone who may not have paid.
    const earlier = input.customerId ? await tx.sale.findMany({
      where: { clientId: actor.clientId, customerId: input.customerId, status: 'BALANCE_DUE' },
      select: { totalPaise: true, payments: { select: { amountPaise: true, status: true } } }
    }) : [];
    const alreadyOwedPaise = earlier.reduce((n, o) => n + owedPaise(o.totalPaise, o.payments), 0);
    // CREDIT ALLOWED (15 Oct): within what a manager set for this customer, no manager is called.
    const creditLimitPaise = input.customerId ? (await tx.customer.findFirst({ where: { id: input.customerId, clientId: actor.clientId }, select: { creditLimitPaise: true } }))?.creditLimitPaise ?? null : null;
    const detail = { owedPaise: owingNow, totalPaise: priced.totalPaise, alreadyOwedPaise, alreadyOwedBills: earlier.length, creditLimitPaise };
    if (creditLimitPaise !== null && alreadyOwedPaise + owingNow <= creditLimitPaise) {
      pendingAudit.push({ action: 'order.handed_over_with_due', detail: { ...detail, withinCreditLimit: true } });
    } else {
      needs.push({ kind: 'PAY_LATER', detail });
    }
  }

  if (discountOverLimit) {
    needs.push({
      kind: 'DISCOUNT_OVER_LIMIT',
      detail: {
        discountPaise: manualDiscountPaise,
        offersPaise: offered.offersPaise,
        allowedPaise: allowedDiscount,
        limitPercent,
        subtotalPaise: priced.subtotalPaise
      }
    });
  }
  if (overridden.length > 0) {
    needs.push({ kind: 'PRICE_OVERRIDE', detail: { lines: overridden } });
  }

  const approvalIds: string[] = [];
  for (const need of needs) {
    const permission = need.kind === 'DISCOUNT_OVER_LIMIT' ? PERMISSIONS.DISCOUNT_OVER_LIMIT
      : need.kind === 'PAY_LATER' ? PERMISSIONS.PAY_LATER
      : PERMISSIONS.PRICE_OVERRIDE;

    /*
     * Someone who is allowed to do it themselves does not need to ask. A manager selling at
     * the counter should not have to find a second manager -- but it is still audited, so the
     * record is the same either way.
     */
    if (may(actor, permission)) {
      pendingAudit.push({
        action: need.kind === 'DISCOUNT_OVER_LIMIT' ? 'sale.discount_over_limit' : need.kind === 'PAY_LATER' ? 'order.handed_over_with_due' : 'sale.price_override',
        detail: { ...need.detail, byOwnAuthority: true }
      });
      continue;
    }

    if (!input.approval) {
      throw forbidden(
        need.kind === 'DISCOUNT_OVER_LIMIT'
          ? `A manager needs to approve a discount over ${limitPercent}%.`
          : need.kind === 'PAY_LATER'
            ? 'A manager needs to approve selling on credit.'
            : 'A manager needs to approve a price change.',
        {
          code: 'APPROVAL_REQUIRED',
          kind: need.kind,
          ...need.detail
        }
      );
    }

    const granted = await grant(actor, {
      kind: need.kind,
      pin: input.approval.pin,
      reason: input.approval.reason,
      detail: need.detail
    }, tx);
    approvalIds.push(granted.id);

    /*
     * A manager's yes goes in the audit trail too, not only in the approvals table.
     *
     * The owner reads the AUDIT screen. The first version audited their own discounts but not
     * the ones their managers approved -- which is exactly backwards, since the approved ones
     * are what an owner is checking up on. Caught by a test.
     */
    pendingAudit.push({
      action: 'approval.granted',
      detail: {
        kind: need.kind,
        reason: granted.reason,
        approvedBy: granted.approvedBy.name,
        approvedById: granted.approvedBy.id,
        ...need.detail
      }
    });
  }
  return approvalIds;
}

/**
 * 3. The payments, against the bill as it was actually priced HERE -- not the figure the
 * screen was showing. Those differ whenever a price changed underneath an open till.
 *
 * All the rules live in services/payments: the split has to add up, a shop's disabled
 * methods cannot be used, UPI and card need a reference unless they are marked unconfirmed,
 * and cash can never be unconfirmed. A duplicate reference's approval is added to approvalIds.
 */
async function settlePayments(
  tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput, pendingAudit: AuditEntry[], approvalIds: string[],
  bill: { priced: Priced; settings: SaleSettings; exchange: boolean; isKept: boolean; options: WriteSaleOptions }
) {
  const { priced, settings, exchange, isKept, options } = bill;
  /*
   * In an exchange, the credit from the goods brought back pays first and the payments cover
   * only the difference. When the credit covers the whole bill there is nothing to pay, and a
   * payment sent anyway is a mistake -- it would be money taken that nobody owes.
   */
  const applied = exchange ? Math.min(options.exchangeCreditPaise!, priced.totalPaise) : 0;
  const due = priced.totalPaise - applied;

  let planned: ReturnType<typeof planPayments>;
  if (exchange && due === 0) {
    if (input.payments.length > 0) {
      throw conflict('The goods brought back cover this bill. Nothing more is to be paid.', {
        code: 'NOTHING_TO_PAY'
      });
    }
    planned = [];
  } else {
    planned = planPayments(
      due,
      input.payments,
      settings?.enabledPaymentMethods ?? [],
      // A kept order takes an advance -- anything from nothing up to the bill. POS-ORD-002.
      isKept ? 'ADVANCE' : 'EXACT',
      { lenient: !!input.madeOfflineAt }
    );
    /*
     * A SALE MADE OFFLINE IS NEVER REFUSED -- so it must be SEEN (17 Nov, security audit pos-run-1,
     * deferred area). "Made offline" comes from the screen; the server cannot tell a real outage from
     * one a caller claims. Over the income-tax 269ST cash limit, the sale still stands (it happened),
     * and the owner finds it in the activity log instead of nowhere.
     */
    const cashOnBill = input.payments.filter(p => p.method === 'CASH').reduce((n, p) => n + p.amountPaise, 0);
    if (input.madeOfflineAt && cashOnBill >= CASH_LIMIT_PAISE) {
      pendingAudit.push({ action: 'sale.offline_cash_over_limit', detail: { cashPaise: cashOnBill, madeOfflineAt: input.madeOfflineAt.toISOString() } });
    }
  }

  /*
   * ONE PAYMENT SHOWN TWICE is stopped (PLAN-payments Step 1) -- for everyone, owner included:
   * it is a check on the payment, not on who is asking, so a manager types their own PIN and a
   * reason. A sale made offline is never refused afterwards: its payment waits on Payment checks.
   */
  const dupes = await duplicateReferences(tx, actor.clientId, planned);
  if (dupes.length > 0) {
    const detail = { references: dupes.map(d => ({ method: d.method, reference: d.reference, invoiceNo: d.invoiceNo })) };
    if (input.madeOfflineAt) {
      for (const p of planned) if (dupes.some(d => d.method === p.method && d.reference === p.reference)) p.status = 'NEEDS_CHECKING';
    } else if (!input.approval) {
      throw forbidden(duplicateMessage(dupes[0]), { code: 'APPROVAL_REQUIRED', kind: 'DUPLICATE_REFERENCE', ...detail });
    } else {
      const granted = await grant(actor, { kind: 'DUPLICATE_REFERENCE', pin: input.approval.pin, reason: input.approval.reason, detail }, tx);
      approvalIds.push(granted.id);
      pendingAudit.push({ action: 'approval.granted', detail: { kind: 'DUPLICATE_REFERENCE', reason: granted.reason, approvedBy: granted.approvedBy.name, approvedById: granted.approvedBy.id, ...detail } });
    }
  }
  return { planned, applied };
}

/**
 * The customer, when there is one. Checked inside the transaction so a sale cannot be
 * attached to somebody else's customer, or to one deleted between the screen loading and
 * Complete being pressed.
 */
async function buyerOnBill(tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput, priced: Priced, documentKind: ReturnType<typeof documentKindFor>) {
  let buyer: { buyerName: string | null; buyerGstin: string | null; buyerAddress: string | null } | Record<string, never> = {};
  /*
   * RULE 46, an unregistered customer: a tax invoice whose taxable value is Rs 50,000 or more must
   * name them and give their address (bridal bills cross it every day). Never a reason to refuse
   * the sale -- the customer may not give them -- so the bill goes, and the cashier is told.
   */
  const taxablePaise = priced.totalPaise - priced.taxPaise;
  const bigConsumerBill = documentKind === 'TAX_INVOICE' && taxablePaise >= LARGE_B2C_PAISE;
  if (input.customerId) {
    const customer = await tx.customer.findFirst({
      where: { id: input.customerId, clientId: actor.clientId, deletedAt: null },
      select: { id: true, name: true, gstin: true, address: true }
    });
    if (!customer) {
      throw notFound('That customer was not found. Complete the sale without one, or add them again.');
    }
    // A tax invoice to a GST-registered business carries the buyer (Rule 46), as they are NOW.
    if (customer.gstin && documentKind === 'TAX_INVOICE') {
      buyer = { buyerName: customer.name, buyerGstin: customer.gstin, buyerAddress: customer.address };
    } else if (bigConsumerBill && (customer.name || customer.address)) {
      buyer = { buyerName: customer.name, buyerGstin: null, buyerAddress: customer.address };
    }
  }
  const named = buyer as { buyerName?: string | null; buyerGstin?: string | null; buyerAddress?: string | null };
  const notes = bigConsumerBill && !named.buyerGstin && !(named.buyerName && named.buyerAddress)
    ? ['This bill is Rs 50,000 or more and went without the customer\'s name and address, which GST rule 46 asks for. Write them on the paper bill if the customer wants it, and add them before payment next time.']
    : [];
  return { buyer, notes };
}

/**
 * Who served them. Someone since removed from the staff (an offline bill made yesterday) is
 * left off the bill with a word to the cashier -- never a refused sale.
 */
async function salespersonOnBill(tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput) {
  const salesperson = input.salespersonId
    ? await tx.user.findFirst({ where: { id: input.salespersonId, clientId: actor.clientId, status: 'ACTIVE', deletedAt: null }, select: { id: true, name: true } })
    : null;
  const notes = input.salespersonId && !salesperson
    ? ['The salesperson chosen is no longer on the staff list, so this bill names nobody as having served.']
    : [];
  return { salesperson, notes };
}

/** The bill's lines as written: the price it was sold at, what the tag said when it differed, the offers, the tax. */
function saleLineRows(priced: Priced, items: SaleItems, offered: Offered, input: CompleteSaleInput) {
  return priced.lines.map(line => ({
    itemId: line.ref,
    description: line.description,
    hsn: line.hsn,
    qty: line.qty,
    unitPricePaise: line.unitPricePaise,
    // How it was sold, kept with the bill (16 Nov): 225 here is 2.25 m on a METRE line.
    soldBy: items.get(line.ref)?.soldBy ?? 'PIECE',
    unitFactor: items.get(line.ref)?.unitFactor ?? 1,
    // What the tag said, when it differed. Null on an ordinary line, so an override is
    // visible on the bill forever rather than looking like a normal price.
    listPricePaise: items.get(line.ref)?.pricePaise !== line.unitPricePaise
      ? items.get(line.ref)?.pricePaise ?? null
      : null,
    priceOverrideReason: items.get(line.ref)?.pricePaise !== line.unitPricePaise
      ? input.approval?.reason ?? 'Allowed by own authority'
      : null,
    discountPaise: line.discountPaise,
    // Which offers made this line's price, as the quote gave them. Null on a plain line.
    ...(offered.offersByRef.has(line.ref) ? { appliedOffers: offered.offersByRef.get(line.ref) } : {}),
    taxRate: line.taxRate,
    taxPaise: line.taxPaise,
    cgstPaise: line.cgstPaise,
    sgstPaise: line.sgstPaise,
    igstPaise: line.igstPaise,
    lineTotalPaise: line.lineTotalPaise
  }));
}

/** The payment rows, and the exchange credit as a payment of its own. */
async function writePayments(
  tx: Prisma.TransactionClient, actor: Actor, saleId: string, input: CompleteSaleInput,
  paid: { planned: ReturnType<typeof planPayments>; applied: number; shiftId: string | null; when: Date; holds?: Hold[] }
) {
  const { planned, applied, shiftId, when, holds } = paid;
  await tx.payment.createMany({
    data: planned.map((payment, index) => ({
      clientId: actor.clientId,
      saleId,
      method: payment.method,
      amountPaise: payment.amountPaise,
      reference: payment.reference,
      qrId: payment.qrId ?? null,
      cardRequestId: payment.cardRequestId ?? null,
      tenderedPaise: payment.tenderedPaise,
      changePaise: payment.changePaise,
      status: payment.status,
      shiftId,
      createdAt: when,
      // One key per payment, derived from the sale's. A retry writes the same rows or none.
      onceKey: `${input.onceKey}:pay:${index}`,
      // The Inventory hold this payment spends, on POINTS and CREDIT rows of a connected shop.
      // A gift voucher's hold is its own: a bill may carry several, matched by the code (16 Oct).
      holdId: holds?.find(h => h.kind === payment.method && (payment.method !== 'VOUCHER' || h.code === payment.reference))?.holdId ?? null,
      // How many points, so a return can give the points share back in whole points (§10.5).
      points: payment.method === 'POINTS' ? (input.payments.find(p => p.method === 'POINTS') as { points?: number } | undefined)?.points ?? null : null
    }))
  });

  if (applied > 0) {
    await tx.payment.create({
      data: {
        clientId: actor.clientId,
        saleId,
        method: 'EXCHANGE',
        amountPaise: applied,
        status: 'COLLECTED',
        shiftId,
        createdAt: when,
        onceKey: `${input.onceKey}:exchange`
      }
    });
  }
}

/** Rs 2 crore: under the 32-bit paise columns' ceiling with room for the tax and round-off beside it. */
const MAX_BILL_PAISE = 2_000_000_000;

/**
 * THE QUOTE, APPLIED. Contract §9.
 *
 * Each quoted line's total is used VERBATIM: the line is given a discount of exactly (what the
 * tags come to) minus (what Inventory said), so priceBasket lands on Inventory's figure and our
 * GST follows from it -- one spread, theirs. Nothing is recomputed or re-spread here.
 *
 * A line is taken from the quote only when it is the SAME line: same code, same quantity, same tag
 * price. A quantity changed since the quote, a price override typed by a person, a tag price that
 * moved under the quote, or a line Inventory could not price -- each of those sells at our own
 * price with no offers, and the OTHER lines keep theirs. Inventory counts per line, so this is
 * exactly what it expects (§4.1 rule 2).
 *
 * No quote, or one that expired or was lost: the shop's own prices, one plain line for the
 * cashier, no quoteId on the event. Never a refusal.
 */
function applyQuote(
  clientId: string,
  input: CompleteSaleInput,
  basket: BasketLine[],
  items: Map<string, { code: string; pricePaise: number }>,
  overriddenCodes: Set<string>
): { quoteId: string | null; couponCode: string | null; offersPaise: number; offersByRef: Map<string, { offerId: string; discountPaise: number }[]>; notes: string[] } {
  const none = { quoteId: null, couponCode: null, offersPaise: 0, offersByRef: new Map<string, { offerId: string; discountPaise: number }[]>(), notes: [] as string[] };
  if (!input.quoteId) return none;
  const q = heldQuote(clientId, input.quoteId);
  if (!q) return { ...none, notes: [COULD_NOT_CHECK] };

  const offersByRef = new Map<string, { offerId: string; discountPaise: number }[]>();
  let offersPaise = 0;
  const notes: string[] = [];
  /*
   * ONE QUOTED LINE, ONE BASKET LINE (17 Nov, security audit pos-run-1). Inventory quotes each item code
   * once, for its whole quantity. A basket that repeats an item on several lines -- the till merges a
   * re-scan into one line, so only a hand-made request does this -- used to get the full offer on EVERY
   * line, and offers are kept out of the cashier's discount limit, so no manager was asked. Now an item
   * on more than one line gets no offer at all (the quote cannot be split fairly), and a quoted line
   * is used once.
   */
  const linesPerCode = new Map<string, number>();
  for (const line of basket) {
    const code = items.get(line.ref)?.code;
    if (code) linesPerCode.set(code, (linesPerCode.get(code) ?? 0) + 1);
  }
  const used = new Set<string>();
  for (const line of basket) {
    const item = items.get(line.ref);
    if (!item) continue;
    const quoted = q.lines.find(l => l.itemCode === item.code);
    if (!quoted || quoted.unpriced || overriddenCodes.has(item.code)) continue;
    if ((linesPerCode.get(item.code) ?? 0) > 1 || used.has(item.code)) {
      if (!used.has(item.code)) notes.push(`${line.description}: on more than one line, so no offer was applied to it. Put it on one line.`);
      used.add(item.code);
      continue;
    }
    used.add(item.code);
    if (quoted.qty !== line.qty || quoted.listUnitPaise !== item.pricePaise || typeof quoted.lineTotalPaise !== 'number') {
      notes.push(`${line.description}: changed since the offers were checked, so none were applied to it.`);
      continue;
    }
    const off = line.unitPricePaise * line.qty - quoted.lineTotalPaise;
    if (off <= 0) continue;
    line.lineDiscountPaise = (line.lineDiscountPaise ?? 0) + off;
    offersPaise += off;
    offersByRef.set(line.ref, (quoted.offers ?? []).map(o => ({ offerId: o.offerId, discountPaise: o.discountPaise })));
  }
  return {
    quoteId: q.quoteId,
    couponCode: q.coupon?.accepted ? q.coupon.code : null,
    offersPaise,
    offersByRef,
    notes
  };
}

/**
 * When the sale really happened. POS-OFF-002.
 *
 * A sale saved on a device while the line was down is sent later -- sometimes the next morning.
 * It belongs to the moment the customer paid, not the moment the line came back, or the day close
 * and the reports put it on the wrong day. So a device's own time is used, within reason:
 *
 *   - a clock AHEAD of ours is not believed (a sale cannot be in the future): now is used
 *   - older than a week is not believed either (a device with a wrong date): now is used, and
 *     madeOfflineAt keeps what the device said, so nothing is hidden
 *
 * The invoice NUMBER is still the server's, taken when the sale arrives -- that is the stage-1
 * promise (MASTER §16.9): numbering never happens on a device.
 */
function soldAt(madeOfflineAt?: Date | null): Date {
  const now = Date.now();
  if (!madeOfflineAt) return new Date(now);
  const t = madeOfflineAt.getTime();
  if (Number.isNaN(t) || t > now || now - t > 7 * 86_400_000) return new Date(now);
  return madeOfflineAt;
}

async function findByOnceKey(clientId: string, onceKey: string) {
  return prisma.sale.findFirst({
    where: { clientId, onceKey },
    select: { id: true, invoiceNo: true, lines: { select: { itemId: true, qty: true } } }
  });
}

async function replay(
  actor: Actor,
  existing: { id: string; invoiceNo: string; lines: { itemId: string | null; qty: number }[] },
  input: CompleteSaleInput
) {
  const before = basketKey(existing.lines.map(l => ({ itemId: l.itemId ?? '', qty: l.qty })));
  if (before !== basketKey(input.lines)) {
    throw conflict(
      `This sale was already completed as ${existing.invoiceNo}. Start a new sale for a different basket.`,
      { code: 'SALE_ALREADY_COMPLETED', saleId: existing.id, invoiceNo: existing.invoiceNo }
    );
  }
  return { replayed: true, sale: await getSale(actor, existing.id) };
}

/**
 * One sale, as a receipt reads it.
 *
 * Read side by side rather than as one nested tree. Prisma answers a nested select one relation at
 * a time and each is a round trip -- to Singapore, from a shop, that is the difference between a
 * receipt appearing and a receipt being waited for. Every read is scoped to this shop, so a sale id
 * from another shop finds nothing in any of them.
 */
export async function getSale(actor: Actor, saleId: string) {
  const [sale, lines, payments, shop, returns, exchangedFrom] = await Promise.all([
    prisma.sale.findFirst({
      where: { id: saleId, clientId: actor.clientId },
      select: {
        id: true, invoiceNo: true, financialYear: true, kind: true, status: true, createdAt: true,
        subtotalPaise: true, discountPaise: true, taxPaise: true, roundOffPaise: true,
        totalPaise: true, savedPaise: true, madeOfflineAt: true, documentKind: true, seller: true,
        pointsEarned: true, pointsUsed: true, pointsBalanceAfter: true,
        buyerName: true, buyerGstin: true, buyerAddress: true, salespersonName: true,
        printCount: true, lastPrintedAt: true, receiptToken: true,
        fulfilment: true, promisedAt: true, note: true, readyAt: true,
        handedOverAt: true, handoverDuePaise: true,
        counter: { select: { id: true, name: true } },
        cashier: { select: { id: true, name: true } },
        customer: { select: { id: true, name: true, phone: true, gstin: true, storeCreditPaise: true } }
      }
    }),
    prisma.saleLine.findMany({
      where: { saleId, sale: { clientId: actor.clientId } },
      select: {
        id: true, itemId: true, description: true, hsn: true, qty: true, unitPricePaise: true,
        discountPaise: true, taxRate: true, taxPaise: true, lineTotalPaise: true,
        cgstPaise: true, sgstPaise: true, igstPaise: true, appliedOffers: true, soldBy: true, unitFactor: true
      }
    }),
    prisma.payment.findMany({
      where: { saleId, clientId: actor.clientId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, method: true, amountPaise: true, reference: true,
        tenderedPaise: true, changePaise: true, status: true,
        checkedAt: true, checkedNote: true
      }
    }),
    prisma.shopSettings.findUnique({
      where: { clientId: actor.clientId },
      select: { shopName: true, gstin: true, address: true, phone: true, logoUrl: true, receiptFooter: true }
    }),
    // Phase 6. The credit notes against this bill, and which pieces each took back.
    prisma.return.findMany({
      where: { originalSaleId: saleId, clientId: actor.clientId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, creditNoteNo: true, totalPaise: true, refundMethod: true, createdAt: true,
        exchangeSale: { select: { id: true, invoiceNo: true } },
        lines: { select: { saleLineId: true, qty: true } }
      }
    }),
    // And, on the new bill of an exchange, the credit note that paid for part of it. POS-EXC-005.
    prisma.return.findFirst({
      where: { exchangeSaleId: saleId, clientId: actor.clientId },
      select: { id: true, creditNoteNo: true, originalSale: { select: { id: true, invoiceNo: true } } }
    })
  ]);

  if (!sale) throw notFound('That bill was not found.');

  const returned = new Map<string, number>();
  for (const r of returns) {
    for (const l of r.lines) returned.set(l.saleLineId, (returned.get(l.saleLineId) ?? 0) + l.qty);
  }

  const phone = sale.customer?.phone ?? null;
  const { receiptToken, ...saleRest } = sale;
  return {
    ...saleRest,
    // The address the paper receipt prints as a QR code. Null for a bill made before Phase 10
    // until someone asks for its link.
    receiptUrl: receiptToken ? receiptUrl(receiptToken) : null,
    // POS-ORD-003. Derived from the payments every time, by the one function that defines it.
    owedPaise: owedPaise(sale.totalPaise, payments),
    customer: sale.customer && {
      ...sale.customer,
      // The receipt goes home with the customer and is often left on the counter.
      phoneMasked: phone ? `••••${phone.slice(-4)}` : null
    },
    /*
     * What Inventory's offers took off, apart from a discount given by hand: the receipt prints them
     * as two rows, the hand one as "10% (on what was left)" (14 Oct). Each line's discountPaise holds
     * both, the bill discount spread across lines for GST; the offers are frozen per line.
     */
    offersPaise: lines.reduce((n, l) => n + (Array.isArray(l.appliedOffers) ? (l.appliedOffers as any[]).reduce((m, o) => m + (Number(o?.discountPaise) || 0), 0) : 0), 0),
    lines: lines.map(({ appliedOffers, ...line }) => ({ ...line, returnedQty: returned.get(line.id) ?? 0 })),
    payments,
    returns: returns.map(r => ({
      id: r.id,
      creditNoteNo: r.creditNoteNo,
      totalPaise: r.totalPaise,
      refundMethod: r.refundMethod,
      createdAt: r.createdAt,
      exchangeSale: r.exchangeSale
    })),
    returnedPaise: returns.reduce((sum, r) => sum + r.totalPaise, 0),
    exchangedFrom: exchangedFrom
      ? {
          returnId: exchangedFrom.id,
          creditNoteNo: exchangedFrom.creditNoteNo,
          originalSaleId: exchangedFrom.originalSale.id,
          originalInvoiceNo: exchangedFrom.originalSale.invoiceNo
        }
      : null,
    // The seller this bill was issued by, over the shop's details now (older bills have none frozen).
    shop: shop ? { ...shop, ...((sale as any).seller ?? {}) } : null
  };
}
