import { prisma } from '../../lib/prisma';
import { newReceiptToken as newToken, receiptUrl } from '../../utils/receiptLink';
import { Actor, systemActor } from '../../types/actor';
import { notFound } from '../../utils/httpError';
import { getSale } from '../sale/sale.service';
import { receiptDocument } from './document';
import { renderPdf, pictureOf } from './pdf';
import { renderInvoice } from './invoice';
import { fetchBytes } from '../inventory-link/client';

/**
 * Digital receipts. POS-RCPT-002 (PDF), POS-RCPT-009 (the receipt's own web address).
 *
 * THE LINK IS THE KEY. A bill's digital receipt lives at /r/<token>, where the token is 24 random
 * characters made when the bill is saved. Anyone holding the paper -- which carries it as a QR code
 * -- can open it; nobody can guess one. It shows the bill and nothing else: no ids, no other bills,
 * the customer's number masked exactly as on the paper.
 */

export { newToken, receiptUrl };

/**
 * The token for a bill, making one if the bill predates digital receipts. Safe under a race: the
 * update only fills an empty slot, so two callers end up reading the same token.
 */
export async function ensureToken(actor: Actor, saleId: string): Promise<string> {
  const sale = await prisma.sale.findFirst({ where: { id: saleId, clientId: actor.clientId }, select: { receiptToken: true } });
  if (!sale) throw notFound('That bill was not found.');
  if (sale.receiptToken) return sale.receiptToken;
  await prisma.sale.updateMany({ where: { id: saleId, clientId: actor.clientId, receiptToken: null }, data: { receiptToken: newToken() } });
  const after = await prisma.sale.findFirstOrThrow({ where: { id: saleId }, select: { receiptToken: true } });
  return after.receiptToken!;
}

export async function receiptLink(actor: Actor, saleId: string) {
  const token = await ensureToken(actor, saleId);
  return { token, url: receiptUrl(token) };
}

/** The bill as a PDF, for the till's own Download button and for WhatsApp. */
export async function pdfFor(actor: Actor, saleId: string, format: 'invoice' | 'slip' = 'invoice') {
  const token = await ensureToken(actor, saleId);
  const sale = await getSale(actor, saleId);
  const url = receiptUrl(token);
  const logo = await httpsLogo(actor.clientId, sale.shop?.logoUrl) ?? dataLogo(sale.shop?.logoUrl);
  // The customer's copy is the A4 invoice (2 Dec); the 80 mm slip stays for a shop's own printer.
  const pdf = format === 'slip'
    ? renderPdf(receiptDocument(sale, { receiptUrl: url, logo }), { qr: url })
    : await renderInvoice(sale, { receiptUrl: url, logo });
  return { invoiceNo: sale.invoiceNo, pdf, sale, url };
}

/** A logo chosen on the till (a JPEG data address), for the invoice. */
function dataLogo(logoUrl: unknown): Buffer | null {
  const jpeg = 'data:image/jpeg;base64,';
  return typeof logoUrl === 'string' && logoUrl.startsWith(jpeg) ? Buffer.from(logoUrl.slice(jpeg.length), 'base64') : null;
}

// ponytail: per-process cache, keyed by shop and logo address -- a new logo in Inventory is a new address.
const logos = new Map<string, Buffer>();
// A logo that could not be had (Inventory's 502 for one over its pixel limit, 1 Dec, answers the same
// every time) is not asked for again for 10 minutes, so each bill does not cost Inventory a fetch.
const missed = new Map<string, number>();
const MISS_MS = 10 * 60_000;

/**
 * Inventory's logo for the PDF. Inventory stores pictures as WebP, which a PDF cannot carry, so a
 * connected till asks for the PRINT copy (GET /logo-print: PNG, at most 400 px, on the till key);
 * failing that, the logo's own address, which may already be a PNG or JPEG. Only a picture the PDF
 * can draw is kept. Slow, missing or unreadable: the PDF goes without -- never held up for it.
 */
