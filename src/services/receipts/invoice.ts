import path from 'path';
import QRCode from 'qrcode';
import { HEADING, COMPOSITION_DECLARATION, DocumentKind } from '../shop/gst-document';
import { stateOf } from '../shop/gst-states';
import { isMeasured, qtyText, pricePerUnitPaise, UNITS } from '../../utils/units';
import { discountLabel } from './document';
import type { getSale } from '../sale';
/** The bill as getSale() gives it -- the same object the till's Receipt component renders. */
type SaleView = Awaited<ReturnType<typeof getSale>>;
// pdfkit ships CommonJS only.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit');

/**
 * THE INVOICE THE CUSTOMER KEEPS (2 Dec 2026): an A4 page, for WhatsApp, the bill's link and Download.
 *
 * The 80 mm slip (pdf.ts) is for the shop's printer; sent on a phone it looked like a till roll, not an
 * invoice, and owners said so. This lays the SAME stored figures out as an invoice -- the per-line
 * CGST/SGST/IGST split, the round off and the payments are read from the bill, never worked out again,
 * so the invoice always matches the paper in the customer's hand.
 *
 * Inter (SIL Open Font License, assets/fonts/OFL.txt) is embedded for the rupee sign the built-in PDF
 * fonts lack; pdfkit keeps only the letters used, so the file stays small enough for WhatsApp.
 */

const FONTS = path.resolve(__dirname, '../../../assets/fonts');
const INK = '#1c1f24';
const SOFT = '#5f6672';
const LINE = '#d9dde3';
const BAND = '#f3f4f6';
const ACCENT = '#164b1e'; // the POS's own deep green

const METHOD: Record<string, string> = {
  CASH: 'Cash', UPI: 'UPI', CARD: 'Card', CREDIT: 'Store credit', EXCHANGE: 'Exchange credit', POINTS: 'Points', BALANCE: 'Balance',
  BANK_TRANSFER: 'Bank transfer', CHEQUE: 'Cheque', VOUCHER: 'Gift voucher'
};

/** ₹1,23,456.00 -- Indian grouping, always two decimals, as an invoice reads. */
export function inr(paise: number): string {
  const neg = paise < 0;
  const abs = Math.abs(Math.round(paise));
  const s = String(Math.floor(abs / 100));
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}₹${rest ? `${rest},${last3}` : last3}.${String(abs % 100).padStart(2, '0')}`;
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen',
  'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function upTo99(n: number) { return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`; }
function upTo999(n: number) {
  const h = Math.floor(n / 100), r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? upTo99(r) : ''].filter(Boolean).join(' ');
}
/** "Rupees One Thousand Two Hundred Ninety Nine and Fifty Paise Only" -- lakh and crore, as in India. */
export function inWords(paise: number): string {
  const abs = Math.abs(Math.round(paise));
  let r = Math.floor(abs / 100);
  const p = abs % 100;
  const parts: string[] = [];
  const crore = Math.floor(r / 1e7); r %= 1e7;
  const lakh = Math.floor(r / 1e5); r %= 1e5;
  const thousand = Math.floor(r / 1e3); r %= 1e3;
  if (crore) parts.push(`${crore > 999 ? String(crore) : upTo999(crore)} Crore`);
  if (lakh) parts.push(`${upTo99(lakh)} Lakh`);
  if (thousand) parts.push(`${upTo99(thousand)} Thousand`);
  if (r) parts.push(upTo999(r));
  const rupees = parts.join(' ') || 'Zero';
  return `Rupees ${rupees}${p ? ` and ${upTo99(p)} Paise` : ''} Only`;
}

