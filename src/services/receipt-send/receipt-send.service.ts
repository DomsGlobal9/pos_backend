import { errorName } from '../../utils/errors';
import { known } from '../customers/current';
import { prisma } from '../../lib/prisma';
import { Actor } from '../../types/actor';
import { badRequest, conflict, forbidden, notFound } from '../../utils/httpError';
import { record } from '../audit';
import { pdfFor } from '../receipts';
import { inr } from '../receipts/invoice';
import { getReturn } from '../returns';
import { FINAL, nextStatus } from './send-status';
import { noteLateFailure } from './late-failure';

/**
 * Sending a customer their bill. POS-RCPT-006 (WhatsApp). Email and SMS wait on a provider.
 *
 * Through ScaleEzy's WhatsApp service, as its module guide says (inventory/backend/whatsapp-service
 * /docs/USING-FROM-A-MODULE.md), and keeping its rules:
 *
 *   - FROM THE SHOP'S OWN NUMBER, to the shop's own customer: `from: { clientId }`, kind C2
 *   - A PERSON'S TILL SENDS. One message per bill (the once-key). Since 20 Dec the till presses it itself after a
 *     sale (owner's decision, with a setting to turn it off): the server still takes only a signed-in person, never
 *     other software, and never more than one message for the same bill
 *   - THE SERVER DECIDES WHO: the bill's own customer. The browser sends a bill and nothing else
 *
 * THE PHASE 10 GATE: a receipt that fails can never damage the sale. This runs in its own request,
 * long after the bill committed; it writes only to `receipt_sends`; and every failure comes back as
 * one sentence while the bill stays exactly as it was.
 */

/**
 * What the WhatsApp service answers (engineering audit, 7 Dec 2026: was any). Every field may be missing --
 * an error page, a proxy -- so each is read with a fallback where it is used.
 */
type WhatsAppReply = {
  id?: string; status?: string; failReason?: string | null; error?: { message?: string };
  phone?: string | null; linkedAt?: string | null; lastSeenAt?: string | null;
} | null;

export function whatsappConfig() {
  const url = (process.env.WHATSAPP_SERVICE_URL ?? '').trim().replace(/\/+$/, '');
  /*
   * Either name. create-module prints `WHATSAPP_SERVICE_KEY=...` and every other module on the
   * service uses that, so somebody pasting the script's own output into Render would otherwise get
   * a till that says "not set up" and no reason why. WHATSAPP_MODULE_KEY is what this service was
   * written with and still works, so nothing deployed has to change.
   */
  const key = (process.env.WHATSAPP_SERVICE_KEY ?? process.env.WHATSAPP_MODULE_KEY ?? '').trim();
  return url && key ? { url, key } : null;
}

const DOCS = 'the bill';

/*
 * A CREDIT NOTE ON WHATSAPP, from the shop's own number (13 Oct: on a shop with its number linked, the
 * credit note could only be shared from the cashier's own phone). The service's kind C5. The same rules
 * as a bill: a person presses it, one message per press, to the note's own customer, and the text is
 * made here. A plain message with the figures -- the till has no credit-note PDF.
 */
