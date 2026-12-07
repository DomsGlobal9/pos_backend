/**
 * verify-audit-fixes -- the 17 Nov security audit (run pos-run-1) leads, fixed and held.
 *
 *   - a PNG logo that claims to be small but unpacks to hundreds of MB is refused at once
 *   - a "JPEG" logo that is not a JPEG is refused when it is set
 *   - an .xlsx zip that unpacks past 50 MB, or lies about its size, is refused before ExcelJS reads it;
 *     an ordinary sheet still imports
 *   - an item repeated on several lines gets no offer (one quoted line, one basket line)
 *   - two credit sales for one customer at once cannot both slip under the credit limit
 *   - a second Complete for a bill already being saved waits for the first, then gets it back as a replay
 *
 * Local database only. Uses dev-shop (seed-dev) and removes what it makes.
 *
 *     npx ts-node --transpile-only src/scripts/verify-audit-fixes.ts
 */
import { deflateSync, deflateRawSync } from 'zlib';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { pictureOf } from '../services/receipts/pdf';
import { readSheet } from '../services/item-import/parse';
import { setLogo } from '../services/shop/shop.service';
import { completeSale, completeSaleSchema } from '../services/sale';
import { __holdQuote, __forgetQuote } from '../services/inventory-link/quote.service';
import { seed } from './seed-dev';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const outcome = async (p: Promise<any>) => { try { return { ok: true as const, value: await p }; } catch (e: any) { return { ok: false as const, code: e?.details?.code ?? null, message: String(e?.message ?? e) }; } };

async function actorFor(userId: string): Promise<Actor> {
  const user = await prisma.user.findFirstOrThrow({
    where: { id: userId, clientId: DEV_CLIENT_ID },
    select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } }
  });
  return { kind: 'USER', clientId: DEV_CLIENT_ID, id: user.id, name: user.name, roles: user.roles.map(r => r.role.name), permissions: [...new Set(user.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))] };
}