/** "Lakshmi Silks" -> "LS"; one word -> its first letter; nothing usable -> "S" (shop). */
export function initialsOf(name: unknown): string {
  const words = String(name ?? '').split(/\s+/).map(w => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
  const two = words.slice(0, 2).map(w => w[0].toUpperCase()).join('');
  return two || 'S';
}

const when = (d: Date | string) => new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const linesOf = (t: unknown): string[] => (typeof t === 'string' ? t.split(/\r?\n/).map(l => l.trim()).filter(Boolean) : []);

function byRate(lines: SaleView['lines']) {
  const groups = new Map<number, { rate: number; cgst: number; sgst: number; igst: number }>();
  for (const l of lines) {
    if (!l.taxPaise) continue;
    const rate = Number(l.taxRate);
    const g = groups.get(rate) ?? { rate, cgst: 0, sgst: 0, igst: 0 };
    g.cgst += l.cgstPaise ?? 0; g.sgst += l.sgstPaise ?? 0; g.igst += l.igstPaise ?? 0;
    groups.set(rate, g);
  }
  return [...groups.values()].sort((a, b) => a.rate - b.rate);
}

/** `sale` is what getSale() returns; `logo` a JPEG or PNG, or null. */
/** `collect`, for tests: every piece of text drawn, in order (the PDF stores its letters as font glyphs). */
export function renderInvoice(sale: SaleView, opts: { receiptUrl?: string | null; logo?: Buffer | null; collect?: string[] } = {}): Promise<Buffer> {
  const shop = sale.shop ?? {};
  const kind: DocumentKind = (sale.documentKind as DocumentKind) ?? 'TAX_INVOICE';
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `${HEADING[kind]} ${sale.invoiceNo}`, Author: shop.shopName ?? 'Shop' } });
  doc.registerFont('R', path.join(FONTS, 'Inter-Regular.ttf'));
  doc.registerFont('B', path.join(FONTS, 'Inter-SemiBold.ttf'));
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const pen = penFor(doc, opts.collect);
  let y = drawHead(pen, sale, shop, kind, opts.logo ?? null);
  y = drawParties(pen, sale, shop, kind, y);
  y = drawItems(pen, sale, kind, y);
  y = drawTotals(pen, sale, y);
  drawFoot(pen, shop, kind, opts.receiptUrl ?? null, y);

  doc.end();
  return done;
}

/*
 * THE SECTIONS OF THE A4 INVOICE (engineering audit, 7 Dec 2026: renderInvoice was one 210-line drawing,
 * complexity 83). Each draws from the height it is given and answers where it finished; the order, the
 * coordinates and the words are as they were.
 */

/** How a piece of text is drawn: bold or not, its size and colour, its box and alignment. */
type TextStyle = { bold?: boolean; size?: number; color?: string; width?: number; align?: 'left' | 'right' | 'center' };

/** What every section draws with: the page, its margins, and text that is also collected for tests. */
interface Pen {
  doc: any;
  L: number; R: number; W: number; BOTTOM: number;
  collect?: string[];
  text: (s: string, x: number, y: number, o?: TextStyle) => number;
  rule: (y: number, color?: string) => void;
}

function penFor(doc: any, collect?: string[]): Pen {
  const L = 40, R = doc.page.width - 40;
  return {
    doc, L, R, W: R - L, BOTTOM: doc.page.height - 40, collect,
    text: (s, x, y, o: TextStyle = {}) => {
      collect?.push(s);
      doc.font(o.bold ? 'B' : 'R').fontSize(o.size ?? 9).fillColor(o.color ?? INK).text(s, x, y, { width: o.width, align: o.align ?? 'left', lineGap: 1.5, features: ['tnum'] });
      return doc.y;
    },
    rule: (y, color = LINE) => doc.moveTo(L, y).lineTo(R, y).lineWidth(0.7).strokeColor(color).stroke()
  };
}

/** ---- The shop, and what this document is. */
function drawHead(pen: Pen, sale: SaleView, shop: SaleView['shop'], kind: DocumentKind, logo: Buffer | null): number {
  const { doc, L, R, text, rule } = pen;
  const y = 40;
  let leftX = L;
  let drewLogo = false;
  if (logo) {
    try { doc.image(logo, L, y, { fit: [64, 64] }); leftX = L + 76; drewLogo = true; } catch { /* a bill with no logo beats no bill */ }
  }
  if (!drewLogo) {
    // No logo chosen yet: the shop's initials in a badge, so no invoice goes out bare (2 Dec).
    const initials = initialsOf(shop.shopName);
    pen.collect?.push(initials);
    doc.roundedRect(L, y, 52, 52, 10).fill(ACCENT);
    doc.font('B').fontSize(initials.length > 1 ? 19 : 22).fillColor('#ffffff').text(initials, L, y + (initials.length > 1 ? 15 : 13), { width: 52, align: 'center' });
    leftX = L + 64;
  }
  const headW = 300;
  let ly = text(shop.shopName ?? 'Shop', leftX, y, { bold: true, size: 16, width: headW });
  for (const part of linesOf(shop.address)) ly = text(part, leftX, ly + 1, { color: SOFT, width: headW });
  if (shop.phone) ly = text(`Phone ${shop.phone}`, leftX, ly + 1, { color: SOFT, width: headW });
  if (shop.gstin && kind !== 'RECEIPT') ly = text(`GSTIN ${shop.gstin}`, leftX, ly + 1, { bold: true, width: headW });

  const boxX = R - 190;
  const TITLE: Record<DocumentKind, string> = { TAX_INVOICE: 'Tax Invoice', BILL_OF_SUPPLY: 'Bill of Supply', RECEIPT: 'Invoice' };
  let ry = text(TITLE[kind], boxX, y, { bold: true, size: 15, color: ACCENT, width: 190, align: 'right' });
  const meta: [string, string][] = [['Invoice no.', sale.invoiceNo], ['Date', when(sale.createdAt)]];
  for (const [k, v] of meta) {
    text(k, boxX, ry + 4, { color: SOFT, width: 80 });
    ry = text(v, boxX + 70, ry + 4, { bold: true, width: 120, align: 'right' });
  }
  const end = Math.max(ly, ry, y + (drewLogo ? 64 : 52)) + 14;
  rule(end);
  return end + 12;
}