const HOW: Record<string, string> = { CASH: 'cash', UPI: 'UPI', CARD: 'card', STORE_CREDIT: 'store credit', EXCHANGE: 'towards the new bill', VOUCHER: 'back onto the gift voucher' };
export async function sendCreditNote(actor: Actor, returnId: string, input: { onceKey: string }) {
  if (actor.kind !== 'USER') throw forbidden('A credit note is sent by someone at the till, not by other software.', { code: 'NOT_PERMITTED' });
  if (!input.onceKey || input.onceKey.length < 8) throw badRequest('This send needs a key.');
  const note = await getReturn(actor, returnId);
  // One press, one message: the same press again (a double tap, a retry after a slow answer) returns
  // the first send instead of asking the service a second time (3 Dec).
  const already = await prisma.receiptSend.findUnique({ where: { onceKey: `cn-${input.onceKey}` } });
  if (already) {
    if (already.clientId !== actor.clientId || already.saleId !== note.id) throw conflict('That send key is already in use. Try again.');
    if (already.status === 'FAILED') throw conflict(already.failReason ?? 'That send did not go. Press Send again.', { code: 'SEND_FAILED' });
    return { to: `••••${already.toLast4}`, status: already.status };
  }
  const phone: string | undefined = note.customer?.phone ?? undefined;
  if (!phone) throw badRequest('This credit note has no customer on it, so there is no number to send it to.', { code: 'NO_CUSTOMER' });
  const config = whatsappConfig();
  if (!config) throw conflict('WhatsApp is not set up for this till yet. Print the credit note instead.', { code: 'NOT_CONFIGURED' });

  const back = (note.refunds ?? []).map((r) => `${inr(r.amountPaise)} ${HOW[r.method] ?? r.method}`).join(', ');
  // Laid out like the bill's own message (3 Dec): the shop, what it is, the money, one thing a line.
  const text = [
    `*${note.shop?.shopName ?? 'The shop'}*`,
    `Credit note ${note.creditNoteNo}`,
    ...(note.originalSale?.invoiceNo ? [`Against invoice ${note.originalSale.invoiceNo}`] : []),
    `Amount returned: ${inr(note.totalPaise)}` + (back ? ` (${back})` : ''),
    ...(note.pointsBack > 0 ? [`Points back: ${note.pointsBack}`] : []),
    ...((note.refunds ?? []).some(r => r.method === 'STORE_CREDIT') && note.customer?.storeCreditPaise != null ? [`Store credit now: ${inr(note.customer.storeCreditPaise)}`] : []),   // Inventory's figure, or left out (3 Dec)
    '',
    'Thank you for shopping with us.'
  ].join('\n');
  let failReason: string | null = null;
  let providerId: string | null = null;
  try {
    const res = await fetch(`${config.url}/v1/messages`, {
      method: 'POST',
      signal: AbortSignal.timeout(15_000), redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-module-key': config.key },
      body: JSON.stringify({
        from: { clientId: await platformClientId(actor.clientId) }, to: phone, text,
        kind: 'C5', reference: note.creditNoteNo, idempotencyKey: `pos-cn-${input.onceKey}`
      })
    });
    const body = (await res.json().catch(() => null)) as WhatsAppReply;
    if (res.status !== 202 && res.status !== 200) failReason = body?.error?.message ?? `WhatsApp did not take the credit note (${res.status}).`;
    else providerId = body?.id ?? null;
  } catch (error) {
    failReason = errorName(error) === 'TimeoutError' ? 'WhatsApp took too long to answer. Try sending again.' : 'WhatsApp could not be reached. Try sending again.';
  }
  // Kept like a bill's send, under the credit note's own id, so its ticks (and a late "not on
  // WhatsApp") reach the credit note's screen too (13 Oct).
  await prisma.receiptSend.create({
    data: {
      clientId: actor.clientId, saleId: note.id, channel: 'WHATSAPP', toLast4: phone.slice(-4), status: failReason ? 'FAILED' : 'QUEUED',
      providerId, failReason, byId: actor.id ?? null, onceKey: `cn-${input.onceKey}`
    }
  }).catch(() => null);
  await record(actor, { action: 'receipt.sent', subject: note.creditNoteNo, detail: { channel: 'WHATSAPP', document: 'CREDIT_NOTE', status: failReason ? 'FAILED' : 'QUEUED', toLast4: phone.slice(-4) } });
  if (failReason) throw conflict(failReason, { code: 'SEND_FAILED' });
  return { to: `••••${phone.slice(-4)}`, status: 'QUEUED' };
}

/**
 * A short message from the shop's own number to one customer: a gift voucher's code, "your order is ready" (20 Dec).
 * Same rules as a bill: the shop's linked number, one message per key (a replay returns the first), kept in the same
 * list as bill sends, and a failure is one sentence that changes nothing else. `documentId` is the voucher or the
 * order, kept like a credit note's (no foreign key).
 */
