/**
 * verify-inventory-link -- the POS side of the Inventory link. Phase 8.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:inventory-link
 *
 * A dev server on the same database must run with DISABLE_BACKGROUND_JOBS=1 (or be stopped). Its
 * delivery loop serves every connected shop, this suite's stand-in one too, every 15 s: when a tick
 * lands mid-test it holds the lease ("BUSY") or settles a bill first, and a check here fails for no
 * fault of the till. Seen now and then on 9 and 10 Oct; not a production issue (the lease is right).
 *
 * READ THIS FIRST. Inventory's POS endpoints do not exist yet -- the Inventory session is building
 * them to docs/product/INVENTORY-CONTRACT.md. Until they do, this suite runs a small local HTTP
 * server that answers EXACTLY as the contract says. It proves the POS's side: order, retries,
 * stopping for a person, the key handling, the catalogue mapping. It does NOT prove the two systems
 * work together. That is a separate check, run against the real Inventory once it exists.
 *
 * It uses a shop id of its own (not the till's dev shop), so nothing here touches the till's real
 * items, sales or link. Everything it makes is deleted at the end.
 */

import http from 'http';
import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { connect, disconnect, retry, status, deliverNext, drain, syncCatalogue, backoffFor, checkSettlements, reportSkips, runOnce } from '../services/inventory-link';
import { leaveOut, resendFrom } from '../services/inventory-link';
import { inventoryNameFor, inventoryLookup } from '../services/inventory-link/holds.service';
import { readErasures } from '../services/inventory-link/erasures.service';
import { quoteBasket, heldQuote, __forgetQuote, COULD_NOT_CHECK, toInventory, walletFor, confirmPendingHolds } from '../services/inventory-link';
import { createQr, qrStatus, closeQr, confirmQrPayments } from '../services/inventory-link';
import { completeSale, getSale } from '../services/sale';
import { setLogo } from '../services/shop';
import { receiptDocument, pdfFor } from '../services/receipts';
import { discountLabel } from '../services/receipts/document';
import { figures, todayString } from '../services/day-close';
import { report } from '../services/reports';
import { deflateSync } from 'zlib';
import { createExchange, createReturn, eligibility } from '../services/returns';
import { sellVoucher, checkVoucher } from '../services/vouchers';
import { addMachine, startRequest, useTransport } from '../services/card-machines';
import { collect, writeOff, handOver } from '../services/orders';
import { resolve as resolvePayment } from '../services/payments';
import { platformClientId } from '../services/receipt-send';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
async function refused(name: string, run: () => Promise<unknown>, expect: RegExp, code?: string) {
  try { await run(); failed++; console.error(`  FAIL  ${name}\n          it was allowed`); }
  catch (e: any) { ok(name, expect.test(e.message ?? '') && (!code || e.details?.code === code), `message: ${e.message} / ${e.details?.code}`); }
}