/** ---- Who it is for, and where it was supplied. */
function drawParties(pen: Pen, sale: SaleView, shop: SaleView['shop'], kind: DocumentKind, y: number): number {
  const { doc, L, W, text } = pen;
  const col = W / 2;
  let by = text('Billed to', L, y, { color: SOFT, size: 8 });
  if (sale.buyerName) by = text(sale.buyerName, L, by + 2, { bold: true, width: col - 10 });
  else if (sale.customer?.name) by = text(sale.customer.name, L, by + 2, { bold: true, width: col - 10 });
  else if (!sale.customer) by = text('Walk-in customer', L, by + 2, { bold: true, width: col - 10 });
  for (const part of linesOf(sale.buyerAddress)) by = text(part, L, by + 1, { color: SOFT, width: col - 10 });
  if (sale.customer?.phoneMasked && !sale.buyerName) by = text(`Phone ${String(sale.customer.phoneMasked).replace(/•/g, 'x')}`, L, by + 1, { color: SOFT, width: col - 10 });
  if (sale.buyerGstin) by = text(`GSTIN ${sale.buyerGstin}`, L, by + 1, { bold: true, width: col - 10 });

  let sy = y;
  const side: [string, string][] = [];
  // A counter sale is supplied in the shop's own state. One charged IGST is supplied to ANOTHER state --
  // the buyer's, read from their GSTIN; not known, nothing rather than the shop's own (3 Dec: an IGST
  // invoice said the shop's state, which contradicts the tax on it).
  const igstBill = (sale.lines ?? []).some((l) => (l.igstPaise ?? 0) > 0);
  const state = igstBill ? (sale.buyerGstin ? stateOf(sale.buyerGstin) : null) : stateOf(shop.gstin);
  if (kind === 'TAX_INVOICE' && state) side.push(['Place of supply', state]);
  if (sale.cashier?.name) side.push(['Billed by', sale.cashier.name]);
  if (sale.salespersonName) side.push(['Served by', sale.salespersonName]);
  for (const [k, v] of side) {
    text(k, L + col, sy, { color: SOFT, size: 8, width: col });
    sy = text(v, L + col, doc.y + 1, { width: col }) + 5;
  }
  return Math.max(by, sy) + 14;
}

/** ---- The items: a table that starts again, header and all, on a new page when it runs out of room. */
function drawItems(pen: Pen, sale: SaleView, kind: DocumentKind, start: number): number {
  const { doc, L, W, BOTTOM, text, rule } = pen;
  let y = start;
  const anyDiscount = (sale.lines ?? []).some((l) => l.discountPaise > 0);
  type Col = { key: string; label: string; w: number; align: 'left' | 'right' | 'center' };
  const cols: Col[] = [
    { key: 'n', label: '#', w: 20, align: 'left' },
    { key: 'item', label: 'Item', w: 0, align: 'left' },
    { key: 'hsn', label: 'HSN/SAC', w: 58, align: 'left' },
    { key: 'qty', label: 'Qty', w: 50, align: 'right' },
    { key: 'rate', label: 'Rate', w: 66, align: 'right' },
    ...(anyDiscount ? [{ key: 'disc', label: 'Discount', w: 60, align: 'right' as const }] : []),
    ...(kind === 'TAX_INVOICE' ? [{ key: 'gst', label: 'GST', w: 36, align: 'right' as const }] : []),
    { key: 'amt', label: 'Amount', w: 72, align: 'right' }
  ];
  cols[1].w = W - cols.reduce((n, c) => n + c.w, 0) - 6 * (cols.length - 1);
  const head = () => {
    doc.rect(L, y, W, 20).fill(BAND);
    let x = L;
    for (const c of cols) { text(c.label, x + (c.key === 'n' ? 4 : 0), y + 6, { bold: true, size: 8, color: SOFT, width: c.w, align: c.align }); x += c.w + 6; }
    y += 26;
  };
  head();
  (sale.lines ?? []).forEach((line, i) => {
    const cells = lineCells(line, i);
    doc.font('R').fontSize(9);
    const h = Math.max(...cols.map(c => doc.heightOfString(cells[c.key] ?? '', { width: c.w })));
    if (y + h > BOTTOM - 40) { doc.addPage(); y = 40; head(); }
    let x = L;
    for (const c of cols) { text(cells[c.key] ?? '', x + (c.key === 'n' ? 4 : 0), y, { width: c.w, align: c.align, color: c.key === 'n' ? SOFT : INK }); x += c.w + 6; }
    y += h + 7;
    rule(y - 3, '#eceef1');
  });
  return y + 6;
}

