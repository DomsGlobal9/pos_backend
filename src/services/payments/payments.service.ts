import { PaymentMethod, PaymentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { grant, REASON_MIN } from '../approvals';
import { record } from '../audit';
import { paymentUpdated } from '../events';
import { rupees, changeDue } from '../money';
import { PaymentInput } from '../sale/sale.schema';

/**
 * The rules about money coming in. POS-PAY-005..011, POS-SET-003.
 *
 * Its own folder rather than more lines inside the sale, because these rules apply in three places
 * that are otherwise unrelated: taking payment at the counter, collecting a balance later against a
 * kept order (Phase 5), and refunding on a return (Phase 6). One place to change them.
 *
 * THE RULE THAT MATTERS MOST, and it is not about correctness, it is about trust:
 *
 *     NEVER TREAT AN AMBIGUOUS PAYMENT AS FAILED AND ASK THE CUSTOMER TO PAY AGAIN.
 *
 * A UPI transfer the shop's phone has not announced yet may well have arrived. Asking for it twice
 * is worse than a slow till and worse than a wrong total, because to the customer it looks like
 * the shop is trying it on. So uncertainty gets its own state, the sale completes, and someone
 * checks the bank afterwards.
 */

/** Which methods need a reference to be worth anything afterwards. */
const NEEDS_REFERENCE: PaymentMethod[] = ['UPI', 'CARD'];
/** Whose reference must not turn up on two bills. */
const CHECKED_REFS: PaymentMethod[] = ['UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE'];
/**
 * Money that is only real once the bank says so (10 Oct): a transfer arrives, a cheque clears. Always
 * NEEDS_CHECKING at the counter, so it is never on the bill Inventory counts until the owner marks it.
 */
export const CLEARS_LATER: PaymentMethod[] = ['BANK_TRANSFER', 'CHEQUE'];

export interface PlannedPayment {
  method: PaymentMethod;
  amountPaise: number;
  reference: string | null;
  qrId?: string | null;
  cardRequestId?: string | null;
  tenderedPaise: number | null;
  changePaise: number | null;
  status: PaymentStatus;
}

/**
 * ONE PAYMENT SHOWN TWICE (PLAN-payments Step 1). The commonest trick at a counter is one UPI
 * screenshot shown for two bills; a card slip can be shown twice the same way. A reference already
 * on another bill of this shop -- collected or still being checked -- comes back here with that
 * bill's number, and so does one typed twice on the same bill. VOID payments do not count: they
 * never arrived.
 *
 * Read, then written in the same transaction -- so two tills typing the same UTR in the same second would both
 * pass. Every writer calls lockReferences first (10 Dec), in that transaction: the second waits for the first bill
 * to be saved, and then finds it. (Not a unique index: a manager may allow a genuine duplicate.)
 */
export async function duplicateReferences(
  tx: Prisma.TransactionClient | typeof prisma,
  clientId: string,
  planned: { method: PaymentMethod; reference: string | null }[],
  exceptPaymentId?: string
): Promise<{ method: PaymentMethod; reference: string; invoiceNo: string | null }[]> {
  const mine = planned.filter(p => CHECKED_REFS.includes(p.method) && p.reference);
  if (mine.length === 0) return [];
  const found: { method: PaymentMethod; reference: string; invoiceNo: string | null }[] = [];
  const seen = new Set<string>();
  for (const p of mine) {
    const key = `${p.method} ${p.reference}`;
    if (seen.has(key)) found.push({ method: p.method, reference: p.reference!, invoiceNo: null });
    seen.add(key);
  }
  const earlier = await tx.payment.findMany({
    where: {
      clientId,
      status: { in: ['COLLECTED', 'NEEDS_CHECKING'] },
      ...(exceptPaymentId ? { id: { not: exceptPaymentId } } : {}),
      OR: mine.map(p => ({ method: p.method, reference: p.reference! }))
    },
    select: { method: true, reference: true, sale: { select: { invoiceNo: true } } },
    take: 5
  });
  for (const e of earlier) found.push({ method: e.method, reference: e.reference!, invoiceNo: e.sale?.invoiceNo ?? null });
  return found;
}

/**
 * One bill at a time for the same UTR, cheque number or card approval in a shop (10 Dec). Held until the transaction
 * ends. Taken in one fixed order, so two bills sharing two references can never each wait for the other.
 */
export async function lockReferences(tx: Prisma.TransactionClient, clientId: string, planned: { method: PaymentMethod; reference: string | null }[]) {
  const names = [...new Set(planned.filter(p => CHECKED_REFS.includes(p.method) && p.reference).map(p => `payref:${clientId}:${p.method}:${p.reference}`))].sort();
  for (const name of names) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
}

/** The bill, held until the transaction ends. Always BEFORE lockReferences, as collecting does: one order, no deadlock. */
export async function holdBill(tx: Prisma.TransactionClient, clientId: string, saleId: string) {
  await tx.$queryRaw`SELECT id FROM sales WHERE id = ${saleId} AND client_id = ${clientId} FOR UPDATE`;
}

/**
 * A PAYMENT BEING CHECKED IS SETTLED ONCE (10 Dec). "Arrived" and "never arrived" pressed by two people in the same
 * second -- or the card machine confirming while a manager writes it off -- both went through: the bill kept whichever
 * came last, while Inventory had already been told the money came, once for each. So the bill is held first, as
 * collecting and writing off hold it, and only a payment still being checked is changed. Null: someone settled it
 * already, and nothing here was done.
 */
export async function settleChecked(tx: Prisma.TransactionClient, clientId: string, p: { id: string; saleId: string }, data: Prisma.PaymentUncheckedUpdateManyInput) {
  await holdBill(tx, clientId, p.saleId);
  const { count } = await tx.payment.updateMany({ where: { id: p.id, clientId, status: 'NEEDS_CHECKING' }, data });
  if (count === 0) return null;
  const saved = await tx.payment.findUniqueOrThrow({ where: { id: p.id }, select: { method: true, amountPaise: true, reference: true, status: true } });
  await refreshMoneyStatus(tx, p.saleId);
  // Arrived after the bill: now it is takings, and Inventory's day book should count it.
  if (saved.status === 'COLLECTED') await paymentUpdated(tx, clientId, p.saleId, p.id, [saved]);
  return saved;
}

/** The cashier's sentence for a reference already used. */
export function duplicateMessage(d: { method: PaymentMethod; reference: string; invoiceNo: string | null }) {
  const what = d.method === 'UPI' ? `UPI reference ${d.reference}`
    : d.method === 'CHEQUE' ? `cheque ${d.reference}`
    : d.method === 'BANK_TRANSFER' ? `bank transfer ${d.reference}`
    : `card payment ${d.reference}`;
  return d.invoiceNo
    ? `This ${what} is already on bill ${d.invoiceNo}. One payment cannot pay for two bills — ask the customer for the right one, or a manager can allow it.`
    : `The ${what} is typed twice on this bill. Check it, or a manager can allow it.`;
}

/**
 * How much the payments have to come to.
 *
 *   EXACT    a normal sale -- the whole bill, to the paisa
 *   ADVANCE  keeping goods for a customer (POS-ORD-002) -- anything from nothing up to the bill.
 *            Nothing is allowed: a trusted regular leaving a blouse to be stitched may pay the
 *            lot on collection, and forcing a token advance only teaches cashiers to type "1".
 *   COLLECT  money coming in later against a kept order (POS-ORD-012) -- something, but never
 *            more than is still owed. Taking more than the balance is taking money nobody owes.
 */
export type PaymentMode = 'EXACT' | 'ADVANCE' | 'COLLECT';

/**
 * Check a set of payments against what is owed, and say what should be written.
 *
 * Pure: no database, no clock. The caller hands it the figure it actually priced, and gets back
 * either rows to write or an error a cashier can read. That makes every rule below testable
 * without a sale, which is why they are all covered by cases rather than by hope.
 */
/*
 * WHAT A REFERENCE LOOKS LIKE (PLAN-payments Step 1). A UPI payment's reference is the 12-digit
 * UTR every UPI app shows; a card's is the last 4 digits and the 6-character approval code on the
 * machine's slip. Checked only when the payment is recorded as collected -- an unconfirmed one has
 * nothing to check yet. Returns the reference to keep, or an error a cashier can act on.
 */
export function referenceFor(payment: { method: PaymentMethod; reference?: string; cardLast4?: string; approvalCode?: string }):
  { reference: string | null } | { problem: string; code: string } {
  if (payment.method === 'UPI') {
    const ref = (payment.reference ?? '').replace(/\s+/g, '');
    if (!ref) return { reference: null };
    if (!/^\d{12}$/.test(ref)) {
      return { problem: 'A UPI reference is the 12-digit number (UTR) in the customer\'s UPI app. Check it, or save the payment as not confirmed yet.', code: 'BAD_UPI_REFERENCE' };
    }
    return { reference: ref };
  }
  if (payment.method === 'VOUCHER') {
    // A gift voucher's code, as Inventory writes it: "gv7kq29xma" and "7KQ2 9XMA" are GV-7KQ2-9XMA.
    const code = voucherCode(payment.reference);
    if (!code) return { problem: 'Type the gift voucher code, like GV-7KQ2-9XMA.', code: 'BAD_VOUCHER_CODE' };
    return { reference: code };
  }
  if (payment.method === 'BANK_TRANSFER') {
    // The bank's UTR: 12 digits (IMPS) up to 22 letters and digits (RTGS). Optional at the counter.
    const ref = (payment.reference ?? '').replace(/\s+/g, '').toUpperCase();
    if (!ref) return { reference: null };
    if (!/^[A-Z0-9]{12,22}$/.test(ref)) return { problem: 'A bank transfer reference is the UTR from the bank: 12 to 22 letters and numbers.', code: 'BAD_TRANSFER_REFERENCE' };
    return { reference: ref };
  }
  if (payment.method === 'CHEQUE') {
    // "004512 / HDFC": Inventory takes letters, digits, spaces and . / @ _ -, up to 40.
    const m = (payment.reference ?? '').trim().match(/^(\d{6})\s*\/\s*([A-Za-z0-9 .@_-]{2,30})$/);
    if (!m) return { problem: 'Type the 6-digit cheque number and the bank, for example 004512 / HDFC.', code: 'BAD_CHEQUE_REFERENCE' };
    return { reference: `${m[1]} / ${m[2].trim().replace(/\s+/g, ' ')}` };
  }
  if (payment.method === 'CARD' && (payment.cardLast4 || payment.approvalCode)) {
    const last4 = (payment.cardLast4 ?? '').replace(/\s+/g, '');
    const code = (payment.approvalCode ?? '').replace(/\s+/g, '').toUpperCase();
    if (!/^\d{4}$/.test(last4)) return { problem: 'Type the card\'s last 4 digits, from the machine\'s slip.', code: 'BAD_CARD_REFERENCE' };
    if (!/^[A-Z0-9]{6}$/.test(code)) return { problem: 'The approval code is the 6 letters or numbers on the card machine\'s slip (APPR or AUTH CODE).', code: 'BAD_CARD_REFERENCE' };
    return { reference: `${last4}/${code}` };
  }
  return { reference: payment.reference?.trim() || null };
}

/** A gift voucher's code, the way Inventory normalises it (PLAN-gift-vouchers.md); null when it cannot be one. */
export function voucherCode(raw: unknown): string | null {
  const s = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/^GV/, '');
  return /^[A-Z0-9]{8}$/.test(s) ? `GV-${s.slice(0, 4)}-${s.slice(4)}` : null;
}

