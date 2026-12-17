/**
 * verify-stock-moves -- a standalone shop's stock book (28 Oct): received, adjusted with a reason,
 * counted; who and why kept for every change; low and out lists; owner only; never for a shop whose
 * stock Inventory keeps.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-stock-moves.ts
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { saveItem } from '../services/item-import';
import { listForManaging } from '../services/items';
import { moveStock, stockHistory, setLowStockAt } from '../services/stock';
import { seed } from './seed-dev';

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
  catch (error: any) {
    const codeOk = !code || error.details?.code === code;
    ok(name, expect.test(error.message ?? '') && codeOk, `message was: ${error.message} / code ${error.details?.code}`);
  }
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
  console.log('\nverify-stock-moves\n');
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const cashier = await actorFor('dev-cashier');
  const manager = await actorFor('dev-manager');
  const run = randomUUID().slice(0, 6).toUpperCase();
  const code = `STK-${run}`;
  const qtyOf = async () => (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code } } })).cachedQty;
  // A shop whose stock Inventory keeps is refused below; this one must be standalone for the rest.
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });

  // ==========================================================================================
  console.log('a new item with a count starts the book');
  // ==========================================================================================
  await saveItem(owner, { code, name: `Stock test saree ${run}`, price: '1500', gst: '5', qty: '3' });
  const book0 = await stockHistory(owner, code);
  eq('the opening count is the first line of its book', [book0.qty, book0.moves.length, book0.moves[0]?.kind, book0.moves[0]?.qtyAfter, book0.moves[0]?.by], [3, 1, 'OPENING', 3, owner.name]);

  // ==========================================================================================
  console.log('\nreceived, adjusted, counted');
  // ==========================================================================================
  const r = await moveStock(owner, code, { kind: 'RECEIVED', qty: 12, note: 'Kanchi Silks bill 4471' });
  eq('a parcel of 12 came in: 3 + 12 = 15', [r.qtyBefore, r.qty, r.delta], [3, 15, 12]);
  const d = await moveStock(owner, code, { kind: 'ADJUSTED', qty: 2, reason: 'DAMAGED', note: 'stained in the window' });
  eq('2 damaged, typed as 2: taken off, not added', [d.qty, d.delta], [13, -2]);
  const f = await moveStock(owner, code, { kind: 'ADJUSTED', qty: 1, reason: 'FOUND' });
  eq('1 found in the back: added', [f.qty, f.delta], [14, 1]);
  const c = await moveStock(owner, code, { kind: 'COUNTED', qty: 11 });
  eq('counted 11 on the shelf: the till works out -3', [c.qtyBefore, c.qty, c.delta], [14, 11, -3]);
  const book = await stockHistory(owner, code);
  eq('the book, newest first: counted, found, damaged, received, opening', book.moves.map(m => m.kind + (m.reason ? `:${m.reason}` : '')), ['COUNTED', 'ADJUSTED:FOUND', 'ADJUSTED:DAMAGED', 'RECEIVED', 'OPENING']);
  ok('each line says before, after, why and who', book.moves[2].qtyBefore === 15 && book.moves[2].qtyAfter === 13 && book.moves[2].reasonLabel === 'Damaged' && book.moves[2].note === 'stained in the window' && book.moves[3].note === 'Kanchi Silks bill 4471');
  const audit = await prisma.auditLog.findMany({ where: { clientId: DEV_CLIENT_ID, subject: code, action: { startsWith: 'stock.' } } });
  eq('and each is in the activity log', audit.map(a => a.action).sort(), ['stock.adjusted', 'stock.adjusted', 'stock.counted', 'stock.received']);

  // ==========================================================================================
  console.log('\nwhat is refused');
  // ==========================================================================================
  await refused('a cashier cannot change stock', () => moveStock(cashier, code, { kind: 'RECEIVED', qty: 1 }), /owner/, 'NOT_PERMITTED');
  await refused('nor can a manager (the item list is the owner\'s)', () => moveStock(manager, code, { kind: 'RECEIVED', qty: 1 }), /owner/, 'NOT_PERMITTED');
  await refused('received 0', () => moveStock(owner, code, { kind: 'RECEIVED', qty: 0 }), /how many pieces came in/, 'BAD_QTY');
  await refused('half a piece', () => moveStock(owner, code, { kind: 'RECEIVED', qty: 1.5 }), /whole number/, 'BAD_QTY');
  await refused('a count below nothing', () => moveStock(owner, code, { kind: 'COUNTED', qty: -1 }), /below nothing/, 'BAD_QTY');
  await refused('an adjustment with no reason', () => moveStock(owner, code, { kind: 'ADJUSTED', qty: -1 }), /Say why/, 'BAD_REASON');
  await refused('"other" with no words', () => moveStock(owner, code, { kind: 'ADJUSTED', qty: -1, reason: 'OTHER' }), /few words/, 'NOTE_NEEDED');
  await refused('"found" taking pieces off', () => moveStock(owner, code, { kind: 'ADJUSTED', qty: -1, reason: 'FOUND' }), /added/, 'BAD_QTY');
  await refused('an item that is not there', () => moveStock(owner, 'NO-SUCH-CODE', { kind: 'RECEIVED', qty: 1 }), /No item/);
  eq('nothing refused moved the count', await qtyOf(), 11);
  await prisma.inventoryLink.upsert({ where: { clientId: DEV_CLIENT_ID }, update: { connected: true }, create: { clientId: DEV_CLIENT_ID, connected: true, baseUrl: 'http://127.0.0.1:1', keyCipher: 'x', keyPrefix: 'x' } });
  await refused('a shop whose stock Inventory keeps is sent there', () => moveStock(owner, code, { kind: 'RECEIVED', qty: 1 }), /kept in Inventory/, 'FROM_INVENTORY');
  if (link) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: link.connected } });
  else await prisma.inventoryLink.delete({ where: { clientId: DEV_CLIENT_ID } });

  // ==========================================================================================
  console.log('\nsales go on moving it, and a receive in the same second is not lost');
  // ==========================================================================================
  const item = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code } } });
  await Promise.all([
    moveStock(owner, code, { kind: 'RECEIVED', qty: 10 }),
    completeSale(cashier, { onceKey: `stk-${run}-1`, counterId, lines: [{ itemId: item.id, qty: 2 }], payments: [{ method: 'CASH', amountPaise: item.pricePaise * 2 }] } as any)
  ]);
  eq('11 + 10 received - 2 sold = 19, whichever came first', await qtyOf(), 19);
  const after = await stockHistory(owner, code);
  ok('the book says how many sold since the last change by hand', after.soldSinceLastChange === 0 || after.soldSinceLastChange === 2, String(after.soldSinceLastChange));

  // ==========================================================================================
  console.log('\nlow and out of stock');
  // ==========================================================================================
  await setLowStockAt(owner, 20);
  const low = await listForManaging(owner, { stock: 'low' });
  // Asked by its code: the list shows 200 at most, and a test shop collects more low items than that.
  const mine = await listForManaging(owner, { stock: 'low', q: code });
  ok('with "low" at 20, this item (19 left) is on the low list', mine.items.some(i => i.code === code) && low.lowStockAt === 20 && low.lowCount >= 1);
  await moveStock(owner, code, { kind: 'COUNTED', qty: 0, note: 'sold out' });
  const out = await listForManaging(owner, { stock: 'out' });
  ok('counted 0: on the out list, not the low one', out.items.some(i => i.code === code) && !(await listForManaging(owner, { stock: 'low' })).items.some(i => i.code === code));
  ok('the out list is only items out of stock', out.items.every(i => (i.qty ?? 0) <= 0));
  await refused('a low level of -1 is refused', () => setLowStockAt(owner, -1), /0 to 1000/);
  await refused('a cashier cannot set it', () => setLowStockAt(cashier, 3), /owner/);
  await setLowStockAt(owner, 2);

  // ==========================================================================================
  console.log('\nthe item form, correcting the count');
  // ==========================================================================================
  await saveItem(owner, { code, name: `Stock test saree ${run}`, price: '1500', gst: '5', qty: '6' });
  const last = (await stockHistory(owner, code)).moves[0];
  eq('a count typed on the item form is in the book too', [last.kind, last.qtyBefore, last.qtyAfter], ['ITEM_FORM', 0, 6]);
  await saveItem(owner, { code, name: `Stock test saree ${run}`, price: '1600', gst: '5' });
  eq('a price correction with no count adds nothing to the book', (await stockHistory(owner, code)).moves[0].kind, 'ITEM_FORM');
  eq('and leaves the count alone', await qtyOf(), 6);

  await prisma.item.update({ where: { id: item.id }, data: { active: false } });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
