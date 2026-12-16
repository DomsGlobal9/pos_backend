/**
 * verify-garment-gst (16 Dec, owner: "fix gst and all") -- readymade garments at the till, end to end: 5% GST if one
 * piece is Rs 2,500 or less before GST, 18% above, decided AFTER every discount, as Inventory decides it; the band
 * note on the bill; Inventory's rule taken from the catalogue only when it is whole; a shop that charges no GST
 * charges none; a return gives back the GST the bill charged. On the LOCAL test database.
 *     npm run verify:garment-gst
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { createReturn } from '../services/returns';
import { slabOf } from '../services/inventory-link/catalogue.service';
import { search, scanIndex, listForManaging } from '../services/items';
import { pdfFor } from '../services/receipts';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, a: unknown, e: unknown) => ok(name, JSON.stringify(a) === JSON.stringify(e), `expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);

async function actorFor(id: string): Promise<Actor> {
  const u = await prisma.user.findFirstOrThrow({ where: { id, clientId: DEV_CLIENT_ID }, select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } } });
  return { kind: 'USER', clientId: DEV_CLIENT_ID, id: u.id, name: u.name, roles: u.roles.map(r => r.role.name), permissions: [...new Set(u.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))] };
}

/** The text of a PDF, read back with a real PDF reader (pypdf), as verify-receipts reads it. */
function pdfText(buf: Buffer): string {
  const file = path.join(os.tmpdir(), `pos-gg-${randomUUID()}.pdf`);
  fs.writeFileSync(file, buf);
  try {
    return execFileSync('python', ['-c', 'import sys\nfrom pypdf import PdfReader\nprint("\\n".join(p.extract_text() for p in PdfReader(sys.argv[1]).pages))', file], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }).replace(/\s+/g, ' ');
  } finally { fs.unlinkSync(file); }
}

