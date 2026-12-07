/**
 * verify-store-credit -- the customer's store credit on its own (3 Dec): given back on a return,
 * spent on a bill, never below zero even when two tills spend it at the same moment, and a ledger
 * that always adds up to the balance and names the paper behind every change.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-store-credit.ts
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { createReturn } from '../services/returns';
import { saveItem } from '../services/item-import';
import { findOrCreate } from '../services/customers';
import { addCredit, spendCredit, history } from '../services/store-credit';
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
    ok(name, expect.test(error.message ?? '') && (!code || error.details?.code === code), `message was: ${error.message} (${error.details?.code})`);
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
  console.log('\nverify-store-credit\n');
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const manager = await actorFor('dev-manager');
  const cashier = await actorFor('dev-cashier');
  const run = randomUUID().slice(0, 5).toUpperCase();
  const key = (s: string) => `sc-${run}-${s}`;
  // A shop with no Inventory spends its own store credit (Inventory holds it for a connected shop).
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });

  await saveItem(owner, { code: `SC-${run}`, name: `Credit test ${run}`, price: '1000', gst: '0', qty: '50' });
  const item = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code: `SC-${run}` } } });
  const { customer } = await findOrCreate(cashier, { phone: '8' + String(Date.now()).slice(-9), name: `Credit ${run}` });
  const balance = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).storeCreditPaise;
  const ledgerSum = async () => (await prisma.storeCreditEntry.aggregate({ where: { customerId: customer.id }, _sum: { amountPaise: true } }))._sum.amountPaise ?? 0;
  const sell = (k: string, payments: any[], customerId: string | null = customer.id) =>
    completeSale(cashier, { onceKey: key(k), counterId, customerId: customerId ?? undefined, lines: [{ itemId: item.id, qty: 1 }], payments } as any);

  console.log('none yet');
  eq('a new customer starts with none', await balance(), 0);
  await refused('paying with credit they do not have: said plainly', () => sell('none', [{ method: 'CREDIT', amountPaise: 100000 }]),
    /no store credit left/, 'NOT_ENOUGH_CREDIT');
  await refused('credit with no customer on the bill: asked for first', () => sell('nobody', [{ method: 'CREDIT', amountPaise: 100000 }], null),
    /Add the customer to the bill first/, 'CUSTOMER_REQUIRED');
  eq('a refused bill took nothing and wrote nothing', [await balance(), (await history(owner, customer.id)).length], [0, 0]);

  console.log('\ngiven back on a return');
  const bought = await sell('bought', [{ method: 'CASH', amountPaise: 100000 }]);
  const ret = await createReturn(manager, bought.sale.id, {
    onceKey: key('ret'), counterId, lines: [{ saleLineId: bought.sale.lines[0].id, qty: 1 }], reason: 'Wrong size', refund: { method: 'STORE_CREDIT' }
  } as any);
  eq('the whole return becomes credit', await balance(), 100000);
  const h1 = await history(owner, customer.id);
  eq('the ledger names the credit note behind it', h1.map(e => [e.amountPaise, e.balanceAfterPaise, e.documentKind, e.documentNo]),
    [[100000, 100000, 'CREDIT_NOTE', ret.creditNote.creditNoteNo]]);

  console.log('\nspent on a bill');
  const part = await sell('part', [{ method: 'CREDIT', amountPaise: 40000 }, { method: 'CASH', amountPaise: 60000 }]);
  eq('part of it, the rest in cash', await balance(), 60000);
  const h2 = await history(owner, customer.id);
  eq('newest first, the invoice named, the balance after it', [h2[0].amountPaise, h2[0].balanceAfterPaise, h2[0].documentKind, h2[0].documentNo],
    [-40000, 60000, 'INVOICE', part.sale.invoiceNo]);
  await refused('more than is left: the real balance in the message', () => sell('over', [{ method: 'CREDIT', amountPaise: 100000 }]),
    /has only ₹600 of store credit/, 'NOT_ENOUGH_CREDIT');
  eq('...and nothing was taken', await balance(), 60000);

  console.log('\ntwo tills, the same credit, the same moment');
  const both = await Promise.allSettled([
    sell('race-a', [{ method: 'CREDIT', amountPaise: 60000 }, { method: 'CASH', amountPaise: 40000 }]),
    sell('race-b', [{ method: 'CREDIT', amountPaise: 60000 }, { method: 'CASH', amountPaise: 40000 }])
  ]);
  eq('exactly one of them gets it', both.map(b => b.status).sort(), ['fulfilled', 'rejected']);
  const lost: any = both.find(b => b.status === 'rejected');
  ok('the other is told there is none left', /no store credit left|has only/.test(lost?.reason?.message ?? ''), lost?.reason?.message);
  eq('never below zero', await balance(), 0);
  eq('the losing bill was not made at all', await prisma.sale.count({ where: { clientId: DEV_CLIENT_ID, customerId: customer.id } }), 3);

  console.log('\nthe ledger');
  eq('it always adds up to the balance', await ledgerSum(), await balance());
  const before = await prisma.storeCreditEntry.count({ where: { customerId: customer.id } });
  await prisma.$transaction(async tx => {
    eq('nothing given: the balance as it is', await addCredit(tx, owner, customer.id, 0, {}), 0);
    eq('nothing spent: the balance as it is', await spendCredit(tx, owner, customer.id, 0, {}), 0);
  });
  eq('...and no empty rows in the ledger', await prisma.storeCreditEntry.count({ where: { customerId: customer.id } }), before);
  eq('another shop sees none of it', (await history({ ...owner, clientId: 'some-other-shop' }, customer.id)).length, 0);
  await refused('another shop cannot give this customer credit', () => prisma.$transaction(tx => addCredit(tx, { ...owner, clientId: 'some-other-shop' }, customer.id, 500, {})),
    /customer was not found/);
  eq('...and the balance did not move', await balance(), 0);

  console.log('\npaid out in money, at the till (3 Dec)');
  {
    const { payOutCredit } = await import('../services/store-credit');
    const { open: openShift, move, cashFigures } = await import('../services/shifts');
    await prisma.$transaction(tx => addCredit(tx, manager, customer.id, 50000, {}));
    const k = (n: string) => `po-${run}-${n}`;
    await refused('a cashier cannot pay credit out as money', () => payOutCredit(cashier, customer.id, { amountPaise: 10000, method: 'UPI', reference: '123456789012', onceKey: k('c') }),
      /A manager pays store credit out/, 'NOT_PERMITTED');
    await refused('UPI needs the reference of the money sent', () => payOutCredit(manager, customer.id, { amountPaise: 10000, method: 'UPI', onceKey: k('u0') }),
      /UPI reference/, 'REFERENCE_REQUIRED');
    await refused('not more than they have', () => payOutCredit(manager, customer.id, { amountPaise: 60000, method: 'UPI', reference: '123456789012', onceKey: k('u9') }),
      /has only ₹500 of store credit/, 'NOT_ENOUGH_CREDIT');
    const upi = await payOutCredit(manager, customer.id, { amountPaise: 20000, method: 'UPI', reference: '123456789012', onceKey: k('u1') });
    eq('Rs 200 out by UPI: Rs 300 left', [upi.paidOutPaise, upi.balancePaise, await balance()], [20000, 30000, 30000]);
    const again = await payOutCredit(manager, customer.id, { amountPaise: 20000, method: 'UPI', reference: '123456789012', onceKey: k('u1') });
    eq('the same press again pays nothing more', [again.replayed, await balance()], [true, 30000]);
    eq('the card says what it was', (await history(owner, customer.id))[0]?.note, 'Paid out in UPI');
    // The same press twice at the same moment: one pay-out, and both answers say so (3 Dec hunt).
    const twice = await Promise.allSettled([1, 2].map(() => payOutCredit(manager, customer.id, { amountPaise: 5000, method: 'UPI', reference: '123456789013', onceKey: k('dbl') })));
    eq('a double press at once: both answered, Rs 50 paid out once', [twice.map(t => t.status), await balance()], [['fulfilled', 'fulfilled'], 25000]);
    await prisma.$transaction(tx => addCredit(tx, manager, customer.id, 5000, {}));
    eq('UPI does not touch the drawer', await prisma.cashMovement.count({ where: { onceKey: `payout:${k('u1')}` } }), 0);
    // Cash: from the drawer open at the counter.
    const hasShift = await prisma.shift.findFirst({ where: { clientId: DEV_CLIENT_ID, counterId, closedAt: null } });
    if (!hasShift) await openShift(manager, { counterId, openingCashPaise: 0 });
    // The drawer must hold it (3 Dec hunt): empty the drawer, then the pay-out is refused, nothing written.
    const shiftNow = await prisma.shift.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, counterId, closedAt: null } });
    const inDrawer = (await cashFigures(prisma, shiftNow.id, shiftNow.openingCashPaise)).expectedPaise;
    if (inDrawer > 0) await move(manager, { counterId, direction: 'OUT', amountPaise: inDrawer, reason: 'Banked by the test', onceKey: k('bank') } as any);
    await refused('cash from an empty drawer: refused, and UPI offered', () => payOutCredit(manager, customer.id, { amountPaise: 30000, method: 'CASH', onceKey: k('c0'), counterId }),
      /drawer should be empty.*UPI/, 'MORE_THAN_DRAWER');
    eq('...nothing paid out, nothing taken from the drawer', [await balance(), await prisma.cashMovement.count({ where: { onceKey: `payout:${k('c0')}` } })], [30000, 0]);
    await move(manager, { counterId, direction: 'IN', amountPaise: 20000, reason: 'Change float', onceKey: k('float') } as any);
    await refused('more than the drawer holds: the drawer figure said to the manager', () => payOutCredit(manager, customer.id, { amountPaise: 30000, method: 'CASH', onceKey: k('c2'), counterId }),
      /Only ₹200 should be in the drawer/, 'MORE_THAN_DRAWER');
    await move(manager, { counterId, direction: 'IN', amountPaise: 10000, reason: 'Change float', onceKey: k('float2') } as any);
    const cash = await payOutCredit(manager, customer.id, { amountPaise: 30000, method: 'CASH', onceKey: k('c1'), counterId });
    eq('with Rs 300 in the drawer, Rs 300 goes out and the drawer expects none', (await cashFigures(prisma, shiftNow.id, shiftNow.openingCashPaise)).expectedPaise, 0);
    const out = await prisma.cashMovement.findUnique({ where: { onceKey: `payout:${k('c1')}` } });
    eq('Rs 300 out in cash: nothing left, and the drawer shows Rs 300 going out', [cash.balancePaise, out?.direction, out?.amountPaise, /Store credit paid out/.test(out?.reason ?? '')], [0, 'OUT', 30000, true]);
    eq('the ledger still adds up to the balance', await ledgerSum(), await balance());
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: true } });
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => { console.error(error); await prisma.$disconnect(); process.exit(1); });