export async function sendShopMessage(
  actor: Actor,
  m: { to: string; text: string; kind: 'C2' | 'C4'; reference: string; documentId: string; onceKey: string; document: string }
): Promise<{ to: string; status: string }> {
  const phone = String(m.to ?? '').replace(/\D/g, '');
  if (phone.length < 10) throw badRequest('There is no phone number to send this to.', { code: 'NO_CUSTOMER' });
  const key = `msg-${m.onceKey}`;
  const already = await prisma.receiptSend.findUnique({ where: { onceKey: key } });
  if (already) {
    if (already.clientId !== actor.clientId) throw conflict('That send key is already in use. Try again.');
    if (already.status === 'FAILED') throw conflict(already.failReason ?? 'That send did not go. Press Send again.', { code: 'SEND_FAILED' });
    return { to: `••••${already.toLast4}`, status: already.status };
  }
  const config = whatsappConfig();
  if (!config) throw conflict('WhatsApp is not set up for this till yet.', { code: 'NOT_CONFIGURED' });
  let failReason: string | null = null;
  let providerId: string | null = null;
  try {
    const res = await fetch(`${config.url}/v1/messages`, {
      method: 'POST', signal: AbortSignal.timeout(15_000), redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-module-key': config.key },
      body: JSON.stringify({ from: { clientId: await platformClientId(actor.clientId) }, to: phone.length === 10 ? `91${phone}` : phone, text: m.text, kind: m.kind, reference: m.reference, idempotencyKey: `pos-${key}` })
    });
    const body = (await res.json().catch(() => null)) as WhatsAppReply;
    if (res.status !== 202 && res.status !== 200) failReason = body?.error?.message ?? `WhatsApp did not take the message (${res.status}).`;
    else providerId = body?.id ?? null;
  } catch (error) {
    failReason = errorName(error) === 'TimeoutError' ? 'WhatsApp took too long to answer. Try sending again.' : 'WhatsApp could not be reached. Try sending again.';
  }
  await prisma.receiptSend.create({
    data: { clientId: actor.clientId, saleId: m.documentId, channel: 'WHATSAPP', toLast4: phone.slice(-4), status: failReason ? 'FAILED' : 'QUEUED', providerId, failReason, byId: actor.id ?? null, onceKey: key }
  }).catch(() => null);
  await record(actor, { action: 'receipt.sent', subject: m.reference, detail: { channel: 'WHATSAPP', document: m.document, status: failReason ? 'FAILED' : 'QUEUED', toLast4: phone.slice(-4) } });
  if (failReason) throw conflict(failReason, { code: 'SEND_FAILED' });
  return { to: `••••${phone.slice(-4)}`, status: 'QUEUED' };
}

export interface WhatsAppAccount { status: string; phone: string | null; linkedAt: string | null; lastSeenAt: string | null }

/*
 * THE SHOP'S LINKED NUMBER, as the WhatsApp service knows it (12 Oct: Settings showed nothing, and the
 * WhatsApp button appeared for a shop with no number linked). One link per shop, made in Inventory's
 * Settings -> WhatsApp and shared by every module; the till only reads it. Asked at most once a minute
 * per shop, so the screens that need it cost nothing. Null: the service is not set up, or did not answer.
 */
const accounts = new Map<string, { at: number; value: WhatsAppAccount | null }>();
/** The service said a number connected or dropped: ask again next time. */
export const forgetAccounts = () => accounts.clear();
export async function whatsappAccount(ownClientId: string, opts: { fresh?: boolean } = {}): Promise<WhatsAppAccount | null> {
  const config = whatsappConfig();
  if (!config) return null;
  const clientId = await platformClientId(ownClientId);
  const cached = accounts.get(clientId);
  // fresh: the owner is linking right now and the screen asks every few seconds (25 Nov).
  if (!opts.fresh && cached && Date.now() - cached.at < 60_000) return cached.value;
  let value: WhatsAppAccount | null = null;
  try {
    const res = await fetch(`${config.url}/v1/accounts/client/${encodeURIComponent(clientId)}`, {
      headers: { 'x-module-key': config.key }, signal: AbortSignal.timeout(3_000), redirect: 'error'
    });
    if (res.ok) {
      const body = (await res.json()) as WhatsAppReply;
      value = { status: String(body?.status ?? 'NOT_LINKED'), phone: body?.phone ?? null, linkedAt: body?.linkedAt ?? null, lastSeenAt: body?.lastSeenAt ?? null };
    }
  } catch { /* unknown: left null, and not cached, so the next screen asks again */ }
  if (value) accounts.set(clientId, { at: Date.now(), value });
  return value;
}