export const CASH_LIMIT_PAISE = 20_000_000;

/**
 * A payment to plan: what a screen sent, plus `gatewayVerified`, which only the server sets -- after
 * checking with Razorpay or the card machine (verifyQrPayments, verifyCardPayments). zod drops it from
 * a screen's input, so a till can never claim it.
 */
export type PaymentToPlan = PaymentInput & { gatewayVerified?: boolean };

export function planPayments(
  totalPaise: number,
  payments: PaymentToPlan[],
  enabledMethods: PaymentMethod[],
  mode: PaymentMode = 'EXACT',
  /** A sale made offline, saved now: a reference that does not look right waits to be checked. */
  options: { lenient?: boolean; cashBeforePaise?: number } = {}
): PlannedPayment[] {
  // A bill discounted to nothing (a gift, a goodwill replacement) has nothing to pay, and is still a bill.
  if (payments.length === 0 && mode !== 'ADVANCE' && !(mode === 'EXACT' && totalPaise === 0)) throw badRequest('Nothing has been paid.');

  // POS-SET-003. A shop that has turned card off should not be able to take one by any route,
  // including an older till that still shows the button.
  //
  // Store credit is not a method a shop turns on or off: it is the customer's own money, given by
  // an earlier return, and whether it can be spent is decided by their balance.
  for (const payment of payments) {
    // A voucher is switched on in Inventory (Settings → Gift vouchers), not on this list.
    if (payment.method === 'CREDIT' || payment.method === 'POINTS' || payment.method === 'VOUCHER') continue;
    if (enabledMethods.length > 0 && !enabledMethods.includes(payment.method)) {
      throw badRequest(`This shop is not set up to take ${pretty(payment.method)}.`);
    }
  }

  const paid = payments.reduce((sum, p) => sum + p.amountPaise, 0);

  /*
   * POS-PAY-007. The amounts have to fit what is owed -- and every message says which way it is
   * out and by how much, because "amount mismatch" leaves a cashier doing arithmetic with a queue
   * waiting.
   */
  if (mode === 'EXACT' && paid !== totalPaise) {
    const difference = Math.abs(totalPaise - paid);
    throw conflict(
      paid < totalPaise
        ? `${rupees(difference)} still to pay on a ${rupees(totalPaise)} bill.`
        : `That is ${rupees(difference)} more than the ${rupees(totalPaise)} bill.`,
      { code: 'AMOUNT_MISMATCH', totalPaise, paidPaise: paid, differencePaise: totalPaise - paid }
    );
  }

  if (mode === 'ADVANCE' && paid > totalPaise) {
    throw conflict(
      `An advance of ${rupees(paid)} is more than the ${rupees(totalPaise)} bill.`,
      { code: 'AMOUNT_MISMATCH', totalPaise, paidPaise: paid, differencePaise: totalPaise - paid }
    );
  }

  if (mode === 'COLLECT' && paid > totalPaise) {
    throw conflict(
      `Only ${rupees(totalPaise)} is still owed on this order.`,
      { code: 'OVERPAYMENT', owedPaise: totalPaise, paidPaise: paid }
    );
  }

  /*
   * INCOME-TAX 269ST (10 Oct): no ₹2,00,000 or more in cash for one bill -- the penalty is the whole
   * amount. Instalments on one bill count together (cashBeforePaise: cash already taken on it). A sale
   * made offline has happened already: it is recorded, never refused.
   */
  const cashNow = payments.filter(p => p.method === 'CASH').reduce((n, p) => n + p.amountPaise, 0);
  const cashOnBill = cashNow + (options.cashBeforePaise ?? 0);
  if (cashNow > 0 && cashOnBill >= CASH_LIMIT_PAISE && !options.lenient) {
    const room = Math.max(0, CASH_LIMIT_PAISE - 100 - (options.cashBeforePaise ?? 0));
    throw badRequest(
      `The law (Income Tax, section 269ST) does not allow ₹2,00,000 or more in cash for one bill. ` +
      (room > 0 ? `Take at most ${rupees(room)} in cash and the rest by UPI or card.` : 'This bill has had its cash: take the rest by UPI or card.'),
      { code: 'CASH_LIMIT', cashPaise: cashOnBill, mostCashPaise: room }
    );
  }

  return payments.map(payment => {
    const isCash = payment.method === 'CASH';

    if (isCash && payment.tenderedPaise !== undefined && payment.tenderedPaise !== null) {
      if (payment.tenderedPaise < payment.amountPaise) {
        throw badRequest(
          `Only ${rupees(payment.tenderedPaise)} was handed over for a ${rupees(payment.amountPaise)} payment.`
        );
      }
    }

    /*
     * A reference is required for UPI and card ONLY when the payment is being recorded as
     * collected. An unconfirmed one is unconfirmed precisely because the cashier has nothing to
     * write down yet -- demanding the reference there would force them to either invent one or
     * mark a real payment as failed, and the second is the thing this whole file exists to prevent.
     */
    let status: PaymentStatus = payment.unconfirmed || CLEARS_LATER.includes(payment.method) ? 'NEEDS_CHECKING' : 'COLLECTED';

    // Checked with Razorpay or the card machine by the server (verifyQrPayments, verifyCardPayments), never set by a screen: zod drops it.
    const verified = payment.gatewayVerified === true;
    const ref = verified ? { reference: payment.reference ?? null } : referenceFor(payment);
    // A cheque needs its number and bank, and a transfer's UTR must look like one, though both wait to be checked.
    if ('problem' in ref && CLEARS_LATER.includes(payment.method) && !options.lenient) {
      throw badRequest(ref.problem, { code: ref.code, method: payment.method });
    }
    if ('problem' in ref && status === 'COLLECTED') {
      // A sale made offline is never refused for it afterwards: it waits on Payment checks instead.
      if (!options.lenient) throw badRequest(ref.problem, { code: ref.code, method: payment.method });
    }
    const keptReference = 'problem' in ref ? (payment.reference?.trim() || null) : ref.reference;
    if ('problem' in ref && status === 'COLLECTED' && options.lenient) status = 'NEEDS_CHECKING';

    if (NEEDS_REFERENCE.includes(payment.method) && status === 'COLLECTED') {
      const reference = keptReference ?? '';
      if (!reference) {
        throw badRequest(
          `Add the ${pretty(payment.method)} reference, or mark it as not confirmed yet.`,
          { code: 'REFERENCE_REQUIRED', method: payment.method }
        );
      }
    }

    // Cash cannot be uncertain: it is either in the drawer or it is not, and the person holding it
    // is standing there. Allowing it would give a cashier a way to record money they never took.
    if (isCash && status === 'NEEDS_CHECKING') {
      throw badRequest('Cash is either taken or it is not. Only UPI and card can be left to check.');
    }
    // The same for store credit: the balance is right here, so there is nothing to check later.
    if ((payment.method === 'CREDIT' || payment.method === 'POINTS' || payment.method === 'VOUCHER') && status === 'NEEDS_CHECKING') {
      throw badRequest(payment.method === 'VOUCHER' ? 'A gift voucher is either there or it is not. Only UPI and card can be left to check.' : payment.method === 'CREDIT'
        ? 'Store credit is either there or it is not. Only UPI and card can be left to check.'
        : 'Points are either there or they are not. Only UPI and card can be left to check.');
    }

    return {
      method: payment.method,
      amountPaise: payment.amountPaise,
      reference: keptReference,
      qrId: payment.method === 'UPI' ? payment.qrId ?? null : null,
      cardRequestId: payment.method === 'CARD' ? payment.cardRequestId ?? null : null,
      tenderedPaise: isCash ? payment.tenderedPaise ?? null : null,
      changePaise: isCash && payment.tenderedPaise != null
        ? changeDue(payment.tenderedPaise, payment.amountPaise)
        : null,
      status
    };
  });
}

