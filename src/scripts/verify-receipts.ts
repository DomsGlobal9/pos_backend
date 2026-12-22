/**
 * verify-receipts -- digital receipts, WhatsApp sending, the UPI QR setting, devices. Phase 10.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:receipts
 *
 * THE PHASE 10 GATE: "async receipt failures cannot damage the sale". Every failure path here --
 * WhatsApp not set up, the person replied STOP, the service down -- is followed by a check that the
 * bill is byte-for-byte what it was.
 *
 * The PDF is read back with a real PDF reader (Python's pypdf), not by looking at bytes: a PDF that
 * our own code thinks is fine but a phone cannot open is the failure worth catching.
 *
 * WhatsApp is ScaleEzy's own service, which needs a module key the POS does not have yet, so this
 * runs a local stand-in that answers as that service's README documents (202 + id, duplicate on a
 * repeated idempotencyKey, 422 with a plain-English error for STOP). The same approach the
 * Inventory module uses for its WhatsApp tests. It proves the POS side, not the real delivery.
 */

import http from 'http';
import { AddressInfo } from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale, getSale } from '../services/sale';
import { findOrCreate } from '../services/customers';
import { receiptLink, pdfFor, publicReceipt, publicPdf, money, ascii, receiptDocument, renderPdf } from '../services/receipts';
import { sendReceipt, sendsFor, handleWhatsAppEvent, nextStatus, sendCreditNote } from '../services/receipt-send';
import { createReturn } from '../services/returns';
import { list as listBills } from '../services/bills';
import crypto from 'crypto';
import { setUpiId, forTill, setGstRegistration } from '../services/shop';
import { heartbeat, list as listDevices, update as updateDevice } from '../services/devices';
import { seed } from './seed-dev';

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

async function actorFor(userId: string): Promise<Actor> {
  const user = await prisma.user.findFirstOrThrow({
    where: { id: userId, clientId: DEV_CLIENT_ID },
    select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } }
  });
  return {
    kind: 'USER', clientId: DEV_CLIENT_ID, id: user.id, name: user.name,
    roles: user.roles.map(r => r.role.name),
    permissions: [...new Set(user.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))]
  };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Read a PDF with pypdf: page size and text. */
function readPdf(buf: Buffer) {
  const file = path.join(os.tmpdir(), `pos-receipt-${randomUUID()}.pdf`);
  fs.writeFileSync(file, buf);
  try {
    const out = execFileSync('python', ['-c', [
      'import sys, json',
      'from pypdf import PdfReader',
      'r = PdfReader(sys.argv[1], strict=True)',
      'p = r.pages[0]',
      'print(json.dumps({"pages": len(r.pages), "w": float(p.mediabox.width), "h": float(p.mediabox.height), "text": p.extract_text()}))'
    ].join('\n'), file], { encoding: 'utf8' });
    return JSON.parse(out);
  } finally {
    fs.unlinkSync(file);
  }
}

