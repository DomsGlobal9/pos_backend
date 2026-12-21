import { prisma } from '../../lib/prisma';
import { Actor } from '../../types/actor';
import { conflict, badRequest } from '../../utils/httpError';
import { call } from './client';
import { voucherCode } from '../payments';
import { currentCustomerId } from '../customers/current';

/**
 * Points and store credit at the till. Contract §10.
 *
 * POINTS ARE MONEY, SO THE SAFE FAILURE IS THE OPPOSITE OF OFFERS. An offer that cannot be checked
 * degrades to the shelf price and nobody is worse off. A balance that cannot be checked must not be
 * spent at all: two tills, or a till and the online shop, would spend the same 500 points twice. So
 * nothing is ever spent from a cached number. Every spend is a HOLD taken in Inventory before the
 * sale is written, CONFIRMED by its own call the moment the sale commits, and RELEASED if the sale
 * does not happen.
 *
 * TAKEN AT COMPLETE, ON THE SERVER. The contract describes the till holding the points as soon as the
 * cashier types them, releasing on park and holding again on recall. Taking the hold here, as the
 * first step of Complete, gives the same guarantee -- nothing is spent without Inventory saying the
 * balance is there -- with nothing to release on park, because a parked bill never held anything.
 * The one thing it costs: if another till spends the same points in the seconds between the wallet
 * read and Complete, this cashier hears it at Complete and takes the rest another way. That is the
 * failure the contract already calls safe.
 *
 * STORE CREDIT BELONGS TO INVENTORY IN A CONNECTED SHOP. The till's own balance was being spent here
 * while Inventory's copy of the same credit stayed whole -- every credit-note refund is written to
 * both -- so a customer could spend it again on the online shop. Connected, the till spends credit
 * only through a hold; its own figure is a cache, refreshed whenever the wallet is read. A shop with
 * no Inventory keeps the till's own ledger exactly as before.
 */

export interface Wallet {
  customerName: string | null;
  customerRef: string | null;
  points: null | {
    balance: number; pointValuePaise: number; minRedeemPoints: number; maxRedeemPercent: number;
    usablePoints: number; usablePaise: number; reason: string | null;
  };
  credit: null | { balancePaise: number; usablePaise: number };
  /** The customer's groups in Inventory, display names (16 Oct): the till shows each as a badge. */
  groups?: string[];
  /** Birthday / anniversary (Inventory, 21 Dec): `day` is MM-DD, never a year; inDays 0 = today. Missing = none. */
  occasions?: { kind: 'BIRTHDAY' | 'ANNIVERSARY'; day: string; today: boolean; inDays: number }[];
  reason?: string | null;
}
export type WalletResult = { ok: true; wallet: Wallet } | { ok: false; reason: string };

/** code: a VOUCHER hold's voucher -- a bill may carry several, each matched to its own payment row. */
export interface Hold { kind: 'POINTS' | 'CREDIT' | 'VOUCHER'; holdId: string; valuePaise: number; code?: string; /** A voucher's balance after this hold (Inventory, 21 Dec). */ leftPaise?: number }

const CANT = 'Points and store credit can\'t be used right now. Take the rest another way.';
const CONFIRM_TIMEOUT_MS = 6_000;

async function liveLink(clientId: string) {
  const link = await prisma.inventoryLink.findUnique({ where: { clientId } });
  if (!link?.connected) return null;
  return link;
}

/**
 * The name Inventory knows a number by, for a number this till has not met (12 Nov: the till called
 * sphl's "rehan" a new customer, the cashier typed "Owner test", and Inventory kept "rehan" -- one
 * number, one customer there). Asked quickly; any trouble is simply no name.
 */
export async function inventoryNameFor(clientId: string, phoneE164: string): Promise<string | null> {
  return (await inventoryLookup(clientId, phoneE164))?.name ?? null;
}

/**
 * What Inventory knows of a number (21 Dec): the name, and whether she has agreed to offers / asked for none
 * (`offers`, null when unknown). One quick call; any trouble is simply nothing -- a sale never waits for it.
 */
export async function inventoryLookup(clientId: string, phoneE164: string): Promise<{ name: string | null; offers: { agreed: boolean; stopped: boolean } | null } | null> {
  const link = await liveLink(clientId);
  if (!link || link.blockedSequence !== null) return null;
  const reply = await call(link, 'GET', `/wallet?customerRef=${encodeURIComponent(phoneE164)}&billPaise=0`, undefined, 3_000);
  if (reply.kind === 'UNREACHABLE' || reply.status !== 200) return null;
  const data = reply.body?.data;
  const name = typeof data?.customerName === 'string' && data.customerName.trim() ? data.customerName.trim().slice(0, 120) : null;
  const o = data?.offers;
  const offers = o && typeof o === 'object' ? { agreed: o.agreed === true && o.stopped !== true, stopped: o.stopped === true } : null;
  return { name, offers };
}