/**
 * Bring a sale's money status back in line with its payments.
 *
 * `Sale.status` is a stored summary of the payments -- BALANCE_DUE or COMPLETED -- so the Orders
 * screen can filter on it. A stored summary drifts the moment the thing it summarises changes, and
 * payments DO change after a sale: a balance is collected later, or an unconfirmed UPI is checked
 * and turns out never to have arrived. Before this existed, that second case left a customer owing
 * money on a bill that still said COMPLETED -- found while writing the Orders screen, not reported.
 *
 * So every path that changes a payment calls this, inside its own transaction. One function, so
 * the rule for "is anything owed" lives in one place (owedPaise) and cannot be restated wrongly.
 *
 * A RETURNED or PENDING_SYNC sale is left alone: those statuses are about something other than
 * money, and a payment arriving does not undo a return.
 */
export async function refreshMoneyStatus(tx: Prisma.TransactionClient, saleId: string) {
  const sale = await tx.sale.findUnique({
    where: { id: saleId },
    select: { status: true, totalPaise: true, payments: { select: { amountPaise: true, status: true } } }
  });
  if (!sale || sale.status === 'RETURNED' || sale.status === 'PENDING_SYNC') return sale?.status;

  const next = owedPaise(sale.totalPaise, sale.payments) > 0 ? 'BALANCE_DUE' : 'COMPLETED';
  if (next !== sale.status) {
    await tx.sale.update({ where: { id: saleId }, data: { status: next } });
  }
  return next;
}