async function main() {
  console.log('\nverify-garment-gst\n');
  const { counterId } = await seed();
  const manager = await actorFor('dev-manager');
  const run = randomUUID().slice(0, 6).toUpperCase();
  const settings = await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID }, select: { gstRegistration: true, gstin: true } });
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) throw new Error('dev-shop is connected to an Inventory here: this suite is for a shop on its own.');
  const made: string[] = [];
  const item = async (code: string, price: number, extra: Record<string, unknown>) => {
    const it = await prisma.item.create({ data: { clientId: DEV_CLIENT_ID, code: `${code}-${run}`, name: `${code} ${run}`, pricePaise: price, taxRate: 18, hsn: '6211', cachedQty: 100, ...extra } });
    made.push(it.id);
    return it;
  };
  const SLAB = { taxSlabbed: true, taxLowRate: 5, taxHighRate: 18, taxThresholdPaise: 250_000 };
  let k = 0;
  const sell = (lines: { itemId: string; qty: number; lineDiscountPaise?: number }[], total: number, extra: Record<string, unknown> = {}) =>
    completeSale(manager, { onceKey: `gg-${run}-${++k}`, counterId, lines, payments: [{ method: 'CASH', amountPaise: total }], ...extra } as never).then((r: any) => r.sale);
  const lineOf = (sale: any) => prisma.saleLine.findFirstOrThrow({ where: { saleId: sale.id }, orderBy: { id: 'asc' } });

  try {
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { gstRegistration: 'REGULAR', gstin: settings.gstin ?? '29ABCDE1234F1Z5' } });
    const kurta = await item('KURTA', 300_000, SLAB);
    const band = await item('BAND', 280_000, SLAB);
    const plain = await item('FLAT', 300_000, {});

    console.log('a Rs 3,000 kurta');
    const full = await sell([{ itemId: kurta.id, qty: 1 }], 300_000);
    eq('at its price: 18%', (await lineOf(full)).taxRate, 18);
    const off = await sell([{ itemId: kurta.id, qty: 1 }], 240_000, { billDiscountPaise: 60_000 });
    const offLine = await lineOf(off);
    eq('Rs 600 off the bill takes it to Rs 2,400: 5%, as Inventory charges it', offLine.taxRate, 5);
    eq('...with Rs 114.29 of GST, not Rs 366.10 at 18%', offLine.taxPaise, 11_429);
    const three = await sell([{ itemId: kurta.id, qty: 3 }], 600_000, { billDiscountPaise: 300_000 });
    eq('three on one line, Rs 6,000 after a Rs 3,000 discount: Rs 2,000 a piece, 5% (per piece)', (await lineOf(three)).taxRate, 5);

    console.log('\nin the band (Rs 2,625 to Rs 2,950 including GST)');
    const b = await sell([{ itemId: band.id, qty: 1 }], 280_000);
    const bl = await lineOf(b);
    eq('Rs 2,800: 18%', bl.taxRate, 18);
    ok('...and the bill line keeps Inventory\'s sentence', /priced between ₹2,625 and ₹2,950 including GST, so 18% was charged/.test(bl.taxNote ?? ''), bl.taxNote ?? 'none');
    const shown: any = await (await import('../services/sale')).getSale(manager, b.id);
    const a4 = pdfText((await pdfFor(manager, b.id, 'invoice')).pdf);
    ok('...the PDF bill says why too (full page)', a4.includes('so 18% was charged'), a4.slice(0, 200));
    const slip = pdfText((await pdfFor(manager, b.id, 'slip')).pdf);
    ok('...and the slip PDF, in Rs', slip.includes('so 18% was charged') && slip.includes('Rs 2,625'), slip.slice(0, 200));
    const plainPdf = pdfText((await pdfFor(manager, full.id, 'invoice')).pdf);
    ok('a kurta at 18% because it is above the band: no note on its PDF', !plainPdf.includes('was charged'));
    ok('...the bill as shown carries the note too', JSON.stringify(shown).includes('priced between ₹2,625'));

    console.log('\nwhat it must not touch');
    eq('an item with no rule keeps its one rate, discount or not', (await lineOf(await sell([{ itemId: plain.id, qty: 1 }], 240_000, { billDiscountPaise: 60_000 }))).taxRate, 18);
    const cloth = await item('CLOTH', 3_000, { ...SLAB, soldBy: 'METRE', unitFactor: 100 });   // per centimetre, as cloth is kept: Rs 3,000 a metre
    eq('cloth sold by the metre is never rated per "piece"', (await lineOf(await sell([{ itemId: cloth.id, qty: 100 }], 300_000))).taxRate, 18);

    console.log('\nwhat the till is told (the screen estimates the bill and says how it works with it)');
    const rule = (i: any) => [i?.taxSlabbed, i?.taxLowRate, i?.taxHighRate, i?.taxThresholdPaise];
    const owner = await actorFor('dev-owner');
    eq('a typed search tells the till the kurta\'s rule', rule((await search(manager, `KURTA ${run}`)).items[0]), [true, 5, 18, 250_000]);
    eq('...so does a scan', rule((await search(manager, kurta.code)).items[0]), [true, 5, 18, 250_000]);
    const idx = (await scanIndex(manager)).items;
    eq('...and the scan list kept in the till', rule(idx.find(i => i.id === kurta.id)), [true, 5, 18, 250_000]);
    eq('cloth by the metre is not told it: always its one rate', rule(idx.find(i => i.id === cloth.id)), [false, null, null, null]);
    eq('an item with no rule is not told it', rule(idx.find(i => i.id === plain.id)), [false, null, null, null]);
    const listed = (await listForManaging(owner, { q: run })).items;
    eq('Items shows the kurta as 5% or 18% by price', listed.find(i => i.code === kurta.code)?.taxSlabbed, true);
    eq('...but not the cloth, nor the plain item', [listed.find(i => i.code === cloth.code)?.taxSlabbed, listed.find(i => i.code === plain.code)?.taxSlabbed], [false, false]);

    console.log('\na return gives back what the bill charged');
    const ret: any = await createReturn(manager, off.id, { onceKey: `gg-${run}-ret`, counterId, lines: [{ saleLineId: offLine.id, qty: 1 }], reason: 'Wrong size', refund: { method: 'CASH' } } as never);
    const rl = await prisma.returnLine.findFirstOrThrow({ where: { returnId: ret.creditNote.id } });
    eq('the credit note reverses the 5% the bill charged, not 18%', rl.taxPaise, offLine.taxPaise);

    console.log('\na shop that charges no GST');
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { gstRegistration: 'UNREGISTERED' } });
    eq('no GST on a garment either, whatever its price', (await lineOf(await sell([{ itemId: kurta.id, qty: 1 }], 240_000, { billDiscountPaise: 60_000 }))).taxPaise, 0);
  } finally {
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: settings });
    await prisma.item.updateMany({ where: { id: { in: made } }, data: { active: false } });
  }

  console.log('\nInventory\'s rule, from the catalogue');
  const rule = { perPiece: true, lowRateBps: 500, highRateBps: 1800, thresholdPaise: 250000, onValueBeforeGst: true };
  eq('a stitched item with its whole rule: kept', slabOf({ taxSlabbed: true, taxRule: rule }), { taxSlabbed: true, taxLowRate: 5, taxHighRate: 18, taxThresholdPaise: 250000 });
  const none = { taxSlabbed: false, taxLowRate: null, taxHighRate: null, taxThresholdPaise: null };
  eq('not stitched: no rule, even if one is sent', slabOf({ taxSlabbed: false, taxRule: rule }), none);
  eq('stitched with no rule (an older Inventory): one rate, as before', slabOf({ taxSlabbed: true }), none);
  eq('a rule not per piece: not taken', slabOf({ taxSlabbed: true, taxRule: { ...rule, perPiece: false } }), none);
  eq('a part-percent rate: not taken', slabOf({ taxSlabbed: true, taxRule: { ...rule, lowRateBps: 550 } }), none);
  eq('no threshold: not taken', slabOf({ taxSlabbed: true, taxRule: { ...rule, thresholdPaise: 0 } }), none);
  eq('a high rate under the low: not taken', slabOf({ taxSlabbed: true, taxRule: { ...rule, highRateBps: 300 } }), none);
}

main()
  .catch(e => { console.error(e); failed++; })
  .finally(async () => { console.log(`\n${passed} passed, ${failed} failed\n`); await prisma.$disconnect(); process.exit(failed ? 1 : 0); });