/*
 * WHO THE SHOP IS to the WhatsApp service: Inventory's platform id ("sphl"), which the till's own id
 * may not be (pos-uitest is "pos-e2e-..." there). From the catalogue; the till's own id until it says.
 * A different id is "a second shop with no link" (the service's rule 6).
 */
export async function platformClientId(clientId: string) {
  const link = await prisma.inventoryLink.findUnique({ where: { clientId }, select: { platformClientId: true } });
  return link?.platformClientId ?? clientId;
}

export async function sendReceipt(actor: Actor, saleId: string, input: { onceKey: string; channel?: string }) {
  /*
   * A PERSON, every time. The service's rule is one message per press and never automatic, because
   * a linked number that sends on its own is how a shop's WhatsApp gets banned -- and that rule was
   * written in the comment above and enforced by nothing. It holds today only because a person is
   * the only actor this service can mint; the moment a client's own software gets an API key
   * (Phase 12, the kind is already declared) it would have been able to send from the shop's number
   * in a loop. One line now, rather than a hole later.
   */
  if (actor.kind !== 'USER') {
    throw forbidden('A receipt is sent by someone at the till, not by other software.', { code: 'NOT_PERMITTED' });
  }
  const channel = input.channel ?? 'WHATSAPP';
  if (channel === 'EMAIL' || channel === 'SMS') {
    throw conflict(`${channel === 'EMAIL' ? 'Email' : 'SMS'} receipts are not set up yet. Send it on WhatsApp, or print it.`, { code: 'NOT_CONFIGURED' });
  }
  if (channel !== 'WHATSAPP') throw badRequest('Choose how to send the receipt.');
  if (!input.onceKey || input.onceKey.length < 8) throw badRequest('This send needs a key.');

  // One press, one message: a second press of the same button returns the first.
  const already = await prisma.receiptSend.findUnique({ where: { onceKey: input.onceKey } });
  if (already) {
    if (already.clientId !== actor.clientId || already.saleId !== saleId) throw conflict('That send key is already in use. Try again.');
    return { replayed: true, send: view(already) };
  }

  const sale = await prisma.sale.findFirst({
    where: { id: saleId, clientId: actor.clientId },
    select: { id: true, invoiceNo: true, totalPaise: true, customer: { select: { phone: true, name: true } } }
  });
  if (!sale) throw notFound('That bill was not found.');
  const phone = known(sale.customer)?.phone;
  if (!phone) {
    throw badRequest('This bill has no customer on it, so there is no number to send it to. Print it, or show them the QR code.', { code: 'NO_CUSTOMER' });
  }

  const config = whatsappConfig();
  if (!config) {
    throw conflict('WhatsApp receipts are not set up for this till yet. Print the bill, or show the QR code.', { code: 'NOT_CONFIGURED' });
  }

  const { pdf, url, sale: full } = await pdfFor(actor, saleId);
  const shopName = full.shop?.shopName ?? 'the shop';
  // Short and plain, the invoice itself attached (2 Dec): the link opens it on screen first, Download saves it.
  const text = [
    `*${shopName}*`,
    `Invoice ${sale.invoiceNo}`,
    `Amount: ${inr(sale.totalPaise)}`,
    // A kept or credit bill with money still owed says what was paid and what is left (3 Dec).
    ...(full.owedPaise > 0 ? [`Paid: ${inr(sale.totalPaise - full.owedPaise)}`, `Balance due: ${inr(full.owedPaise)}`] : []),
    '',
    'Your invoice is attached. To see it online:',
    url,
    '',
    'Thank you for shopping with us.'
  ].join('\n');

  const row = await prisma.receiptSend.create({
    data: {
      clientId: actor.clientId, saleId, channel, toLast4: phone.slice(-4), status: 'SENDING',
      byId: actor.kind === 'USER' ? actor.id : null, onceKey: input.onceKey
    }
  });

  let status = 'FAILED';
  let providerId: string | null = null;
  let failReason: string | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(`${config.url}/v1/messages`, {
      method: 'POST',
      signal: controller.signal, redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-module-key': config.key },
      body: JSON.stringify({
        from: { clientId: await platformClientId(actor.clientId) },
        to: phone,
        text,
        document: { fileName: `${sale.invoiceNo.replace(/[^\w-]+/g, '-')}.pdf`, mimeType: 'application/pdf', base64: pdf.toString('base64') },
        kind: 'C2',
        reference: sale.invoiceNo,
        idempotencyKey: `pos-receipt-${input.onceKey}`
      })
    }).finally(() => clearTimeout(timer));
    const body = (await res.json().catch(() => null)) as WhatsAppReply;
    if (res.status === 202 || res.status === 200) {
      status = 'QUEUED';
      providerId = body?.id ?? null;
    } else {
      // The service's own sentence is written for people ("This person replied STOP") -- pass it on.
      failReason = body?.error?.message ?? `WhatsApp did not take ${DOCS} (${res.status}).`;
    }
  } catch (error) {
    failReason = errorName(error) === 'AbortError'
      ? 'WhatsApp took too long to answer. The bill is saved — try sending again.'
      : 'WhatsApp could not be reached. The bill is saved — try sending again.';
  }

  const saved = await prisma.receiptSend.update({ where: { id: row.id }, data: { status, providerId, failReason } });
  await record(actor, { action: 'receipt.sent', subject: sale.invoiceNo, detail: { channel, status, toLast4: phone.slice(-4) } });

  if (status === 'FAILED') {
    throw conflict(failReason!, { code: 'SEND_FAILED', send: view(saved) });
  }
  return { replayed: false, send: view(saved) };
}