async function phoneOf(clientId: string, customerId: string) {
  // The kept customer's number after a CRM merge, so Inventory holds the same person the sale lands on.
  const id = await currentCustomerId(prisma, clientId, customerId);
  const c = await prisma.customer.findFirst({ where: { id, clientId, deletedAt: null }, select: { phone: true } });
  return c?.phone ?? null;
}

/** Whether this shop's points and credit live in Inventory. */
export async function walletIsInventorys(clientId: string): Promise<boolean> {
  return !!(await liveLink(clientId));
}

/**
 * THE STORE CREDIT TO SHOW (3 Dec, live on sphl). A connected shop's credit is Inventory's: the till's own
 * figure cannot see spends Inventory held, so it said "₹200" where Inventory had ₹100. Inventory's balance,
 * or null when it does not answer -- a screen then says nothing rather than a wrong figure. A shop with no
 * Inventory keeps its own, and gets `own` back.
 */
export async function creditToShow(actor: Actor, customerId: string | null | undefined, own: number): Promise<number | null> {
  if (!customerId || !(await liveLink(actor.clientId))) return own;
  const w = await walletFor(actor, customerId, 0).catch(() => null);
  return w?.ok && Number.isInteger(w.wallet.credit?.balancePaise) ? Math.max(0, w.wallet.credit!.balancePaise) : null;
}

/**
 * What this customer may spend on this bill, in Inventory's own arithmetic. Never throws for an
 * answer that is not there: `{ ok: false, reason }` is shown as one line and the till sells on.
 */
export async function walletFor(actor: Actor, customerId: string, billPaise: number): Promise<WalletResult> {
  const link = await liveLink(actor.clientId);
  if (!link) return { ok: false, reason: 'This shop is not connected to Inventory.' };
  if (link.blockedSequence !== null) return { ok: false, reason: CANT };
  const phone = await phoneOf(actor.clientId, customerId);
  if (!phone) return { ok: false, reason: 'This customer has no phone number, so Inventory cannot find their points.' };

  const reply = await call(link, 'GET', `/wallet?customerRef=${encodeURIComponent(phone)}&billPaise=${Math.max(0, Math.round(billPaise))}`, undefined, 8_000);
  if (reply.kind === 'UNREACHABLE' || reply.status !== 200) return { ok: false, reason: CANT };
  const w: Wallet | undefined = reply.body?.data;
  if (!w) return { ok: false, reason: CANT };

  // The till's own figure is a cache in a connected shop. Keep it honest whenever Inventory speaks.
  if (w.credit && Number.isInteger(w.credit.balancePaise)) {
    await prisma.customer.updateMany({ where: { id: customerId, clientId: actor.clientId }, data: { storeCreditPaise: Math.max(0, w.credit.balancePaise) } });
  }
  return { ok: true, wallet: w };
}

/**
 * Hold what this sale spends in points and credit, before anything is written. Throws a sentence the
 * cashier can act on; on any throw, whatever was already held here is let go first.
 *
 * Idempotent on the sale's once-key: a retried Complete gets the same hold back. A key whose hold
 * was released or swept is spent, so a fresh one is used (contract: "must reserve with a new key").
 */