/** One item row's cells: cloth by its length and price per metre, a piece by count and its price. */
function lineCells(line: SaleView['lines'][number], i: number): Record<string, string> {
  const measured = isMeasured(line.soldBy);
  return {
    n: String(i + 1),
    item: line.description,
    hsn: line.hsn ? String(line.hsn) : '',
    qty: measured ? qtyText(line.qty, line.soldBy, line.unitFactor) : String(line.qty),
    rate: measured ? `${inr(pricePerUnitPaise(line.unitPricePaise, line.unitFactor))}/${UNITS[line.soldBy]?.short ?? 'unit'}` : inr(line.unitPricePaise),
    disc: line.discountPaise > 0 ? `-${inr(line.discountPaise)}` : '',
    gst: `${Number(line.taxRate)}%`,
    amt: inr(line.lineTotalPaise)
  };
}

/** ---- The totals (right) and the amount in words with how it was paid (left). */
function drawTotals(pen: Pen, sale: SaleView, start: number): number {
  const { doc, L, R, BOTTOM, text } = pen;
  let y = start;
  const keepTogether = 210;
  if (y + keepTogether > BOTTOM) { doc.addPage(); y = 40; }
  const tX = R - 230, tW = 230;
  let ty = y;
  const pair = (k: string, v: string, o: TextStyle = {}) => {
    text(k, tX, ty, { color: o.bold ? INK : SOFT, bold: o.bold, size: o.size, width: tW - 100 });
    ty = text(v, tX + tW - 110, ty, { bold: o.bold, size: o.size, width: 110, align: 'right' }) + 3;
  };
  pair('Subtotal', inr(sale.subtotalPaise));
  const offers = sale.offersPaise ?? 0;
  const byHand = sale.discountPaise - offers;
  if (offers > 0) pair('Offers', inr(-offers));
  if (byHand > 0) pair(discountLabel(byHand, sale.subtotalPaise - offers, offers > 0, inr), inr(-byHand));
  if (sale.taxPaise > 0) {
    pair('Taxable value', inr(sale.totalPaise - sale.roundOffPaise - sale.taxPaise));
    const igst = (sale.lines ?? []).reduce((n: number, l) => n + (l.igstPaise ?? 0), 0);
    for (const g of byRate(sale.lines ?? [])) {
      if (igst > 0) pair(`IGST ${g.rate}%`, inr(g.igst));
      else { pair(`CGST ${g.rate / 2}%`, inr(g.cgst)); pair(`SGST ${g.rate / 2}%`, inr(g.sgst)); }
    }
  }
  if (sale.roundOffPaise) pair('Round off', inr(sale.roundOffPaise));
  doc.rect(tX - 8, ty + 1, tW + 8, 26).fill(BAND);
  ty += 7;
  pair('Total', inr(sale.totalPaise), { bold: true, size: 12 });
  ty += 6;
  for (const p of sale.payments ?? []) {
    const note = p.status === 'NEEDS_CHECKING' ? ' (being checked)' : p.status === 'VOID' ? ' (not received)' : '';
    pair(p.status === 'WRITTEN_OFF' ? 'Written off' : `Paid by ${(METHOD[p.method] ?? p.method).toLowerCase()}${note}`, inr(p.amountPaise));
    if (p.method === 'CHEQUE' && p.reference) pair('Cheque no.', String(p.reference));
  }
  const change = (sale.payments ?? []).reduce((n: number, p) => n + (p.changePaise ?? 0), 0);
  if (change > 0) pair('Change returned', inr(change));
  if (sale.owedPaise > 0) pair('Balance due', inr(sale.owedPaise), { bold: true });

  const wy = drawWords(pen, sale, y, tX - L - 24);
  return Math.max(ty, wy) + 18;
}