// ------------------------------------------------------------------------------------------------
// A stand-in for Inventory, answering as INVENTORY-CONTRACT.md says. Not the real thing -- see above.
// ------------------------------------------------------------------------------------------------
const KEY = `pos_live_${randomUUID().replace(/-/g, '')}`;
const stand = {
  // Inventory's list of erased customers (12 Nov, Inventory 11f5f58).
  erasures: [] as { id: number; phone: string; erasedAt: string }[],
  seen: [] as any[],
  applied: new Set<number>(),
  skipped: new Set<string>(),
  answer: null as null | ((body: any) => { status: number; body: any } | null),
  catalogue: [] as any[][],
  // The shop's GST registration, as /catalogue now carries it. null = the field is absent, as it was before 6 Oct.
  gst: null as null | { registration: string; stateCode: string | null },
  // Cloth (16 Nov): the shop's smallest cut, and the X-Pos-Units header the till last sent.
  lengths: null as null | { on: boolean; minCutCm: number },
  unitsHeader: null as null | string,
  // The shop's discount limit as /catalogue carries it: { maxPercent } | { unlimited: true } | absent.
  manualDiscount: null as null | { maxPercent?: number; unlimited?: boolean },
  returns: undefined as undefined | { windowDays?: unknown; staffMaxPaise?: unknown },
  shop: null as null | { logoUrl?: string | null; [k: string]: unknown },
  // GET /logo-print: the logo as a PNG a PDF can carry (Inventory stores WebP). null = 404.
  logoPrint: null as null | Buffer,
  // GET /logo-print answering a redirect to here instead (3 Dec): the till key must not follow it.
  logoRedirect: null as null | string,
  // Self-confirming UPI (PLAN-payments Step 2): the switch /catalogue carries, and the QRs made.
  upiQr: null as null | { enabled: boolean },
  qrRefuse: null as null | string,
  qrDown: false,
  qrs: new Map<string, { amountPaise: number; status: string; utr: string | null; paidPaise: number }>(),
  qrPay(qrId: string, paidPaise: number, utr: string, wrong = false) {
    const q = this.qrs.get(qrId)!; q.paidPaise = paidPaise; q.utr = utr; q.status = wrong ? 'PAID_WRONG_AMOUNT' : 'PAID';
  },
  /*
   * POST /quote (§9). The default is "10% off every line"; a test may set its own answerer, or
   * `quoteStatus` to make the stand-in refuse. Every request is kept so a test can see what the
   * POS asked -- the codes, the quantities, the customer, the code.
   */
  // What each code costs on the tag, so a quote can name the same list price the till holds.
  prices: new Map<string, number>(),
  quotes: [] as any[],
  /*
   * §10: wallets by phone, and the holds taken against them. A balance a till may spend is the
   * ledger less every live hold, as Inventory's is. `confirmFail` answers 500 that many times;
   * `confirmAnswer` makes every confirm answer that refusal (HOLD_EXPIRED and so on).
   */
  wallets: new Map<string, { name: string; points: number; pointValuePaise: number; creditPaise: number }>(),
  holds: new Map<string, { key: string; phone: string; kind: string; amount: number; valuePaise: number; status: string }>(),
  holdKeys: new Map<string, string>(),
  // Gift vouchers: Inventory holds them (16 Oct). code -> voucher; idempotencyKey -> code.
  vouchers: new Map<string, { balance: number; expiresAt: string; status: string; buyerName: string | null }>(),
  voucherKeys: new Map<string, string>(),
  voucherSales: [] as any[],
  // order.handed_over (Inventory f3bbfc5): APPLIED at once, or UNKNOWN_ORDER for a bill it never had.
  handoverAnswer: null as null | 'UNKNOWN_ORDER',
  // The shop's voucher switch and limits, as /catalogue carries them (19 Oct). null = absent (an older Inventory).
  giftVouchers: null as null | { enabled: boolean; minPaise?: number; maxPaise?: number },
  confirmFail: 0,
  confirmAnswer: null as null | string,
  quoteAnswer: null as null | ((body: any) => any),
  quoteStatus: 200,
  noPosLink: false,
  /*
   * Inventory since 27 Sep: a sale is answered 202 ACCEPTED + reference at once and applied by a
   * worker; GET /events/status?invoiceNo= says how it ended. Resent while queued: 202, the same
   * reference. Resent after it applied: 200 ALREADY_APPLIED. As measured on the real one.
   */
  async: false,
  jobs: new Map<string, { reference: string; status: string; settledAt: string | null; answer?: string; detail?: string; warnings?: string[]; points?: any }>(),
  statusCalls: 0
};
const settle = (invoiceNo: string, status: 'APPLIED' | 'REJECTED' | 'RUNNING', extra: { answer?: string; detail?: string; warnings?: string[]; points?: any } = {}) => {
  const job = stand.jobs.get(invoiceNo)!;
  Object.assign(job, { status, settledAt: status === 'RUNNING' ? null : new Date().toISOString() }, extra);
};
function serve(port = 0): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: any) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers['x-storefront-key'] !== KEY) return send(401, { success: false, message: 'Bad key' });
      const url = new URL(req.url ?? '/', 'http://x');
      if (stand.noPosLink) return send(404, { success: false, message: 'Not found' });
      if (req.method === 'GET' && url.pathname === '/catalogue') {
        stand.unitsHeader = String(req.headers['x-pos-units'] ?? '');
        const cursor = url.searchParams.get('cursor');
        const i = cursor ? Number(cursor.replace('c', '')) : 0;
        const pages = stand.catalogue;
        const page = pages[i] ?? [];
        return send(200, { success: true, data: { products: page, hasMore: i + 1 < pages.length, nextCursor: `c${Math.min(i + 1, pages.length)}`, ...(stand.gst ? { gst: stand.gst } : {}), ...(stand.manualDiscount ? { manualDiscount: stand.manualDiscount } : {}), ...(stand.shop ? { shop: stand.shop } : {}), ...(stand.upiQr ? { upiQr: stand.upiQr } : {}), ...(stand.giftVouchers ? { giftVouchers: stand.giftVouchers } : {}), ...(stand.returns ? { returns: stand.returns } : {}), ...(stand.lengths ? { lengths: stand.lengths } : {}) } });
      }
      if (req.method === 'POST' && url.pathname === '/quote') {
        const body = JSON.parse(raw || '{}');
        stand.quotes.push(body);
        if (stand.quoteStatus !== 200) return send(stand.quoteStatus, { success: false, data: { answer: 'BAD_PAYLOAD', detail: 'Refused on purpose.' } });
        if (stand.quoteAnswer) return send(200, { success: true, data: stand.quoteAnswer(body) });
        // 10% off every line the stand-in knows (it knows every code the suite made), as Inventory
        // spreads a bill offer onto lines: each lineTotalPaise is final and they add to totalPaise.
        const lines = (body.lines ?? []).map((l: any) => {
          const listUnitPaise = stand.prices.get(l.itemCode) ?? null;
          if (listUnitPaise === null) return { itemCode: l.itemCode, qty: l.qty, unpriced: true };
          const gross = listUnitPaise * l.qty;
          const discountPaise = Math.round(gross / 10);
          return { itemCode: l.itemCode, qty: l.qty, listUnitPaise, discountPaise, lineTotalPaise: gross - discountPaise,
            offers: [{ offerId: 'offer-ten', name: 'Ten percent off', discountPaise }] };
        });
        const coupon = body.couponCode
          ? (String(body.couponCode).toUpperCase() === 'E2E10'
              ? { code: 'E2E10', accepted: true }
              : { code: body.couponCode, accepted: false, reason: 'There is no offer with that code.' })
          : undefined;
        return send(200, { success: true, data: {
          quoteId: `q-${randomUUID()}`, validUntil: new Date(Date.now() + 15 * 60_000).toISOString(),
          lines, totalPaise: lines.reduce((t: number, l: any) => t + (l.lineTotalPaise ?? 0), 0),
          ...(coupon ? { coupon } : {}), notes: ['Near miss, said out loud.']
        } });
      }
      // ---- §10 wallet and holds, as Inventory built them (PLAN-pos-points v2 as-built) ----
      const live = (phone: string, kind: string) => [...stand.holds.values()]
        .filter(h => h.phone === phone && h.kind === kind && (h.status === 'RESERVED' || h.status === 'CONFIRMED'))
        .reduce((n, h) => n + h.amount, 0);
      const qrPath = /^\/upi-qr(?:\/([^/]+))?(\/close)?$/.exec(url.pathname);
      if (qrPath) {
        if (stand.qrDown) { req.socket.destroy(); return; }
        if (req.method === 'POST' && !qrPath[1]) {
          if (stand.qrRefuse) return send(409, { success: false, data: { answer: stand.qrRefuse, detail: 'refused by the stand-in' } });
          const body = JSON.parse(raw || '{}');
          const qrId = `qr_${stand.qrs.size + 1}_${randomUUID().slice(0, 6)}`;
          stand.qrs.set(qrId, { amountPaise: body.amountPaise, status: 'WAITING', utr: null, paidPaise: 0 });
          return send(200, { success: true, data: { qrId, imageUrl: `https://rzp.example/qr/${qrId}.png`, amountPaise: body.amountPaise, expiresAt: new Date(Date.now() + 900_000).toISOString() } });
        }
        const q = stand.qrs.get(decodeURIComponent(qrPath[1] ?? ''));
        // As the real Inventory answers (checked against 4036, 20 Nov).
        if (!q) return send(404, { success: false, data: { answer: 'QR_UNKNOWN', detail: 'No such QR here.' } });
        if (req.method === 'POST' && qrPath[2] && q.status === 'WAITING') q.status = 'CLOSED';
        const paid = q.status === 'PAID' ? { paymentId: `pay_${q.utr}`, utr: q.utr, paidPaise: q.paidPaise, paidAt: new Date().toISOString() } : q.status === 'PAID_WRONG_AMOUNT' ? { paidPaise: q.paidPaise } : {};
        return send(200, { success: true, data: { status: q.status, ...paid } });
      }
      if (req.method === 'GET' && url.pathname === '/logo-print') {
        if (stand.logoRedirect) { res.writeHead(302, { location: stand.logoRedirect }); return res.end(); }
        if (!stand.logoPrint) return send(404, { success: false, message: 'No logo' });
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(stand.logoPrint);
      }
      if (req.method === 'GET' && url.pathname === '/erasures') {
        const since = Number(url.searchParams.get('since') ?? '0');
        const list = stand.erasures.filter(e => e.id > since);
        return send(200, { success: true, data: { erasures: list, next: String(list.length ? list[list.length - 1].id : since), more: false, keptDays: 30 } });
      }
      if (req.method === 'GET' && url.pathname === '/wallet') {
        const phone = url.searchParams.get('customerRef');
        if (!phone) return send(422, { success: false, data: { answer: 'BAD_PAYLOAD', detail: 'Say whose points.' } });
        const w = stand.wallets.get(phone);
        if (!w) return send(200, { success: true, data: { customerRef: phone, customerName: null, points: null, credit: null, reason: 'No customer with that number yet.' } });
        const pts = w.points - live(phone, 'POINTS');
        const cr = w.creditPaise - live(phone, 'CREDIT');
        return send(200, { success: true, data: {
          customerRef: phone.slice(0, 6) + '•••' + phone.slice(-2), customerName: w.name,
          ...((w as any).offers ? { offers: (w as any).offers } : {}),
          points: { balance: pts, pointValuePaise: w.pointValuePaise, minRedeemPoints: 100, maxRedeemPercent: 100, usablePoints: pts, usablePaise: pts * w.pointValuePaise, reason: null },
          credit: { balancePaise: cr, usablePaise: cr }
        } });
      }
      if (req.method === 'POST' && url.pathname === '/vouchers') {
        const body = JSON.parse(raw || '{}');
        stand.voucherSales.push(body);
        const again = stand.voucherKeys.get(body.idempotencyKey);
        const shape = (code: string) => { const v = stand.vouchers.get(code)!; return { code, amountPaise: body.amountPaise, balancePaise: v.balance, expiresAt: v.expiresAt, status: 'ACTIVE' }; };
        if (again) return send(200, { success: true, data: shape(again) });
        const paid = (body.payments ?? []).reduce((n: number, p: any) => n + p.amountPaise, 0);
        if (paid !== body.amountPaise) return send(422, { success: false, data: { answer: 'PAYMENTS_DONT_ADD_UP', detail: 'The payments do not add up.' } });
        const pick = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
        const code = `GV-${pick()}-${pick()}`;
        stand.vouchers.set(code, { balance: body.amountPaise, expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(), status: 'ACTIVE', buyerName: body.buyer?.name ?? null });
        stand.voucherKeys.set(body.idempotencyKey, code);
        return send(200, { success: true, data: shape(code) });
      }
      const voucherPath = /^\/vouchers\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && voucherPath) {
        const code = decodeURIComponent(voucherPath[1]);
        const v = stand.vouchers.get(code);
        if (!v) return send(200, { success: true, data: { code, status: 'UNKNOWN', balancePaise: 0, usablePaise: 0, expiresAt: null, buyerName: null, buyerPhone: null, reason: 'No voucher with that code here.' } });
        const left = v.balance - live(code, 'VOUCHER');
        const bill = url.searchParams.get('billPaise');
        return send(200, { success: true, data: { code, status: 'ACTIVE', balancePaise: left, usablePaise: bill === null ? left : Math.min(left, Number(bill)), expiresAt: v.expiresAt, buyerName: (v.buyerName ?? '').split(' ')[0] || null, buyerPhone: null, reason: null } });
      }
      if (req.method === 'POST' && url.pathname === '/holds') {
        const body = JSON.parse(raw || '{}');
        const existing = stand.holdKeys.get(body.idempotencyKey);
        if (existing) { const h = stand.holds.get(existing)!; return send(200, { success: true, data: { holdId: existing, kind: h.kind, amount: h.amount, valuePaise: h.valuePaise, status: h.status } }); }
        if (body.kind === 'VOUCHER') {
          const v = stand.vouchers.get(body.voucherCode);
          if (!v) return send(404, { success: false, data: { answer: 'UNKNOWN_VOUCHER', detail: 'No voucher with that code here.' } });
          const left = v.balance - live(body.voucherCode, 'VOUCHER');
          if (body.amount > left) return send(409, { success: false, data: { answer: 'NOT_ENOUGH', detail: `This voucher has ₹${left / 100} left.` } });
          const holdId = `h-${randomUUID()}`;
          stand.holds.set(holdId, { key: body.idempotencyKey, phone: body.voucherCode, kind: 'VOUCHER', amount: body.amount, valuePaise: body.amount, status: 'RESERVED' });
          stand.holdKeys.set(body.idempotencyKey, holdId);
          return send(200, { success: true, data: { holdId, kind: 'VOUCHER', amount: body.amount, valuePaise: body.amount, status: 'RESERVED', balanceAfterPaise: left - body.amount } });   // 21 Dec: Inventory's balance after this hold
        }
        const w = stand.wallets.get(body.customerRef);
        if (!w) return send(404, { success: false, data: { answer: 'UNKNOWN_CUSTOMER', detail: 'No customer with that number.' } });
        const have = body.kind === 'POINTS' ? w.points - live(body.customerRef, 'POINTS') : w.creditPaise - live(body.customerRef, 'CREDIT');
        if (body.amount > have) return send(409, { success: false, data: { answer: 'NOT_ENOUGH', detail: `only ${have} left` } });
        const holdId = `h-${randomUUID()}`;
        const valuePaise = body.kind === 'POINTS' ? body.amount * w.pointValuePaise : body.amount;
        stand.holds.set(holdId, { key: body.idempotencyKey, phone: body.customerRef, kind: body.kind, amount: body.amount, valuePaise, status: 'RESERVED' });
        stand.holdKeys.set(body.idempotencyKey, holdId);
        return send(200, { success: true, data: { holdId, kind: body.kind, amount: body.amount, valuePaise, status: 'RESERVED' } });
      }
      const holdPath = /^\/holds\/([^/]+)(\/confirm)?$/.exec(url.pathname);
      if (holdPath) {
        const id = decodeURIComponent(holdPath[1]);
        const h = stand.holds.get(id);
        if (req.method === 'POST' && holdPath[2]) {
          if (stand.confirmFail > 0) { stand.confirmFail--; return send(500, { success: false, message: 'down' }); }
          if (stand.confirmAnswer) return send(409, { success: false, data: { answer: stand.confirmAnswer, detail: 'Refused on purpose.' } });
          if (!h) return send(404, { success: false, data: { answer: 'HOLD_UNKNOWN', detail: 'No such hold.' } });
          if (h.status === 'RELEASED') return send(409, { success: false, data: { answer: 'HOLD_RELEASED', detail: 'Released.' } });
          h.status = 'CONFIRMED';
          return send(200, { success: true, data: { holdId: id, status: 'CONFIRMED' } });
        }
        if (req.method === 'DELETE' && !holdPath[2]) {
          if (!h) return send(404, { success: false, data: { answer: 'HOLD_UNKNOWN', detail: 'No such hold.' } });
          if (h.status === 'CONFIRMED') return send(409, { success: false, data: { answer: 'HOLD_CONFIRMED', detail: 'Confirmed.' } });
          h.status = 'RELEASED';
          return send(200, { success: true, data: { holdId: id, status: 'RELEASED' } });
        }
      }
      if (req.method === 'POST' && url.pathname === '/events') {
        const body = JSON.parse(raw || '{}');
        // As Inventory's real endpoint does (found by the real end-to-end run): read `kind`.
        if (!['sale.completed', 'sale.returned', 'sale.exchanged', 'payment.updated', 'order.written_off', 'document.skipped', 'order.handed_over'].includes(body.kind)) {
          return send(400, { success: false, data: { answer: 'BAD_PAYLOAD', detail: `Unknown event kind "${body.kind ?? ''}".` } });
        }
        /*
         * The stand-in refuses what the REAL Inventory refuses. It used to wave any `kind` through,
         * which is exactly why the exchange wire was wrong for a week and this suite stayed green
         * (5 Oct): Inventory's faultInExchangeShape wants `exchangeNo` and `sold`, the POS was
         * sending neither, and the first exchange at a shop would have stopped its whole queue.
         */
        if (body.kind === 'sale.exchanged') {
          const fault =
            !body.exchangeNo ? 'The exchange has no exchange number.'
            : !body.againstInvoiceNo ? 'The exchange does not say which bill it is against.'
            : !Array.isArray(body.returned) ? 'The exchange has nothing coming back.'
            : !Array.isArray(body.sold) ? 'The exchange has nothing going out.'
            : null;
          if (fault) return send(422, { success: false, data: { answer: 'BAD_PAYLOAD', detail: fault } });
        }
        /*
         * document.skipped (Inventory, live 5 Oct): the owner left a bill out and this records the
         * gap. Synchronous, nothing moves, a repeat is ALREADY_APPLIED. Checked before `answer` so
         * a forced refusal aimed at a bill never lands on the marker.
         */
        if (body.kind === 'document.skipped') {
          const bad =
            !String(body.document ?? '').trim() ? 'Say which bill was left out, in "document".'
            : !['sale.completed', 'sale.returned', 'sale.exchanged', 'payment.updated'].includes(String(body.eventType ?? '')) ? 'Unknown "eventType".'
            : String(body.reason ?? '').trim().length < 10 ? 'Say why it was left out, in a sentence.'
            : null;
          if (bad) return send(422, { success: false, data: { answer: 'BAD_PAYLOAD', detail: bad } });
          stand.seen.push(body);
          const again = stand.skipped.has(body.document);
          stand.skipped.add(body.document);
          return send(200, { success: true, data: { answer: again ? 'ALREADY_APPLIED' : 'APPLIED' } });
        }
        if (body.kind === 'order.handed_over') {
          stand.seen.push(body);
          if (!body.invoiceNo) return send(422, { success: false, data: { answer: 'BAD_PAYLOAD', detail: 'Say which bill.' } });
          if (stand.handoverAnswer === 'UNKNOWN_ORDER') return send(422, { success: false, data: { answer: 'UNKNOWN_ORDER', detail: 'No order with that bill number.' } });
          return send(200, { success: true, data: { answer: 'APPLIED', orderNumber: 'SO-HANDOVER' } });
        }
        const forced = stand.answer?.(body);
        if (forced) return send(forced.status, forced.body);
        stand.seen.push(body);
        if (stand.async && (body.kind === 'sale.completed' || body.kind === 'sale.returned' || body.kind === 'payment.updated' || body.kind === 'order.written_off')) {
          // A return is filed under its credit note number (Inventory, 27 Sep); a collection or write-off under its key.
          const docNo = body.kind === 'sale.returned' ? body.creditNoteNo : (body.kind === 'payment.updated' || body.kind === 'order.written_off') ? body.idempotencyKey : body.invoiceNo;
          const job = stand.jobs.get(docNo);
          if (!job) {
            const reference = randomUUID();
            stand.jobs.set(docNo, { reference, status: 'QUEUED', settledAt: null });
            return send(202, { success: true, data: { answer: 'ACCEPTED', reference } });
          }
          if (!job.settledAt) return send(202, { success: true, data: { answer: 'ACCEPTED', reference: job.reference } });
          if (job.status === 'APPLIED') return send(200, { success: true, data: { answer: 'ALREADY_APPLIED', orderNumber: 'SO-1' } });
          return send(422, { success: false, data: { answer: job.answer ?? 'REJECTED', detail: job.detail } });
        }
        const doc = body.invoiceNo ?? body.creditNoteNo;
        const again = stand.applied.has(doc);
        stand.applied.add(doc);
        return send(200, { success: true, data: { answer: again ? 'ALREADY_APPLIED' : 'APPLIED' } });
      }
      if (req.method === 'GET' && url.pathname === '/events/status') {
        stand.statusCalls++;
        const invoiceNo = url.searchParams.get('invoiceNo') ?? '';
        if (!invoiceNo) return send(400, { success: false, data: { answer: 'BAD_PAYLOAD', detail: 'Say which invoice, with ?invoiceNo=' } });
        const job = stand.jobs.get(invoiceNo);
        if (!job) return send(404, { success: false, data: { answer: 'UNKNOWN_ORDER', detail: `Nothing here for invoice ${invoiceNo}.` } });
        return send(200, { success: true, data: {
          reference: job.reference, status: job.status, answer: job.answer ?? (job.status === 'APPLIED' ? 'APPLIED' : null),
          detail: job.detail ?? null, warnings: job.warnings ?? [], ...(job.points !== undefined ? { points: job.points } : {}), attempts: 1,
          receivedAt: new Date().toISOString(), settledAt: job.settledAt
        } });
      }
      send(404, { success: false, message: 'Not found' });
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function main() {
  console.log('\nverify-inventory-link  (against a local stand-in for Inventory -- see the header)\n');

  const run = randomUUID().slice(0, 8);
  const clientId = `linktest-${run}`;
  const owner: Actor = { kind: 'USER', clientId, id: null, name: 'Link test owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) };
  const cashier: Actor = { ...owner, name: 'Link test cashier', roles: ['CASHIER'], permissions: [PERMISSIONS.SELL] };

  let server = await serve();
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // An event as a real sale writes it -- copied from the till's own outbox if it has one.
  const sample = await prisma.webhookEvent.findFirst({ where: { clientId: DEV_CLIENT_ID, eventType: 'sale.completed' }, orderBy: { sequence: 'desc' } });
  const emit = (invoiceNo: string, eventType = 'sale.completed') => prisma.webhookEvent.create({
    data: { clientId, eventType, eventVersion: 1, invoiceNo, payload: { ...((sample?.payload as any) ?? {}), invoiceNo, ...(eventType === 'sale.returned' ? { creditNoteNo: invoiceNo } : {}) } }
  });
  const link = () => prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } });
  const invoicesSeen = () => stand.seen.map(e => e.invoiceNo ?? e.creditNoteNo);

  try {
    // ==========================================================================================
    console.log('connecting');
    // ==========================================================================================
    eq('a shop with no link is standalone', (await status(owner)).mode, 'STANDALONE');
    await refused('a cashier cannot connect the till', () => connect(cashier, { key: KEY, baseUrl }), /Only the owner/, 'NOT_PERMITTED');
    await refused('half a key is refused before anything is sent', () => connect(owner, { key: 'short', baseUrl }), /whole connection key/);
    await refused('a wrong key: Inventory refuses, and the owner is told what to do',
      () => connect(owner, { key: `${KEY}x`, baseUrl }), /did not accept that key/, 'KEY_REFUSED');
    await refused('an Inventory that cannot be reached is named',
      () => connect(owner, { key: KEY, baseUrl: 'http://127.0.0.1:9' }), /could not be reached at http:\/\/127\.0\.0\.1:9/, 'UNREACHABLE');
    stand.noPosLink = true;
    await refused('an Inventory without the POS link yet says so', () => connect(owner, { key: KEY, baseUrl }), /does not have the POS link yet/, 'NO_POS_LINK');
    stand.noPosLink = false;
    ok('none of the refused attempts saved anything', !(await prisma.inventoryLink.findUnique({ where: { clientId } })));

    await emit(`OLD/${run}/1`);
    await emit(`OLD/${run}/2`);
    const connected = await connect(owner, { key: KEY, baseUrl });
    eq('the right key connects', connected.mode, 'CONNECTED');
    eq('the owner sees which key, by its first characters', (connected as any).keyPrefix, KEY.slice(0, 8));
    const row = await link();
    ok('the key is stored encrypted, never as typed', !row.keyCipher.includes(KEY) && row.keyCipher.split('.').length === 3);
    ok('and never returned', !JSON.stringify(connected).includes(KEY));
    eq('sales made before connecting are NOT sent -- they were never Inventory\'s stock', (connected as any).waiting, 0);

    // ==========================================================================================
    console.log('\nsending, in order');
    // ==========================================================================================
    for (let i = 1; i <= 4; i++) await emit(`INV/${run}/${i}`);
    await prisma.webhookEvent.create({ data: { clientId, eventType: 'day.closed', eventVersion: 1, invoiceNo: null, payload: {} } });
    eq('four waiting', (await status(owner) as any).waiting, 4);
    await drain(clientId);
    eq('all four delivered, oldest first', invoicesSeen(), [1, 2, 3, 4].map(i => `INV/${run}/${i}`));
    ok('the old ones never were', !invoicesSeen().some(n => n.startsWith('OLD/')));
    ok('events that are not about stock are not sent to Inventory', !stand.seen.some(e => e.kind === 'day.closed'));
    eq('each goes in Inventory\'s own shape: flat, with its kind', [stand.seen[0].kind, stand.seen[0].invoiceNo], ['sale.completed', `INV/${run}/1`]);
    eq('nothing left waiting', (await status(owner) as any).waiting, 0);

    // Two server instances draining at once: every event once.
    stand.seen = [];
    for (let i = 5; i <= 14; i++) await emit(`INV/${run}/${i}`);
    await Promise.all([drain(clientId), drain(clientId), drain(clientId)]);
    await drain(clientId);
    eq('three senders at once: ten events, each sent exactly once', [stand.seen.length, new Set(invoicesSeen()).size], [10, 10]);
    ok('and still in order', invoicesSeen().every((n, i) => n === `INV/${run}/${i + 5}`), JSON.stringify(invoicesSeen()));

    // ==========================================================================================
    console.log('\nwhen Inventory is busy or down');
    // ==========================================================================================
    stand.seen = [];
    await emit(`INV/${run}/busy`);
    stand.answer = () => ({ status: 503, body: { success: false, message: 'busy' } });
    eq('Inventory busy: try again later', (await deliverNext(clientId)).outcome, 'RETRY_LATER');
    let l = await link();
    ok('after about 30 seconds', l.attempts === 1 && !!l.nextAttemptAt && Math.abs(l.nextAttemptAt.getTime() - Date.now() - 30_000) < 5_000);
    eq('in words for the owner', l.lastError, 'Inventory was busy (503).');
    eq('and not before', (await deliverNext(clientId)).outcome, 'BUSY');
    eq('the waits grow: 30 s, 2 min, 10 min, then hourly', [1, 2, 3, 4, 9].map(backoffFor), [30_000, 120_000, 600_000, 3_600_000, 3_600_000]);

    stand.answer = null;
    server.close();
    await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
    eq('Inventory down altogether: try again later too', (await deliverNext(clientId)).outcome, 'RETRY_LATER');
    ok('saying it could not be reached', /could not be reached/.test((await link()).lastError ?? ''));
    server = await serve(port);
    await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
    await drain(clientId);
    eq('back up: the same event goes, once', invoicesSeen(), [`INV/${run}/busy`]);
    eq('and the retry count is cleared', (await link()).attempts, 0);

    // A return that overtakes its own sale while Inventory is still applying it: retry, not stop.
    stand.seen = [];
    await emit(`CN/${run}/race`, 'sale.returned');
    let raced = 0;
    stand.answer = (b) => b.creditNoteNo === `CN/${run}/race` && raced++ === 0
      ? { status: 409, body: { success: false, data: { answer: 'SALE_NOT_YET_APPLIED', detail: 'Invoice X has been taken in but not applied yet. Send this return again in a moment.' } } }
      : null;
    eq('a return that overtook its sale is retried, not stopped', (await deliverNext(clientId)).outcome, 'RETRY_LATER');
    eq('the queue is not stopped for a person', (await status(owner) as any).blocked, null);
    await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
    await drain(clientId);
    stand.answer = null;
    eq('and goes through on the next try', invoicesSeen(), [`CN/${run}/race`]);

    // ==========================================================================================
    console.log('\nwhen Inventory refuses: stop for a person');
    // ==========================================================================================
    stand.seen = [];
    await emit(`INV/${run}/bad`);
    await emit(`CN/${run}/after`, 'sale.returned');
    stand.answer = (b) => b.invoiceNo === `INV/${run}/bad`
      ? { status: 422, body: { success: false, data: { answer: 'UNKNOWN_ITEM', detail: "Not in this shop's catalogue: GHOST-1." } } }
      : null;
    await drain(clientId);
    const s1 = await status(owner) as any;
    eq('the queue stops at the refused bill', s1.blocked?.document, `INV/${run}/bad`);
    eq('and says why, in words', s1.blocked?.message, 'An item on this bill is not in Inventory. Inventory said: "Not in this shop\'s catalogue: GHOST-1."');
    eq('nothing behind it is sent -- a return of a refused sale would be wrong', stand.seen.length, 0);
    eq('the timer leaves it alone too', (await deliverNext(clientId)).outcome, 'BLOCKED');

    stand.answer = null; // the owner added the item in Inventory
    const after = await retry(owner);
    await drain(clientId);
    eq('Retry after the fix: the stopped bill, then the one behind it', invoicesSeen(), [`INV/${run}/bad`, `CN/${run}/after`]);
    eq('and the stop is cleared', (await status(owner) as any).blocked, null);
    ok('(retry answered with the status)', (after as any).mode === 'CONNECTED');

    stand.seen = [];
    await emit(`INV/${run}/key`);
    stand.answer = () => ({ status: 401, body: { success: false, message: 'Revoked' } });
    await drain(clientId);
    eq('a revoked key stops the queue and asks for a new key', (await status(owner) as any).blocked?.code, 'KEY_REFUSED');
    stand.answer = null;
    await connect(owner, { key: KEY, baseUrl });
    await drain(clientId);
    eq('connecting again with a good key clears it and sends', invoicesSeen(), [`INV/${run}/key`]);

    // ==========================================================================================
    console.log('\nnotes on bills Inventory accepted');
    // ==========================================================================================
    stand.seen = [];
    await emit(`INV/${run}/tax`);
    await emit(`INV/${run}/short`);
    await emit(`INV/${run}/plain`);
    const notes: Record<string, string[]> = {
      [`INV/${run}/tax`]: ['SILK-1: the till charged 12% GST, the product here says 5%. The bill was recorded as the till sent it.'],
      [`INV/${run}/short`]: ['SILK-2: sold 1 more than Inventory had at Counter; stock is now -1. Count it at the next stock check.']
    };
    stand.answer = (b) => notes[b.invoiceNo]
      ? { status: 200, body: { success: true, data: { answer: 'APPLIED', warnings: notes[b.invoiceNo] } } }
      : null;
    await drain(clientId);
    stand.answer = null;
    const w = (await status(owner) as any).warnings;
    eq('a bill Inventory accepted with a note is still delivered -- nothing stops', (await status(owner) as any).waiting, 0);
    eq('the notes are kept for the owner, newest first, with the bill they are about',
      w.slice(0, 2).map((x: any) => [x.document, x.text.split(':')[0]]), [[`INV/${run}/short`, 'SILK-2'], [`INV/${run}/tax`, 'SILK-1']]);
    for (let i = 0; i < 35; i++) {
      await emit(`INV/${run}/n${i}`);
    }
    stand.answer = (b) => ({ status: 200, body: { success: true, data: { answer: 'APPLIED', warnings: [`X-${b.invoiceNo}: note`] } } });
    await drain(clientId);
    stand.answer = null;
    eq('only the last 30 are kept', (await status(owner) as any).warnings.length, 30);

    // ==========================================================================================
    console.log('\ndisconnecting and reconnecting');
    // ==========================================================================================
    stand.seen = [];
    await disconnect(owner);
    await emit(`INV/${run}/while-off`);
    eq('disconnected: nothing is sent', (await deliverNext(clientId)).outcome, 'NOT_CONNECTED');
    await connect(owner, { key: KEY, baseUrl });
    await drain(clientId);
    eq('reconnected: what was sold meanwhile goes -- those were Inventory\'s items', invoicesSeen(), [`INV/${run}/while-off`]);

    // ==========================================================================================
    console.log('\ntaken in, then applied (Inventory answers 202 and applies in the background)');
    // ==========================================================================================
    stand.seen = [];
    stand.async = true;
    const settlement = (n: string) => prisma.inventorySettlement.findFirstOrThrow({ where: { clientId, invoiceNo: n } });
    const due = (n?: string) => prisma.inventorySettlement.updateMany({ where: { clientId, settledAt: null, ...(n ? { invoiceNo: n } : {}) }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
    const A = (i: number) => `INV/${run}/a${i}`;
    for (let i = 1; i <= 3; i++) await emit(A(i));
    const t0 = Date.now();
    await drain(clientId);
    eq('accepted counts as sent: all three go at once, in order', invoicesSeen(), [A(1), A(2), A(3)]);
    let st = await status(owner) as any;
    eq('nothing waiting to send', st.waiting, 0);
    eq('three taken in, still being applied', st.settling, 3);
    const s1row = await settlement(A(1));
    ok('each remembers Inventory\'s reference', s1row.reference === stand.jobs.get(A(1))!.reference);
    ok('and asks how it ended in about 5 seconds', Math.abs(s1row.nextCheckAt.getTime() - t0 - 5_000) < 4_000);
    eq('not asked before it is due', (await checkSettlements(clientId)).checked, 0);

    await due();
    settle(A(2), 'RUNNING');
    let c = await checkSettlements(clientId);
    eq('still queued or running: nothing settled', [c.checked, c.applied, c.rejected], [3, 0, 0]);
    eq('what Inventory said is kept', (await settlement(A(2))).status, 'RUNNING');
    ok('and the next ask is further off (15 s)', Math.abs((await settlement(A(1))).nextCheckAt.getTime() - Date.now() - 15_000) < 4_000);

    settle(A(1), 'APPLIED', { warnings: ['SILK-9: the till charged 12% GST, the product here says 5%.'] });
    settle(A(2), 'REJECTED', { answer: 'UNKNOWN_ITEM', detail: "Not in this shop's catalogue: GHOST-9." });
    await due(A(1));
    c = await checkSettlements(clientId);
    eq('applied: settled', [c.applied, (await settlement(A(1))).status], [1, 'APPLIED']);
    eq('its note reaches the owner, with the bill it is about', (await status(owner) as any).warnings[0]?.document, A(1));
    ok('(the note\'s words)', /SILK-9/.test((await status(owner) as any).warnings[0]?.text ?? ''));

    await due(A(2));
    c = await checkSettlements(clientId);
    eq('rejected after it was taken in: noticed', c.rejected, 1);
    st = await status(owner) as any;
    eq('the queue stops at that bill', st.blocked?.document, A(2));
    eq('saying why, in words', st.blocked?.message, 'An item on this bill is not in Inventory. Inventory said: "Not in this shop\'s catalogue: GHOST-9."');
    eq('and goes back to it: that bill and the one after it wait again', st.waiting, 2);
    eq('the timer sends nothing past it', (await deliverNext(clientId)).outcome, 'BLOCKED');

    settle(A(3), 'APPLIED');
    await due(A(3));
    c = await checkSettlements(clientId);
    eq('a stopped queue still hears how earlier-accepted bills ended', [c.applied, (await settlement(A(3))).status], [1, 'APPLIED']);

    // The owner adds GHOST-9 in Inventory, which takes the bill afresh; then presses Retry.
    stand.jobs.delete(A(2));
    stand.seen = [];
    await retry(owner);
    await drain(clientId);
    // 20 Nov: the one behind it was already confirmed applied by Inventory, so it is passed, never sent twice
    // (a return sent again was counted twice at Inventory and stopped the queue for nothing).
    eq('Retry sends the rejected bill again, and passes the one behind it that Inventory already confirmed', invoicesSeen(), [A(2)]);
    eq('the one Inventory had already applied is not applied twice (ALREADY_APPLIED)', (await settlement(A(3))).status, 'APPLIED');
    eq('the resent bill is being applied again', (await settlement(A(2))).settledAt, null);
    settle(A(2), 'APPLIED');
    await due(A(2));
    await checkSettlements(clientId);
    st = await status(owner) as any;
    eq('applied this time: nothing stopped, nothing settling', [st.blocked, st.settling, st.waiting], [null, 0, 0]);

    // Accepted, yet Inventory says it has no record: keep asking, and say so.
    await emit(A(4));
    await drain(clientId);
    stand.jobs.delete(A(4));
    await due(A(4));
    await checkSettlements(clientId);
    const lost = await settlement(A(4));
    ok('accepted but unknown later: still unsettled, and said plainly', lost.settledAt === null && /has no record of it yet/.test(lost.detail ?? ''));
    eq('the queue is not stopped for it', (await status(owner) as any).blocked, null);
    stand.jobs.set(A(4), { reference: lost.reference ?? 'r', status: 'APPLIED', settledAt: new Date().toISOString() });

    // Inventory down while asking: ask once, stop, try later.
    await emit(A(5));
    await drain(clientId);
    server.close();
    await due();
    const before = await prisma.inventorySettlement.findMany({ where: { clientId, settledAt: null } });
    c = await checkSettlements(clientId);
    eq('Inventory down: asked once, not once per bill', c.checked, 1);
    ok('nothing settled while it is down', (await prisma.inventorySettlement.count({ where: { clientId, settledAt: null } })) === before.length);
    server = await serve(port);
    settle(A(5), 'APPLIED');
    await due();

    // Two server instances asking at the same moment: each bill asked about once.
    stand.statusCalls = 0;
    const both = await Promise.all([checkSettlements(clientId), checkSettlements(clientId)]);
    eq('two instances at once: only one asks', [both[0].checked + both[1].checked, stand.statusCalls], [2, 2]);
    eq('and both bills are settled', await prisma.inventorySettlement.count({ where: { clientId, settledAt: null } }), 0);

    // Two rejections found in the wrong order: the queue still stops at the EARLIER bill.
    stand.seen = [];
    const B = (i: number) => `INV/${run}/b${i}`;
    await emit(B(1)); await emit(B(2));
    await drain(clientId);
    settle(B(1), 'REJECTED', { answer: 'BAD_PAYLOAD', detail: 'one' });
    settle(B(2), 'REJECTED', { answer: 'BAD_PAYLOAD', detail: 'two' });
    await due(B(2));
    await checkSettlements(clientId);
    eq('the later one first: stopped there', (await status(owner) as any).blocked?.document, B(2));
    await due(B(1));
    await checkSettlements(clientId);
    st = await status(owner) as any;
    eq('then the earlier one: the stop moves back to it', [st.blocked?.document, st.waiting], [B(1), 2]);
    await due(B(2));
    stand.jobs.delete(B(1)); stand.jobs.delete(B(2));
    await retry(owner);
    await drain(clientId);
    settle(B(1), 'APPLIED'); settle(B(2), 'APPLIED');
    await due();
    await checkSettlements(clientId);
    eq('fixed and retried: clear', [(await status(owner) as any).blocked, (await status(owner) as any).settling], [null, 0]);
    // A return, the same way: taken in, asked about by its CREDIT NOTE number, and carrying how the
    // money went back -- Inventory's day book shows refunds by method.
    stand.seen = [];
    const returned = async (cn: string, refunds: any[]) => prisma.webhookEvent.create({
      data: { clientId, eventType: 'sale.returned', eventVersion: 1, invoiceNo: cn, payload: { creditNoteNo: cn, originalInvoiceNo: A(1), lines: [], totals: {}, refunds } }
    });
    const CN = (i: number) => `CN/${run}/r${i}`;
    await returned(CN(1), [{ method: 'UPI', amountPaise: 30000, reference: 'UPI-R1' }, { method: 'CASH', amountPaise: 1000, reference: null }]);
    await returned(CN(2), [{ method: 'STORE_CREDIT', amountPaise: 50000, reference: null }]);
    await returned(CN(3), [{ method: 'EXCHANGE', amountPaise: 129900, reference: null }]);
    await drain(clientId);
    eq('returns are taken in the same way, in order', invoicesSeen(), [CN(1), CN(2), CN(3)]);
    eq('a split refund: the larger part as `refund`, with its reference, and the whole list',
      [stand.seen[0].refund, stand.seen[0].refunds.map((r: any) => r.method)], [{ method: 'UPI', reference: 'UPI-R1' }, ['UPI', 'CASH']]);
    eq('store credit is Inventory\'s CREDIT', stand.seen[1].refund, { method: 'CREDIT' });
    eq('goods taken instead are not money: no refund sent', [stand.seen[2].refund ?? null, stand.seen[2].refunds ?? null], [null, null]);
    settle(CN(1), 'APPLIED', { answer: 'APPLIED' });
    await due(CN(1));
    await checkSettlements(clientId);
    eq('and asked about by its credit note number', (await settlement(CN(1))).status, 'APPLIED');
    for (const i of [2, 3]) settle(CN(i), 'APPLIED');
    await due();
    await checkSettlements(clientId);
    stand.async = false;

    // An exchange, as Inventory is told it: only money that really moved. The goods-for-goods part
    // is settled by the credit note and is neither a payment nor a refund.
    stand.seen = [];
    const ex = (cn: string, payments: any[], refunds: any[], differencePaise: number) => prisma.webhookEvent.create({
      data: { clientId, eventType: 'sale.exchanged', eventVersion: 1, invoiceNo: cn, payload: {
        creditNoteNo: cn, originalInvoiceNo: A(1), newInvoiceNo: `${cn}-new`,
        returned: [{ itemCode: 'X1', qty: 1, lineTotalPaise: 100000 }],
        taken: [{ itemCode: 'X2', qty: 1, lineTotalPaise: 100000 + differencePaise }],
        differencePaise, payments, refunds
      } }
    });
    await ex(`CN/${run}/x1`, [], [], 0);
    await ex(`CN/${run}/x2`, [{ method: 'CASH', amountPaise: 150000, status: 'COLLECTED' }], [], 150000);
    await ex(`CN/${run}/x3`, [], [{ method: 'UPI', amountPaise: 100000, reference: 'UPI-X3' }], -100000);
    await drain(clientId);
    eq('an even swap: no payment, no refund, difference 0', [stand.seen[0].payments, stand.seen[0].refund ?? null, stand.seen[0].differencePaise], [[], null, 0]);
    eq('dearer: only the difference, as a payment', [stand.seen[1].payments, stand.seen[1].refund ?? null], [[{ method: 'CASH', amountPaise: 150000 }], null]);
    eq('cheaper: only the difference, as a refund, with how it went back', [stand.seen[2].payments, stand.seen[2].refund], [[], { method: 'UPI', reference: 'UPI-X3' }]);
    /*
     * Inventory's names, not the contract's. It keys the exchange on `exchangeNo` and reads the
     * outgoing lines from `sold`; sending `taken` with no key is BAD_PAYLOAD and a stopped queue.
     * The new bill is the key so the order Inventory creates carries externalOrderId = newInvoiceNo.
     */
    eq('the exchange is keyed on the new bill, and its outgoing lines are `sold`',
      [stand.seen[0].exchangeNo, Array.isArray(stand.seen[0].sold), stand.seen[0].taken],
      [`CN/${run}/x1-new`, true, undefined]);

    // ==========================================================================================
    console.log('\na bill left out of Inventory, and Inventory told about it');
    // ==========================================================================================
    /*
     * Leaving a bill out is the way past a refusal nobody can fix. What it used to leave behind was
     * a silent hole: Inventory's books short by that bill and Inventory never told. The marker --
     * document.skipped, live at Inventory 5 Oct -- closes it.
     *
     * The bill left out here is an EXCHANGE on purpose. The owner reads the credit note number off
     * the screen and names that; Inventory filed the event under the NEW bill. Sending what the
     * owner read would leave a marker against nothing, so this is the case worth proving.
     */
    stand.seen = [];
    stand.answer = null;
    const cnOut = `CN/${run}/skipme`;
    const newBillOut = `${cnOut}-new`;
    await prisma.webhookEvent.create({
      data: { clientId, eventType: 'sale.exchanged', eventVersion: 1, invoiceNo: cnOut, payload: {
        creditNoteNo: cnOut, originalInvoiceNo: A(1), newInvoiceNo: newBillOut,
        returned: [{ itemCode: 'X1', qty: 1, lineTotalPaise: 100000 }],
        taken: [{ itemCode: 'X2', qty: 1, lineTotalPaise: 100000 }],
        differencePaise: 0, payments: [], refunds: []
      } }
    });
    // Inventory refuses it for good: an item it does not have.
    stand.answer = (b: any) => b.exchangeNo === newBillOut
      ? { status: 422, body: { success: false, data: { answer: 'UNKNOWN_ITEM', detail: 'X2 is not an item here.' } } }
      : null;
    await drain(clientId);
    const stopped: any = await status(owner);
    eq('the queue stops on a bill Inventory will never take', stopped.blocked?.code, 'UNKNOWN_ITEM');

    // The owner names the number they read -- the credit note, not the new bill.
    await leaveOut(owner, { document: cnOut, reason: 'X2 was never set up in Inventory; counted by hand.' });
    const afterSkip: any = await status(owner);
    eq('left out: the queue moves on', afterSkip.blocked, null);
    const skipRow = () => prisma.inventorySkip.findFirst({ where: { clientId, document: cnOut }, select: { reportedAt: true } });
    eq('and it is recorded as left out, not yet reported', (await skipRow())?.reportedAt ?? null, null);

    stand.answer = null;
    stand.seen = [];
    const told = await reportSkips(clientId);
    eq('Inventory is told, on the next pass', told.reported, 1);
    const marker = stand.seen.find((b: any) => b.kind === 'document.skipped');
    ok('the marker says what it was and why', !!marker && marker.eventType === 'sale.exchanged'
      && /never set up in Inventory/.test(marker.reason), JSON.stringify(marker));
    eq('under the number INVENTORY filed it by -- the new bill, not the credit note the owner read',
      marker?.document, newBillOut);
    // ...and the owner's own number alongside it, so Inventory's list can be matched to what they
    // left out. Only when the two differ: the same number twice is noise on that screen.
    eq('with the number the owner read kept beside it', marker?.shownAs, cnOut);
    ok('the row is stamped as reported', !!(await skipRow())?.reportedAt);

    stand.seen = [];
    const again = await reportSkips(clientId);
    eq('nothing is sent twice: a reported bill is not sent again', [again.reported, stand.seen.length], [0, 0]);

    // 20 Nov: "Send again from" that bill sends it once more, by design; Inventory refuses it again, and the
    // owner leaves it out a second time. That crashed on the row already there, leaving the queue stuck.
    stand.answer = (b: any) => b.exchangeNo === newBillOut
      ? { status: 422, body: { success: false, data: { answer: 'UNKNOWN_ITEM', detail: 'X2 is still not an item here.' } } }
      : null;
    await resendFrom(owner, cnOut);
    await drain(clientId);
    eq('sent again from that bill, Inventory refuses it again: the queue stops there again', ((await status(owner)) as any).blocked?.document, cnOut);
    const second = await leaveOut(owner, { document: cnOut, reason: 'Still not in Inventory after the resend; counted by hand again.' }).then(() => null, (e: any) => e);
    ok('left out a second time: no error, and the queue moves on', !second && ((await status(owner)) as any).blocked === null, second?.message);
    const rows = await prisma.inventorySkip.findMany({ where: { clientId, document: cnOut }, select: { reason: true, refusedText: true } });
    ok('...still one record of it, with the newest reason and refusal', rows.length === 1 && /after the resend/.test(rows[0].reason) && /still not an item/.test(rows[0].refusedText ?? ''), JSON.stringify(rows));
    stand.answer = null;

    // ==========================================================================================
    console.log('\nthe catalogue');
    // ==========================================================================================
    const variant = (code: string, extra: any = {}) => ({
      variantCode: code, sku: code, barcode: `89${code.replace(/\D/g, '').padStart(11, '0')}`, size: 'Free', colour: 'Maroon',
      pricePaise: 1299900, hsn: '5007', taxRateBps: 500, taxSlabbed: false, priceIsExclusive: false,
      stock: { available: 3 }, ...extra
    });
    const code = (n: string) => `T${run}-${n}`;
    stand.catalogue = [
      [{ productCode: `P${run}-silk`, title: 'Kanchipuram silk saree', images: [{ url: 'https://img/x.jpg', isPrimary: true }],
         variants: [variant(code('1')), variant(code('2'), { colour: 'Green', stock: { available: 0 } })] }],
      [{ productCode: `P${run}-kurta`, title: 'Stitched kurta', images: [],
         variants: [
           variant(code('3'), { pricePaise: 320000, taxSlabbed: true, taxRateBps: 500, hsn: '6204' }),
           variant(code('4'), { taxRateBps: 250 }),
           // No rate at all, which is NOT a rate of nothing: Number(null) is 0 and 0 passes every
           // check, so this used to be taken and sold at 0% in a GST shop (sphl, 6 Oct).
           variant(code('7'), { taxRateBps: null }),
           variant(code('5'), { priceIsExclusive: true }),
           variant(code('6'), { barcode: '8901234500033' })
         ] },
       // A service (10 Oct, Inventory's service products): no stock at all -- null, which Number() would make 0.
       { productCode: `P${run}-fall`, title: 'Fall & pico', images: [],
         variants: [variant(code('fall'), { service: true, stock: { available: null }, pricePaise: 15000, hsn: '998821', taxRateBps: 1800 })] }]
    ];
    // A barcode already on one of this shop's items, to see the clash handled.
    await prisma.item.create({ data: { clientId, code: `OWN-${run}`, name: 'Own item', pricePaise: 100, taxRate: 5, barcode: '8901234500033' } });

    await refused('a cashier cannot refresh the items', () => syncCatalogue(cashier), /manager or the owner/);
    // A GST-registered shop (a GSTIN on file): the no-rate item is the case worth proving.
    await prisma.shopSettings.upsert({ where: { clientId }, update: { gstin: '36AAAAA0000A1Z5', gstRegistration: 'REGULAR' }, create: { clientId, shopName: 'Link test shop', gstin: '36AAAAA0000A1Z5', gstRegistration: 'REGULAR' } });
    const r1 = await syncCatalogue(owner);
    eq('the whole catalogue: seven taken, one skipped', [r1.added, r1.skipped], [7, 1]);
    const fall = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('fall') } } });
    eq('a service comes in with no count (null), never "0 left"; its price, SAC and rate as any item',
      [fall.cachedQty, fall.pricePaise, fall.hsn, fall.taxRate], [null, 15000, '998821', 18]);
    const silk = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } });
    eq('mapped by the variant code, price in paise, rate as typed, stock as available',
      [silk.name, silk.pricePaise, silk.taxRate, silk.hsn, silk.cachedQty, silk.variantGroup, silk.imageUrl],
      ['Kanchipuram silk saree', 1299900, 5, '5007', 3, `P${run}-silk`, 'https://img/x.jpg']);
    ok('with the time the stock was read', !!silk.cachedQtyAt);
    ok('a 2.5% rate is not guessed at: skipped and named', r1.problems.some(p => p.includes(code('4')) && /not a whole percent/.test(p)));
    // GST is optional (7 Oct): a missing rate never stops an item selling; the owner gets a quiet line.
    ok('an item with NO GST rate still sells, at 0%, and the owner is told quietly',
      r1.problems.some(p => p.includes(code('7')) && /no GST rate in Inventory, so it sells at 0% GST/.test(p)), JSON.stringify(r1.problems));
    eq('it is on the till, at 0%',
      (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('7') } } })).taxRate, 0);
    ok('an exclusive price is not sold, and says why', !(await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('5') } } })).active
      && r1.problems.some(p => p.includes(code('5')) && /priced before GST/.test(p)));
    ok('a stitched piece over Rs 2,500 at 5% is warned about, not changed',
      r1.problems.some(p => p.includes(code('3')) && /Check the rate/.test(p))
      && (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('3') } } })).taxRate === 5);
    const clash = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('6') } } });
    ok('a barcode already on another item is left off, and named', clash.barcode === null && r1.problems.some(p => p.includes(`OWN-${run}`)));
    eq('the problems are kept for the owner', (await status(owner) as any).catalogueProblems.length, r1.problems.length);

    // The next refresh, from the cursor: a price change, and an archived product.
    stand.catalogue = [[], [], [
      { productCode: `P${run}-silk`, title: 'Kanchipuram silk saree', images: [], variants: [variant(code('1'), { pricePaise: 1199900, stock: { available: 1 } })] },
      { productCode: `P${run}-kurta`, title: 'Stitched kurta', eligible: false, images: [], variants: [variant(code('3'))] }
    ]];
    const r2 = await syncCatalogue(owner);
    eq('the refresh picks up only what changed', [r2.added, r2.updated, r2.switchedOff], [0, 1, 1]);
    const silk2 = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } });
    eq('the new price and stock', [silk2.pricePaise, silk2.cachedQty], [1199900, 1]);
    eq('an archived product stops being sold at the till', (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('3') } } })).active, false);

    /*
     * A shop that charges no GST at all. The hold-back above exists because a missing rate in a
     * GST-registered shop means tax the shop owes and did not collect; under COMPOSITION or
     * UNREGISTERED there is no tax on anything, so there is no gap to fill and holding the item
     * back would only stop the owner selling.
     */
    stand.gst = { registration: 'COMPOSITION', stateCode: null };
    stand.catalogue = [[], [], [], [
      { productCode: `P${run}-plain`, title: 'Plain cotton', images: [], variants: [variant(code('8'), { taxRateBps: null })] }
    ]];
    const r3 = await syncCatalogue(owner);
    eq('a shop charging no GST takes an item with no rate', [r3.added, r3.skipped], [1, 0]);
    eq('and sells it at 0%', (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('8') } } })).taxRate, 0);
    ok('with nothing about a rate on the list the owner reads', !r3.problems.some(p => /GST rate/.test(p)), JSON.stringify(r3.problems));
    stand.gst = null;

    // 16 Nov: cloth by the metre. The till says it understands units, and keeps each cloth's unit and cut.
    eq('every catalogue call says the till sells by length (X-Pos-Units: 1)', stand.unitsHeader, '1');
    stand.lengths = { on: true, minCutCm: 25 };
    stand.catalogue = [[], [], [], [], [
      { productCode: `P${run}-cloth`, title: 'Maroon raw silk', images: [], variants: [
        variant(code('m1'), { pricePaise: 450, pricePerUnitPaise: 45000, stock: { available: 2275 }, unit: { soldBy: 'METRE', base: 'cm', factor: 100, minCut: null } }),
        variant(code('m2'), { pricePaise: 300, pricePerUnitPaise: 30000, unit: { soldBy: 'METRE', base: 'cm', factor: 100, minCut: 50, returnable: false } })
      ] }
    ]];
    await syncCatalogue(owner);
    const m1 = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('m1') } } });
    const m2 = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('m2') } } });
    eq('a metre cloth: per-cm price and stock as sent, sold by the metre, the shop’s 25 cm cut', [m1.pricePaise, m1.cachedQty, m1.soldBy, m1.unitFactor, m1.minCut], [450, 2275, 'METRE', 100, 25]);
    eq('a cloth with its own cut keeps it (50 cm wins over the shop’s 25)', m2.minCut, 50);
    eq('and whether cut cloth may come back: not said is null, the owner’s "no" is false', [m1.cutReturnable, m2.cutReturnable], [null, false]);
    eq('a saree stays a piece', [(await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } })).soldBy], ['PIECE']);
    stand.lengths = null;


    // ==========================================================================================
    console.log('\noffers at the till (contract §9)');
    // ==========================================================================================
    {
    /*
     * One pricing engine, Inventory's. The till asks for a quote, and the sale uses each quoted
     * line total VERBATIM; the browser only ever carries the quote's id. A quote that cannot be
     * had, or is gone by Complete, means the shop's own prices and one plain line -- never a
     * refusal. The manual-discount limit is measured on the manual part only.
     */
    const linkShop = { shopName: 'Link test shop', enabledPaymentMethods: ['CASH', 'UPI', 'CARD'], invoicePrefix: `LT${run}`, creditNotePrefix: `LC${run}`, manualDiscountMaxPercent: 10 } as any;
    await prisma.shopSettings.upsert({ where: { clientId }, update: linkShop, create: { clientId, ...linkShop } });
    const counter = await prisma.counter.create({ data: { clientId, name: 'Link counter' }, select: { id: true } });
    const silk = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } });
    const plain = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('8') } } });
    stand.prices.set(silk.code, silk.pricePaise);
    stand.prices.set(plain.code, plain.pricePaise);
    const rupee = (paise: number) => { const whole = Math.floor(paise / 100) * 100; return paise - whole >= 50 ? whole + 100 : whole; };
    const basket = [{ itemId: silk.id, qty: 1 }, { itemId: plain.id, qty: 2 }];
    const tags = silk.pricePaise + plain.pricePaise * 2;
    const silkOff = Math.round(silk.pricePaise / 10);
    const plainOff = Math.round(plain.pricePaise * 2 / 10);
    const tenOff = silkOff + plainOff;
    const eventFor = async (invoiceNo: string) => (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo, eventType: 'sale.completed' } })).payload as any;
    const lineOf = (sale: any, itemId: string) => sale.lines.find((l: any) => l.itemId === itemId);
    const last = () => stand.quotes[stand.quotes.length - 1];

    // The quote: ids in, codes out, held here by its id.
    stand.quotes = [];
    const q1 = await quoteBasket(cashier, { lines: basket });
    ok('a basket is quoted -- ids in, codes and quantities out', q1.ok && last().lines.length === 2 && last().lines.every((l: any) => [silk.code, plain.code].includes(l.itemCode)), JSON.stringify(q1));
    if (!q1.ok) throw new Error('no quote');
    eq('and held by its id, for the sale to re-read', heldQuote(clientId, q1.quote.quoteId)?.quoteId, q1.quote.quoteId);
    eq('ten percent off each line, lines final', q1.quote.lines.map(l => l.lineTotalPaise), [silk.pricePaise - silkOff, plain.pricePaise * 2 - plainOff]);

    // The sale under it: each line total VERBATIM, the offers on the line, the quote on the event.
    const s1 = (await completeSale(cashier, { onceKey: `${clientId}-q1`, counterId: counter.id, quoteId: q1.quote.quoteId, lines: basket, payments: [{ method: 'CASH', amountPaise: rupee(tags - tenOff) }] })).sale;
    eq('the quoted line totals are used verbatim', [lineOf(s1, silk.id).lineTotalPaise, lineOf(s1, plain.id).lineTotalPaise], [silk.pricePaise - silkOff, plain.pricePaise * 2 - plainOff]);
    eq('the bill discount is exactly the offers share', s1.discountPaise, tenOff);
    const rows1 = await prisma.saleLine.findMany({ where: { saleId: s1.id }, select: { appliedOffers: true } });
    ok('each line records which offer made its price', rows1.length === 2 && rows1.every(r => (r.appliedOffers as any)?.[0]?.offerId === 'offer-ten'), JSON.stringify(rows1));
    const e1 = await eventFor(s1.invoiceNo);
    eq('the event names the quote', e1.quoteId, q1.quote.quoteId);
    const w1 = toInventory('sale.completed', e1) as any;
    ok('and each wire line carries its offers, as the quote gave them', w1.quoteId === q1.quote.quoteId && w1.lines.every((l: any) => l.offers?.[0]?.offerId === 'offer-ten' && l.offers[0].discountPaise > 0), JSON.stringify(w1.lines));
    ok('no couponCode when none was used', !('couponCode' in w1));

    // An exchange's new goods take Inventory's offers too (12 Oct: INV/0034 charged the tag, Rs 1,300 more
    // than buying fresh). The quote rides on the new sale; sale.exchanged names it for Inventory to claim.
    const qx = await quoteBasket(owner, { lines: [{ itemId: plain.id, qty: 2 }] });
    if (!qx.ok) throw new Error('no quote for the exchange');
    const silkBack = silk.pricePaise - silkOff;
    const xq = await createExchange(owner, s1.id, {
      onceKey: `${clientId}-xq`, lines: [{ saleLineId: lineOf(s1, silk.id).id, qty: 1 }], reason: 'Colour',
      newSale: { counterId: counter.id, quoteId: qx.quote.quoteId, lines: [{ itemId: plain.id, qty: 2 }],
        payments: [{ method: 'CASH', amountPaise: rupee(plain.pricePaise * 2 - plainOff) - silkBack }] }
    } as any);
    eq('the new goods are priced by the quote: the offer price, not the tag', lineOf(xq.sale, plain.id).lineTotalPaise, plain.pricePaise * 2 - plainOff);
    const xqEv = (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, eventType: 'sale.exchanged', invoiceNo: xq.creditNote.creditNoteNo } })).payload as any;
    eq('sale.exchanged names the quote, for Inventory to claim', [xqEv.quoteId, (toInventory('sale.exchanged', xqEv) as any).quoteId], [qx.quote.quoteId, qx.quote.quoteId]);
    eq('and carries the new bill’s round-off, as a sale does (12 Oct: 10 paise looked still due)',
      (toInventory('sale.exchanged', xqEv) as any).totals?.roundOffPaise, xq.sale!.roundOffPaise);

    // A manual discount on top: the limit is measured on the MANUAL part only.
    const q2 = await quoteBasket(cashier, { lines: basket });
    if (!q2.ok) throw new Error('no quote');
    const s2 = (await completeSale(cashier, { onceKey: `${clientId}-q2`, counterId: counter.id, quoteId: q2.quote.quoteId, lines: basket, billDiscountPaise: 50000, payments: [{ method: 'CASH', amountPaise: rupee(tags - tenOff - 50000) }] })).sale;
    eq('10% by offer plus Rs 500 by hand under a 10% limit: no manager, offers first then the Rs 500', s2.discountPaise, tenOff + 50000);
    const big = Math.round(tags / 5);
    try {
      await completeSale(cashier, { onceKey: `${clientId}-q2b`, counterId: counter.id, quoteId: q2.quote.quoteId, lines: basket, billDiscountPaise: big, payments: [{ method: 'CASH', amountPaise: rupee(tags - tenOff - big) }] });
      ok('a fifth of the tags by hand on top still needs a manager', false);
    } catch (e: any) {
      const d = JSON.stringify(e.details ?? {});
      ok('a fifth of the tags by hand on top still needs a manager, and the figure named is the manual part, not the whole',
        e.details?.code === 'APPROVAL_REQUIRED' && d.includes(`"discountPaise":${big}`) && !d.includes(`"discountPaise":${big + tenOff}`), d);
    }

    // 14 Oct, owner's decision (Inventory's rule): the limit is a percent of what the offers LEFT.
    const leftAfter = tags - tenOff;
    const tenOfLeft = Math.round(leftAfter / 10);
    const s2c = (await completeSale(cashier, { onceKey: `${clientId}-q2c`, counterId: counter.id, quoteId: q2.quote.quoteId, lines: basket, billDiscountPaise: tenOfLeft, payments: [{ method: 'CASH', amountPaise: rupee(leftAfter - tenOfLeft) }] })).sale;
    eq('exactly 10% of what the offers left, under a 10% limit: no manager', s2c.discountPaise, tenOff + tenOfLeft);
    const s2cBill: any = await getSale(cashier, s2c.id);
    eq('the bill says what the offers took, apart from the hand discount', [s2cBill.offersPaise, s2cBill.discountPaise - s2cBill.offersPaise], [tenOff, tenOfLeft]);
    ok('and the receipt calls the hand one "Discount 10% (on what was left)"',
      discountLabel(tenOfLeft, tags - tenOff, true, (p) => `Rs ${p}`) === `Discount 10% (on Rs ${tags - tenOff})`);
    ok('and never shows offer ids to the bill', !JSON.stringify(s2cBill.lines).includes('offerId'));
    // 15 Oct: Close the day said "Discounts" (offers and hand together) where Reports split them.
    const dayF = await figures(owner, todayString());
    const rep: any = await report(owner, {});
    ok('the day close counts the offers apart, and agrees with Reports to the paisa',
      (dayF.bills.offersPaise ?? 0) >= tenOff && dayF.bills.offersPaise === rep.sales.offersPaise, `${dayF.bills.offersPaise} vs ${rep.sales.offersPaise}`);
    eq('the label: a whole or half percent is named, anything else is plain "Discount"',
      [discountLabel(50000, 1000000, false, String), discountLabel(12500, 100000, false, String), discountLabel(12345, 100000, true, String), discountLabel(1, 0, false, String)],
      ['Discount 5%', 'Discount 12.5%', 'Discount', 'Discount']);
    try {
      await completeSale(cashier, { onceKey: `${clientId}-q2d`, counterId: counter.id, quoteId: q2.quote.quoteId, lines: basket, billDiscountPaise: Math.round(tags / 10), payments: [{ method: 'CASH', amountPaise: rupee(leftAfter - Math.round(tags / 10)) }] });
      ok('10% of the TAGS by hand is over 10% of what was left: a manager', false);
    } catch (e: any) {
      ok('10% of the TAGS by hand is over 10% of what was left: a manager', e.details?.code === 'APPROVAL_REQUIRED' && e.details?.allowedPaise === tenOfLeft, JSON.stringify(e.details ?? {}));
    }

    // A price override drops THAT line's offers; the other line keeps its own.
    const q3 = await quoteBasket(owner, { lines: basket });
    if (!q3.ok) throw new Error('no quote');
    const s3 = (await completeSale(owner, { onceKey: `${clientId}-q3`, counterId: counter.id, quoteId: q3.quote.quoteId, lines: [{ itemId: silk.id, qty: 1, overridePricePaise: 1100000 }, { itemId: plain.id, qty: 2 }], payments: [{ method: 'CASH', amountPaise: rupee(1100000 + plain.pricePaise * 2 - plainOff) }] })).sale;
    eq('the overridden line sells at the typed price with no offer', [lineOf(s3, silk.id).lineTotalPaise, lineOf(s3, silk.id).discountPaise], [1100000, 0]);
    eq('the other line keeps its offer', lineOf(s3, plain.id).lineTotalPaise, plain.pricePaise * 2 - plainOff);
    const w3 = toInventory('sale.completed', await eventFor(s3.invoiceNo)) as any;
    ok('on the wire: the overridden line has no offers, the other has, the quote is still named',
      w3.quoteId === q3.quote.quoteId && !w3.lines.find((l: any) => l.itemCode === silk.code).offers && !!w3.lines.find((l: any) => l.itemCode === plain.code).offers, JSON.stringify(w3.lines));

    // A quantity changed since the quote: that line sells at the tag, and the cashier is told.
    const q4 = await quoteBasket(cashier, { lines: basket });
    if (!q4.ok) throw new Error('no quote');
    const r4: any = await completeSale(cashier, { onceKey: `${clientId}-q4`, counterId: counter.id, quoteId: q4.quote.quoteId, lines: [{ itemId: silk.id, qty: 1 }, { itemId: plain.id, qty: 3 }], payments: [{ method: 'CASH', amountPaise: rupee(silk.pricePaise - silkOff + plain.pricePaise * 3) }] });
    eq('a line whose quantity changed since the quote sells at the tag', lineOf(r4.sale, plain.id).lineTotalPaise, plain.pricePaise * 3);
    eq('the untouched line keeps its offer', lineOf(r4.sale, silk.id).lineTotalPaise, silk.pricePaise - silkOff);
    ok('and the cashier is told, in a note rather than an error', (r4.notes ?? []).some((n: string) => /changed since the offers were checked/.test(n)), JSON.stringify(r4.notes));

    // A quote this server no longer holds (a restart, every deploy): asked again, once, at Complete --
    // the cashier took the offer price, so going on at the tag price would refuse the sale.
    const q5 = await quoteBasket(cashier, { lines: basket });
    if (!q5.ok) throw new Error('no quote');
    __forgetQuote(q5.quote.quoteId);
    const r5: any = await completeSale(cashier, { onceKey: `${clientId}-q5`, counterId: counter.id, quoteId: q5.quote.quoteId, lines: basket, payments: [{ method: 'CASH', amountPaise: rupee(tags - tenOff) }] });
    eq('a lost quote is asked again, and the offer price the cashier took stands', r5.sale.discountPaise, tenOff);
    ok('with nothing to tell the cashier', !(r5.notes ?? []).includes(COULD_NOT_CHECK), JSON.stringify(r5.notes));
    ok('and the event names the new quote', typeof (await eventFor(r5.sale.invoiceNo)).quoteId === 'string');

    // Lost, and Inventory cannot answer either: the shop's own prices, one plain line, no quoteId.
    const q5b = await quoteBasket(cashier, { lines: basket });
    if (!q5b.ok) throw new Error('no quote');
    __forgetQuote(q5b.quote.quoteId);
    stand.quoteStatus = 503;
    const r5b: any = await completeSale(cashier, { onceKey: `${clientId}-q5b`, counterId: counter.id, quoteId: q5b.quote.quoteId, lines: basket, payments: [{ method: 'CASH', amountPaise: rupee(tags) }] });
    stand.quoteStatus = 200;
    eq('lost and Inventory down: sold at the shop\'s own prices, never refused', r5b.sale.discountPaise, 0);
    ok('with one plain line to the cashier', (r5b.notes ?? []).includes(COULD_NOT_CHECK), JSON.stringify(r5b.notes));
    ok('and no quoteId on the event', !('quoteId' in await eventFor(r5b.sale.invoiceNo)));

    // A coupon: accepted goes on the event as Inventory spelt it; refused comes back with a reason and goes nowhere.
    const q6 = await quoteBasket(cashier, { lines: basket, couponCode: 'e2e10' });
    ok('a code is sent as typed and comes back accepted', q6.ok && q6.quote.coupon?.accepted === true && last().couponCode === 'e2e10', JSON.stringify(q6));
    if (!q6.ok) throw new Error('no quote');
    const s6 = (await completeSale(cashier, { onceKey: `${clientId}-q6`, counterId: counter.id, quoteId: q6.quote.quoteId, couponCode: 'e2e10', lines: basket, payments: [{ method: 'CASH', amountPaise: rupee(tags - tenOff) }] })).sale;
    eq('an accepted code travels on the event, as Inventory spelt it', (await eventFor(s6.invoiceNo)).couponCode, 'E2E10');
    const q7 = await quoteBasket(cashier, { lines: basket, couponCode: 'NOPE99' });
    ok('a code Inventory does not know is refused with a reason, and the quote still stands', q7.ok && q7.quote.coupon?.accepted === false && /no offer with that code/.test(q7.quote.coupon?.reason ?? ''), JSON.stringify(q7));

    // When there is no quote to be had.
    stand.quoteStatus = 422;
    const q8 = await quoteBasket(cashier, { lines: basket });
    ok('Inventory refusing the quote is an answer, not an error', !q8.ok && /Refused on purpose/.test((q8 as any).reason), JSON.stringify(q8));
    stand.quoteStatus = 200;
    const asked = stand.quotes.length;
    const q9 = await quoteBasket(cashier, { lines: [{ itemId: 'nobody', qty: 1 }] });
    ok('a basket Inventory cannot know is not even asked about', !q9.ok && stand.quotes.length === asked, JSON.stringify(q9));

    // The discount limit, from the catalogue, as an explicit shape -- never a bare null.
    stand.manualDiscount = { maxPercent: 15 };
    stand.catalogue = [[], [], [], [], []];
    await syncCatalogue(owner);
    eq('the shop limit comes from Inventory: { maxPercent: 15 }', (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).manualDiscountMaxPercent, 15);
    stand.manualDiscount = { unlimited: true };
    stand.catalogue = [[], [], [], [], [], []];
    await syncCatalogue(owner);
    eq('and { unlimited: true } is 100, never a null that our column would read as "nothing"', (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).manualDiscountMaxPercent, 100);
    stand.manualDiscount = null;

    // The return window, from the catalogue (9 Oct): days, or null for no limit; absent or nonsense leaves ours.
    const windowNow = async () => (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).returnWindowDays;
    for (const [sent, want, name] of [
      [15, 15, 'returns.windowDays 15 is 15 days'],
      [null, null, 'null is no limit (null), not 7 and not 0'],
      [0, 0, '0 stays 0 (within 24 hours), not read as no limit'],
      [-3, 0, 'a nonsense number is ignored, the last good one stays'],
      ['30', 0, 'so is a string'],
    ] as const) {
      stand.returns = { windowDays: sent };
      stand.catalogue = [[]];
      await syncCatalogue(owner);
      eq(name, await windowNow(), want);
    }
    stand.returns = undefined;
    stand.catalogue = [[]];
    await syncCatalogue(owner);
    eq('a catalogue without returns leaves it as it was', await windowNow(), 0);

    // "A salesperson may pay back up to" (3 Dec): paise, or null -- which at this till means a manager every time.
    const staffNow = async () => (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).returnStaffMaxPaise;
    for (const [sent, want, name] of [
      [250050, 250050, 'returns.staffMaxPaise 250050 is Rs 2,500.50 a cashier pays back alone'],
      [0, 0, '0 stays 0 (a manager for any money back)'],
      [null, null, 'null is kept as null: a manager approves every cashier return'],
      [-5, null, 'a negative is ignored, the last good one stays'],
      [12.5, null, 'so is a fraction of a paisa'],
      ['2000', null, 'and a string']
    ] as const) {
      stand.returns = { windowDays: 0, staffMaxPaise: sent };
      stand.catalogue = [[]];
      await syncCatalogue(owner);
      eq(name, await staffNow(), want);
    }
    stand.returns = { windowDays: 0 };
    stand.catalogue = [[]];
    await syncCatalogue(owner);
    eq('a catalogue that does not mention it leaves it as it was', await staffNow(), null);
    stand.returns = undefined;
    }


    // ==========================================================================================
    console.log('\npoints and store credit at the till (contract §10)');
    // ==========================================================================================
    /*
     * Points are money, so the safe failure is the opposite of offers: a balance that cannot be
     * checked is not spent. Every spend is held in Inventory before the sale is written, confirmed by
     * its own call the moment it commits, and let go if it does not. In a connected shop the till's
     * own store credit is only a cache -- Inventory owns it.
     */
    {
      const counter = await prisma.counter.findFirstOrThrow({ where: { clientId } });
      const silk = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } });
      const phone = `+9198${String(Date.now()).slice(-8)}`;
      const lakshmi = await prisma.customer.create({ data: { clientId, phone, name: 'Lakshmi Points' } });
      stand.wallets.set(phone, { name: 'Lakshmi Points', points: 1000, pointValuePaise: 100, creditPaise: 50000 });
      const bill = silk.pricePaise; // one saree, no offers
      const sell = (key: string, payments: any[], extra: any = {}) =>
        completeSale(cashier, { onceKey: `${clientId}-${key}`, counterId: counter.id, customerId: lakshmi.id, lines: [{ itemId: silk.id, qty: 1 }], payments, ...extra });
      const holdsFor = (key: string) => [...stand.holds.values()].filter(h => h.key.startsWith(`${clientId}-${key}`));
      const payOf = async (saleId: string, method: string) => prisma.payment.findFirstOrThrow({ where: { saleId, method: method as any } });

      // 12 Nov: a number Inventory knows but this till has not met -- its name, to start from.
      const rehan = `+9197${String(Date.now()).slice(-8)}`;
      stand.wallets.set(rehan, { name: 'rehan', points: 0, pointValuePaise: 100, creditPaise: 0 });
      eq('a number known only in Inventory: the till learns the name Inventory has', await inventoryNameFor(clientId, rehan), 'rehan');
      eq('a number Inventory does not know: no name', await inventoryNameFor(clientId, '+919000000001'), null);
      // 21 Dec (#1, #3): the same call also says whether she agreed to offers there, or replied STOP.
      eq('no offers field: consent unknown, never guessed', (await inventoryLookup(clientId, rehan))?.offers, null);
      stand.wallets.set(`${rehan}1`, { name: 'Agreed', points: 0, pointValuePaise: 100, creditPaise: 0, offers: { agreed: true, stopped: false } } as any);
      eq('agreed in Inventory: agreed', (await inventoryLookup(clientId, `${rehan}1`))?.offers, { agreed: true, stopped: false });
      stand.wallets.set(`${rehan}2`, { name: 'Stopped', points: 0, pointValuePaise: 100, creditPaise: 0, offers: { agreed: true, stopped: true } } as any);
      eq('replied STOP: never agreed, whatever else is said', (await inventoryLookup(clientId, `${rehan}2`))?.offers, { agreed: false, stopped: true });
      eq('a number Inventory does not know: nothing at all', (await inventoryLookup(clientId, '+919000000001'))?.offers ?? null, null);

      // The wallet: Inventory's arithmetic, and the till's credit cache made honest.
      const w = await walletFor(cashier, lakshmi.id, bill);
      ok('the wallet comes from Inventory: name in full, points and credit usable on this bill',
        w.ok && w.wallet.customerName === 'Lakshmi Points' && w.wallet.points?.usablePaise === 100000 && w.wallet.credit?.usablePaise === 50000, JSON.stringify(w));
      eq('and the till\'s own credit figure is refreshed from it', (await prisma.customer.findUniqueOrThrow({ where: { id: lakshmi.id } })).storeCreditPaise, 50000);

      // 3 Dec, live on sphl: a connected shop's own copy added every credit-note credit and never took off what
      // Inventory held for a spend -- "now has Rs 200" where Inventory had Rs 100. What is SHOWN is Inventory's.
      {
        const { creditToShow } = await import('../services/inventory-link');
        const { detail } = await import('../services/customers');
        await prisma.customer.update({ where: { id: lakshmi.id }, data: { storeCreditPaise: 999900 } });
        eq('the till\'s copy says Rs 9,999; the balance shown is Inventory\'s', await creditToShow(cashier, lakshmi.id, 999900), 50000);
        eq('...on the customer card too', (await detail(owner, lakshmi.id)).storeCreditPaise, 50000);
        const savedLink = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId }, select: { baseUrl: true } });
        await prisma.inventoryLink.update({ where: { clientId }, data: { baseUrl: 'http://127.0.0.1:9/api/v1/pos/v1' } });
        eq('Inventory not answering: no figure (null), never the till\'s stale copy', await creditToShow(cashier, lakshmi.id, 999900), null);
        await prisma.inventoryLink.update({ where: { clientId }, data: { baseUrl: savedLink.baseUrl } });
        await walletFor(cashier, lakshmi.id, bill);   // the copy made honest again for what follows

        // Right after a store-credit return Inventory has not applied it yet (seconds, live): the credit note
        // shows Inventory's balance PLUS its own credit, and once applied, Inventory's alone.
        // Paying credit out at the till (3 Dec): a connected shop's goes through Inventory. This stand-in, like
        // Inventory until it builds /credit/payout, has no such door: said plainly, nothing changes.
        const { payOutCredit } = await import('../services/store-credit');
        const before = (await prisma.customer.findUniqueOrThrow({ where: { id: lakshmi.id } })).storeCreditPaise;
        let said = ''; let code = '';
        try { await payOutCredit(owner, lakshmi.id, { amountPaise: 1000, method: 'UPI', reference: '123456789012', onceKey: `${clientId}-payout-1` }); }
        catch (e: any) { said = e.message; code = e.details?.code ?? ''; }
        ok('a connected shop: paying credit out waits for Inventory\'s door, in words', code === 'PAYOUT_NOT_AVAILABLE' && /pay it out in Inventory/.test(said), `${code} ${said}`);
        eq('...and nothing changed here', [(await prisma.customer.findUniqueOrThrow({ where: { id: lakshmi.id } })).storeCreditPaise, await prisma.storeCreditEntry.count({ where: { onceKey: `payout:${clientId}-payout-1` } })], [before, 0]);

        const { createReturn, getReturn } = await import('../services/returns');
        const scSale = await sell('sc-shown', [{ method: 'CASH', amountPaise: bill }]);
        const sc = await createReturn(owner, scSale.sale.id, { onceKey: `${clientId}-sc-shown-r`, counterId: counter.id, lines: [{ saleLineId: scSale.sale.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'STORE_CREDIT' } } as any);
        const inv = (await walletFor(cashier, lakshmi.id, 0)) as any;
        const invNow = inv.wallet.credit.balancePaise;
        // 20 Dec (#26): the till cannot tell whether Inventory has counted the note yet, and adding it twice showed 4,598 for a 2,299 return. Left out until confirmed.
        eq('a store-credit note not yet confirmed: no balance shown, never a guess', (await getReturn(owner, sc.creditNote.id)).customer?.storeCreditPaise, null);
        await prisma.inventorySettlement.updateMany({ where: { clientId, invoiceNo: sc.creditNote.creditNoteNo }, data: { status: 'APPLIED', settledAt: new Date() } });
        const st = await prisma.inventorySettlement.count({ where: { clientId, invoiceNo: sc.creditNote.creditNoteNo, status: 'APPLIED' } });
        if (st) eq('...applied: Inventory\'s balance alone (it now includes the note)', (await getReturn(owner, sc.creditNote.id)).customer?.storeCreditPaise, invNow);
      }

      // Points spent: held, the row carries the hold, confirmed before the receipt.
      const p1 = await sell('pts1', [{ method: 'POINTS', points: 500, amountPaise: 50000 }, { method: 'CASH', amountPaise: bill - 50000 }]);
      const r1 = await payOf(p1.sale.id, 'POINTS');
      ok('a points payment is held in Inventory under the sale\'s key, and the row names the hold', !!r1.holdId && holdsFor('pts1').length === 1 && holdsFor('pts1')[0].kind === 'POINTS', JSON.stringify(r1));
      ok('confirmed the moment the sale committed, before anything else', !!r1.holdConfirmedAt && stand.holds.get(r1.holdId!)!.status === 'CONFIRMED');
      const e1 = toInventory('sale.completed', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: p1.sale.invoiceNo, eventType: 'sale.completed' } })).payload) as any;
      ok('the event\'s POINTS row carries the holdId, the cash row none', e1.payments.find((x: any) => x.method === 'POINTS')?.holdId === r1.holdId && !e1.payments.find((x: any) => x.method === 'CASH')?.holdId, JSON.stringify(e1.payments));

      // Store credit in a connected shop: held in Inventory, NOT spent from the till's own ledger.
      const entriesBefore = await prisma.storeCreditEntry.count({ where: { customerId: lakshmi.id } });
      const c1 = await sell('cr1', [{ method: 'CREDIT', amountPaise: 30000 }, { method: 'CASH', amountPaise: bill - 30000 }]);
      const cr = await payOf(c1.sale.id, 'CREDIT');
      ok('store credit is held in Inventory and confirmed', !!cr.holdId && !!cr.holdConfirmedAt && stand.holds.get(cr.holdId!)!.kind === 'CREDIT');
      eq('and nothing is taken from the till\'s own ledger -- spending it there too would be twice', await prisma.storeCreditEntry.count({ where: { customerId: lakshmi.id } }), entriesBefore);
      // 3 Dec, live on sphl: the card listed credit given and none spent. The held spend is on it, once.
      const { history: creditHistory } = await import('../services/store-credit');
      const spentHere = (await creditHistory(owner, lakshmi.id, 50)).filter(e => e.documentId === c1.sale.id);
      eq('the customer card\'s credit history shows the held spend, once', spentHere.map(e => [e.documentNo, e.amountPaise, e.documentKind]), [[c1.sale.invoiceNo, -30000, 'INVOICE']]);

      // Not enough: Inventory's sentence, no sale, nothing left held.
      try {
        await sell('pts2', [{ method: 'POINTS', points: 900, amountPaise: 90000 }, { method: 'CASH', amountPaise: bill - 90000 }]);
        ok('more points than are left is refused', false);
      } catch (e: any) {
        ok('more points than are left is refused with Inventory\'s own words, and to take the rest another way', /only 500 left/.test(e.message) && /another way/.test(e.message), e.message);
      }
      eq('no sale was written for it', await prisma.sale.count({ where: { clientId, onceKey: `${clientId}-pts2` } }), 0);

      // Held, then the sale fails: the hold is let go.
      try {
        await sell('pts3', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 20000 }]);
        ok('a short payment is refused', false);
      } catch (e: any) {
        ok('a sale that fails after the hold was taken is refused as before', /still to pay/.test(e.message), e.message);
      }
      eq('and its hold is released at once, so the balance is usable again', holdsFor('pts3').map(h => h.status), ['RELEASED']);

      // The same bill pressed twice: one sale, one hold.
      const before = stand.holds.size;
      const again = await sell('pts1', [{ method: 'POINTS', points: 500, amountPaise: 50000 }, { method: 'CASH', amountPaise: bill - 50000 }]);
      ok('the same bill pressed again is the same sale, and no second hold', again.replayed === true && stand.holds.size === before);

      // Confirm fails for now: the bill stands, and the loop finishes the job.
      stand.confirmFail = 1;
      const p4 = await sell('pts4', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }]);
      const r4 = await payOf(p4.sale.id, 'POINTS');
      ok('Inventory not answering the confirm does not stop the sale', !!p4.sale.id && !r4.holdConfirmedAt);
      await confirmPendingHolds(clientId);
      ok('and the loop confirms it, independently of the sale event', !!(await payOf(p4.sale.id, 'POINTS')).holdConfirmedAt);

      // Confirm can never succeed (swept): the bill stands, the cashier is told, the retry stops.
      stand.confirmAnswer = 'HOLD_EXPIRED';
      const p5: any = await sell('pts5', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }]);
      ok('a hold Inventory already swept: the bill stands, with one plain line', (p5.notes ?? []).some((n: string) => /could not be confirmed/.test(n)), JSON.stringify(p5.notes));
      ok('the row says why, so the loop stops asking', /HOLD_EXPIRED/.test((await payOf(p5.sale.id, 'POINTS')).holdNote ?? ''));
      eq('and the loop has nothing left to confirm', await confirmPendingHolds(clientId), 0);
      stand.confirmAnswer = null;

      // When points cannot be checked, they are not spent.
      await prisma.inventoryLink.update({ where: { clientId }, data: { blockedSequence: BigInt(1) } });
      try { await sell('pts6', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }]); ok('a stopped queue refuses points', false); }
      catch (e: any) { ok('a stopped queue: points refused, take the rest another way', /can't be used right now/.test(e.message), e.message); }
      await prisma.inventoryLink.update({ where: { clientId }, data: { blockedSequence: null } });
      try { await sell('pts7', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }], { madeOfflineAt: new Date() }); ok('an offline sale refuses points', false); }
      catch (e: any) { ok('a sale made offline never spends a balance it could not check', /can't be used right now/.test(e.message), e.message); }
      try { await completeSale(cashier, { onceKey: `${clientId}-pts8`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }] }); ok('a walk-in cannot spend points', false); }
      catch (e: any) { ok('a walk-in cannot spend points: add the customer first', /Add the customer/.test(e.message), e.message); }


      // Points on the receipt (contract §10): Inventory says what this bill earned and spent once it
      // has applied it, and the bill carries that from then on -- the digital receipt and any reprint.
      stand.async = true;
      const pr = await sell('pts-rcpt', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }]);
      await drain(clientId);
      settle(pr.sale.invoiceNo, 'APPLIED', { points: { earned: 12, used: 100, balanceAfter: 912 } });
      await prisma.inventorySettlement.updateMany({ where: { clientId }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 20);
      const prSale = await getSale(cashier, pr.sale.id);
      eq('the bill carries the points Inventory settled: earned, used, balance after', [prSale.pointsEarned, prSale.pointsUsed, prSale.pointsBalanceAfter], [12, 100, 912]);
      const prDoc = receiptDocument(prSale).map((l: any) => `${l.left ?? l.text ?? ''} ${l.right ?? ''}`).join('|');
      ok('and its PDF prints them', prDoc.includes('Points earned 12') && prDoc.includes('Points used 100') && prDoc.includes('Points balance 912'), prDoc);
      const plainBill = await completeSale(cashier, { onceKey: `${clientId}-pts-none`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: bill }] });
      await drain(clientId);
      settle(plainBill.sale.invoiceNo, 'APPLIED', { points: { earned: 0, used: 0, balanceAfter: null } });
      await prisma.inventorySettlement.updateMany({ where: { clientId }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 20);
      eq('nothing earned or spent prints nothing', (await getSale(cashier, plainBill.sale.id)).pointsEarned, null);

      // A credit sale earns as the money comes in (Inventory, 8 Oct): 7 at sale, 27 once the rest is
      // collected. The collection is checked by its own key; the points belong to the bill.
      const due = await completeSale(owner, { onceKey: `${clientId}-pts-credit`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', payLater: true, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 10000 }] } as any);
      await drain(clientId);
      settle(due.sale.invoiceNo, 'APPLIED', { points: { earned: 7, used: 0, balanceAfter: 507 } });
      await prisma.inventorySettlement.updateMany({ where: { clientId }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 20);
      eq('a credit sale carries what it earned at sale', (await getSale(cashier, due.sale.id)).pointsEarned, 7);
      await collect(owner, due.sale.id, { onceKey: `${clientId}-pts-credit-pay`, payments: [{ method: 'CASH', amountPaise: bill - 10000 }] });
      await drain(clientId);
      const payKey = [...stand.jobs.keys()].find(k => k.startsWith(`${due.sale.invoiceNo}:pay:`))!;
      settle(payKey, 'APPLIED');
      settle(due.sale.invoiceNo, 'APPLIED', { points: { earned: 27, used: 0, balanceAfter: 527 } });
      await prisma.inventorySettlement.updateMany({ where: { clientId }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 20);
      const paidUp = await getSale(cashier, due.sale.id);
      eq('once the rest is collected, the bill carries the points for all of it', [paidUp.pointsEarned, paidUp.pointsBalanceAfter], [27, 527]);

      // WRITE-OFF on the wire (Inventory's shape, 8 Oct): not money -- Inventory lowers the due by it.
      const gone = await completeSale(owner, { onceKey: `${clientId}-wo`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', payLater: true, lines: [{ itemId: silk.id, qty: 1 }], payments: [] } as any);
      await drain(clientId);
      settle(gone.sale.invoiceNo, 'APPLIED');
      await prisma.inventorySettlement.updateMany({ where: { clientId }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 20);
      await writeOff(owner, gone.sale.id, { onceKey: `${clientId}-wo-off`, reason: 'Moved away' });
      await drain(clientId);
      const woSent = stand.seen.filter((b: any) => b.kind === 'order.written_off').pop();
      eq('a write-off reaches Inventory as order.written_off, in its shape',
        woSent && [woSent.invoiceNo, woSent.idempotencyKey, woSent.amountPaise, woSent.reason, woSent.by, 'payments' in woSent],
        [gone.sale.invoiceNo, `${gone.sale.invoiceNo}:off:${clientId}-wo-off`, bill, 'Moved away', owner.name, false]);
      settle(`${gone.sale.invoiceNo}:off:${clientId}-wo-off`, 'APPLIED');
      await prisma.inventorySettlement.updateMany({ where: { clientId }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 20);
      eq('and settles like a collection, by its own key', (await prisma.inventorySettlement.count({ where: { clientId, invoiceNo: `${gone.sale.invoiceNo}:off:${clientId}-wo-off`, status: 'APPLIED' } })), 1);
      stand.async = false;

      // Inventory already shows nothing due: NOTHING_DUE, however it comes, never stops the queue.
      const gone2 = await completeSale(owner, { onceKey: `${clientId}-wo2`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', payLater: true, lines: [{ itemId: silk.id, qty: 1 }], payments: [] } as any);
      await drain(clientId);
      await writeOff(owner, gone2.sale.id, { onceKey: `${clientId}-wo2-off`, reason: 'Paid elsewhere' });
      stand.answer = (b: any) => b.kind === 'order.written_off' ? { status: 409, body: { success: false, data: { answer: 'NOTHING_DUE', detail: 'Nothing is due on this order.' } } } : null;
      const nd = await drain(clientId);
      stand.answer = null;
      ok('NOTHING_DUE from Inventory: taken as done, the queue goes on', nd.stoppedBecause === 'EMPTY' && !(await prisma.inventoryLink.findUnique({ where: { clientId } }))?.blockedSequence, JSON.stringify(nd));

      // Live 8 Oct: the POS went live before Inventory knew order.written_off, and the queue STOPPED.
      // A kind Inventory does not know yet is waited out, never a stop -- and moves by itself after.
      const gone3 = await completeSale(owner, { onceKey: `${clientId}-wo3`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', payLater: true, lines: [{ itemId: silk.id, qty: 1 }], payments: [] } as any);
      await drain(clientId);
      await writeOff(owner, gone3.sale.id, { onceKey: `${clientId}-wo3-off`, reason: 'Before Inventory knew' });
      const unknownKind = (b: any) => b.kind === 'order.written_off' ? { status: 400, body: { success: false, data: { answer: 'BAD_PAYLOAD', detail: 'Unknown event kind "order.written_off".' } } } : null;
      stand.answer = unknownKind;
      const waited = await drain(clientId);
      const linkNow = await prisma.inventoryLink.findUnique({ where: { clientId } });
      ok('an event kind Inventory does not know yet: waited out, not a stop', waited.stoppedBecause === 'RETRY_LATER' && !linkNow?.blockedSequence && /needs updating/.test(linkNow?.lastError ?? ''), JSON.stringify([waited, linkNow?.lastError]));
      stand.answer = null;
      await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
      eq('and once Inventory knows it, it goes by itself', (await drain(clientId)).stoppedBecause, 'EMPTY');
      // A stop already recorded that way (as on pos-uitest) lifts itself on the next pass.
      const gone4 = await completeSale(owner, { onceKey: `${clientId}-wo4`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', payLater: true, lines: [{ itemId: silk.id, qty: 1 }], payments: [] } as any);
      await drain(clientId);
      await prisma.inventoryLink.update({ where: { clientId }, data: { blockedSequence: BigInt(1), blockedCode: 'BAD_PAYLOAD', blockedMessage: 'Inventory could not take this bill. Inventory said: "Unknown event kind "order.written_off"."' } });
      await writeOff(owner, gone4.sale.id, { onceKey: `${clientId}-wo4-off`, reason: 'Stopped before' });
      await runOnce();
      const after4 = await prisma.inventoryLink.findUnique({ where: { clientId } });
      ok('a stop recorded for an unknown kind lifts itself, and what waited is sent', !after4?.blockedSequence && stand.seen.some((b: any) => b.kind === 'order.written_off' && b.invoiceNo === gone4.sale.invoiceNo), JSON.stringify(after4?.blockedMessage));
      // ...but only a kind this till sends: an empty or misspelt one is a real fault, and stops (Inventory, 8 Oct).
      const gone5 = await completeSale(owner, { onceKey: `${clientId}-wo5`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', payLater: true, lines: [{ itemId: silk.id, qty: 1 }], payments: [] } as any);
      stand.answer = (b: any) => b.invoiceNo === gone5.sale.invoiceNo ? { status: 400, body: { success: false, data: { answer: 'BAD_PAYLOAD', detail: 'Unknown event kind "".' } } } : null;
      eq('an empty kind is not waited out: it stops, to be looked at', (await drain(clientId)).stoppedBecause, 'BLOCKED');
      stand.answer = null;
      await retry(owner);
      await drain(clientId);

      // The same for a way to pay Inventory does not take yet (10 Oct): a cleared cheque sent before
      // Inventory knows CHEQUE is waited out, never a stop, and goes by itself once it does.
      await prisma.shopSettings.update({ where: { clientId }, data: { enabledPaymentMethods: ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE'] } });
      const byCheque = await completeSale(owner, { onceKey: `${clientId}-chq`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CHEQUE', amountPaise: bill, reference: '004512 / HDFC' } as any] });
      await drain(clientId);
      const chq = await prisma.payment.findFirstOrThrow({ where: { saleId: byCheque.sale.id, method: 'CHEQUE' } });
      await resolvePayment(owner, chq.id, { arrived: true });
      stand.answer = (b: any) => b.kind === 'payment.updated' && b.payments?.some((p: any) => p.method === 'CHEQUE')
        ? { status: 400, body: { success: false, data: { answer: 'BAD_PAYLOAD', detail: '"CHEQUE" is not a way this shop can be paid. Use one of CASH, UPI, CARD, POINTS, CREDIT.' } } } : null;
      const chqWait = await drain(clientId);
      ok('a cleared cheque before Inventory takes CHEQUE: waited out, not a stop', chqWait.stoppedBecause === 'RETRY_LATER' && !(await prisma.inventoryLink.findUnique({ where: { clientId } }))?.blockedSequence, JSON.stringify(chqWait));
      stand.answer = null;
      await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
      await drain(clientId);
      ok('and once it does, the cheque goes by itself', stand.seen.some((b: any) => b.kind === 'payment.updated' && b.payments?.some((p: any) => p.method === 'CHEQUE' && p.reference === '004512 / HDFC')));
      // After Inventory takes them, every refusal names BANK_TRANSFER and CHEQUE in its list: a wrong method must still stop.
      const odd = await completeSale(owner, { onceKey: `${clientId}-odd`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: bill }] });
      stand.answer = (b: any) => b.invoiceNo === odd.sale.invoiceNo ? { status: 422, body: { success: false, data: { answer: 'BAD_PAYLOAD', detail: '"CHEQEU" is not a way this shop can be paid. Use one of CASH, UPI, CARD, POINTS, CREDIT, BANK_TRANSFER, CHEQUE.' } } } : null;
      eq('a misspelt method is not waited out though the list names CHEQUE: it stops', (await drain(clientId)).stoppedBecause, 'BLOCKED');
      stand.answer = null;
      await retry(owner);
      await drain(clientId);

      // A pile that will not settle never starves a new bill (8 Oct: 673 stale checks did, locally).
      const stale = await prisma.inventorySettlement.findFirst({ where: { clientId }, orderBy: { sequence: 'desc' }, select: { sequence: true } });
      await prisma.inventorySettlement.createMany({ data: Array.from({ length: 30 }, (_, i) => ({ clientId, sequence: BigInt(-1000 - i), invoiceNo: `STALE-${i}`, checks: 6, nextCheckAt: new Date(Date.now() - 60_000) })) });
      stand.async = true;
      const fresh = await completeSale(owner, { onceKey: `${clientId}-fresh`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: bill }] });
      await drain(clientId);
      settle(fresh.sale.invoiceNo, 'APPLIED');
      await prisma.inventorySettlement.updateMany({ where: { clientId, invoiceNo: fresh.sale.invoiceNo }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
      await checkSettlements(clientId, 5);
      ok('with 30 stale checks waiting, a new bill is still asked about first', !!(await prisma.inventorySettlement.findFirst({ where: { clientId, invoiceNo: fresh.sale.invoiceNo } }))?.settledAt, String(stale?.sequence));
      stand.async = false;
      await prisma.inventorySettlement.deleteMany({ where: { clientId, invoiceNo: { startsWith: 'STALE-' } } });

      /*
       * An exchange of a bill paid in points, with points and Inventory's credit spent on the new bill
       * (live in Inventory 7 Oct). p1 was one saree, 500 of it in points: those go back AS POINTS, so
       * only the money share pays towards the new bill, and the new bill's balances are held first.
       */
      const heldNow = (kind: string) => [...stand.holds.values()].filter(h => h.phone === phone && h.kind === kind && (h.status === 'RESERVED' || h.status === 'CONFIRMED')).reduce((n, h) => n + h.amount, 0);
      stand.wallets.get(phone)!.points = heldNow('POINTS') + 100;
      stand.wallets.get(phone)!.creditPaise = heldNow('CREDIT') + 10000;
      const x = await createExchange(owner, p1.sale.id, { onceKey: `${clientId}-xpts`, lines: [{ saleLineId: p1.sale.lines[0].id, qty: 1 }], reason: 'test',
        newSale: { counterId: counter.id, lines: [{ itemId: silk.id, qty: 2 }], payments: [{ method: 'POINTS', points: 100, amountPaise: 10000 } as any, { method: 'CREDIT', amountPaise: 10000 }, { method: 'CASH', amountPaise: bill + 30000 }] } } as any);
      const xNote = await prisma.return.findUniqueOrThrow({ where: { id: x.creditNote.id }, include: { refunds: true } });
      eq('the points share of what came back goes back as points', [xNote.pointsBack, xNote.pointsBackPaise], [500, 50000]);
      eq('only the money share pays towards the new bill', (await payOf(x.sale!.id, 'EXCHANGE')).amountPaise, bill - 50000);
      const xp = await payOf(x.sale!.id, 'POINTS'), xc = await payOf(x.sale!.id, 'CREDIT');
      ok('points on the new bill are held and confirmed', !!xp.holdId && !!xp.holdConfirmedAt && stand.holds.get(xp.holdId!)!.status === 'CONFIRMED');
      ok('so is Inventory\'s store credit', !!xc.holdId && !!xc.holdConfirmedAt && stand.holds.get(xc.holdId!)!.kind === 'CREDIT');
      const xEv = toInventory('sale.exchanged', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, eventType: 'sale.exchanged', invoiceNo: xNote.creditNoteNo } })).payload) as any;
      ok('the event carries both holds', ['POINTS', 'CREDIT'].every(m => (xEv.payments ?? []).some((p: any) => p.method === m && p.holdId)), JSON.stringify(xEv.payments));
      eq('and the difference the customer actually paid', xEv.differencePaise, 2 * bill - (bill - 50000));
      const xAgain = await createExchange(owner, p1.sale.id, { onceKey: `${clientId}-xpts`, lines: [{ saleLineId: p1.sale.lines[0].id, qty: 1 }], reason: 'test',
        newSale: { counterId: counter.id, lines: [{ itemId: silk.id, qty: 2 }], payments: [{ method: 'POINTS', points: 100, amountPaise: 10000 } as any, { method: 'CREDIT', amountPaise: 10000 }, { method: 'CASH', amountPaise: bill + 30000 }] } } as any);
      ok('the same exchange pressed again: the same one, no second hold', xAgain.replayed === true && holdsFor('xpts').length === 2, String(holdsFor('xpts').length));

      // Points that Inventory will not hold: the exchange stops, and nothing is written.
      stand.wallets.get(phone)!.points = heldNow('POINTS');
      const p1b = await sell('pts1b', [{ method: 'CASH', amountPaise: bill }]);
      const cnBefore = await prisma.return.count({ where: { clientId } });
      try {
        await createExchange(owner, p1b.sale.id, { onceKey: `${clientId}-xpts-none`, lines: [{ saleLineId: p1b.sale.lines[0].id, qty: 1 }], reason: 'test',
          newSale: { counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'POINTS', points: 100, amountPaise: 10000 } as any] } } as any);
        ok('an exchange cannot spend points the customer does not have', false);
      } catch (e: any) { ok('points the customer does not have: refused in words', e.statusCode >= 400 && e.statusCode < 500, e.message); }
      eq('and no credit note was written', await prisma.return.count({ where: { clientId } }), cnBefore);
      const kept = await completeSale(cashier, { onceKey: `${clientId}-kept`, counterId: counter.id, customerId: lakshmi.id, kind: 'KEPT', lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 10000 }] });
      for (const [method, re] of [['POINTS', /not on money collected/], ['CREDIT', /kept in Inventory/]] as const) {
        try { await collect(cashier, kept.sale.id, { onceKey: `${clientId}-col-${method}`, payments: [{ method, amountPaise: 10000, ...(method === 'POINTS' ? { points: 100 } : {}) } as any] }); ok(`collecting a balance in ${method} is refused`, false); }
        catch (e: any) { ok(`a kept order's balance refuses ${method === 'POINTS' ? 'points' : 'the store credit Inventory keeps'} in words`, re.test(e.message), e.message); }
      }

      /*
       * A return of a bill paid partly in points (contract §10.5). Inventory gives the points share
       * back AS POINTS itself, so the till refunds only the money share -- or the customer is paid
       * twice. Inventory's own worked example: two pieces, 500 points, returned one at a time.
       */
      stand.confirmAnswer = null;
      stand.wallets.get(phone)!.points += 500; // enough left for this bill after the cases above
      const two = await completeSale(cashier, { onceKey: `${clientId}-two`, counterId: counter.id, customerId: lakshmi.id, lines: [{ itemId: silk.id, qty: 2 }],
        payments: [{ method: 'POINTS', points: 500, amountPaise: 50000 }, { method: 'CASH', amountPaise: bill * 2 - 50000 }] });
      eq('the points payment remembers how many points it spent', (await payOf(two.sale.id, 'POINTS')).points, 500);
      const back1 = await createReturn(owner, two.sale.id, { onceKey: `${clientId}-two-r1`, counterId: counter.id, lines: [{ saleLineId: two.sale.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'CASH' } } as any);
      const cn1 = await prisma.return.findUniqueOrThrow({ where: { id: back1.creditNote.id }, include: { refunds: true } });
      eq('piece one: 250 points back as points, and only the money share refunded', [cn1.pointsBack, cn1.pointsBackPaise, cn1.refunds.reduce((n, r) => n + r.amountPaise, 0)], [250, 25000, bill - 25000]);
      const back2 = await createReturn(owner, two.sale.id, { onceKey: `${clientId}-two-r2`, counterId: counter.id, lines: [{ saleLineId: two.sale.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'CASH' } } as any);
      const cn2 = await prisma.return.findUniqueOrThrow({ where: { id: back2.creditNote.id }, include: { refunds: true } });
      eq('piece two: the other 250 -- all 500 back, never more', [cn2.pointsBack, cn1.pointsBack + cn2.pointsBack], [250, 500]);
      eq('money refunded in all is exactly the money paid', cn1.refunds.reduce((n, r) => n + r.amountPaise, 0) + cn2.refunds.reduce((n, r) => n + r.amountPaise, 0), bill * 2 - 50000);
      const ev2 = toInventory('sale.returned', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: cn2.creditNoteNo } })).payload) as any;
      ok('the event refunds money only, with no POINTS row', !(ev2.refunds ?? []).some((r: any) => r.method === 'POINTS') && (ev2.refunds ?? []).reduce((n: number, r: any) => n + r.amountPaise, 0) === bill - 25000, JSON.stringify(ev2.refunds));

      // A shop with no Inventory: no points at all, and store credit stays the till's own.
      await prisma.inventoryLink.update({ where: { clientId }, data: { connected: false } });
      // The stand-in's wallet never adds a return's credit, and every credit note shown now asks it (3 Dec): set
      // the till's own figure, which is what a shop with no Inventory spends.
      await prisma.customer.update({ where: { id: lakshmi.id }, data: { storeCreditPaise: 50000 } });
      try { await sell('pts9', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }]); ok('no Inventory, no points', false); }
      catch (e: any) { ok('a shop not connected: points refused in words', /not connected/.test(e.message), e.message); }
      const c2 = await sell('cr2', [{ method: 'CREDIT', amountPaise: 10000 }, { method: 'CASH', amountPaise: bill - 10000 }]);
      ok('and its store credit is spent from the till\'s own ledger, with no hold', !(await payOf(c2.sale.id, 'CREDIT')).holdId && (await prisma.storeCreditEntry.count({ where: { customerId: lakshmi.id } })) === entriesBefore + 1);
      await prisma.inventoryLink.update({ where: { clientId }, data: { connected: true } });
    }

    // ==========================================================================================
    console.log('\ngift vouchers (16 Oct, Inventory holds them)');
    // ==========================================================================================
    {
      const counter = await prisma.counter.findFirstOrThrow({ where: { clientId } });
      const silk = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } });
      const bill = silk.pricePaise;
      const sellV = (key: string, amountPaise: number, payments: any[], buyer?: any) =>
        sellVoucher(cashier, { onceKey: `${clientId}-v-${key}`, amountPaise, counterId: counter.id, payments, ...(buyer ? { buyer } : {}) });

      // SELL: money first, then Inventory makes the code; the till keeps its record for the drawer.
      const v1 = await sellV('a', 500000, [{ method: 'CASH', amountPaise: 500000, tenderedPaise: 500000 }], { name: 'Priya Rao', phone: '9876543210' });
      ok('a voucher sold: Inventory made the code, the till shows it', /^GV-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(v1.code) && stand.vouchers.get(v1.code)?.balance === 500000, JSON.stringify(v1));
      const sentV = stand.voucherSales.at(-1);
      ok('Inventory was sent the key, the amount, the cash and the buyer', sentV.idempotencyKey === `${clientId}-v-a` && sentV.amountPaise === 500000 && sentV.payments[0].method === 'CASH' && sentV.buyer?.name === 'Priya Rao', JSON.stringify(sentV));
      const before = stand.vouchers.size;
      const v1again = await sellV('a', 500000, [{ method: 'CASH', amountPaise: 500000 }]);
      ok('pressed again with the same key: the same voucher, never two', v1again.code === v1.code && stand.vouchers.size === before);
      const row = await prisma.voucherSale.findFirstOrThrow({ where: { clientId, code: v1.code } });
      eq('the till keeps its own record of the money, for the drawer', [row.amountPaise, row.cashPaise, await prisma.voucherSale.count({ where: { clientId, code: v1.code } })], [500000, 500000, 1]);
      try { await sellV('b', 100000, [{ method: 'UPI', amountPaise: 100000, unconfirmed: true }]); ok('a voucher paid "to check later" is refused', false); }
      catch (e: any) { ok('a voucher paid "to check later" is refused: it is as good as cash', e.details?.code === 'MUST_BE_CONFIRMED', e.message); }
      try { await sellV('c', 20_000_000, [{ method: 'CASH', amountPaise: 20_000_000 }]); ok('₹2 lakh in cash for one voucher is refused', false); }
      catch (e: any) { ok('₹2 lakh in cash for one voucher is refused (269ST)', /2,00,000|269ST/.test(e.message), e.message); }
      // PAID ON THE SHOP'S CARD MACHINE (24 Oct): asked of the machine; one approval pays one thing.
      {
        let approved = false;
        const pineRef = String(30_000_000 + Math.floor(Math.random() * 60_000_000));
        useTransport(async (url) => {
          const path = url.split('/').pop();
          if (path === 'UploadBilledTransaction') return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'APPROVED', PlutusTransactionReferenceID: Number(pineRef) } };
          if (!approved) return { status: 200, body: { ResponseCode: 1001, ResponseMessage: 'TXN UPLOADED' } };
          return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'TXN APPROVED', TransactionData: [{ Tag: 'Card Number', Value: '************4242' }, { Tag: 'ApprovalCode', Value: pineRef.slice(-6) }, { Tag: 'AmountInPaisa', Value: String(bill) }] } };
        });
        const m = await addMachine(owner, { name: 'Pine', provider: 'PINELABS_CLOUD', config: { merchantId: '1', securityToken: 't', storeId: '2', clientId: '3' } });
        const r = await startRequest(cashier, { machineId: m.id, amountPaise: bill, idempotencyKey: `${clientId}-vcard` });
        if (!r.ok) throw new Error('no card request');
        try { await sellV('card1', bill, [{ method: 'CARD', amountPaise: bill, cardRequestId: r.requestId }]); ok('a voucher on a card not yet approved is refused', false); }
        catch (e: any) { ok('a voucher on a card the machine has not approved yet is refused, never kept "to check"', e.details?.code === 'CARD_NOT_APPROVED', e.message); }
        approved = true;
        const vc = await sellV('card2', bill, [{ method: 'CARD', amountPaise: bill, cardRequestId: r.requestId }]);
        const sentC = stand.voucherSales.at(-1);
        ok('approved: the voucher is sold, Inventory told CARD with the slip reference from the machine',
          /^GV-/.test(vc.code) && sentC.payments[0].method === 'CARD' && sentC.payments[0].reference === `4242/${pineRef.slice(-6)}`, JSON.stringify(sentC.payments));
        try { await sellV('card3', bill, [{ method: 'CARD', amountPaise: bill, cardRequestId: r.requestId }]); ok('the same approval for a second voucher is refused', false); }
        catch (e: any) { ok('the same approval for a second voucher is refused', e.details?.code === 'CARD_NOT_APPROVED', e.message); }
        const sx = (await completeSale(cashier, { onceKey: `${clientId}-vcard-bill`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CARD', amountPaise: bill, cardRequestId: r.requestId } as any] })).sale;
        const px = await prisma.payment.findFirstOrThrow({ where: { saleId: sx.id } });
        eq('and for a bill: it pays nothing, a payment to check with no link', [px.status, px.cardRequestId], ['NEEDS_CHECKING', null]);
        useTransport(null);
        await prisma.cardMachine.delete({ where: { id: m.id } });
      }

      const day = await figures(owner, todayString());
      ok('the day close counts it as vouchers sold, not sales, and its cash in the drawer', (day.vouchers?.soldPaise ?? 0) >= 500000 && (day.cash.voucherCashPaise ?? 0) >= 500000 && (day.vouchers?.soldByMethod.CASH ?? 0) >= 500000, JSON.stringify(day.vouchers));

      // CHECK: typed any way, Inventory's answer; a wrong code is an answer, not an error.
      const chk = await checkVoucher(cashier, v1.code.toLowerCase().replace(/-/g, ' '), bill);
      ok('a code typed in small letters with spaces is found: usable on this bill, and whose it was', chk.code === v1.code && chk.usablePaise === Math.min(500000, bill) && chk.buyerName === 'Priya', JSON.stringify(chk));
      const nope = await checkVoucher(cashier, 'hello');
      ok('a code that cannot be one: a plain line, never an error', nope.status === 'UNKNOWN' && nope.usablePaise === 0 && /not a gift voucher code/.test(nope.reason));

      // SPEND: a walk-in, part of the bill by voucher, the rest in cash.
      const part = Math.min(300000, bill - 100);
      const s1 = (await completeSale(cashier, { onceKey: `${clientId}-vs1`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: part, reference: v1.code.toLowerCase() } as any, { method: 'CASH', amountPaise: bill - part }] })).sale;
      const vp = await prisma.payment.findFirstOrThrow({ where: { saleId: s1.id, method: 'VOUCHER' as any } });
      // 21 Dec (#25): what the voucher has left after this payment is kept and shown, so the receipt can say it.
      ok('the voucher row keeps what is left on it, from Inventory', typeof (vp as any).voucherLeftPaise === 'number' && (vp as any).voucherLeftPaise >= 0, JSON.stringify(vp));
      ok('and the bill carries it for the receipt', ((await getSale(cashier, s1.id)) as any).payments.find((x: any) => x.method === 'VOUCHER')?.voucherLeftPaise === (vp as any).voucherLeftPaise);
      ok('a walk-in pays part by voucher: the row keeps the code, names its hold, and it is confirmed', vp.reference === v1.code && !!vp.holdId && !!vp.holdConfirmedAt && stand.holds.get(vp.holdId!)!.kind === 'VOUCHER' && stand.holds.get(vp.holdId!)!.status === 'CONFIRMED', JSON.stringify(vp));
      const ev = toInventory('sale.completed', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: s1.invoiceNo, eventType: 'sale.completed' } })).payload) as any;
      const evV = ev.payments.find((x: any) => x.method === 'VOUCHER');
      ok('the sale tells Inventory: VOUCHER, the amount, the hold and the code', evV?.amountPaise === part && evV?.holdId === vp.holdId && evV?.reference === v1.code, JSON.stringify(ev.payments));

      // Two vouchers on one bill; the same voucher twice is refused; more than is left is refused.
      const v2 = await sellV('d', 100000, [{ method: 'UPI', amountPaise: 100000, reference: String(Date.now()).slice(-12).padStart(12, '7') }]);
      const left1 = 500000 - part;
      const two = Math.min(left1, bill - 100000 - 100);
      const s2 = (await completeSale(cashier, { onceKey: `${clientId}-vs2`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: two, reference: v1.code } as any, { method: 'VOUCHER', amountPaise: 100000, reference: v2.code } as any, { method: 'CASH', amountPaise: bill - two - 100000 }] })).sale;
      const vrows = await prisma.payment.findMany({ where: { saleId: s2.id, method: 'VOUCHER' as any } });
      ok('two vouchers on one bill: each row with its own hold', vrows.length === 2 && new Set(vrows.map(r => r.holdId)).size === 2 && vrows.every(r => !!r.holdConfirmedAt));
      try { await completeSale(cashier, { onceKey: `${clientId}-vs3`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: 1000, reference: v2.code } as any, { method: 'VOUCHER', amountPaise: 1000, reference: v2.code } as any, { method: 'CASH', amountPaise: bill - 2000 }] }); ok('the same voucher twice is refused', false); }
      catch (e: any) { ok('the same voucher twice on a bill is refused in words', e.details?.code === 'VOUCHER_TWICE', e.message); }
      const heldBefore = [...stand.holds.values()].filter(h => h.status === 'RESERVED').length;
      try { await completeSale(cashier, { onceKey: `${clientId}-vs4`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: 400000, reference: v2.code } as any, { method: 'CASH', amountPaise: bill - 400000 }] }); ok('more than is left is refused', false); }
      catch (e: any) { ok('more than is left on a voucher: Inventory\'s sentence, and nothing left held', /Gift voucher GV-.*left/.test(e.message) && [...stand.holds.values()].filter(h => h.status === 'RESERVED').length === heldBefore, e.message); }

      // RETURNS: the voucher-paid part goes back onto the voucher, never cash.
      const full = (await completeSale(cashier, { onceKey: `${clientId}-vs5`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: bill, reference: (await sellV('e', bill, [{ method: 'CASH', amountPaise: bill }])).code } as any] })).sale;
      const line = full.lines[0].id;
      const elig: any = await eligibility(owner, full.id);
      ok('the return screen offers "back onto the voucher" for it', elig.refundMethods.includes('VOUCHER') && elig.voucherRefundablePaise === bill, JSON.stringify(elig.refundMethods));
      const back = await createReturn(owner, full.id, { onceKey: `${clientId}-vr2`, counterId: counter.id, lines: [{ saleLineId: line, qty: 1 }], reason: 'test', refund: { method: 'VOUCHER' } } as any);
      const rev = toInventory('sale.returned', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: back.creditNote.creditNoteNo } })).payload) as any;
      ok('back onto the voucher: the return tells Inventory VOUCHER', rev.refund?.method === 'VOUCHER' && rev.refunds?.[0]?.amountPaise === bill, JSON.stringify(rev.refunds));
      // Paid all by voucher and returned with "cash" chosen: it all goes back onto the voucher -- no cash out.
      const full2 = (await completeSale(cashier, { onceKey: `${clientId}-vs5b`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: bill, reference: (await sellV('e2', bill, [{ method: 'CASH', amountPaise: bill }])).code } as any] })).sale;
      const asCash = await createReturn(owner, full2.id, { onceKey: `${clientId}-vr1`, counterId: counter.id, lines: [{ saleLineId: full2.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'CASH' } } as any);
      const cev = toInventory('sale.returned', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: asCash.creditNote.creditNoteNo } })).payload) as any;
      eq('a bill paid all by voucher never goes back as cash: all onto the voucher, whatever was chosen', (cev.refunds ?? []).map((r: any) => [r.method, r.amountPaise]), [['VOUCHER', bill]]);
      // Live 19 Oct: a walk-in's bill paid part by voucher, part cash, could not be returned at all.
      const mixed = await createReturn(owner, s1.id, { onceKey: `${clientId}-vr-mixed`, counterId: counter.id, lines: [{ saleLineId: s1.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'CASH' } } as any);
      const mev = toInventory('sale.returned', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: mixed.creditNote.creditNoteNo } })).payload) as any;
      eq('a mixed bill returned "as cash": the voucher part goes back onto the voucher by itself, the rest as cash',
        (mev.refunds ?? []).map((r: any) => [r.method, r.amountPaise]).sort(), [['CASH', bill - part], ['VOUCHER', part]].sort());
      try { await createReturn(owner, s2.id, { onceKey: `${clientId}-vr-over`, counterId: counter.id, lines: [{ saleLineId: s2.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'VOUCHER' } } as any); ok('all onto the voucher, more than it paid', false); }
      catch (e: any) { ok('choosing "back onto the voucher" for more than it paid says what goes where', e.details?.code === 'REFUND_OVER_VOUCHER' && /goes back onto the gift voucher by itself/.test(e.message), e.message); }

      // EXCHANGES of a voucher-paid bill for something cheaper (3 Dec, agreed with Inventory): Inventory splits an
      // exchange's leftover from one method and has no voucher share yet -- so all of the rest goes back onto the
      // voucher, sent as VOUCHER; a split of voucher and money is refused, nothing written.
      {
        // Two sarees paid by voucher, both back, one saree out: one saree's worth is left to give back.
        const vx = (await completeSale(cashier, { onceKey: `${clientId}-vx`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 2 }], payments: [{ method: 'VOUCHER', amountPaise: bill * 2, reference: (await sellV('x', bill * 2, [{ method: 'CASH', amountPaise: bill * 2 }])).code } as any] })).sale;
        const ex = await createExchange(owner, vx.id, { onceKey: `${clientId}-vx-x`, lines: [{ saleLineId: vx.lines[0].id, qty: 2 }], reason: 'test',
          newSale: { counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [] }, refund: { method: 'CASH' } } as any);
        const xev = toInventory('sale.exchanged', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, eventType: 'sale.exchanged', payload: { path: ['creditNoteNo'], equals: ex.creditNote.creditNoteNo } } })).payload) as any;
        ok('a voucher-paid bill exchanged for less: all the rest back onto the voucher, Inventory told VOUCHER, no cash',
          xev.refund?.method === 'VOUCHER' && (xev.refunds ?? []).every((r: any) => r.method === 'VOUCHER') && (xev.refunds ?? []).length === 1, JSON.stringify({ refund: xev.refund, refunds: xev.refunds }));
        const vy = (await completeSale(cashier, { onceKey: `${clientId}-vy`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 2 }], payments: [{ method: 'VOUCHER', amountPaise: 10000, reference: (await sellV('y', 10000, [{ method: 'CASH', amountPaise: 10000 }])).code } as any, { method: 'CASH', amountPaise: bill * 2 - 10000 }] })).sale;
        // Inventory 98d034f (3 Dec): an exchange's refunds[] are recorded as sent when they add up -- so the split is fine.
        const ey = await createExchange(owner, vy.id, { onceKey: `${clientId}-vy-x`, lines: [{ saleLineId: vy.lines[0].id, qty: 2 }], reason: 'test',
          newSale: { counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [] }, refund: { method: 'CASH' } } as any);
        const yev = toInventory('sale.exchanged', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, eventType: 'sale.exchanged', payload: { path: ['creditNoteNo'], equals: ey.creditNote.creditNoteNo } } })).payload) as any;
        const parts = Object.fromEntries((yev.refunds ?? []).map((r: any) => [r.method, r.amountPaise]));
        eq('voucher Rs 100 + cash, exchanged for one saree: Rs 100 back onto the voucher, the rest in cash, Inventory told both',
          [parts, yev.refund?.method], [{ VOUCHER: 10000, CASH: bill - 10000 }, 'CASH']);
      }

      const cashOnly = (await completeSale(cashier, { onceKey: `${clientId}-vs6`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: bill }] })).sale;
      try { await createReturn(owner, cashOnly.id, { onceKey: `${clientId}-vr3`, counterId: counter.id, lines: [{ saleLineId: cashOnly.lines[0].id, qty: 1 }], reason: 'test', refund: { method: 'VOUCHER' } } as any); ok('a cash bill cannot refund onto a voucher', false); }
      catch (e: any) { ok('a bill not paid by voucher cannot go back onto one', e.details?.code === 'NOT_PAID_BY_VOUCHER', e.message); }
      // 22 Oct: Reports showed none of it -- only the day close did.
      const rv: any = (await report(owner, {})).vouchers;
      ok('Reports shows vouchers sold (by method), used on bills and returned onto them, apart from sales',
        rv?.count >= 3 && (rv.byMethod.CASH ?? 0) >= 500000 && rv.usedPaise >= part && rv.returnedOntoPaise >= bill, JSON.stringify(rv));
      eq('and a cashier\'s own view does not carry the shop\'s voucher money', (await report(cashier, {})).vouchers, null);
      // 22 Oct: Inventory has no spreadsheet of vouchers, so the accountant's Excel carries a sheet.
      const { salesXlsx } = await import('../services/exports');
      const ExcelJS = (await import('exceljs')).default;
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(await salesXlsx(owner, todayString(), todayString()) as any);
      const sheet = book.getWorksheet('Gift vouchers');
      const whats = new Set<string>(); let note = '';
      sheet?.eachRow((row, n) => { if (n > 1) { const w = String(row.getCell(3).value ?? ''); if (w) whats.add(w); const a = String(row.getCell(1).value ?? ''); if (a.startsWith('Vouchers are shop-wide')) note = a; } });
      ok('the accountant\'s Excel has a Gift vouchers sheet: sold, used on a bill, returned onto a voucher',
        !!sheet && whats.has('Sold') && whats.has('Used on a bill') && whats.has('Returned onto a voucher'), [...whats].join(', '));
      ok('and says where what is still owed is (Inventory\'s Day Book), since vouchers are shop-wide', /Day Book/.test(note), note);
      ok('and voucher sales are not in the Bills sheet', !JSON.stringify(book.getWorksheet('Bills')?.getSheetValues() ?? []).includes(v1.code));

      // The shop's switch and limits, from /catalogue (19 Oct): said before any money changes hands.
      stand.giftVouchers = { enabled: false, minPaise: 50000, maxPaise: 5000000 };
      await syncCatalogue(owner);
      const gv: any = (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).giftVouchers;
      eq('the catalogue\'s voucher switch is kept', [gv?.enabled, gv?.minPaise, gv?.maxPaise], [false, 50000, 5000000]);
      const asked = stand.voucherSales.length;
      try { await sellV('off', 100000, [{ method: 'CASH', amountPaise: 100000 }]); ok('switched off, no voucher', false); }
      catch (e: any) { ok('switched off in Inventory: refused here, and Inventory is not even asked', e.details?.code === 'VOUCHERS_OFF' && stand.voucherSales.length === asked, e.message); }
      stand.giftVouchers = { enabled: true, minPaise: 50000, maxPaise: 5000000 };
      await syncCatalogue(owner);
      try { await sellV('small', 10000, [{ method: 'CASH', amountPaise: 10000 }]); ok('below the smallest, refused', false); }
      catch (e: any) { ok('below the shop\'s smallest voucher: refused in words, before Inventory', e.details?.code === 'AMOUNT' && /at least ₹500/.test(e.message) && stand.voucherSales.length === asked, e.message); }
      ok('switched on again: sells', /^GV-/.test((await sellV('on', 100000, [{ method: 'CASH', amountPaise: 100000 }])).code));
      stand.giftVouchers = null;

      // KEPT ORDERS (23 Oct): marked kept on the bill, and the hand-over sent once Inventory reads it.
      const kept = (await completeSale(cashier, { onceKey: `${clientId}-kept-ho`, counterId: counter.id, kind: 'KEPT', customerId: (await prisma.customer.findFirstOrThrow({ where: { clientId } })).id, promisedAt: new Date(2027, 0, 15), lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: bill }] } as any)).sale;
      await drain(clientId);
      const keptSent = stand.seen.filter(e => e.kind === 'sale.completed' && e.invoiceNo === kept.invoiceNo).at(-1);
      eq('the kept bill reaches Inventory as KEEP_FOR_CUSTOMER, with the day promised', [keptSent?.handover, keptSent?.promisedAt], ['KEEP_FOR_CUSTOMER', '2027-01-15']);
      await handOver(owner, kept.id);
      await drain(clientId);
      const hoSent = stand.seen.filter(e => e.kind === 'order.handed_over' && e.invoiceNo === kept.invoiceNo).at(-1);
      ok('handing it over is sent to Inventory: the bill, when, and nothing owed', !!hoSent && hoSent.duePaise === 0 && !Number.isNaN(Date.parse(hoSent.handedOverAt)), JSON.stringify(hoSent));
      ok('and the queue goes on', !(await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } })).blockedSequence);
      const kept2 = (await completeSale(cashier, { onceKey: `${clientId}-kept-ho2`, counterId: counter.id, kind: 'KEPT', customerId: (await prisma.customer.findFirstOrThrow({ where: { clientId } })).id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: bill }] } as any)).sale;
      await drain(clientId);
      stand.handoverAnswer = 'UNKNOWN_ORDER';
      await handOver(owner, kept2.id);
      await drain(clientId);
      stand.handoverAnswer = null;
      const linkNow = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } });
      ok('a hand-over of a bill Inventory never had is noted, never a stop: nothing held behind it', !linkNow.blockedSequence && JSON.stringify(linkNow.recentWarnings ?? []).includes(`${kept2.invoiceNo}: handed over, but Inventory never had`), JSON.stringify(linkNow.recentWarnings ?? []).slice(0, 300));

      // A shop not connected: no voucher to sell or spend.
      await prisma.inventoryLink.update({ where: { clientId }, data: { connected: false } });
      try { await sellV('f', 100000, [{ method: 'CASH', amountPaise: 100000 }]); ok('not connected, no voucher', false); }
      catch (e: any) { ok('a shop not connected: selling a voucher refused in words', /not connected/.test(e.message), e.message); }
      try { await completeSale(cashier, { onceKey: `${clientId}-vs7`, counterId: counter.id, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'VOUCHER', amountPaise: 1000, reference: v2.code } as any, { method: 'CASH', amountPaise: bill - 1000 }] }); ok('not connected, no voucher spend', false); }
      catch (e: any) { ok('and spending one refused too', /not connected/.test(e.message), e.message); }
      await prisma.inventoryLink.update({ where: { clientId }, data: { connected: true } });
    }

    // ==========================================================================================
    console.log('\nUPI that confirms itself (PLAN-payments Step 2): a Razorpay QR made by Inventory');
    // ==========================================================================================
    {
      const qrCounter = await prisma.counter.create({ data: { clientId, name: 'QR counter' }, select: { id: true } });
      const piece = await prisma.item.findFirstOrThrow({ where: { clientId, active: true, soldBy: 'PIECE' }, select: { id: true, pricePaise: true } });
      const amount = piece.pricePaise;
      const sellQr = (k: string, payments: any[]) => completeSale(cashier, { onceKey: `${clientId}-qr-${k}`, counterId: qrCounter.id, lines: [{ itemId: piece.id, qty: 1 }], payments } as any);
      const qrPay = async (saleId: string) => prisma.payment.findFirstOrThrow({ where: { saleId, method: 'UPI' } });

      // The owner's switch lives in Inventory; the till reads it from /catalogue.
      stand.upiQr = { enabled: false };
      stand.catalogue = [[]];
      await syncCatalogue(owner);
      const off = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-off` });
      ok('switched off in Inventory: no QR, and the cashier is told where it is switched on', !off.ok && /switched off/.test((off as any).reason), JSON.stringify(off));
      stand.upiQr = { enabled: true };
      stand.catalogue = [[]];
      await syncCatalogue(owner);
      eq('switched on in Inventory: the till takes the switch with the next refresh', (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).upiQrEnabled, true);

      stand.qrRefuse = 'QR_NOT_ACTIVATED';
      const notYet = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-na` });
      ok('Razorpay has not enabled QR Codes: said in words, so the till shows the shop\'s own QR', !notYet.ok && /has not switched on QR Codes/.test((notYet as any).reason));
      stand.qrRefuse = null;

      // Paid in full before Complete: collected, with Razorpay's UTR.
      const q1: any = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-1` });
      ok('a QR for exactly the amount, as a Razorpay picture over https', q1.ok && /^https:\/\//.test(q1.imageUrl) && q1.amountPaise === amount, JSON.stringify(q1));
      eq('while the customer has not paid: waiting', (await qrStatus(clientId, q1.qrId)).status, 'WAITING');
      stand.qrPay(q1.qrId, amount, '512345678901');
      const s1 = await sellQr('1', [{ method: 'UPI', amountPaise: amount, qrId: q1.qrId }]);
      const p1 = await qrPay(s1.sale.id);
      eq('paid before Complete: collected, its reference Razorpay\'s UTR, the QR kept', [p1.status, p1.reference, p1.qrId], ['COLLECTED', '512345678901', q1.qrId]);
      const ev1 = toInventory('sale.completed', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: s1.sale.invoiceNo, eventType: 'sale.completed' } })).payload) as any;
      ok('Inventory is told which QR paid it', (ev1.payments ?? []).some((p: any) => p.method === 'UPI' && p.qrId === q1.qrId), JSON.stringify(ev1.payments));

      // Complete pressed before the money landed: saved, never refused; the sweep settles it.
      const q2: any = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-2` });
      const s2 = await sellQr('2', [{ method: 'UPI', amountPaise: amount, qrId: q2.qrId }]);
      eq('not paid yet at Complete: the bill is saved, the payment waits to be checked', (await qrPay(s2.sale.id)).status, 'NEEDS_CHECKING');
      eq('and the sweep leaves it while Razorpay has nothing', await confirmQrPayments(clientId), 0);
      stand.qrPay(q2.qrId, amount, '512345678902');
      eq('the moment Razorpay says paid, the sweep settles it', await confirmQrPayments(clientId), 1);
      const p2 = await qrPay(s2.sale.id);
      eq('collected, with the UTR', [p2.status, p2.reference], ['COLLECTED', '512345678902']);

      // Paid a different amount: never counted as this bill's money.
      const q3: any = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-3` });
      stand.qrPay(q3.qrId, amount - 100, '512345678903', true);
      const s3 = await sellQr('3', [{ method: 'UPI', amountPaise: amount, qrId: q3.qrId }]);
      eq('paid a different amount: not counted, left to check', (await qrPay(s3.sale.id)).status, 'NEEDS_CHECKING');
      eq('and the sweep never settles it on its own', await confirmQrPayments(clientId), 0);

      // A screen cannot say "verified".
      await refused('a payment claiming to be verified, with no QR behind it, is checked like any other',
        () => sellQr('fake', [{ method: 'UPI', amountPaise: amount, reference: 'paid-trust-me', gatewayVerified: true }]), /12-digit/, 'BAD_UPI_REFERENCE');

      // Closing: an unpaid QR closes; one already paid says so, so the money is taken, not lost.
      const q4: any = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-4` });
      eq('the cashier takes another way: an unpaid QR is closed', (await closeQr(clientId, q4.qrId)).status, 'CLOSED');
      const q5: any = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-5` });
      stand.qrPay(q5.qrId, amount, '512345678905');
      eq('closing one the customer already paid: PAID, so the till takes it', (await closeQr(clientId, q5.qrId)).status, 'PAID');
      eq('a QR id that is not one of ours is not even asked about', (await qrStatus(clientId, '../../admin')).status, 'UNKNOWN');
      // 20 Nov: a well-formed id Inventory has never seen is said as such, not as Razorpay being unreachable.
      const stranger = await qrStatus(clientId, 'qr_NeverMadeHere');
      ok('a QR Inventory never made: unknown, said plainly (not "Razorpay could not be reached")', stranger.status === 'UNKNOWN' && /not a QR this shop made/.test((stranger as any).reason), JSON.stringify(stranger));
      const strangerClose = await closeQr(clientId, 'qr_NeverMadeHere');
      ok('...and closing it says the same', strangerClose.status === 'UNKNOWN' && /not a QR this shop made/.test((strangerClose as any).reason), JSON.stringify(strangerClose));

      // Inventory down at Complete: still sold; settled later.
      const q6: any = await createQr(cashier, { amountPaise: amount, idempotencyKey: `${clientId}-qr-6` });
      stand.qrPay(q6.qrId, amount, '512345678906');
      stand.qrDown = true;
      const s6 = await sellQr('6', [{ method: 'UPI', amountPaise: amount, qrId: q6.qrId }]);
      stand.qrDown = false;
      eq('Inventory not answering at Complete: the bill is saved, the payment left to check', (await qrPay(s6.sale.id)).status, 'NEEDS_CHECKING');
      await confirmQrPayments(clientId);
      eq('and settled on the next pass', (await qrPay(s6.sale.id)).status, 'COLLECTED');
      stand.upiQr = null;
    }

    // ==========================================================================================
    console.log('\nthe bill, from Inventory: GST registration and logo');
    // ==========================================================================================
    {
      const settings = () => prisma.shopSettings.findUniqueOrThrow({ where: { clientId } });
      let page = 10;
      const refresh = async () => { stand.catalogue = Array.from({ length: page + 1 }, () => []); page++; return syncCatalogue(owner); };

      await prisma.shopSettings.update({ where: { clientId }, data: { gstin: '36AAAAA0000A1Z5', gstRegistration: 'REGULAR', logoUrl: null } });
      stand.gst = { registration: 'UNREGISTERED', stateCode: null };
      const r1 = await refresh();
      eq('"not registered" from Inventory is NOT taken for a shop whose bills carry a GSTIN', (await settings()).gstRegistration, 'REGULAR');
      ok('and the owner is told what to settle, and where', r1.problems.some(p => /carry GSTIN 36AAAAA0000A1Z5/.test(p) && /Settings -> Name, logo and bill details/.test(p)), JSON.stringify(r1.problems));

      stand.gst = { registration: 'COMPOSITION', stateCode: '36' };
      await refresh();
      eq('Composition from Inventory is taken: bills become Bills of Supply', (await settings()).gstRegistration, 'COMPOSITION');

      stand.shop = { logoUrl: 'https://storage.example/shop/logo.png' };
      await refresh();
      eq('the logo comes from Inventory', (await settings()).logoUrl, 'https://storage.example/shop/logo.png');
      await prisma.shopSettings.update({ where: { clientId }, data: { logoUrl: 'data:image/jpeg;base64,AAAA' } });
      await refresh();
      eq('Inventory\u2019s logo replaces one the till had: one source while connected', (await settings()).logoUrl, 'https://storage.example/shop/logo.png');
      await refused('the owner is sent to Inventory to change it', () => setLogo(owner, 'https://elsewhere.example/x.png'), /changed there/, 'SET_IN_INVENTORY');
      stand.shop = { logoUrl: null as any };
      await refresh();
      eq('no logo in Inventory: none on the bill', (await settings()).logoUrl, null);
      // 25 Nov (owner: nothing may depend on another module): with no logo in Inventory, the shop sets its own
      // here -- a boutique-run shop has no Inventory login, and the boutique API has no logo.
      const own = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
      const set = await setLogo(owner, own).then(() => true, (e: any) => e.message);
      ok('no logo in Inventory: the owner chooses one in POS, connected or not', set === true, String(set));
      await refresh();
      eq('...and the next refresh keeps it (Inventory still has none)', (await settings()).logoUrl, own);
      await refused('...a web address is not taken while connected (that is Inventory\'s kind)', () => setLogo(owner, 'https://elsewhere.example/y.png'), /picture file/, 'PICTURE_NEEDED');
      stand.shop = { logoUrl: 'https://storage.example/shop/logo2.png' };
      await refresh();
      eq('a logo set in Inventory later takes its place', (await settings()).logoUrl, 'https://storage.example/shop/logo2.png');
      stand.shop = { logoUrl: null as any };
      await refresh();
      eq('...and when Inventory removes it, none on the bill (the old upload does not come back)', (await settings()).logoUrl, null);
      // Inventory's platform id for the shop (12 Oct), what the WhatsApp service knows it by.
      const platformId = async () => (await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } })).platformClientId;
      stand.shop = { clientId: 'pos-e2e-1791196721613' } as any;
      await refresh();
      eq('shop.clientId from Inventory is kept for WhatsApp', await platformId(), 'pos-e2e-1791196721613');
      eq('and WhatsApp sends as it, not as the till’s own id', await platformClientId(clientId), 'pos-e2e-1791196721613');
      stand.shop = { clientId: 'bad id; drop' } as any;
      await refresh();
      eq('an id that is not a plain id is not taken', await platformId(), 'pos-e2e-1791196721613');

      // 12 Nov: a key made in Swathy's Inventory went into sphl's till -- its bills went to Swathy.
      const linkNow = async () => prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } });
      stand.shop = { clientId: 'other-shop', name: 'Other Boutique' } as any;
      await refused('a key whose shop is another shop: the refresh takes nothing from it', () => refresh(), /is for the Inventory shop "other-shop"/, 'SHOP_CHANGED');
      eq('the till still sends to its own shop, and the queue stops', [await platformId(), (await linkNow()).blockedCode], ['pos-e2e-1791196721613', 'SHOP_CHANGED']);
      await refused('"try again" does not send this shop’s bills there', () => retry(owner), /another shop/, 'SHOP_CHANGED');
      await refused('Replace key with a key from another shop is refused, naming both', () => connect(owner, { key: KEY, baseUrl }), /"Other Boutique" \(other-shop\).*sends to "pos-e2e-1791196721613"/, 'SHOP_CHANGED');
      const moved = await connect(owner, { key: KEY, baseUrl, moveTo: 'other-shop' });
      eq('only "the till has moved" connects it there, the queue going again', [await platformId(), (await linkNow()).blockedCode, (moved as any).inventoryShop], ['other-shop', null, 'other-shop']);
      eq('and its items start afresh', (await linkNow()).catalogueCursor, null);
      stand.shop = { clientId: 'pos-e2e-1791196721613' } as any;
      await connect(owner, { key: KEY, baseUrl, moveTo: 'pos-e2e-1791196721613' });
      eq('moved back', await platformId(), 'pos-e2e-1791196721613');

      // Send again, from a bill that went to the wrong shop.
      const sentBill = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, eventType: 'sale.completed', sequence: { lte: (await linkNow()).deliveredSequence } }, orderBy: { sequence: 'desc' } });
      const sentUpTo = (await linkNow()).deliveredSequence;
      const again = await resendFrom(owner, sentBill.invoiceNo!);
      ok('send again from a bill: it and everything after it are waiting again', (again as any).resent >= 1 && (await linkNow()).deliveredSequence === sentBill.sequence - BigInt(1), JSON.stringify({ resent: (again as any).resent }));
      await drain(clientId);
      ok('and go out again; Inventory skips what it already has', (await linkNow()).deliveredSequence >= sentUpTo, `${(await linkNow()).deliveredSequence} vs ${sentUpTo}`);
      await refused('a document this till never sent', () => resendFrom(owner, 'INV/NOPE/1'), /No bill or credit note INV\/NOPE\/1/, 'NOT_FOUND');
      await refused('a cashier cannot', () => resendFrom(cashier, sentBill.invoiceNo!), /Only the owner/);

      // 12 Nov: a customer erased in Inventory is forgotten here, up to the moment of the erasure.
      {
        const counter = await prisma.counter.findFirstOrThrow({ where: { clientId } });
        const silk = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId, code: code('1') } } });
        const num = (n: number) => `+9196${String(Date.now()).slice(-7)}${n}`;
        const bill = (key: string, customerId: string) => completeSale(cashier, { onceKey: `${clientId}-er-${key}`, counterId: counter.id, customerId, lines: [{ itemId: silk.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: silk.pricePaise }] } as any);
        const [pa, pb, pc] = [num(1), num(2), num(3)];
        const a = await prisma.customer.create({ data: { clientId, phone: pa, name: 'Erase Me', address: 'Old Street', marketingConsent: true, consentAt: new Date() } });
        const billA = (await bill('a', a.id)).sale;
        const c = await prisma.customer.create({ data: { clientId, phone: pc, name: 'Reused Number' } });
        const oldC = (await bill('c1', c.id)).sale;
        await new Promise(r => setTimeout(r, 30));
        const erasedAt = new Date().toISOString();
        await new Promise(r => setTimeout(r, 30));
        const newC = (await bill('c2', c.id)).sale;
        const b = await prisma.customer.create({ data: { clientId, phone: pb, name: 'Came Later' } });
        const base = (stand.erasures.at(-1)?.id ?? 0);
        stand.erasures.push({ id: base + 1, phone: pa, erasedAt }, { id: base + 2, phone: pb, erasedAt }, { id: base + 3, phone: pc, erasedAt });
        // What CRM was already sent about them (21 Dec): the rows stay, the people come off.
        const told = (id: string, key: string, phone: string, at: string) => prisma.crmOutbox.create({ data: { clientId, kind: 'customer.upserted', idempotencyKey: `er-${key}-${Date.now()}`, occurredAt: new Date(at), sentAt: new Date(), payload: { customerId: id, name: 'Told Name', phone, gstNumber: '27AAPFU0939F1ZV', customerType: 'REGISTERED', addresses: [{ line: 'Old Street', isDefault: true }] } } });
        const later = new Date().toISOString();
        const [tA, tB, tCold, tCnew] = [await told(a.id, 'a', pa, erasedAt), await told(b.id, 'b', pb, later), await told(c.id, 'c1', pc, erasedAt), await told(c.id, 'c2', pc, later)];
        const r = await readErasures(clientId);
        eq('the till read the list: two of the three were people it knew then', r.done, 2);
        const gone = await prisma.customer.findUniqueOrThrow({ where: { id: a.id } });
        ok('the erased customer: name, number, address and consent gone, marked removed', !gone.name && !gone.address && !gone.marketingConsent && gone.phone === `erased:${a.id}` && !!gone.deletedAt, JSON.stringify({ name: gone.name, phone: gone.phone }));
        ok('their bill stays (GST keeps invoices six years)', !!(await prisma.sale.findUnique({ where: { id: billA.id } })));
        const evA = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: billA.invoiceNo, eventType: 'sale.completed' } });
        ok('and the till’s copy of its event no longer carries their number or name', (evA.payload as any).customerRef === null && (evA.payload as any).customer === null);
        const kept = async (id: string) => { const p = (await prisma.crmOutbox.findUniqueOrThrow({ where: { id } })).payload as any; return [p.name, p.phone, p.gstNumber, p.addresses.length, p.customerId ? 'row' : '']; };
        eq('what CRM was already sent keeps the row, and nothing of the person', await kept(tA.id), [null, null, null, 0, 'row']);
        eq('...a record serving someone new: the old message is emptied, the new one kept', [(await kept(tCold.id))[1], (await kept(tCnew.id))[1]], [null, pc]);
        eq('...and someone who was not erased keeps theirs', (await kept(tB.id))[0], 'Told Name');
        const again = await prisma.customer.create({ data: { clientId, phone: pa, name: 'Someone New' } });
        ok('the number is free: whoever has it next is a new customer', again.id !== a.id);
        eq('someone first met after the erasure is a new person: kept as they are', (await prisma.customer.findUniqueOrThrow({ where: { id: b.id } })).name, 'Came Later');
        eq('a record that served someone new after the erasure keeps them', [(await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).name, (await prisma.sale.findUniqueOrThrow({ where: { id: newC.id } })).customerId], ['Reused Number', c.id]);
        eq('and only the bills from before come off it', (await prisma.sale.findUniqueOrThrow({ where: { id: oldC.id } })).customerId, null);
        eq('read again: nothing done twice (the till keeps its place)', (await readErasures(clientId)).done, 0);
        const shown = ((await status(owner)) as any).erasures;
        ok('the owner’s page shows when the list was read and how many were forgotten', !!shown?.checkedAt && shown.forgotten >= 2 && Date.now() - new Date(shown.checkedAt).getTime() < 60_000, JSON.stringify(shown));
        ok('written in the activity log, as done by Inventory', !!(await prisma.auditLog.findFirst({ where: { clientId, action: 'customer.erased', subject: a.id } })));
      }

      // 12 Nov, PLAN-live step 3: Inventory pushes "the catalogue changed" and "erased", signed.
      if (!process.env.POS_EVENTS_SECRET) {
        ok('(pushes: run with POS_EVENTS_SECRET set to test them)', false);
      } else {
        const express = (await import('express')).default;
        const pushRoutes = (await import('../routes/inventory-inbound.routes')).default;
        const { workPushes } = await import('../services/inventory-link/inbound.service');
        const app = express();
        app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
        app.use('/api/v1/inventory', pushRoutes);
        const srv = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/inventory/events`;
        const { createHmac } = await import('crypto');
        const push = async (body: object, opts: { secret?: string; skew?: number } = {}) => {
          const raw = JSON.stringify(body);
          const ts = Math.floor(Date.now() / 1000) + (opts.skew ?? 0);
          const sig = `sha256=${createHmac('sha256', opts.secret ?? process.env.POS_EVENTS_SECRET!).update(`${ts}.${raw}`).digest('hex')}`;
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-inventory-timestamp': String(ts), 'x-inventory-signature': sig, 'x-inventory-delivery-id': randomUUID() }, body: raw });
          return { status: res.status, body: await res.json().catch(() => null) as any };
        };
        const shopId = (await linkNow()).platformClientId!;
        const ev = (kind: string, payload: object) => ({ id: randomUUID(), sequence: '1', kind, table: 'x', rowId: 'x', occurredAt: new Date().toISOString(), payload });
        try {
          eq('a push signed with another secret is refused', (await push({ module: 'pos', clientId: shopId, source: 'inventory', events: [] }, { secret: 'not-the-shared-secret-at-all' })).status, 401);
          const stale = await push({ module: 'pos', clientId: shopId, source: 'inventory', events: [] }, { skew: -400 });
          eq('a push signed 400 s ago is "stale_timestamp", not a wrong key', [stale.status, stale.body?.reason], [400, 'stale_timestamp']);

          const before = (await linkNow()).catalogueSyncedAt;
          await new Promise(r => setTimeout(r, 20));
          const batch = { module: 'pos', clientId: shopId, source: 'inventory', events: [ev('catalogue.changed', { topics: ['stock'] })] };
          const got = await push(batch);
          eq('"the catalogue changed": taken at once (202)', [got.status, got.body?.data?.new], [202, 1]);
          await workPushes();
          const after = (await linkNow()).catalogueSyncedAt;
          ok('and the till pulled its items straight away', !!after && (!before || after > before), `${before?.toISOString()} -> ${after?.toISOString()}`);
          eq('the same batch again (a retry): stored once, nothing done twice', (await push(batch)).body?.data?.new, 0);
          const p = ((await status(owner)) as any).pushes;
          ok('the owner’s page says pushes are on, and when the last came', p?.on === true && !!p.lastAt && Date.now() - new Date(p.lastAt).getTime() < 60_000, JSON.stringify(p));

          const stranger = await push({ module: 'pos', clientId: 'not-a-shop-here', source: 'inventory', events: [ev('catalogue.changed', { topics: ['products'] })] });
          await workPushes();
          eq('a shop this till does not have: 202, so Inventory does not retry for ever', stranger.status, 202);
          eq('and noted as no such shop', (await prisma.inventoryInbound.findFirst({ where: { inventoryShop: 'not-a-shop-here' }, orderBy: { receivedAt: 'desc' } }))?.outcome, 'NO_SUCH_SHOP');

          const pz = `+9195${String(Date.now()).slice(-7)}9`;
          const z = await prisma.customer.create({ data: { clientId, phone: pz, name: 'Pushed Away' } });
          const countBefore = (await linkNow()).erasedCount;
          await push({ module: 'pos', clientId: shopId, source: 'inventory', events: [ev('customer.erased', { phone: pz, erasedAt: new Date().toISOString() })] });
          await workPushes();
          const zNow = await prisma.customer.findUniqueOrThrow({ where: { id: z.id } });
          ok('"customer erased", pushed: forgotten at once, not at the next five-minute read', !!zNow.deletedAt && zNow.name === null, JSON.stringify({ name: zNow.name, deletedAt: zNow.deletedAt }));
          eq('and counted on the owner’s page', (await linkNow()).erasedCount, countBefore + 1);
          const note = await prisma.inventoryInbound.findFirstOrThrow({ where: { inventoryShop: shopId, kind: 'customer.erased' }, orderBy: { receivedAt: 'desc' } });
          ok('the notice itself no longer holds their number', note.outcome === 'ERASED' && (note.payload as any).phone === null && !!(note.payload as any).erasedAt, JSON.stringify(note.payload));
        } finally {
          srv.close();
        }
      }
      stand.shop = null;
      await prisma.shopSettings.update({ where: { clientId }, data: { logoUrl: 'https://kept.example/l.png' } });
      await refresh();
      eq('an Inventory that says nothing about the logo leaves it alone', (await settings()).logoUrl, 'https://kept.example/l.png');

      // The WhatsApp PDF: Inventory's logo is WebP, so the till asks for its print copy, on the till key.
      const png = (w: number, h: number) => {
        const chunk = (t: string, d: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(d.length); return Buffer.concat([n, Buffer.from(t, 'latin1'), d, Buffer.alloc(4)]); };
        const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
        const rows = Buffer.alloc(h * (w + 1)); // filter 0, black
        return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
      };
      const billForPdf = await prisma.sale.findFirstOrThrow({ where: { clientId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      stand.logoPrint = png(40, 20);
      const withLogo = (await pdfFor(owner, billForPdf.id, 'slip')).pdf.toString('latin1');
      ok('the 80 mm slip carries the print copy Inventory hands the till', /\/Subtype \/Image \/Width 40 \/Height 20/.test(withLogo) && withLogo.includes('/FlateDecode'));
      // The customer's A4 invoice (2 Dec) draws the same picture; pdfkit writes the image's keys on their own lines.
      const a4Logo = (await pdfFor(owner, billForPdf.id)).pdf.toString('latin1');
      ok('and so does the customer\'s A4 invoice', /\/Subtype \/Image\s+\/BitsPerComponent 8\s+\/Width 40\s+\/Height 20/.test(a4Logo), a4Logo.match(/\/Subtype \/Image[^>]{0,80}/)?.[0]);
      stand.logoPrint = null;
      await prisma.shopSettings.update({ where: { clientId }, data: { logoUrl: 'https://kept.example/other.png' } });
      const noLogo = (await pdfFor(owner, billForPdf.id)).pdf.toString('latin1');
      ok('no print copy and no readable picture: the PDF goes without, and the bill is all there', !noLogo.includes('/Subtype /Image') && noLogo.includes('%%EOF'));
      // A /logo-print that redirects (3 Dec): the till key is never carried on to the other address.
      const elsewhere: { keys: (string | undefined)[] } = { keys: [] };
      const other = await new Promise<http.Server>(r => { const s = http.createServer((q, w) => { elsewhere.keys.push(q.headers['x-storefront-key'] as string | undefined); w.writeHead(200, { 'content-type': 'image/png' }); w.end(png(40, 20)); }); s.listen(0, '127.0.0.1', () => r(s)); });
      stand.logoRedirect = `http://127.0.0.1:${(other.address() as AddressInfo).port}/logo.png`;
      await prisma.shopSettings.update({ where: { clientId }, data: { logoUrl: 'https://kept.example/redirected.png' } });
      const redirected = (await pdfFor(owner, billForPdf.id)).pdf.toString('latin1');
      eq('a redirected print copy is not followed: the key goes nowhere else, and the PDF goes without', [elsewhere.keys.length, redirected.includes('/Subtype /Image'), redirected.includes('%%EOF')], [0, false, true]);
      stand.logoRedirect = null;
      other.close();
      // A saved key this server cannot read (3 Dec): said as that, not as a Node error about buffers.
      const sealedKey = (await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } })).keyCipher;
      await prisma.inventoryLink.update({ where: { clientId }, data: { keyCipher: 'not-a-sealed-key' } });
      let unreadable = '';
      try { await syncCatalogue(owner); } catch (e: any) { unreadable = e.message ?? ''; }
      await prisma.inventoryLink.update({ where: { clientId }, data: { keyCipher: sealedKey } });
      ok('an unreadable saved key: "connect again", and no Node error about buffers', /connect again with a new key/.test(unreadable) && !/buffer|argument/i.test(unreadable), unreadable);
      // The rest of the bill's header from Inventory (7 Oct): name, address, phone, GSTIN, footer.
      const before = await settings();
      stand.shop = { logoUrl: null, name: 'Sirimalle Sarees', address: 'Shop 4, MG Road, Hyderabad 500001', phone: '040 2345 6789', gstin: ' 36aapfu0939f1z9 ', receiptFooter: 'Exchange within 7 days.' } as any;
      await refresh();
      const h1 = await settings();
      eq('name, address, phone, GSTIN and footer come from Inventory', [h1.shopName, h1.address, h1.phone, h1.gstin, h1.receiptFooter],
        ['Sirimalle Sarees', 'Shop 4, MG Road, Hyderabad 500001', '040 2345 6789', '36AAPFU0939F1Z9', 'Exchange within 7 days.']);
      // A bill issued now prints them; one issued before keeps the header it was given (seller frozen, 28 Oct).
      const billBefore = await prisma.sale.findFirstOrThrow({ where: { clientId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      const hdItem = await prisma.item.findFirstOrThrow({ where: { clientId, active: true, soldBy: 'PIECE' }, select: { id: true, pricePaise: true } });
      const hdCounter = await prisma.counter.findFirstOrThrow({ where: { clientId } });
      const billNow = (await completeSale(cashier, { onceKey: `${clientId}-header-now`, counterId: hdCounter.id, lines: [{ itemId: hdItem.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: hdItem.pricePaise }] } as any)).sale;
      const head = receiptDocument(await getSale(owner, billNow.id)).slice(0, 6).map((l: any) => l.text ?? '');
      ok('and a bill issued now prints them, phone under the address', head.includes('Sirimalle Sarees') && head.includes('Ph 040 2345 6789'), JSON.stringify(head));
      const headBefore = receiptDocument(await getSale(owner, billBefore.id)).slice(0, 6).map((l: any) => l.text ?? '');
      ok('while a bill issued before keeps the header it was given', !headBefore.includes('Sirimalle Sarees'), JSON.stringify(headBefore));
      stand.shop = { logoUrl: null, name: null, address: '', phone: null, gstin: null, receiptFooter: null } as any;
      const r9 = await refresh();
      const h2 = await settings();
      eq('Inventory empty: name, address and GSTIN are kept; phone and footer are cleared', [h2.shopName, h2.address, h2.gstin, h2.phone, h2.receiptFooter],
        ['Sirimalle Sarees', 'Shop 4, MG Road, Hyderabad 500001', '36AAPFU0939F1Z9', null, null]);
      ok('and the owner is told what to fill in, and where', ['shop name', 'address', 'GSTIN'].every(w => r9.problems.some(p => p.includes(`no ${w}`) && /Name, logo and bill details/.test(p))), JSON.stringify(r9.problems));
      stand.shop = { logoUrl: null, gstin: 'NOT-A-GSTIN' } as any;
      const r10 = await refresh();
      eq('a GSTIN not in the usual form is not taken', (await settings()).gstin, '36AAPFU0939F1Z9');
      ok('and is named', r10.problems.some(p => p.includes('NOT-A-GSTIN')), JSON.stringify(r10.problems));
      stand.shop = { logoUrl: null } as any;
      await refresh();
      eq('keys Inventory does not send leave the till\'s as they are', (await settings()).shopName, 'Sirimalle Sarees');
      await prisma.shopSettings.update({ where: { clientId }, data: { shopName: before.shopName, address: before.address, phone: before.phone, gstin: before.gstin, receiptFooter: before.receiptFooter } });
      stand.gst = null;
    }
    server.close();
    await refused('Inventory down during a refresh: the items are left as they were, and the owner is told',
      () => syncCatalogue(owner), /could not be reached.*item list is unchanged/, 'UNREACHABLE');
  } finally {
    server.close();
    await prisma.storeCreditEntry.deleteMany({ where: { clientId } });
    await prisma.returnRefund.deleteMany({ where: { clientId } });
    await prisma.returnLine.deleteMany({ where: { returnRow: { clientId } } });
    await prisma.return.deleteMany({ where: { clientId } });
    await prisma.payment.deleteMany({ where: { clientId } });
    await prisma.sale.deleteMany({ where: { clientId } });
    await prisma.counter.deleteMany({ where: { clientId } });
    await prisma.customer.deleteMany({ where: { clientId } });
    await prisma.shopSettings.deleteMany({ where: { clientId } });
    await prisma.item.deleteMany({ where: { clientId } });
    await prisma.webhookEvent.deleteMany({ where: { clientId } });
    await prisma.inventorySettlement.deleteMany({ where: { clientId } });
    await prisma.auditLog.deleteMany({ where: { clientId } });
    await prisma.inventoryLink.deleteMany({ where: { clientId } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