// ------------------------------------------------------------------------------------------------
// A stand-in for ScaleEzy's WhatsApp service, answering as its README documents.
// ------------------------------------------------------------------------------------------------
const MODULE_KEY = `pos-test-${randomUUID()}`;
const wa = {
  seen: [] as { headers: http.IncomingHttpHeaders; body: any }[],
  keys: new Map<string, string>(),
  stop: new Set<string>(),
  /** Answer nothing at all, to prove the 15 s give-up. */
  hang: false,
  /** Refuse with something that is not the service's JSON, to prove the fallback sentence. */
  garble: false,
  /** Refuse a status question, to prove a send's last known state is kept. */
  statusDown: false
};
function serveWhatsApp(port = 0): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: any) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers['x-module-key'] !== MODULE_KEY) return send(401, { error: { code: 'UNAUTHORISED', message: 'That module key is not right.' } });
      if (req.method === 'POST' && req.url === '/v1/messages') {
        const body = JSON.parse(raw || '{}');
        if (wa.hang) return;   // no answer, ever: the POS must give up on its own
        if (wa.garble) { res.writeHead(500, { 'content-type': 'text/html' }); return res.end('<html>gateway timeout</html>'); }
        if (wa.stop.has(body.to)) return send(422, { error: { code: 'OPTED_OUT', message: 'This person replied STOP, so the shop cannot message them.' } });
        const dup = wa.keys.get(body.idempotencyKey);
        if (dup) return send(202, { id: dup, status: 'QUEUED', duplicate: true });
        const id = randomUUID();
        wa.keys.set(body.idempotencyKey, id);
        wa.seen.push({ headers: req.headers, body });
        return send(202, { id, status: 'QUEUED' });
      }
      const m = /^\/v1\/messages\/([\w-]+)$/.exec(req.url ?? '');
      if (req.method === 'GET' && m) {
        if (wa.statusDown) return send(503, { error: { code: 'BUSY', message: 'busy' } });
        return send(200, { id: m[1], status: 'DELIVERED' });
      }
      send(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function main() {
  console.log('\nverify-receipts\n');
  const { counterId } = await seed();
  const cashier = await actorFor('dev-cashier');
  const manager = await actorFor('dev-manager');
  const owner = await actorFor('dev-owner');
  const run = randomUUID().slice(0, 8);
  const key = (n: string) => `rcp-${run}-${n}`;
  const item = (code: string) => prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code }, select: { id: true } });
  const cotton = await item('COT-010');
  const { customer } = await findOrCreate(cashier, { phone: '9' + String(Date.now()).slice(-9), name: 'Receipt test' });

  const savedEnv = { url: process.env.WHATSAPP_SERVICE_URL, key: process.env.WHATSAPP_MODULE_KEY };
  const savedUpi = (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } })).upiId;
  const savedGst = (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } })).gstRegistration;
  let server: http.Server | null = null;

  try {
    // ==========================================================================================
    console.log('the digital receipt link');
    // ==========================================================================================
    const s1 = await completeSale(cashier, {
      onceKey: key('s1'), counterId, customerId: customer.id, lines: [{ itemId: cotton.id, qty: 1 }],
      payments: [{ method: 'CASH', amountPaise: 129900, tenderedPaise: 150000 }]
    });
    ok('every new bill has its own link', /\/r\/[A-Za-z0-9_-]{24}$/.test(s1.sale.receiptUrl ?? ''), s1.sale.receiptUrl ?? 'none');
    const token = s1.sale.receiptUrl!.split('/r/')[1];

    await prisma.sale.update({ where: { id: s1.sale.id }, data: { receiptToken: null } });
    const l1 = await receiptLink(cashier, s1.sale.id);
    const l2 = await receiptLink(cashier, s1.sale.id);
    ok('a bill from before digital receipts gets a link when asked, and keeps it', l1.token === l2.token && l1.token !== token && l1.token.length === 24);
    const t = l1.token;

    const pub: any = await publicReceipt(t);
    eq('the public receipt is that bill', [pub.invoiceNo, pub.totalPaise], [s1.sale.invoiceNo, 129900]);
    ok('with the customer\'s number masked', pub.customer?.phoneMasked?.startsWith('••••') && !JSON.stringify(pub).includes(customer.phone));
    ok('and none of our internal ids anywhere in it', !UUID.test(JSON.stringify(pub)), JSON.stringify(pub).match(UUID)?.[0]);
    // 17 Nov security audit (pos-run-1): only what the paper prints. A gift voucher's code is as good as
    // cash, and the manager's note on a voided payment is the shop's business, not the customer's.
    {
      const payRow = await prisma.payment.findFirstOrThrow({ where: { saleId: s1.sale.id }, select: { id: true, method: true, reference: true, checkedNote: true, checkedAt: true } });
      await prisma.payment.update({ where: { id: payRow.id }, data: { method: 'VOUCHER', reference: 'GV-AUDIT-0001', checkedNote: 'audit: staff-only note', checkedAt: new Date() } });
      try {
        const leak = JSON.stringify(await publicReceipt(t));
        ok('the public receipt never carries a voucher code', !leak.includes('GV-AUDIT-0001'));
        ok('...nor a staff payment-check note', !leak.includes('audit: staff-only note') && !leak.includes('checkedNote') && !leak.includes('checkedAt'));
        ok('...nor print counts or the offline flag', !leak.includes('printCount') && !leak.includes('lastPrintedAt') && !leak.includes('madeOfflineAt'));
        await prisma.payment.update({ where: { id: payRow.id }, data: { method: 'CHEQUE', reference: '000123' } });
        ok('a cheque number, which the paper prints, still shows', JSON.stringify(await publicReceipt(t)).includes('000123'));
      } finally {
        await prisma.payment.update({ where: { id: payRow.id }, data: { method: payRow.method, reference: payRow.reference, checkedNote: payRow.checkedNote, checkedAt: payRow.checkedAt } });
      }
    }
    await refused('a made-up link finds nothing', () => publicReceipt('A'.repeat(24)), /not right/);
    await refused('a malformed one says the same, and nothing more', () => publicReceipt('../../etc'), /not right/);

    // ==========================================================================================
    console.log('\nthe PDF, read back with a real PDF reader');
    // ==========================================================================================
    // The 80 mm slip, the shop printer's copy (the customer gets the A4 invoice, checked below).
    const { pdf } = await pdfFor(cashier, s1.sale.id, 'slip');
    ok('it is a PDF', pdf.subarray(0, 8).toString('latin1') === '%PDF-1.4');
    const doc = readPdf(pdf);
    eq('one page', doc.pages, 1);
    ok('80 mm wide', Math.abs(doc.w - 226.77) < 0.5, String(doc.w));
    ok('as long as the bill, no longer', doc.h > 250 && doc.h < 900, String(doc.h));
    for (const want of [s1.sale.invoiceNo, 'TOTAL', 'Rs 1,299', 'CGST', 'SGST', 'HSN 5208', 'Cash', 'Change', 'Rs 201', 'Lakshmi Silks', `/r/${t}`]) {
      // Read across line breaks: an address longer than the paper is wide wraps (the QR carries it whole).
      ok(`it says "${want}"`, doc.text.includes(want) || doc.text.replace(/\n/g, '').includes(want), doc.text.slice(0, 200));
    }
    // Rule 46: a tax invoice gives the taxable value and the RATE of each tax, not just the amounts.
    const rate1 = Number(s1.sale.lines[0].taxRate);
    for (const want of ['Taxable value', `GST ${rate1}%`, `CGST ${rate1 / 2}%`, `SGST ${rate1 / 2}%`]) {
      ok(`and with its rates: "${want}"`, doc.text.includes(want), doc.text.slice(0, 600));
    }
    // Live 8 Oct: "5 x Rs 12,999 HSN 5007 GST" then "5%" on the next line. A bridal line, drawn for real.
    const bridal = { ...s1.sale, lines: [{ ...s1.sale.lines[0], qty: 5, unitPricePaise: 1299900, lineTotalPaise: 5849550, hsn: '50072090' }] };
    const bridalText = readPdf(renderPdf(receiptDocument(bridal))).text;
    ok('HSN and the GST rate share one printed line, never wrapped mid-phrase (live, 8 Oct)',
      bridalText.split('\n').some((l: string) => l.includes('HSN 50072090') && l.includes(`GST ${rate1}%`)) && !/^\s*\d+(\.\d+)?%/m.test(bridalText), bridalText.slice(0, 600));
    // A service line (fall & pico) carries a SAC, and the bill says so: every SAC starts 99.
    const serviceText = readPdf(renderPdf(receiptDocument({ ...s1.sale, lines: [{ ...s1.sale.lines[0], hsn: '998821' }] }))).text;
    ok('a service line prints SAC 998821, not HSN', serviceText.includes('SAC 998821') && !serviceText.includes('HSN 998821'), serviceText.slice(0, 600));
    // A counter bill still owed (a bounced cheque) says so (live 12 Oct: it printed nothing).
    const owedText = readPdf(renderPdf(receiptDocument({ ...s1.sale, owedPaise: 129900 }))).text;
    ok('a counter bill still owed prints its balance due', /Balance due\s+Rs 1,299/.test(owedText), owedText.split('\n').filter((l: string) => /Balance/.test(l)).join(' | '));
    // A cheque names itself on the PDF, and says it is waiting to clear.
    const chequeText = readPdf(renderPdf(receiptDocument({ ...s1.sale, payments: [{ method: 'CHEQUE', amountPaise: s1.sale.totalPaise, status: 'NEEDS_CHECKING', reference: '004512 / HDFC' }] } as any))).text;
    ok('a cheque prints its number and bank, being checked', chequeText.includes('Cheque (being checked)') && chequeText.includes('Cheque 004512 / HDFC'), chequeText.split('\n').filter((l: string) => /Cheque|004512|checked/.test(l)).join(' | '));
    const two = { ...s1.sale, lines: [
      { ...s1.sale.lines[0], taxRate: 5, taxPaise: 500, cgstPaise: 250, sgstPaise: 250, igstPaise: 0 },
      { ...s1.sale.lines[0], taxRate: 18, taxPaise: 1800, cgstPaise: 900, sgstPaise: 900, igstPaise: 0 }
    ], taxPaise: 2300 };
    const pairs = receiptDocument(two).filter((l: any) => /^(C|S)GST /.test(l.left ?? '')).map((l: any) => `${l.left} ${l.right}`);
    eq('two rates on one bill: a CGST/SGST pair for each', pairs, ['CGST 2.5% Rs 2.50', 'SGST 2.5% Rs 2.50', 'CGST 9% Rs 9', 'SGST 9% Rs 9']);
    ok('the number is masked on the PDF too', !doc.text.includes(customer.phone.slice(-10)) && doc.text.includes(customer.phone.slice(-4)));
    ok('the QR code is drawn into it', (pdf.toString('latin1').match(/ re /g) ?? []).length > 150);
    const fromLink = await publicPdf(t);
    ok('the public link gives the A4 invoice for this bill', fromLink.invoiceNo === s1.sale.invoiceNo && /MediaBox \[0 0 595\.28 841\.89\]/.test(fromLink.pdf.toString('latin1')));

    // ==========================================================================================
    console.log('\nthe A4 invoice the customer gets (WhatsApp, the link, Download), 2 Dec');
    // ==========================================================================================
    const { renderInvoice, inWords, inr } = await import('../services/receipts/invoice');
    const said: string[] = [];
    const inv = await renderInvoice(s1.sale, { receiptUrl: `http://x/r/${t}`, collect: said });
    const all = said.join('\n');
    if (process.env.INVOICE_OUT) fs.writeFileSync(process.env.INVOICE_OUT, inv);
    ok('a PDF, A4, one page, small enough for WhatsApp', inv.subarray(0, 5).toString() === '%PDF-' && /MediaBox \[0 0 595\.28 841\.89\]/.test(inv.toString('latin1')) && (inv.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length === 1 && inv.length < 120_000, String(inv.length));
    for (const want of ['Tax Invoice', s1.sale.invoiceNo, 'Lakshmi Silks', 'Billed to', 'Place of supply', '5208', inr(s1.sale.totalPaise), 'Taxable value',
      `CGST ${rate1 / 2}%`, `SGST ${rate1 / 2}%`, 'Amount in words', inWords(s1.sale.totalPaise), 'Paid by cash', 'Change returned',
      `/r/${t}`, 'This is a computer-generated invoice.']) {
      ok(`the invoice says "${want}"`, all.includes(want), all.slice(0, 300));
    }
    ok('no reverse-charge line and no signatory block (owner, 2 Dec)', !/reverse charge|signatory|^For /m.test(all), all.slice(-300));
    ok('the customer\'s number is masked on it', !all.includes(customer.phone.slice(-10)) && all.includes(customer.phone.slice(-4)));
    eq('rupees with two decimals and Indian grouping', [inr(129900), inr(12345678), inr(-4050)], ['₹1,299.00', '₹1,23,456.78', '-₹40.50']);
    eq('amount in words, lakh and crore', [inWords(129900), inWords(12345650), inWords(1000000000)],
      ['Rupees One Thousand Two Hundred Ninety Nine Only', 'Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Fifty Paise Only', 'Rupees One Crore Only']);
    // An IGST bill (3 Dec): supplied to the buyer's state, never the shop's own.
    const asIgst = (l: any) => ({ ...l, igstPaise: (l.cgstPaise ?? 0) + (l.sgstPaise ?? 0), cgstPaise: 0, sgstPaise: 0 });
    const at = (said: string[]) => said[said.indexOf('Place of supply') + 1] ?? null;
    const igstSaid: string[] = [];
    await renderInvoice({ ...s1.sale, buyerName: 'Mysore Silks Pvt Ltd', buyerGstin: '29AABCU9603R1ZM', buyerAddress: 'Mysuru', lines: s1.sale.lines.map(asIgst) }, { collect: igstSaid });
    eq('IGST to a Karnataka business: IGST, and Karnataka the place of supply', [igstSaid.some(x => /^IGST /.test(x)), at(igstSaid)], [true, 'Karnataka (29)']);
    const igstAnon: string[] = [];
    await renderInvoice({ ...s1.sale, lines: s1.sale.lines.map(asIgst) }, { collect: igstAnon });
    ok('IGST with no buyer GSTIN: no place of supply, rather than the shop\'s own state', !igstAnon.includes('Place of supply'), igstAnon.join(' | ').slice(0, 300));
    eq('a counter sale: the shop\'s own state', at(said), 'Tamil Nadu (33)');
    const noTax = (l: any) => ({ ...l, taxPaise: 0, cgstPaise: 0, sgstPaise: 0 });
    const bosSaid: string[] = [];
    await renderInvoice({ ...s1.sale, documentKind: 'BILL_OF_SUPPLY', taxPaise: 0, lines: s1.sale.lines.map(noTax) }, { collect: bosSaid });
    ok('a composition shop: "Bill of Supply", the declaration, no GST column and no reverse-charge line',
      bosSaid.includes('Bill of Supply') && bosSaid.some(x => /Composition taxable person/.test(x)) && !bosSaid.includes('GST') && !bosSaid.some(x => /reverse charge/.test(x)), bosSaid.join(' | ').slice(0, 300));
    const recSaid: string[] = [];
    await renderInvoice({ ...s1.sale, documentKind: 'RECEIPT', taxPaise: 0, lines: s1.sale.lines.map(noTax) }, { collect: recSaid });
    ok('a shop with no GST: no GSTIN, no tax lines', !recSaid.some(x => /GSTIN|CGST|SGST|reverse charge/.test(x)), recSaid.join(' | ').slice(0, 300));
    const longSaid: string[] = [];
    const longInv = await renderInvoice({ ...s1.sale, lines: Array.from({ length: 40 }, (_, i) => ({ ...s1.sale.lines[0], description: `Silk saree ${i + 1}` })) }, { collect: longSaid });
    ok('a long bill runs onto more pages, the item heading repeated', (longInv.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length >= 2 && longSaid.filter(x => x === 'Amount').length >= 2 && longSaid.includes('Silk saree 40'));
    const footSaid: string[] = [];
    await renderInvoice({ ...s1.sale, shop: { ...s1.sale.shop, receiptFooter: 'No exchange, no return.' } }, { collect: footSaid });
    ok('the shop\'s own bottom line, whatever it says (exchange or not)', footSaid.includes('No exchange, no return.'));
    const { initialsOf } = await import('../services/receipts/invoice');
    eq('no logo yet: the shop\'s initials in a badge', [initialsOf('Lakshmi Silks'), initialsOf('Swathy Reddy Boutique'), initialsOf('Kanchi'), initialsOf('  ')], ['LS', 'SR', 'K', 'S']);
    ok('...drawn on an invoice with no logo', said[0] === initialsOf(s1.sale.shop?.shopName), said[0]);
    // A real 8x8 PNG, made here: the logo is drawn, and then there is no badge.
    const { deflateSync } = await import('zlib');
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type: string, data: Buffer) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(8, 4); ihdr[8] = 8; ihdr[9] = 2;
    const rows = Buffer.concat(Array.from({ length: 8 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(24, 0x40)])));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
    const withLogo: string[] = [];
    const logoPdf = await renderInvoice(s1.sale, { logo: png, collect: withLogo });
    ok('with a logo: the logo is drawn, no initials badge', withLogo[0] === s1.sale.shop?.shopName && /\/Subtype \/Image/.test(logoPdf.toString('latin1')), withLogo[0]);

    const kept = await completeSale(manager, {
      onceKey: key('kept'), counterId, kind: 'KEPT', customerId: customer.id, note: 'Fall and pico (both sides)',
      lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 50000 }]
    });
    const keptDoc = readPdf((await pdfFor(manager, kept.sale.id, 'slip')).pdf);
    ok('a kept order\'s PDF is also its claim ticket', keptDoc.text.includes('KEPT FOR COLLECTION') && keptDoc.text.includes('Balance due') && keptDoc.text.includes('Rs 799'));
    ok('brackets in a note do not break the PDF', keptDoc.text.includes('Fall and pico (both sides)'));
    const keptSaid: string[] = [];
    await renderInvoice((await getSale(manager, kept.sale.id)) as any, { collect: keptSaid });
    ok('the kept order\'s A4 invoice: its state, the note and what is still due',
      keptSaid.includes('Kept for collection') && keptSaid.includes('Fall and pico (both sides)') && keptSaid.includes('Balance due') && keptSaid.includes(inr(79900)), keptSaid.join(' | ').slice(-400));
    const keptPage: any = await publicReceipt((await receiptLink(manager, kept.sale.id)).token);
    eq('the customer\'s page gets what it needs to say the same', [keptPage.kind, keptPage.note, keptPage.owedPaise], ['KEPT', 'Fall and pico (both sides)', 79900]);

    eq('money in Indian grouping, no rupee sign the built-in fonts lack', [money(1299900), money(12345678), money(-4050), money(0)], ['Rs 12,999', 'Rs 1,23,456.78', '-Rs 40.50', 'Rs 0']);
    eq('anything a built-in font cannot draw becomes plain text', ascii('₹1,299 · ••••3210 — ok'), 'Rs 1,299 - ****3210 - ok');

    // ==========================================================================================
    console.log('\nWhatsApp: the failures first -- none may touch the bill');
    // ==========================================================================================
    const before = JSON.stringify(await getSale(cashier, s1.sale.id));
    const same = async () => JSON.stringify(await getSale(cashier, s1.sale.id)) === before;

    delete process.env.WHATSAPP_SERVICE_URL;
    delete process.env.WHATSAPP_MODULE_KEY;
    await refused('not set up: said plainly, with what to do instead',
      () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w0') }), /not set up for this till yet\. Print the bill, or show the QR code/, 'NOT_CONFIGURED');
    const walkin = await completeSale(cashier, { onceKey: key('walkin'), counterId, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 129900 }] });
    await refused('a bill with no customer has no number to send to', () => sendReceipt(cashier, walkin.sale.id, { onceKey: key('w1') }), /no customer on it/, 'NO_CUSTOMER');
    await refused('email is not set up yet, and says so', () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w2'), channel: 'EMAIL' }), /Email receipts are not set up yet/, 'NOT_CONFIGURED');

    server = await serveWhatsApp();
    const port = (server.address() as AddressInfo).port;
    process.env.WHATSAPP_SERVICE_URL = `http://127.0.0.1:${port}`;
    process.env.WHATSAPP_MODULE_KEY = MODULE_KEY;

    wa.stop.add(customer.phone);
    await refused('the person replied STOP: the service\'s own words come through',
      () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w3') }), /replied STOP/, 'SEND_FAILED');
    ok('and the bill is exactly as it was', await same());
    wa.stop.clear();

    server.close();
    await refused('the service is down: said plainly, the bill is saved',
      () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w4') }), /could not be reached\. The bill is saved/, 'SEND_FAILED');
    ok('and the bill is still exactly as it was', await same());
    const soldMeanwhile = await completeSale(cashier, { onceKey: key('meanwhile'), counterId, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 129900 }] });
    ok('and selling carries on while WhatsApp is down', !!soldMeanwhile.sale.invoiceNo);
    server = await serveWhatsApp(port);

    // ==========================================================================================
    console.log('\nWhatsApp: sending');
    // ==========================================================================================
    const sent = await sendReceipt(cashier, s1.sale.id, { onceKey: key('w5') });
    eq('the service takes it', sent.send.status, 'QUEUED');
    const msg = wa.seen[0];
    eq('from the shop\'s own number, as a bill (kind C2)', [msg?.body.from?.clientId, msg?.body.kind], [DEV_CLIENT_ID, 'C2']);
    eq('to the bill\'s own customer -- the server decided, not the browser', msg?.body.to, customer.phone);
    eq('with this module\'s key', msg?.headers['x-module-key'], MODULE_KEY);
    ok('the PDF attached is a real PDF', Buffer.from(msg?.body.document?.base64 ?? '', 'base64').subarray(0, 5).toString() === '%PDF-' && msg?.body.document?.mimeType === 'application/pdf');
    ok('the message carries the online link too', String(msg?.body.text).includes(`/r/${t}`));
    eq('only the last four digits are kept on our side', sent.send.to, `••••${customer.phone.slice(-4)}`);

    const again = await sendReceipt(cashier, s1.sale.id, { onceKey: key('w5') });
    ok('pressing Send twice sends once', again.replayed && wa.seen.length === 1);
    ok('a bill paid in full: no "Balance due" in the message', !/Balance due|Paid:/.test(String(msg?.body.text)), msg?.body.text);
    // A kept order with ₹500 of ₹1,299 paid (3 Dec): the message says what was paid and what is left.
    await sendReceipt(cashier, kept.sale.id, { onceKey: key('w-kept') });
    const keptText = String(wa.seen.at(-1)?.body.text ?? '').split('\n');
    eq('money still owed: paid and balance due, after the amount', keptText.slice(1, 5), [`Invoice ${kept.sale.invoiceNo}`, `Amount: ${inr(129900)}`, `Paid: ${inr(50000)}`, `Balance due: ${inr(79900)}`]);

    const sends = await sendsFor(cashier, s1.sale.id);
    eq('the bill lists what was sent, newest first', sends.map(x => x.status), ['DELIVERED', 'FAILED', 'FAILED']);
    ok('the delivered tick came from the service', sends[0].status === 'DELIVERED');

    // ==========================================================================================
    console.log('\nWhatsApp: the service telling us (webhook, 12 Oct)');
    // ==========================================================================================
    eq('ticks only move forward', [nextStatus('READ', 'SENT'), nextStatus('SENT', 'DELIVERED'), nextStatus('DELIVERED', 'FAILED'), nextStatus('FAILED', 'READ'), nextStatus('FAILED', 'SENT')], [null, 'DELIVERED', null, 'READ', null]);
    const hookRow = await prisma.receiptSend.create({ data: { clientId: DEV_CLIENT_ID, saleId: s1.sale.id, channel: 'WHATSAPP', toLast4: '2338', status: 'QUEUED', providerId: `hook-${key('m')}`, onceKey: key('hook') } });
    const secret = 'webhook-test-secret';
    const sign = (body: string) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    const ev = (id: string, status: string) => JSON.stringify({ id, type: 'message.status', occurredAt: new Date().toISOString(), data: { messageId: hookRow.providerId, status } });
    const statusNow = async () => (await prisma.receiptSend.findUniqueOrThrow({ where: { id: hookRow.id } })).status;
    delete process.env.WHATSAPP_WEBHOOK_SECRET;
    eq('no secret set: refused, nothing changed', await handleWhatsAppEvent(Buffer.from(ev(key('e0'), 'READ')), sign(ev(key('e0'), 'READ'))), 503);
    process.env.WHATSAPP_WEBHOOK_SECRET = secret;
    const e1 = ev(key('e1'), 'DELIVERED');
    eq('a forged signature is refused', await handleWhatsAppEvent(Buffer.from(e1), 'sha256=' + '0'.repeat(64)), 401);
    eq('nothing moved for it', await statusNow(), 'QUEUED');
    eq('a signed event is taken', await handleWhatsAppEvent(Buffer.from(e1), sign(e1)), 204);
    eq('and the bill’s send moves to delivered', await statusNow(), 'DELIVERED');
    const late = ev(key('e2'), 'SENT');
    await handleWhatsAppEvent(Buffer.from(late), sign(late));
    eq('a sent tick arriving after delivered does not move it back', await statusNow(), 'DELIVERED');
    const read = ev(key('e3'), 'READ');
    await handleWhatsAppEvent(Buffer.from(read), sign(read));
    await prisma.receiptSend.update({ where: { id: hookRow.id }, data: { status: 'DELIVERED' } });
    eq('the same event again does nothing (at least once)', [await handleWhatsAppEvent(Buffer.from(read), sign(read)), await statusNow()], [204, 'DELIVERED']);

    // 22 Dec: WhatsApp took it and then could not deliver it. Activity said "sent" and nothing more.
    const lostRow = await prisma.receiptSend.create({ data: { clientId: DEV_CLIENT_ID, saleId: s1.sale.id, channel: 'WHATSAPP', toLast4: '2338', status: 'QUEUED', providerId: `lost-${key('m')}`, onceKey: key('lost') } });
    const lostEv = (id: string) => JSON.stringify({ id, type: 'message.status', occurredAt: new Date().toISOString(), data: { messageId: lostRow.providerId, status: 'FAILED', failReason: 'That number is not on WhatsApp.' } });
    const lostNotes = () => prisma.auditLog.findMany({ where: { clientId: DEV_CLIENT_ID, action: 'receipt.failed', createdAt: { gte: lostRow.createdAt } }, select: { subject: true, actorName: true, detail: true } });
    const lost1 = lostEv(key('l1'));
    eq('a failure WhatsApp reports later is taken', await handleWhatsAppEvent(Buffer.from(lost1), sign(lost1)), 204);
    const notes = await lostNotes();
    eq('Activity gets one line: the bill, by WhatsApp, failed, with its reason and only the last four digits',
      notes.map(n => [n.subject, n.actorName, (n.detail as any)?.status, (n.detail as any)?.reason, (n.detail as any)?.toLast4]),
      [[s1.sale.invoiceNo, 'WhatsApp', 'FAILED', 'That number is not on WhatsApp.', '2338']]);
    const lost2 = lostEv(key('l2'));
    await handleWhatsAppEvent(Buffer.from(lost2), sign(lost2));
    eq('a second failure tick for the same message adds nothing', (await lostNotes()).length, 1);
    await handleWhatsAppEvent(Buffer.from(lost1), sign(lost1));
    eq('nor does the same event again', (await lostNotes()).length, 1);
    delete process.env.WHATSAPP_WEBHOOK_SECRET;

    // 22 Dec: the bills whose WhatsApp did not go, for the night the service moved.
    const nb = async (n: string, customerId?: string) => (await completeSale(cashier, { onceKey: key(n), counterId, ...(customerId ? { customerId } : {}), lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 129900 }] })).sale;
    const never = await nb('ns-never', customer.id);
    const failedOnly = await nb('ns-failed', customer.id);
    const went = await nb('ns-went', customer.id);
    const orderOnly = await nb('ns-order', customer.id);
    const walkIn = await nb('ns-walkin');
    const sendRow = (saleId: string, status: string, onceKey: string) => prisma.receiptSend.create({ data: { clientId: DEV_CLIENT_ID, saleId, channel: 'WHATSAPP', toLast4: '2338', status, onceKey } });
    await sendRow(failedOnly.id, 'FAILED', key('ns-f'));
    await sendRow(went.id, 'QUEUED', key('ns-w'));
    await sendRow(orderOnly.id, 'DELIVERED', `msg-order-${key('ns-o')}`);
    const notSent = (await listBills(cashier, { whatsapp: 'NOT_SENT', from: new Date(Date.now() - 600_000) })).bills.map(b => b.id);
    eq('not sent: never tried, and failed, are listed', [notSent.includes(never.id), notSent.includes(failedOnly.id)], [true, true]);
    eq('one WhatsApp took is not; nor a walk-in, who has no number', [notSent.includes(went.id), notSent.includes(walkIn.id)], [false, false]);
    eq('an "order is ready" message is not the bill itself', notSent.includes(orderOnly.id), true);
    eq('another shop sees none of them', (await listBills({ ...cashier, clientId: 'some-other-shop' }, { whatsapp: 'NOT_SENT' })).bills.length, 0);

    // A credit note from the shop's number (13 Oct): kind C5, to the note's own customer, one per press.
    const cnSale = await completeSale(cashier, { onceKey: key('cn-sale'), counterId, customerId: customer.id, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 129900 }] });
    const cn = await createReturn(manager, cnSale.sale.id, { onceKey: key('cn-ret'), lines: [{ saleLineId: cnSale.sale.lines[0].id, qty: 1 }], reason: 'Wrong size', refund: { method: 'CASH' }, counterId } as any);
    const seenBefore = wa.seen.length;
    const cnSent = await sendCreditNote(cashier, cn.creditNote.id, { onceKey: key('cn-send') });
    const cnMsg = wa.seen[seenBefore]?.body;
    eq('a credit note goes from the shop as C5, to its customer, naming itself', [cnSent.to, cnMsg?.kind, cnMsg?.to, cnMsg?.reference, /Amount returned: .* \(/.test(cnMsg?.text ?? '')], [`••••${customer.phone.slice(-4)}`, 'C5', customer.phone, cn.creditNote.creditNoteNo, true]);
    eq('laid out like the bill\'s message, rupees with paise', cnMsg?.text?.split('\n'),
      [`*${cnSale.sale.shop?.shopName}*`, `Credit note ${cn.creditNote.creditNoteNo}`, `Against invoice ${cnSale.sale.invoiceNo}`, `Amount returned: ${inr(129900)} (${inr(129900)} cash)`, '', 'Thank you for shopping with us.']);
    const cnSends = await sendsFor(cashier, cn.creditNote.id);
    eq('and it is kept, so its ticks reach the credit note\'s screen', cnSends.map((x: any) => x.to), [`••••${customer.phone.slice(-4)}`]);
    eq('another shop sees none of it', (await sendsFor({ ...cashier, clientId: 'some-other-shop' }, cn.creditNote.id)).length, 0);
    const seenAfterCn = wa.seen.length;
    const cnAgain = await sendCreditNote(cashier, cn.creditNote.id, { onceKey: key('cn-send') });
    eq('the same press again sends nothing more (one press, one message)', [wa.seen.length - seenAfterCn, cnAgain.to], [0, `••••${customer.phone.slice(-4)}`]);
    // The bill's own invoice, after the return (3 Dec: it said nothing of it).
    const retSaid: string[] = [];
    await renderInvoice((await getSale(manager, cnSale.sale.id)) as any, { collect: retSaid });
    ok('the invoice of a returned bill names the credit note', retSaid.some(x => x.startsWith(`Returned: credit note ${cn.creditNote.creditNoteNo}, ${inr(129900)} on `)), retSaid.join(' | ').slice(-400));
    const retPage: any = await publicReceipt((await receiptLink(manager, cnSale.sale.id)).token);
    eq('the customer\'s page gets the credit note, and no id of ours', retPage.returns.map((r: any) => [r.creditNoteNo, r.totalPaise, 'id' in r]), [[cn.creditNote.creditNoteNo, 129900, false]]);

    // ==========================================================================================
    console.log('\nWhatsApp: the rest of the ways it can go wrong');
    // ==========================================================================================
    /*
     * Everything here is a failure a shop will meet eventually, and the gate is the same for all of
     * them: the bill is untouched, the words are for a person, and the till keeps selling.
     */
    await refused('SMS is not set up either, and says what to do instead',
      () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w6'), channel: 'SMS' }), /SMS receipts are not set up yet/, 'NOT_CONFIGURED');

    await refused('a send key too short to be unique is refused before anything is sent',
      () => sendReceipt(cashier, s1.sale.id, { onceKey: 'short' }), /needs a key/);

    await refused('the same key against a different bill: refused, not sent to the wrong customer',
      () => sendReceipt(cashier, walkin.sale.id, { onceKey: key('w5') }), /already in use/);

    await refused("a bill that is not this shop's is not found",
      () => sendReceipt(cashier, '00000000-0000-0000-0000-000000000000', { onceKey: key('w7') }), /was not found/);

    /*
     * Only a person may send. The service's rule is one press, one message, never automatic -- a
     * number that sends on its own gets the shop banned. Until now that was a comment.
     */
    const software = { ...cashier, kind: 'API_KEY' as const, id: 'key-1', name: "A shop's own software" };
    await refused("other software cannot make the shop's number send",
      () => sendReceipt(software, s1.sale.id, { onceKey: key('w8') }), /someone at the till, not by other software/, 'NOT_PERMITTED');
    ok('and the bill is exactly as it was after all of those', await same());

    wa.garble = true;
    await refused("an answer that is not the service's own: still one sentence, with the status",
      () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w9') }), /did not take the bill \(500\)/, 'SEND_FAILED');
    wa.garble = false;

    wa.hang = true;
    const slow = Date.now();
    await refused('no answer at all: the till gives up by itself and says the bill is saved',
      () => sendReceipt(cashier, s1.sale.id, { onceKey: key('w10') }), /took too long to answer\. The bill is saved/, 'SEND_FAILED');
    ok('and it gave up in about fifteen seconds, not whenever the socket felt like it',
      Date.now() - slow >= 14_000 && Date.now() - slow < 25_000, `${Date.now() - slow} ms`);
    wa.hang = false;

    const okAgain = await sendReceipt(cashier, s1.sale.id, { onceKey: key('w11') });
    eq('and the very next send works: nothing was left broken', okAgain.send.status, 'QUEUED');

    wa.statusDown = true;
    const lastKnown = await sendsFor(cashier, s1.sale.id);
    ok('a status that cannot be asked for is left as it was, not blanked',
      lastKnown.every(x => !!x.status) && lastKnown.some(x => x.status === 'QUEUED' || x.status === 'DELIVERED'),
      JSON.stringify(lastKnown.map(x => x.status)));
    wa.statusDown = false;

    // ==========================================================================================
    console.log('\nthe UPI ID for the QR');
    // ==========================================================================================
    await refused('a cashier cannot change where UPI money goes', () => setUpiId(cashier, 'x@okaxis'), /Only the owner/);
    await refused('something that is not a UPI ID is refused, with an example', () => setUpiId(owner, 'lakshmi silks'), /name@bank/);
    const shop = await setUpiId(owner, ' LakshmiSilks@OKHDFCBANK ');
    eq('a real one is kept, tidied', (shop as any).shop.upiId, 'lakshmisilks@okhdfcbank');
    eq('and the till is told', (await forTill(cashier)).shop.upiId, 'lakshmisilks@okhdfcbank');
    eq('it can be taken away again', ((await setUpiId(owner, null)) as any).shop.upiId, null);

    // ==========================================================================================
    console.log('\ndevices');
    // ==========================================================================================
    const dev = `dev-${randomUUID()}`;
    const first = await heartbeat(cashier, { deviceId: dev, name: 'Chrome on Windows', appVersion: '0.10.0', capabilities: { camera: true, cameraScan: false, screen: '1366x768' } });
    ok('a device registers itself on first check-in', first.online && first.name === 'Chrome on Windows' && first.lastUserName === cashier.name);
    const printed = await heartbeat(cashier, { deviceId: dev, printed: true });
    ok('a print is recorded against the device', !!printed.lastPrintedAt);
    await refused('another shop cannot claim this device', () => heartbeat({ ...cashier, clientId: 'someone-else' }, { deviceId: dev }), /registered to another shop/);
    await refused('a device id that is not one is refused', () => heartbeat(cashier, { deviceId: 'x' }), /no usable id/);
    ok('it is listed, online', (await listDevices(manager)).devices.some(d => d.id === dev && d.online));
    await refused('a cashier cannot rename devices', () => updateDevice(cashier, dev, { name: 'Mine now' }), /manager or the owner/);
    const renamed = await updateDevice(manager, dev, { name: 'Counter 1 PC', counterId, paperWidthMm: 58 });
    eq('a manager names it, puts it at a counter, sets 58 mm paper', [renamed.name, renamed.counter?.id, renamed.paperWidthMm], ['Counter 1 PC', counterId, 58]);
    await refused('paper that does not exist is refused', () => updateDevice(manager, dev, { paperWidthMm: 70 }), /58 mm or 80 mm/);
    // 16 Dec: a till with a printer prints each bill by itself; off until a manager says.
    eq('a new device prints only when Print is pressed', (await updateDevice(manager, dev, {})).autoPrint, false);
    eq('a manager sets it to print each bill by itself', (await updateDevice(manager, dev, { autoPrint: true })).autoPrint, true);
    eq('...and the device hears it at its next check-in', (await heartbeat(cashier, { deviceId: dev, name: 'x' } as any)).autoPrint, true);
    await updateDevice(manager, dev, { autoPrint: false });
    await prisma.device.update({ where: { id: dev }, data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
    ok('not seen for ten minutes: shown as not online', !(await listDevices(manager)).devices.find(d => d.id === dev)?.online);
    await prisma.device.delete({ where: { id: dev } });

    // ==========================================================================================
    console.log('\nwhat the bill is: tax invoice, Bill of Supply, or receipt');
    // ==========================================================================================
    /*
     * By the shop's GST registration, fixed on the bill when it is issued. A composition shop's
     * Bill of Supply and an unregistered shop's receipt charge no GST, so none is worked out of the
     * price -- or the GST report and the GSTR-1 export would carry tax nobody collected.
     */
    const setReg = (r: string) => prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { gstRegistration: r } });
    const sellOne = (k: string) => completeSale(cashier, { onceKey: key(k), counterId, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 129900 }] });
    const gstin = (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } })).gstin;

    await setReg('REGULAR');
    const tax = await sellOne('reg');
    eq('a GST-registered shop issues a TAX INVOICE, tax worked out of the price', [tax.sale.documentKind, tax.sale.taxPaise > 0], ['TAX_INVOICE', true]);
    const taxDoc = readPdf((await pdfFor(cashier, tax.sale.id, 'slip')).pdf);
    ok('its PDF is headed TAX INVOICE, with the GSTIN and CGST/SGST', taxDoc.text.includes('TAX INVOICE') && (!gstin || taxDoc.text.includes(gstin)) && taxDoc.text.includes('CGST'), taxDoc.text);

    await setReg('COMPOSITION');
    const bos = await sellOne('bos');
    eq('a composition shop issues a BILL OF SUPPLY, with no GST in it at all', [bos.sale.documentKind, bos.sale.taxPaise, bos.sale.lines.every((l: any) => l.taxPaise === 0 && l.cgstPaise === 0)], ['BILL_OF_SUPPLY', 0, true]);
    eq('the customer pays the same price', bos.sale.totalPaise, tax.sale.totalPaise);
    const bosDoc = readPdf((await pdfFor(cashier, bos.sale.id, 'slip')).pdf);
    ok('its PDF says BILL OF SUPPLY, no CGST, and the composition declaration',
      bosDoc.text.includes('BILL OF SUPPLY') && !bosDoc.text.includes('CGST') && bosDoc.text.replace(/\s+/g, ' ').includes('Composition taxable person, not eligible to collect tax on supplies.'), bosDoc.text);

    await setReg('UNREGISTERED');
    const rec = await sellOne('rec');
    eq('an unregistered shop issues a RECEIPT, no GST', [rec.sale.documentKind, rec.sale.taxPaise], ['RECEIPT', 0]);
    const recDoc = readPdf((await pdfFor(cashier, rec.sale.id, 'slip')).pdf);
    ok('its PDF says RECEIPT and carries no GSTIN line', recDoc.text.includes('RECEIPT') && !recDoc.text.includes('GSTIN'), recDoc.text);

    // A bill keeps what it was issued as, whatever the shop changes to afterwards.
    eq('the tax invoice is still a tax invoice after the shop changed registration', (await getSale(cashier, tax.sale.id)).documentKind, 'TAX_INVOICE');

    // The setting: the owner's, and not while Inventory owns it.
    const linked = (await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } }))?.connected === true;
    await refused('a cashier cannot change the registration', () => setGstRegistration(cashier, 'REGULAR'), /Only the owner/);
    if (linked) {
      await refused('a connected shop is told to set it in Inventory', () => setGstRegistration(owner, 'REGULAR'), /set there/);
    } else {
      eq('the owner sets it, and the till sees it', (await setGstRegistration(owner, 'COMPOSITION')).shop.gstRegistration, 'COMPOSITION');
      await refused('nonsense is refused in words', () => setGstRegistration(owner, 'MAYBE'), /Choose GST registered/);
    }
    await setReg(savedGst);
  } finally {
    server?.close();
    if (savedEnv.url) process.env.WHATSAPP_SERVICE_URL = savedEnv.url; else delete process.env.WHATSAPP_SERVICE_URL;
    if (savedEnv.key) process.env.WHATSAPP_MODULE_KEY = savedEnv.key; else delete process.env.WHATSAPP_MODULE_KEY;
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { upiId: savedUpi, gstRegistration: savedGst } });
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