function view(row: { id: string; channel: string; toLast4: string; status: string; failReason: string | null; createdAt: Date }) {
  return { id: row.id, channel: row.channel, to: `••••${row.toLast4}`, status: row.status, failReason: row.failReason, at: row.createdAt };
}

/**
 * The sends for a bill, newest first -- with their latest status asked of the WhatsApp service for
 * the few still on their way. A status that cannot be fetched is left as it was.
 */
export async function sendsFor(actor: Actor, saleId: string) {
  const rows = await prisma.receiptSend.findMany({ where: { clientId: actor.clientId, saleId }, orderBy: { createdAt: 'desc' }, take: 10 });
  const config = whatsappConfig();
  if (config) {
    // DELIVERED too (13 Oct, live: it never became "read" when the service's webhook did not reach us).
    for (const r of rows.filter(x => x.providerId && ['QUEUED', 'SENT', 'DELIVERED'].includes(x.status)).slice(0, 3)) {
      try {
        const res = await fetch(`${config.url}/v1/messages/${r.providerId}`, { headers: { 'x-module-key': config.key }, signal: AbortSignal.timeout(3_000), redirect: 'error' });
        if (!res.ok) continue;
        const body = (await res.json()) as WhatsAppReply;
        const moved = nextStatus(r.status, String(body?.status ?? '').toUpperCase());
        if (moved) {
          // Only from the status it had when asked: the service's own tick may have moved it meanwhile (22 Dec), and a
          // failure is written to Activity by whichever of the two moved it, once.
          const { count } = await prisma.receiptSend.updateMany({
            where: { id: r.id, status: r.status },
            data: { status: moved, failReason: body?.failReason ?? r.failReason }
          });
          if (count === 1) {
            if (FINAL.has(moved)) await noteLateFailure(r, moved, body?.failReason ?? null);
            Object.assign(r, { status: moved, failReason: body?.failReason ?? r.failReason });
          }
        }
      } catch { /* the status stays as last known */ }
    }
  }
  return rows.map(view);
}