async function httpsLogo(clientId: string, logoUrl: unknown): Promise<Buffer | null> {
  if (typeof logoUrl !== 'string' || !logoUrl.startsWith('https://')) return null;
  const key = `${clientId} ${logoUrl}`;
  const kept = logos.get(key);
  if (kept) return kept;
  const missedAt = missed.get(key);
  if (missedAt && Date.now() - missedAt < MISS_MS) return null;
  const link = await prisma.inventoryLink.findUnique({ where: { clientId }, select: { connected: true, baseUrl: true, keyCipher: true } });
  const candidates = [
    () => (link?.connected ? fetchBytes('/logo-print', link) : Promise.resolve(null)),
    () => fetchBytes(logoUrl)
  ];
  for (const get of candidates) {
    const bytes = await get().catch(() => null);
    if (bytes && pictureOf(bytes)) {
      if (logos.size > 200) logos.clear();
      logos.set(key, bytes);
      return bytes;
    }
  }
  if (missed.size > 200) missed.clear();
  missed.set(key, Date.now());
  return null;
}

/*
 * WHAT THE PUBLIC PAGE MAY SHOW: what the paper bill prints, and nothing else (17 Nov, security audit
 * pos-run-1). This used to pass the staff view through and strip a few keys, so every payment's
 * reference went out to anyone with the link -- for a gift voucher that is the voucher's CODE, which
 * spends whatever is left on it -- with the manager's note on why a payment was voided, print counts
 * and the offline flag. Now it is a list of what may go out; anything added to the staff view later
 * stays private unless it is added here on purpose.
 */
const PUBLIC_SALE_FIELDS = [
  'invoiceNo', 'createdAt', 'kind', 'status', 'documentKind', 'fulfilment', 'promisedAt', 'handoverDuePaise', 'owedPaise',
  'subtotalPaise', 'discountPaise', 'offersPaise', 'taxPaise', 'roundOffPaise', 'totalPaise', 'savedPaise', 'interState',
  'note', 'buyerName', 'buyerGstin', 'buyerAddress', 'salespersonName',
  'pointsEarned', 'pointsUsed', 'pointsBalanceAfter', 'shop'
] as const;

/** A payment as the paper shows it: how and how much -- the reference only for a cheque, which is printed. */
const publicPayment = (p: any) => ({
  method: p.method, amountPaise: p.amountPaise, tenderedPaise: p.tenderedPaise ?? null, changePaise: p.changePaise ?? null,
  status: p.status, reference: p.method === 'CHEQUE' ? p.reference ?? null : null
});

/** Strip everything that identifies a row in OUR database. A public page gets the bill, not our keys. */
function publicShape(sale: any, token: string) {
  const { counter, cashier, customer, lines, payments, returns, exchangedFrom } = sale;
  const rest = Object.fromEntries(PUBLIC_SALE_FIELDS.filter((k) => k in sale).map((k) => [k, sale[k]]));
  return {
    ...rest,
    receiptUrl: receiptUrl(token),
    counter: counter ? { name: counter.name } : null,
    cashier: cashier ? { name: cashier.name } : null,
    customer: customer ? { name: customer.name, phoneMasked: customer.phoneMasked } : null,
    // No internal id of any kind on a page anyone with the link can open: the line's, or the item's.
    lines: lines.map(({ id: _i, itemId: _t, ...l }: any) => l),
    payments: payments.map(publicPayment),
    returns: (returns ?? []).map((r: any) => ({ creditNoteNo: r.creditNoteNo, totalPaise: r.totalPaise, createdAt: r.createdAt })),
    exchangedFrom: exchangedFrom ? { originalInvoiceNo: exchangedFrom.originalInvoiceNo, creditNoteNo: exchangedFrom.creditNoteNo } : null
  };
}

async function byToken(token: string) {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token ?? '')) throw notFound('That receipt link is not right. Check it against the paper receipt.');
  const sale = await prisma.sale.findUnique({ where: { receiptToken: token }, select: { id: true, clientId: true } });
  if (!sale) throw notFound('That receipt link is not right. Check it against the paper receipt.');
  return sale;
}

/** GET /public/receipts/:token -- what the customer sees. */
export async function publicReceipt(token: string) {
  const ref = await byToken(token);
  const sale = await getSale(systemActor(ref.clientId), ref.id);
  return publicShape(sale, token);
}

export async function publicPdf(token: string) {
  const ref = await byToken(token);
  return pdfFor(systemActor(ref.clientId), ref.id);
}