export async function holdForSale(actor: Actor, input: {
  onceKey: string; customerId?: string;
  payments: { method: string; amountPaise: number; points?: number; reference?: string }[];
  madeOfflineAt?: Date;
}): Promise<Hold[]> {
  const pointsRows = input.payments.filter(p => p.method === 'POINTS');
  const creditRows = input.payments.filter(p => p.method === 'CREDIT');
  // Gift vouchers (16 Oct): held in Inventory by their code. A walk-in may spend one -- no customer needed.
  const voucherRows = input.payments.filter(p => p.method === 'VOUCHER');
  if (pointsRows.length === 0 && creditRows.length === 0 && voucherRows.length === 0) return [];

  const link = await liveLink(actor.clientId);
  if (!link) {
    if (pointsRows.length) throw badRequest('Points are kept in Inventory, and this shop is not connected to it. Take the payment another way.', { code: 'POINTS_UNAVAILABLE' });
    if (voucherRows.length) throw badRequest('Gift vouchers are kept in Inventory, and this shop is not connected to it. Take the payment another way.', { code: 'VOUCHER_UNAVAILABLE' });
    return []; // A shop with no Inventory spends its own store credit, as it always has.
  }
  if (pointsRows.length > 1 || creditRows.length > 1) throw badRequest('Take points and store credit once each on a bill.');
  const codes = voucherRows.map(p => voucherCode(p.reference));
  if (codes.some(c => !c)) throw badRequest('Type the gift voucher code, like GV-7KQ2-9XMA.', { code: 'BAD_VOUCHER_CODE' });
  if (new Set(codes).size !== codes.length) throw badRequest('That gift voucher is on the bill twice. Take it once, for the whole amount.', { code: 'VOUCHER_TWICE' });
  const balances = pointsRows.length + creditRows.length > 0;
  if (balances && !input.customerId) throw badRequest('Points and store credit belong to a customer. Add the customer to the bill first.', { code: 'CUSTOMER_REQUIRED' });
  // A sale saved with no connection is never allowed to spend a balance it could not check (§10 rule 3).
  if (input.madeOfflineAt || link.blockedSequence !== null) {
    throw conflict(balances ? CANT : 'Gift vouchers can\'t be used right now. Take the payment another way.', { code: balances ? 'POINTS_UNAVAILABLE' : 'VOUCHER_UNAVAILABLE' });
  }
  const phone = balances ? await phoneOf(actor.clientId, input.customerId!) : null;
  if (balances && !phone) throw badRequest('This customer has no phone number, so Inventory cannot find their points.');

  const billPaise = input.payments.reduce((n, p) => n + p.amountPaise, 0);
  const wanted: { kind: 'POINTS' | 'CREDIT' | 'VOUCHER'; amount: number; amountPaise: number; code?: string }[] = [
    ...pointsRows.map(p => ({ kind: 'POINTS' as const, amount: p.points ?? 0, amountPaise: p.amountPaise })),
    ...creditRows.map(p => ({ kind: 'CREDIT' as const, amount: p.amountPaise, amountPaise: p.amountPaise })),
    ...voucherRows.map((p, i) => ({ kind: 'VOUCHER' as const, amount: p.amountPaise, amountPaise: p.amountPaise, code: codes[i]! }))
  ];
  for (const w of wanted) {
    if (!Number.isInteger(w.amount) || w.amount <= 0) throw badRequest(w.kind === 'POINTS' ? 'Say how many points.' : 'Say how much store credit.');
  }

  const held: Hold[] = [];
  try {
    for (const w of wanted) {
      const base = w.kind === 'VOUCHER' ? `${input.onceKey}:VOUCHER:${w.code}` : `${input.onceKey}:${w.kind}`;
      let key = base.slice(0, 120);
      for (let attempt = 0; attempt < 2; attempt++) {
        const body = w.kind === 'VOUCHER'
          ? { idempotencyKey: key, kind: 'VOUCHER', voucherCode: w.code, amount: w.amount, billPaise }
          : { idempotencyKey: key, customerRef: phone, kind: w.kind, amount: w.amount, billPaise };
        const reply = await call(link, 'POST', '/holds', body, 10_000);
        if (reply.kind === 'UNREACHABLE') throw conflict(w.kind === 'VOUCHER' ? 'Gift vouchers can\'t be used right now. Take the payment another way.' : CANT, { code: w.kind === 'VOUCHER' ? 'VOUCHER_UNAVAILABLE' : 'POINTS_UNAVAILABLE' });
        const data = reply.body?.data ?? {};
        if (reply.status !== 200) {
          const what = w.kind === 'POINTS' ? 'Points' : w.kind === 'VOUCHER' ? `Gift voucher ${w.code}` : 'Store credit';
          throw conflict(`${what} can't be used: ${String(data.detail ?? 'Inventory refused').replace(/[.\s]+$/, '')}. Take the rest another way.`, { code: data.answer ?? 'POINTS_REFUSED' });
        }
        if (data.status === 'RELEASED' || data.status === 'SWEPT') { key = `${base}:${Date.now()}`.slice(0, 120); continue; }
        held.push({ kind: w.kind, holdId: String(data.holdId), valuePaise: Number(data.valuePaise), ...(w.code ? { code: w.code } : {}), ...(w.kind === 'VOUCHER' && Number.isInteger(data.balanceAfterPaise) && data.balanceAfterPaise >= 0 ? { leftPaise: Number(data.balanceAfterPaise) } : {}) });
        // The payment row must carry what the hold is worth -- not a figure the screen worked out.
        if (Number(data.valuePaise) !== w.amountPaise) {
          throw conflict(`Inventory values ${w.kind === 'POINTS' ? 'these points' : w.kind === 'VOUCHER' ? `voucher ${w.code}` : 'this credit'} at Rs ${(Number(data.valuePaise) / 100).toFixed(2)}, not Rs ${(w.amountPaise / 100).toFixed(2)}. Check the wallet again.`, { code: 'HOLD_VALUE_CHANGED', valuePaise: Number(data.valuePaise) });
        }
        break;
      }
      if (!held.find(h => h.kind === w.kind && h.code === w.code)) throw conflict(CANT, { code: 'POINTS_UNAVAILABLE' });
    }
    return held;
  } catch (error) {
    await releaseHolds(actor.clientId, held);
    throw error;
  }
}

