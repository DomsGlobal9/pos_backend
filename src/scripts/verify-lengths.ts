/**
 * verify-lengths -- selling cloth by the metre (16 Nov; Inventory handout POS-Till-Sell-By-Metre.md).
 * A metre item's qty is centimetres and its price per centimetre: 2.25 m at Rs 450/m is 225 x 450.
 * Lengths go in steps of the smallest cut; the bill, receipt, event and credit note say metres.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-lengths.ts
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale, getSale } from '../services/sale';
import { createReturn, eligibility } from '../services/returns';
import { search } from '../services/items';
import { receiptDocument } from '../services/receipts';
import { toInventory } from '../services/inventory-link/wire';
import { itemSales, report } from '../services/reports';
import { salesXlsx } from '../services/exports';
import ExcelJS from 'exceljs';
import { seed } from './seed-dev';
import { todayString, dayRange } from '../services/day-close';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
async function refused(name: string, run: () => unknown, expect: RegExp, code?: string) {
  try { await run(); failed++; console.error(`  FAIL  ${name}\n          it was allowed, and should not have been`); }
  catch (error: any) { ok(name, expect.test(error.message ?? '') && (!code || error.details?.code === code), `message was: ${error.message} (${error.details?.code})`); }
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

async function main() {
  console.log('\nverify-lengths\n');
  const { counterId } = await seed();
  const cashier = await actorFor('dev-cashier');
  const manager = await actorFor('dev-manager');
  const run = randomUUID().slice(0, 5).toUpperCase();

  // A cloth as the catalogue brings it: Rs 450 a metre is 450 paise a centimetre, cut in 25 cm steps.
  const silk = await prisma.item.create({ data: {
    clientId: DEV_CLIENT_ID, code: `SILK-${run}`, name: `Maroon silk ${run}`, pricePaise: 450, taxRate: 5, hsn: '5007',
    soldBy: 'METRE', unitFactor: 100, minCut: 25, cachedQty: 2275, cachedQtyAt: new Date()
  } });
  const saree = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, active: true, soldBy: 'PIECE', pricePaise: { gt: 0 } } });

  // ---- the till finds it -----------------------------------------------------------------
  const found = (await search(cashier, silk.code)).items.find(i => i.id === silk.id);
  eq('found with its unit: metres, 100 cm each, 25 cm steps', found?.unit, { soldBy: 'METRE', short: 'm', factor: 100, minCut: 25 });
  eq('its stock in cm (2275 = 22.75 m) and price per cm', [found?.availableQty, found?.pricePaise], [2275, 450]);
  eq('a piece has no unit', (await search(cashier, saree.code)).items.find(i => i.id === saree.id)?.unit, null);

  // ---- a bill ---------------------------------------------------------------------------
  const lineTotal = 225 * 450;
  // The bill's total is rounded to the rupee (Rs 1,512.50 is Rs 1,513), and that is what is paid.
  const rounded = (p: number) => Math.round(p / 100) * 100;
  const sale = (await completeSale(cashier, {
    onceKey: `len-${run}`, counterId,
    lines: [{ itemId: silk.id, qty: 225 }, { itemId: saree.id, qty: 1 }],
    payments: [{ method: 'CASH', amountPaise: rounded(lineTotal + saree.pricePaise) }]
  } as any)).sale;
  const bill = await getSale(cashier, sale.id) as any;
  const cloth = bill.lines.find((l: any) => l.itemId === silk.id);
  eq('2.25 m: 225 cm x 450 paise = Rs 1,012.50, the same arithmetic as pieces', [cloth?.qty, cloth?.unitPricePaise, cloth?.lineTotalPaise], [225, 450, lineTotal]);
  eq('and the line keeps how it was sold', [cloth?.soldBy, cloth?.unitFactor], ['METRE', 100]);
  eq('cloth and a saree on one bill', bill.lines.length, 2);

  const text = receiptDocument(bill).map((l: any) => l.left ?? l.text ?? '').join('\n');
  ok('the receipt reads "2.25 m x Rs 450 / m"', /2\.25 m x Rs\.? ?450(\.00)? \/ m/.test(text), text.split('\n').filter(l => /m x|x Rs/.test(l)).join(' | '));
  ok('and the saree as before, "1 x"', /\n  1 x /.test(text));

  const event = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, eventType: 'sale.completed', invoiceNo: sale.invoiceNo } });
  const wire = toInventory('sale.completed', event.payload) as any;
  const sent = wire.lines.find((l: any) => l.itemCode === silk.code);
  eq('Inventory is sent qty in cm and the price per cm, as its handout asks', [sent?.qty, sent?.unitPricePaise, sent?.lineTotalPaise], [225, 450, lineTotal]);

  await refused('2.30 m is not a step of 25 cm: refused, naming the two nearest', () => completeSale(cashier, {
    onceKey: `len-${run}-bad`, counterId, lines: [{ itemId: silk.id, qty: 230 }], payments: [{ method: 'CASH', amountPaise: rounded(230 * 450) }]
  } as any), /cut in steps of 0\.25 m: 2\.25 m or 2\.50 m, not 2\.30 m/, 'NOT_A_STEP');

  // ---- returns --------------------------------------------------------------------------
  const info = await eligibility(manager, sale.id) as any;
  const back = info.lines.find((l: any) => l.saleLineId === cloth.id);
  eq('the return screen gets the unit and cm amounts', [back?.unit?.soldBy, back?.unit?.minCut, back?.remainingQty], ['METRE', 25, 225]);
  await refused('30 cm back is not a step', () => createReturn(manager, sale.id, { onceKey: `len-${run}-r0`, lines: [{ saleLineId: cloth.id, qty: 30 }], reason: 'Too much', refund: { method: 'CASH' } } as any), /steps of 0\.25 m/, 'NOT_A_STEP');
  const r1 = await createReturn(manager, sale.id, { onceKey: `len-${run}-r1`, lines: [{ saleLineId: cloth.id, qty: 100 }], reason: 'Too much', refund: { method: 'CASH' } } as any) as any;
  eq('1 m back: 100 cm, Rs 450', r1?.creditNote?.lines?.[0]?.amountPaise ?? (await prisma.returnLine.findFirst({ where: { saleLineId: cloth.id } }))?.amountPaise, 45000);
  await refused('more than is left, said in metres', () => createReturn(manager, sale.id, { onceKey: `len-${run}-r2`, lines: [{ saleLineId: cloth.id, qty: 150 }], reason: 'x', refund: { method: 'CASH' } } as any), /Only 1\.25 m of .* can still come back\. 1\.00 m already has\./);

  // ---- cut cloth the owner does not take back (Inventory's unit.returnable, 16 Nov) ------
  const kept = await prisma.item.create({ data: {
    clientId: DEV_CLIENT_ID, code: `KEPT-${run}`, name: `Cut georgette ${run}`, pricePaise: 300, taxRate: 5, hsn: '5407',
    soldBy: 'METRE', unitFactor: 100, minCut: 25, cutReturnable: false
  } });
  const keptSale = (await completeSale(cashier, {
    onceKey: `len-${run}-kept`, counterId, lines: [{ itemId: kept.id, qty: 200 }], payments: [{ method: 'CASH', amountPaise: rounded(200 * 300) }]
  } as any)).sale;
  const keptLine = (await getSale(cashier, keptSale.id) as any).lines[0];
  const keptInfo = (await eligibility(manager, keptSale.id) as any).lines[0];
  eq('the return screen is told it cannot come back', keptInfo?.unit?.returnable, false);
  await refused('a return of it is refused at the till, saying how to allow it', () => createReturn(manager, keptSale.id, {
    onceKey: `len-${run}-kept-r`, lines: [{ saleLineId: keptLine.id, qty: 200 }], reason: 'Changed mind', refund: { method: 'CASH' }
  } as any), /Cut cloth cannot be returned: .*tick "Cut cloth can be returned" on the product in Inventory/, 'NOT_RETURNABLE');
  eq('the silk, not said either way, still comes back (Inventory decides)', back?.unit?.returnable, true);

  // ---- room for long lengths ------------------------------------------------------------
  const long = (await completeSale(cashier, {
    onceKey: `len-${run}-long`, counterId, lines: [{ itemId: silk.id, qty: 12000 }], payments: [{ method: 'CASH', amountPaise: rounded(12000 * 450) }]
  } as any)).sale;
  ok('120 m on one line fits (the old cap was 9,999)', !!long?.id);

  // ---- step 2: reports and the accountant's export ---------------------------------------
  // The shop's date, not UTC's: after midnight in India UTC is still on yesterday.
  const today = todayString();
  const items = await itemSales(manager, { from: today, to: today });
  const row = items.items.find((r: any) => r.code === silk.code);
  eq('item-wise: cloth in cm with its unit (225 + 12000 sold, 100 back)', [row?.soldQty, row?.returnedQty, row?.netQty, row?.unit?.short], [12225, 100, 12125, 'm']);
  ok('the pieces total leaves cloth out; cloth has its own total in metres', items.totals.soldQty === items.items.filter((r: any) => !r.unit).reduce((n: number, r: any) => n + r.soldQty, 0)
    && items.lengths.some((u: any) => u.soldBy === 'METRE' && u.soldQty >= 12225));
  const rep = await report(manager, { from: today, to: today } as any) as any;
  const top = rep.topProducts.find((t: any) => t.code === silk.code);
  // Top products keeps ten. On a database other runs have sold into today, ten pricier things may outrank the cloth:
  // then it is rightly not there. When it is there, it carries its unit (7 Dec: stopped depending on today's ranking).
  const ranked = rep.topProducts.every((t: any, i: number, a: any[]) => i === 0 || a[i - 1].netPaise >= t.netPaise);
  const outranked = !top && rep.topProducts.length === 10 && (row?.netPaise ?? 0) <= rep.topProducts[9].netPaise;
  ok('top products: cloth with its unit (or rightly outranked by ten others), ranked by money',
    ranked && (top ? top.unit?.short === 'm' : outranked), JSON.stringify({ unit: top?.unit, outranked, clothNet: row?.netPaise }));

  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await salesXlsx(manager, today, today) as any);
  const hsnRows: any[] = [];
  book.getWorksheet('HSN summary')?.eachRow((r, n) => { if (n > 1) hsnRows.push(r.values); });
  const mtr = hsnRows.filter(v => v[2] === '5007' && v[4] === 'MTR');
  // What the books hold for cloth under 5007 today, sold less returned, in metres.
  const cm = (await prisma.saleLine.aggregate({ where: { hsn: '5007', soldBy: 'METRE', sale: { clientId: DEV_CLIENT_ID, createdAt: { gte: dayRange(today).start } } }, _sum: { qty: true } }))._sum.qty ?? 0;
  const cmBack = (await prisma.returnLine.aggregate({ where: { saleLine: { hsn: '5007', soldBy: 'METRE' }, returnRow: { clientId: DEV_CLIENT_ID, createdAt: { gte: dayRange(today).start } } }, _sum: { qty: true } }))._sum.qty ?? 0;
  ok('GST HSN summary: cloth is its own MTR row, in metres', mtr.length === 1 && Math.abs(mtr[0][5] - (cm - cmBack) / 100) < 0.001, JSON.stringify({ rows: mtr, expected: (cm - cmBack) / 100 }));
  ok('and never added to the pieces (NOS) under the same HSN', hsnRows.filter(v => v[2] === '5007' && v[4] === 'NOS').every(v => Number.isInteger(v[5])));
  const itemRows: any[] = [];
  book.getWorksheet('Items sold')?.eachRow((r, n) => { if (n > 1) itemRows.push(r.values); });
  const xr = itemRows.find(v => v[1] === silk.code);
  eq('Items sold sheet: cloth in metres, saying so', [xr?.[6], xr?.[7], xr?.[9], xr?.[11]], ['m', 122.25, 1, 121.25]);

  // Its cloth off again, so suites that sell "any item" never pick a length by mistake.
  await prisma.item.updateMany({ where: { id: { in: [silk.id, kept.id] } }, data: { active: false } });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