/** Left of the totals: the amount in words, then what else the customer should know about this bill. */
function drawWords(pen: Pen, sale: SaleView, y: number, wW: number): number {
  const { L, text } = pen;
  let wy = text('Amount in words', L, y, { color: SOFT, size: 8, width: wW });
  wy = text(inWords(sale.totalPaise), L, wy + 2, { bold: true, width: wW });
  // A garment priced Rs 2,625-2,950 (16 Dec): why it is at 18%, as the printed bill says it, in Inventory's words.
  for (const l of sale.lines ?? []) if (l.taxNote) wy = text(l.taxNote, L, wy + 8, { color: SOFT, width: wW });
  if (sale.exchangedFrom) wy = text(`Exchange against ${sale.exchangedFrom.originalInvoiceNo}, credit note ${sale.exchangedFrom.creditNoteNo}.`, L, wy + 8, { color: SOFT, width: wW });
  // Items brought back later (3 Dec: the customer's invoice said nothing of a return).
  for (const r of sale.returns ?? []) {
    wy = text(`Returned: credit note ${r.creditNoteNo}, ${inr(r.totalPaise)} on ${new Date(r.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}.`, L, wy + 8, { color: SOFT, width: wW });
  }
  if (sale.kind === 'KEPT') wy = drawKept(pen, sale, wy, wW);
  if (sale.savedPaise > 0) wy = text(`You saved ${inr(sale.savedPaise)} on this bill.`, L, wy + 8, { bold: true, color: ACCENT, width: wW });
  if (sale.pointsEarned || sale.pointsUsed) {
    const pts = [sale.pointsUsed ? `${sale.pointsUsed} used` : '', sale.pointsEarned ? `${sale.pointsEarned} earned` : '',
      sale.pointsBalanceAfter != null ? `balance ${sale.pointsBalanceAfter}` : ''].filter(Boolean).join(', ');
    wy = text(`Points: ${pts}`, L, wy + 6, { color: SOFT, width: wW });
  }
  return wy;
}

/** A kept order or a credit sale: where it stands, its note, and when to collect. */
function drawKept(pen: Pen, sale: SaleView, wy: number, wW: number): number {
  const { L, text } = pen;
  const writtenOff = (sale.payments ?? []).some((p) => p.status === 'WRITTEN_OFF');
  const status = sale.handoverDuePaise
    ? (sale.owedPaise > 0 ? 'On credit' : writtenOff ? 'Balance written off' : 'Credit paid in full')
    : (sale.fulfilment === 'HANDED_OVER' ? 'Collected' : 'Kept for collection');
  let y = text(status, L, wy + 8, { bold: true, color: ACCENT, width: wW });
  if (sale.note) y = text(sale.note, L, y + 1, { color: SOFT, width: wW });
  if (sale.promisedAt && sale.fulfilment !== 'HANDED_OVER') {
    y = text(`Collect on ${new Date(sale.promisedAt).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}`, L, y + 1, { width: wW });
  }
  return y;
}

/**
 * ---- The shop's own words, the composition declaration and the QR. No reverse-charge line and no
 * signatory block: the owner asked for them off (2 Dec), as on Inventory's own invoice.
 */
function drawFoot(pen: Pen, shop: SaleView['shop'], kind: DocumentKind, receiptUrl: string | null, start: number) {
  const { doc, L, W, BOTTOM, text, rule } = pen;
  let y = start;
  if (y + 110 > BOTTOM) { doc.addPage(); y = 40; }
  rule(y);
  y += 12;
  const notes: string[] = [];
  if (shop.receiptFooter) notes.push(String(shop.receiptFooter));
  if (kind === 'BILL_OF_SUPPLY') notes.push(COMPOSITION_DECLARATION);
  for (const n of notes) y = text(n, L, y, { color: n === shop.receiptFooter ? INK : SOFT, width: W }) + 4;
  y += 10;

  if (receiptUrl) {
    const qr = QRCode.create(receiptUrl, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size, size = 64, cell = size / n;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c)) doc.rect(L + c * cell, y + r * cell, cell + 0.05, cell + 0.05).fill(INK);
    text('This invoice online', L + size + 12, y + 14, { bold: true, size: 8, width: W - size - 12 });
    pen.collect?.push(receiptUrl);
    doc.font('R').fontSize(8).fillColor(ACCENT).text(receiptUrl, L + size + 12, doc.y + 1, { width: W - size - 12, link: receiptUrl, underline: false });
    y += size + 10;
  }
  text('This is a computer-generated invoice.', L, Math.min(y + 4, BOTTOM - 10), { color: SOFT, size: 7.5, width: W, align: 'center' });
}