/** How much of a bill is actually in hand, ignoring anything still being checked. */
export function collectedPaise(payments: { amountPaise: number; status: PaymentStatus }[]) {
  return payments
    .filter(p => p.status === 'COLLECTED')
    .reduce((sum, p) => sum + p.amountPaise, 0);
}

/**
 * What the customer genuinely still owes on a bill. POS-ORD-003.
 *
 * NOT simply "total minus collected". A payment still being CHECKED is excluded from what is owed
 * as well, because the customer believes they paid it -- and showing it as due would put it on the
 * Orders screen as something to ask them for, which is exactly what Phase 2's rule forbids. It is
 * the bank's question, not the customer's.
 *
 * A VOID payment does count as owed again: it was checked, and the money never arrived.
 */
export function owedPaise(
  totalPaise: number,
  payments: { amountPaise: number; status: PaymentStatus }[]
) {
  const inOrPending = payments
    // A balance written off closes the bill too -- not as money in, as money given up on.
    .filter(p => p.status === 'COLLECTED' || p.status === 'NEEDS_CHECKING' || p.status === 'WRITTEN_OFF')
    .reduce((sum, p) => sum + p.amountPaise, 0);
  return Math.max(0, totalPaise - inOrPending);
}

export interface UncheckedPayment {
  id: string;
  saleId: string;
  invoiceNo: string;
  method: PaymentMethod;
  amountPaise: number;
  reference: string | null;
  createdAt: Date;
}

