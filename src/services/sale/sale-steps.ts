/**
 * THE STEPS OF writeSale (engineering audit, 7 Dec 2026): it was one 510-line block in sale.service.ts. Each runs
 * inside the caller's transaction, in the same order as before, and refuses with the same words.
 */
import { Prisma } from '@prisma/client';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { stepProblem } from '../../utils/units';
import { priceBasket, BasketLine } from '../basket';
import { forSale } from '../items';
import { applyPercent } from '../money';
import { planPayments, lockReferences, duplicateReferences, duplicateMessage, owedPaise, CASH_LIMIT_PAISE } from '../payments';
import { grant } from '../approvals';
import { AuditEntry } from '../audit';
import { Hold } from '../inventory-link/holds.service';
import { documentKindFor } from '../shop/gst-document';
import { CompleteSaleInput } from './sale.schema';

const LARGE_B2C_PAISE = 5_000_000;

export const SALE_SETTINGS = {
  invoicePrefix: true, enabledPaymentMethods: true, manualDiscountMaxPercent: true, gstRegistration: true, gstin: true,
  shopName: true, address: true, phone: true
} satisfies Prisma.ShopSettingsSelect;
type SaleSettings = Prisma.ShopSettingsGetPayload<{ select: typeof SALE_SETTINGS }> | null;
type SaleItems = Awaited<ReturnType<typeof forSale>>;
type Priced = ReturnType<typeof priceBasket>;
/** What the offers came to (sale.service's applyQuote), as these steps read it. */
export type Offered = { offersPaise: number; offersByRef: Map<string, { offerId: string; discountPaise: number }[]> };
type Overridden = { code: string; wasPaise: number; nowPaise: number }[];

/** 1. The lines priced from the database, and any price a person deliberately changed. */
export async function basketFromItems(tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput) {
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
      // A readymade garment, sold by the piece: rated per piece after discounts (16 Dec, Inventory's taxRule).
      taxSlab: item.taxSlabbed && item.soldBy === 'PIECE' && item.taxLowRate !== null && item.taxHighRate !== null && item.taxThresholdPaise !== null
        ? { lowRate: item.taxLowRate, highRate: item.taxHighRate, thresholdPaise: item.taxThresholdPaise }
        : null,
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
export async function approveWhatNeedsAManager(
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
export async function settlePayments(
  tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput, pendingAudit: AuditEntry[], approvalIds: string[],
  bill: { priced: Priced; settings: SaleSettings; exchange: boolean; isKept: boolean; options: { exchangeCreditPaise?: number } }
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
  await lockReferences(tx, actor.clientId, planned);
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
export async function buyerOnBill(tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput, priced: Priced, documentKind: ReturnType<typeof documentKindFor>) {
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
export async function salespersonOnBill(tx: Prisma.TransactionClient, actor: Actor, input: CompleteSaleInput) {
  const salesperson = input.salespersonId
    ? await tx.user.findFirst({ where: { id: input.salespersonId, clientId: actor.clientId, status: 'ACTIVE', deletedAt: null }, select: { id: true, name: true } })
    : null;
  const notes = input.salespersonId && !salesperson
    ? ['The salesperson chosen is no longer on the staff list, so this bill names nobody as having served.']
    : [];
  return { salesperson, notes };
}

/** The bill's lines as written: the price it was sold at, what the tag said when it differed, the offers, the tax. */
export function saleLineRows(priced: Priced, items: SaleItems, offered: Offered, input: CompleteSaleInput) {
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
    taxNote: line.taxNote ?? null,
    taxPaise: line.taxPaise,
    cgstPaise: line.cgstPaise,
    sgstPaise: line.sgstPaise,
    igstPaise: line.igstPaise,
    lineTotalPaise: line.lineTotalPaise
  }));
}

/** The payment rows, and the exchange credit as a payment of its own. */
export async function writePayments(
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
      // A gift voucher's balance after this payment, for the receipt (21 Dec).
      voucherLeftPaise: payment.method === 'VOUCHER' ? holds?.find(h => h.kind === 'VOUCHER' && h.code === payment.reference)?.leftPaise ?? null : null,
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