/** Let go of holds for a sale that did not happen. Best effort: an unconfirmed hold is swept anyway. */
export async function releaseHolds(clientId: string, holds: Hold[]) {
  if (holds.length === 0) return;
  const link = await liveLink(clientId);
  if (!link) return;
  for (const h of holds) await call(link, 'DELETE', `/holds/${encodeURIComponent(h.holdId)}`, undefined, 6_000).catch(() => null);
}

/**
 * Confirm one payment's hold. CONFIRMED and gone-for-good are both final; anything else is tried
 * again by the loop, independently of the sale event.
 */
async function confirmOne(link: NonNullable<Awaited<ReturnType<typeof liveLink>>>, p: { id: string; holdId: string; invoiceNo: string; at: Date }): Promise<'CONFIRMED' | 'GONE' | 'RETRY'> {
  const reply = await call(link, 'POST', `/holds/${encodeURIComponent(p.holdId)}/confirm`, { invoiceNo: p.invoiceNo, occurredAt: p.at.toISOString() }, CONFIRM_TIMEOUT_MS);
  if (reply.kind === 'ANSWERED' && reply.status === 200) {
    await prisma.payment.update({ where: { id: p.id }, data: { holdConfirmedAt: new Date() } });
    return 'CONFIRMED';
  }
  const answer = reply.kind === 'ANSWERED' ? reply.body?.data?.answer : null;
  if (answer === 'HOLD_EXPIRED' || answer === 'HOLD_RELEASED' || answer === 'HOLD_UNKNOWN') {
    await prisma.payment.update({ where: { id: p.id }, data: { holdNote: `Inventory answered ${answer}: the customer's points or credit were not used.` } });
    return 'GONE';
  }
  return 'RETRY';
}

/** The moment a sale commits: its holds confirmed, first attempt here. Returns lines for the cashier. */
export async function confirmSaleHolds(clientId: string, saleId: string): Promise<string[]> {
  const link = await liveLink(clientId);
  if (!link) return [];
  const rows = await prisma.payment.findMany({
    where: { saleId, clientId, holdId: { not: null }, holdConfirmedAt: null, holdNote: null },
    select: { id: true, holdId: true, method: true, createdAt: true, sale: { select: { invoiceNo: true } } }
  });
  const notes: string[] = [];
  for (const r of rows) {
    const out = await confirmOne(link, { id: r.id, holdId: r.holdId!, invoiceNo: r.sale.invoiceNo, at: r.createdAt });
    if (out === 'GONE') notes.push(r.method === 'VOUCHER' ? 'The gift voucher could not be confirmed; nothing came off it. The bill stands.' : `${r.method === 'POINTS' ? 'Points' : 'Store credit'} could not be confirmed; the customer's balance was not used. The bill stands.`);
  }
  return notes;
}

/** The loop's pass: every hold still waiting for its confirm, until Inventory answers. */
export async function confirmPendingHolds(clientId: string, max = 20) {
  const link = await liveLink(clientId);
  if (!link) return 0;
  const rows = await prisma.payment.findMany({
    where: { clientId, holdId: { not: null }, holdConfirmedAt: null, holdNote: null },
    orderBy: { createdAt: 'asc' }, take: max,
    select: { id: true, holdId: true, createdAt: true, sale: { select: { invoiceNo: true } } }
  });
  let done = 0;
  for (const r of rows) {
    if ((await confirmOne(link, { id: r.id, holdId: r.holdId!, invoiceNo: r.sale.invoiceNo, at: r.createdAt })) !== 'RETRY') done++;
  }
  return done;
}

/**
 * For the two paths that do not take holds -- an exchange's new bill, and money collected later on a
 * kept order. Points there would be spent with nothing held in Inventory (it would never deduct
 * them), and in a connected shop store credit would come off the till's own copy only, leaving
 * Inventory's whole and spendable online. Both are refused in words until those paths carry a hold.
 *
 * ponytail: refusing is the safe stop. Carrying holds on a collection needs Inventory to settle them
 * from payment.updated, which is not agreed yet.
 */
export async function refuseUnheldBalances(clientId: string, payments: { method: string }[], where: string) {
  if (payments.some(p => p.method === 'VOUCHER')) {
    throw badRequest(`A gift voucher is spent on a new bill at the till, not on ${where}. Take this payment another way.`, { code: 'VOUCHER_UNAVAILABLE' });
  }
  if (payments.some(p => p.method === 'POINTS')) {
    throw badRequest(`Points are spent on a new bill at the till, not on ${where}. Take this payment another way.`, { code: 'POINTS_UNAVAILABLE' });
  }
  if (payments.some(p => p.method === 'CREDIT') && await walletIsInventorys(clientId)) {
    throw badRequest(`This shop's store credit is kept in Inventory, and can't be taken on ${where} yet. Take this payment another way.`, { code: 'CREDIT_UNAVAILABLE' });
  }
}