/** A PNG's chunks (the decoder does not check CRCs, so zeros will do). */
function png(w: number, h: number, depth: number, type: number, idat: Buffer): Buffer {
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); return Buffer.concat([len, Buffer.from(t, 'latin1'), d, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = type;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/** A one-entry zip, sizes as declared (CRC zero: the size check never reaches ExcelJS). */
function zip(name: string, data: Buffer, declaredSize: number): Buffer {
  const packed = deflateRawSync(data);
  const n = Buffer.from(name, 'latin1');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(declaredSize, 22); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(declaredSize, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(0, 42);
  const body = Buffer.concat([local, n, packed]);
  const cd = Buffer.concat([central, n]);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, cd, eocd]);
}

async function main() {
  console.log('\nverify-audit-fixes\n');
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const cashier = await actorFor('dev-cashier');

  // ------------------------------------------------------------------ the logo decoder
  console.log('the bill logo');
  {
    // Honest about its size, but 1000 x 1000 at 16-bit RGBA, stuffed with far more data than that needs.
    const stride = 1000 * 8;
    const bomb = png(1000, 1000, 16, 6, deflateSync(Buffer.alloc(1000 * (stride + 1) * 8)));
    const before = process.memoryUsage().rss;
    const t0 = Date.now();
    const pic = pictureOf(bomb);
    ok('a PNG that unpacks past what its size needs is refused', pic === null);
    ok(`...at once (${Date.now() - t0} ms, ${Math.round((process.memoryUsage().rss - before) / 1e6)} MB)`, Date.now() - t0 < 2000);
    ok('a PNG claiming more than 4 megapixels is refused before unpacking', pictureOf(png(4000, 4000, 8, 6, deflateSync(Buffer.alloc(16)))) === null);
    const tiny = png(2, 2, 8, 0, deflateSync(Buffer.from([0, 255, 0, 0, 255, 0])));
    ok('an ordinary small PNG still works', pictureOf(tiny) !== null);
    const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID }, select: { connected: true } });
    if (link?.connected) console.log('  (dev-shop is connected to Inventory: logo is set there -- setLogo check skipped)');
    else {
      const r = await outcome(setLogo(owner, 'data:image/jpeg;base64,' + tiny.toString('base64')));
      ok('a picture sent as JPEG that is not one is refused', !r.ok && /not a JPEG/.test(r.message), JSON.stringify(r).slice(0, 200));
    }
  }

  // ------------------------------------------------------------------ the item import
  console.log('\nthe Excel import');
  {
    const big = zip('xl/media/pad.bin', Buffer.alloc(64 * 1024 * 1024), 64 * 1024 * 1024);
    const r1 = await outcome(readSheet({ name: 'bomb.xlsx', base64: big.toString('base64') }));
    ok(`a ${Math.round(big.length / 1024)} KB file that unpacks to 64 MB is refused`, !r1.ok && /too large inside/.test(r1.message), r1.ok ? 'accepted' : r1.message);
    const liar = zip('xl/worksheets/sheet1.xml', Buffer.alloc(10 * 1024 * 1024), 1000);
    const r2 = await outcome(readSheet({ name: 'liar.xlsx', base64: liar.toString('base64') }));
    ok('a file that says 1 KB but unpacks to 10 MB is refused', !r2.ok, r2.ok ? 'accepted' : r2.message);
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Items');
    sheet.addRow(['Code', 'Name', 'Price', 'GST']);
    sheet.addRow(['AUD-1', 'Audit test item', 499, 5]);
    const real = Buffer.from(await book.xlsx.writeBuffer());
    const r3 = await outcome(readSheet({ name: 'items.xlsx', base64: real.toString('base64') }));
    ok('an ordinary .xlsx still imports', r3.ok && r3.value.rows.length === 1, r3.ok ? JSON.stringify(r3.value).slice(0, 160) : r3.message);
  }

  // ------------------------------------------------------------------ offers on repeated lines
  console.log('\noffers');
  const item = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'COT-011' }, select: { id: true, code: true, pricePaise: true } });
  {
    const quoteId = `audit-q-${Date.now()}`;
    __holdQuote(DEV_CLIENT_ID, {
      quoteId, validUntil: new Date(Date.now() + 600_000).toISOString(), totalPaise: Math.round(item.pricePaise / 2),
      lines: [{ itemCode: item.code, qty: 1, listUnitPaise: item.pricePaise, lineTotalPaise: Math.round(item.pricePaise / 2), offers: [{ offerId: 'off-1', discountPaise: item.pricePaise - Math.round(item.pricePaise / 2) }] }]
    });
    try {
      const input = completeSaleSchema.parse({
        onceKey: `audit-dup-${Date.now()}`, counterId, quoteId,
        lines: [{ itemId: item.id, qty: 1 }, { itemId: item.id, qty: 1 }, { itemId: item.id, qty: 1 }],
        payments: [{ method: 'CASH', amountPaise: item.pricePaise * 3 }]
      });
      const r = await outcome(completeSale(cashier, input));
      const sale = r.ok ? r.value.sale : null;
      ok('one item on three lines gets no offer: sold at the full price', r.ok && sale.discountPaise === 0 && sale.totalPaise === item.pricePaise * 3, r.ok ? JSON.stringify({ d: sale.discountPaise, t: sale.totalPaise }) : r.message);
      ok('...with a note saying why', r.ok && (r.value.notes ?? []).some((n: string) => /more than one line/.test(n)), JSON.stringify(r.ok ? r.value.notes : r.message));
    } finally { __forgetQuote(quoteId); }
  }

  // ------------------------------------------------------------------ credit limit, two at once
  console.log('\ncredit allowed, two sales at once');
  const customer = await prisma.customer.create({ data: { clientId: DEV_CLIENT_ID, phone: `+9199${String(Date.now()).slice(-8)}`, name: 'Audit credit test', creditLimitPaise: item.pricePaise } });
  try {
    const mk = (n: number) => completeSaleSchema.parse({ onceKey: `audit-credit-${n}-${Date.now()}`, counterId, customerId: customer.id, payLater: true, lines: [{ itemId: item.id, qty: 1 }], payments: [] });
    const [a, b] = await Promise.all([outcome(completeSale(cashier, mk(1))), outcome(completeSale(cashier, mk(2)))]);
    const results = [a, b].map(r => (r.ok ? 'SOLD' : r.code));
    ok('only one gets the credit; the other needs a manager', results.filter(x => x === 'SOLD').length === 1 && results.includes('APPROVAL_REQUIRED'), results.join(','));
  } finally {
    const sales = await prisma.sale.findMany({ where: { customerId: customer.id }, select: { id: true } });
    for (const s of sales) {
      await prisma.payment.deleteMany({ where: { saleId: s.id } });
      await prisma.saleLine.deleteMany({ where: { saleId: s.id } });
      await prisma.approval.deleteMany({ where: { saleId: s.id } }).catch(() => {});
    }
    await prisma.sale.deleteMany({ where: { customerId: customer.id } }).catch(() => {});
    await prisma.customer.delete({ where: { id: customer.id } }).catch(() => {});
  }

  // ------------------------------------------------------------------ one Complete per bill
  console.log('\nthe same bill sent twice at once');
  {
    const input = completeSaleSchema.parse({ onceKey: `audit-twice-${Date.now()}`, counterId, lines: [{ itemId: item.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item.pricePaise }] });
    const [a, b] = await Promise.all([outcome(completeSale(cashier, input)), outcome(completeSale(cashier, input))]);
    const both = [a, b].map(r => (r.ok ? (r.value.replayed ? 'REPLAY' : 'SOLD') : r.code));
    ok('one is saved, the other waits and gets the same bill back', a.ok && b.ok && a.value.sale.id === b.value.sale.id && both.includes('SOLD') && both.includes('REPLAY'), both.join(','));
    const again = await outcome(completeSale(cashier, input));
    ok('afterwards the same key gets the saved bill back', again.ok && again.value.replayed === true);
  }

  // ------------------------------------------------------------------ "made offline" is seen
  console.log('\na sale marked "made offline" over the cash limit');
  {
    const qty = Math.ceil(20_000_000 / item.pricePaise);
    const input = completeSaleSchema.parse({
      onceKey: `audit-offline-${Date.now()}`, counterId, madeOfflineAt: new Date(Date.now() - 60_000).toISOString(),
      lines: [{ itemId: item.id, qty }], payments: [{ method: 'CASH', amountPaise: item.pricePaise * qty }]
    });
    const r = await outcome(completeSale(owner, input));
    if (!r.ok) ok('(the offline sale was recorded)', false, r.message);
    else {
      ok('it still stands -- a sale made offline has happened', r.value.sale.totalPaise >= 20_000_000);
      await new Promise(res => setTimeout(res, 200));
      const seen = await prisma.auditLog.findFirst({ where: { clientId: DEV_CLIENT_ID, action: 'sale.offline_cash_over_limit', subject: r.value.sale.invoiceNo }, select: { id: true } });
      ok('...and the owner sees it in the activity log', !!seen);
    }
  }

  // ------------------------------------------------------------------ erasure reaches every copy
  console.log('\nforgetting a customer reaches every copy');
  {
    const digits = '97' + String(Date.now()).slice(-8);
    const person = await prisma.customer.create({ data: { clientId: DEV_CLIENT_ID, phone: `+91${digits}`, name: 'Erase me test' } });
    const voucher = await prisma.voucherSale.create({ data: { clientId: DEV_CLIENT_ID, code: `GV-ER${Date.now().toString(36).slice(-4).toUpperCase()}-TEST`, amountPaise: 100000, payments: [], expiresAt: new Date(Date.now() + 86_400_000), buyerName: 'Erase me test', buyerPhone: `${digits.slice(0, 5)} ${digits.slice(5)}`, onceKey: `audit-erase-${Date.now()}` } });
    const parked = await prisma.heldBill.create({ data: { clientId: DEV_CLIENT_ID, counterId, label: 'Erase me test', payload: { lines: [], customer: { id: person.id, name: 'Erase me test', phone: `+91${digits}` } } } });
    try {
      const { eraseHere } = await import('../services/inventory-link/erasures.service');
      const how = await eraseHere(DEV_CLIENT_ID, { id: 'audit', phone: `+91${digits}`, erasedAt: new Date(Date.now() + 1000).toISOString() });
      ok('the customer is erased', how === 'ERASED', how);
      const v = await prisma.voucherSale.findUniqueOrThrow({ where: { id: voucher.id }, select: { buyerName: true, buyerPhone: true } });
      ok('a gift voucher they bought no longer has their name or number (typed with a space)', v.buyerName === null && v.buyerPhone === null, JSON.stringify(v));
      const h = await prisma.heldBill.findUniqueOrThrow({ where: { id: parked.id }, select: { label: true, payload: true } });
      ok('a parked bill no longer names them', (h.payload as any)?.customer === null && h.label === 'Parked bill', JSON.stringify(h));
    } finally {
      await prisma.voucherSale.delete({ where: { id: voucher.id } }).catch(() => {});
      await prisma.heldBill.delete({ where: { id: parked.id } }).catch(() => {});
      await prisma.customer.delete({ where: { id: person.id } }).catch(() => {});
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