/**
 * Everything still waiting to be checked against the bank. POS-PAY-011.
 *
 * This list is the whole point of the NEEDS_CHECKING state. A state nobody ever looks at is just a
 * quieter way of losing the money, so it surfaces on its own screen and in the day close.
 */
export async function awaitingCheck(actor: Actor): Promise<UncheckedPayment[]> {
  const rows = await prisma.payment.findMany({
    where: { clientId: actor.clientId, status: 'NEEDS_CHECKING' },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, saleId: true, method: true, amountPaise: true, reference: true, createdAt: true,
      sale: { select: { invoiceNo: true } }
    }
  });
  return rows.map(r => ({
    id: r.id,
    saleId: r.saleId,
    invoiceNo: r.sale.invoiceNo,
    method: r.method,
    amountPaise: r.amountPaise,
    reference: r.reference,
    createdAt: r.createdAt
  }));
}

/**
 * Resolve one. POS-PAY-011.
 *
 * `arrived` is the answer the person got from the bank, not a guess. Either it is COLLECTED with a
 * reference they can now write down, or it is VOID and the bill is genuinely short.
 *
 * Only a NEEDS_CHECKING payment can be resolved. A COLLECTED one cannot be quietly turned into a
 * VOID from this path -- that would be a way to make money disappear from a closed bill without an
 * audit trail, which is a different feature (POS-SALE-012, Phase 6) with different rules.
 *
 * NEVER ARRIVED NEEDS A MANAGER, AND A REASON (decided 30 Sep). It turns money taken into money
 * owed on a bill that is already closed -- the same kind of act as a big discount -- and a cashier
 * who is short at close has an obvious reason to press it. So: `payment:void` (managers, the
 * owner) or a manager's PIN, and always a few words on why. Both answers go in the activity log.
 *
 * Inventory is not told: it only ever hears of COLLECTED payments (inventory-link/wire.ts), so a
 * payment still being checked was never in its day book to begin with.
 */
