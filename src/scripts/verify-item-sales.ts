/**
 * verify-item-sales -- every item sold in a period (28 Oct): pieces and value sold, back on credit
 * notes, net, what is left now; a design's colours and sizes added up by group; the Excel sheet.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-item-sales.ts
 */
import { randomUUID } from 'crypto';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { createReturn } from '../services/returns';
import { saveItem } from '../services/item-import';
import { itemSales } from '../services/reports';
import { salesXlsx } from '../services/exports';
import { todayString } from '../services/day-close';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
async function refused(name: string, run: () => unknown, expect: RegExp) {
  try { await run(); failed++; console.error(`  FAIL  ${name}\n          it was allowed, and should not have been`); }
  catch (error: any) { ok(name, expect.test(error.message ?? ''), `message was: ${error.message}`); }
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
  console.log('\nverify-item-sales\n');
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const manager = await actorFor('dev-manager');
  const cashier = await actorFor('dev-cashier');
  const run = randomUUID().slice(0, 5).toUpperCase();
  const group = `KAN-${run}`;
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });

  await saveItem(owner, { code: `${group}-R`, name: `Kanchi ${run}`, colour: 'Red', size: 'Free', group, price: '2000', gst: '5', qty: '10' });
  await saveItem(owner, { code: `${group}-G`, name: `Kanchi ${run}`, colour: 'Green', size: 'Free', group, price: '2000', gst: '5', qty: '10' });
  const red = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code: `${group}-R` } } });
  const green = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code: `${group}-G` } } });

  const s1 = await completeSale(cashier, { onceKey: `is-${run}-1`, counterId, lines: [{ itemId: red.id, qty: 3 }], payments: [{ method: 'CASH', amountPaise: 600000 }] } as any);
  await completeSale(cashier, { onceKey: `is-${run}-2`, counterId, lines: [{ itemId: green.id, qty: 2 }, { itemId: red.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 600000 }] } as any);
  const redLine = s1.sale.lines.find((l: any) => l.itemId === red.id)!;
  await createReturn(manager, s1.sale.id, { onceKey: `is-${run}-r`, lines: [{ saleLineId: redLine.id, qty: 1 }], reason: 'Does not suit', refund: { method: 'CASH' } } as any);

  const today = todayString();
  const r = await itemSales(owner, { from: today, to: today });
  const rr = r.items.find(i => i.code === `${group}-R`);
  const gg = r.items.find(i => i.code === `${group}-G`);
  eq('red: 4 sold, 1 back, 3 net, 7 left on the shelf', [rr?.soldQty, rr?.returnedQty, rr?.netQty, rr?.leftNow, rr?.colour, rr?.size, rr?.group], [4, 1, 3, 7, 'Red', 'Free', group]);
  eq('value as billed: 4 x 2000 sold, 2000 back, 6000 net', [rr?.soldPaise, rr?.returnedPaise, rr?.netPaise], [800000, 200000, 600000]);
  eq('green: 2 sold, none back, 8 left', [gg?.soldQty, gg?.returnedQty, gg?.netQty, gg?.leftNow], [2, 0, 2, 8]);
  const g = r.groups.find(x => x.group === group);
  eq('the design adds up by group: 2 colours, 5 pieces, 10,000', [g?.items, g?.netQty, g?.netPaise], [2, 5, 1000000]);
  ok('best sellers first: red above green', r.items.indexOf(rr!) < r.items.indexOf(gg!));
  // Money adds everything; the pieces total adds pieces only -- cloth (16 Nov) has its own total in metres.
  ok('totals are the rows added up', r.totals.netPaise === r.items.reduce((n, i) => n + i.netPaise, 0) && r.totals.soldQty === r.items.filter(i => !i.unit).reduce((n, i) => n + i.soldQty, 0));

  const yesterday = new Date(Date.now() - 86_400_000 * 3).toISOString().slice(0, 10);
  const before = await itemSales(owner, { from: yesterday, to: yesterday });
  ok('a period with none of these sales does not list them', !before.items.some(i => i.code?.startsWith(group)));
  await refused('a cashier cannot see item-wise sales', () => itemSales(cashier, { from: today, to: today }), /owner and managers/);
  ok('a manager can', (await itemSales(manager, { from: today, to: today })).items.length > 0);
  await refused('the end before the start', () => itemSales(owner, { from: today, to: yesterday }), /before the start/);

  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await salesXlsx(owner, today, today) as any);
  const sheet = book.getWorksheet('Items sold');
  const rows: any[] = [];
  sheet?.eachRow((row, n) => { if (n > 1) rows.push(row.values); });
  const redRow = rows.find(v => v[1] === `${group}-R`);
  ok('the Excel export has an "Items sold" sheet with the same figures', !!sheet && !!redRow && redRow[6] === 'pcs' && redRow[7] === 4 && redRow[9] === 1 && redRow[11] === 3 && redRow[12] === 6000, JSON.stringify(redRow));
  // Then, when cloth sold, a total for it in metres below the Total.
  ok('ending in a Total row', rows.some(v => v[2] === 'Total') && rows.slice(rows.findIndex(v => v[2] === 'Total') + 1).every(v => /^Of which by the/.test(v[2])));

  await prisma.item.updateMany({ where: { id: { in: [red.id, green.id] } }, data: { active: false } });
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: true } });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