export async function resolve(
  actor: Actor,
  paymentId: string,
  input: { arrived: boolean; reference?: string; note?: string; approval?: { pin: string; reason: string } }
) {
  const payment = await prisma.payment.findFirst({
    where: { id: paymentId, clientId: actor.clientId },
    select: { id: true, status: true, method: true, amountPaise: true, saleId: true, reference: true, sale: { select: { invoiceNo: true } } }
  });
  if (!payment) throw notFound('That payment was not found.');

  const alreadySettled = (status: PaymentStatus) => conflict(
    status === 'COLLECTED' ? 'That payment is already confirmed.' : 'That payment was already written off.',
    { code: 'ALREADY_RESOLVED', status }
  );
  if (payment.status !== 'NEEDS_CHECKING') throw alreadySettled(payment.status);

  const invoiceNo = payment.sale?.invoiceNo ?? null;
  const voidDetail = { invoiceNo, amountPaise: payment.amountPaise, method: payment.method };
  const needsManager = !input.arrived && !may(actor, PERMISSIONS.PAYMENT_VOID);
  if (needsManager && !input.approval) {
    throw forbidden(
      `A manager needs to agree that this ${rupees(payment.amountPaise)} ${pretty(payment.method)} payment never arrived.`,
      { code: 'APPROVAL_REQUIRED', kind: 'PAYMENT_VOID', ...voidDetail }
    );
  }
  const why = (input.approval?.reason ?? input.note ?? '').trim();
  if (!input.arrived && why.length < REASON_MIN) {
    throw badRequest('Say why the money never arrived — for example "not in the bank statement". A few words is enough.', { code: 'REASON_REQUIRED' });
  }

  const data: Prisma.PaymentUncheckedUpdateManyInput = {
    status: input.arrived ? 'COLLECTED' : 'VOID',
    checkedAt: new Date(),
    checkedNote: (input.arrived ? input.note?.trim() : why) || null,
    ...(actor.id ? { checkedById: actor.id } : {})
  };
  if (input.arrived && input.reference?.trim()) {
    // The same rules as at the counter: a UPI reference is a 12-digit UTR, and one payment cannot
    // settle two bills (PLAN-payments Step 1).
    const ref = referenceFor({ method: payment.method, reference: input.reference });
    if ('problem' in ref) throw badRequest(ref.problem, { code: ref.code });
    const dupes = await duplicateReferences(prisma, actor.clientId, [{ method: payment.method, reference: ref.reference }], payment.id);
    if (dupes.length) throw conflict(duplicateMessage(dupes[0]).replace(' — ask the customer for the right one, or a manager can allow it.', '.'), { code: 'DUPLICATE_REFERENCE', invoiceNo: dupes[0].invoiceNo });
    data.reference = ref.reference;
  }

  /*
   * 13 Oct audit: "arrived" was the way round the counter's checks -- a sale sent as made offline
   * parks a reused UTR here instead of refusing it, and "arrived" with nothing typed made it takings.
   * Now: a cashier needs the reference in hand (a manager or the owner, who checks the bank, may
   * confirm without one), and a reference already on another bill takes a manager, as at the counter.
   */
  const keptRef = input.arrived && !input.reference?.trim() ? payment.reference : null;
  if (input.arrived && !input.reference?.trim() && !keptRef && NEEDS_REFERENCE.includes(payment.method) && !may(actor, PERMISSIONS.PAYMENT_VOID)) {
    throw badRequest(`Type the ${pretty(payment.method)} reference from the bank or the slip. Without one, a manager has to confirm it.`, { code: 'REFERENCE_REQUIRED' });
  }
  const keptDupes = keptRef ? await duplicateReferences(prisma, actor.clientId, [{ method: payment.method, reference: keptRef }], payment.id) : [];
  const dupeDetail = { references: keptDupes.map(d => ({ method: d.method, reference: d.reference, invoiceNo: d.invoiceNo })) };
  if (keptDupes.length && !input.approval) {
    throw forbidden(duplicateMessage(keptDupes[0]), { code: 'APPROVAL_REQUIRED', kind: 'DUPLICATE_REFERENCE', ...dupeDetail });
  }

  /*
   * The payment and the sale's money status change together. Checking a UPI and finding it never
   * arrived means the customer owes that money again, and the bill has to say so -- otherwise the
   * Orders screen shows nothing due on a bill that is short.
   */
  let approvedBy: { id: string; name: string | null } | null = null;
  await prisma.$transaction(async (tx) => {
    // Typed here: again with the reference held, or the same one could be settling another bill this very second.
    if (typeof data.reference === 'string') {
      await holdBill(tx, actor.clientId, payment.saleId);
      const mine = [{ method: payment.method, reference: data.reference }];
      await lockReferences(tx, actor.clientId, mine);
      const taken = await duplicateReferences(tx, actor.clientId, mine, payment.id);
      if (taken.length) throw conflict(duplicateMessage(taken[0]).replace(' — ask the customer for the right one, or a manager can allow it.', '.'), { code: 'DUPLICATE_REFERENCE', invoiceNo: taken[0].invoiceNo });
    }
    if (needsManager) {
      // The PIN is checked inside the same transaction: an approval for a void that never happened
      // would be a manager's name against something they did not agree to.
      approvedBy = (await grant(actor, { kind: 'PAYMENT_VOID', pin: input.approval!.pin, reason: why, detail: voidDetail }, tx)).approvedBy;
    }
    if (keptDupes.length) {
      approvedBy = (await grant(actor, { kind: 'DUPLICATE_REFERENCE', pin: input.approval!.pin, reason: input.approval!.reason, detail: dupeDetail }, tx)).approvedBy;
    }
    if (!(await settleChecked(tx, actor.clientId, payment, data))) {
      throw alreadySettled((await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { status: true } })).status);
    }
  });

  await record(actor, {
    action: 'payment.resolved',
    subject: invoiceNo,
    detail: {
      outcome: input.arrived ? 'ARRIVED' : 'NEVER_ARRIVED',
      ...voidDetail,
      ...(input.arrived ? (input.reference?.trim() ? { reference: input.reference.trim() } : {}) : { reason: why }),
      ...(approvedBy ? { approvedBy: (approvedBy as { name: string | null }).name, approvedById: (approvedBy as { id: string }).id } : {})
    }
  });

  return {
    status: input.arrived ? ('COLLECTED' as const) : ('VOID' as const),
    amountPaise: payment.amountPaise
  };
}

export const pretty = (m: PaymentMethod) => ({
  CASH: 'cash', UPI: 'UPI', CARD: 'card', BANK_TRANSFER: 'bank transfer', CHEQUE: 'cheque',
  CREDIT: 'store credit', POINTS: 'points', BALANCE: 'balance', EXCHANGE: 'exchange', VOUCHER: 'gift voucher'
}[m] ?? m);
