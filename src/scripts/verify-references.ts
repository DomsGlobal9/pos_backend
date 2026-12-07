/**
 * verify-references -- PLAN-payments Step 1: a UPI or card payment's reference must look real, and
 * one payment cannot pay for two bills.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-references.ts
 *
 * The trick this closes: one UPI screenshot shown for two bills. Everything that must still work is
 * here too -- a retry of the same bill, a payment that never arrived, a sale made offline, and a
 * manager allowing a genuine case.
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { planPayments, resolve, awaitingCheck } from '../services/payments';
import { collect } from '../services/orders';
import { findOrCreate } from '../services/customers';
import { toInventory } from '../services/inventory-link';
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

let utrN = 0;
const utr = () => String(Date.now()).slice(-8) + String(++utrN).padStart(4, '0');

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
  console.log('\nverify-references\n');
  const { counterId } = await seed();
  const cashier = await actorFor('dev-cashier');
  const owner = await actorFor('dev-owner');
  const blouse = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'BLO-101' }, select: { id: true, pricePaise: true } });
  const run = randomUUID().slice(0, 8);
  const key = (n: string) => `ref-${run}-${n}`;
  const ALL = ['CASH', 'UPI', 'CARD'] as any;
  const price = blouse.pricePaise;
  const sell = (actor: Actor, k: string, payments: any[], extra: any = {}) =>
    completeSale(actor, { onceKey: key(k), counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments, ...extra });

  // ==========================================================================================
  console.log('what a reference looks like');
  // ==========================================================================================
  await refused('a UPI reference that is not the 12-digit UTR is refused, in words',
    () => planPayments(price, [{ method: 'UPI', amountPaise: price, reference: 'UPI-1' }], ALL), /12-digit number \(UTR\)/, 'BAD_UPI_REFERENCE');
  eq('typed with spaces, as apps show it, it is kept as 12 digits',
    planPayments(price, [{ method: 'UPI', amountPaise: price, reference: '4123 5678 9012' }], ALL)[0].reference, '412356789012');
  eq('a UPI payment saved as not confirmed needs nothing yet',
    planPayments(price, [{ method: 'UPI', amountPaise: price, unconfirmed: true }], ALL)[0].status, 'NEEDS_CHECKING');
  eq('card: last 4 and the approval code are kept as one reference',
    planPayments(price, [{ method: 'CARD', amountPaise: price, cardLast4: '4321', approvalCode: 'ab12c3' } as any], ALL)[0].reference, '4321/AB12C3');
  await refused('a card with no proper last 4 is refused',
    () => planPayments(price, [{ method: 'CARD', amountPaise: price, cardLast4: '43', approvalCode: 'AB12C3' } as any], ALL), /last 4 digits/, 'BAD_CARD_REFERENCE');
  await refused('a card with no proper approval code is refused',
    () => planPayments(price, [{ method: 'CARD', amountPaise: price, cardLast4: '4321', approvalCode: '12' } as any], ALL), /approval code/, 'BAD_CARD_REFERENCE');
  eq('a sale made offline is never refused for it: the payment waits to be checked',
    planPayments(price, [{ method: 'UPI', amountPaise: price, reference: 'screenshot' }], ALL, 'EXACT', { lenient: true })[0].status, 'NEEDS_CHECKING');

  // ==========================================================================================
  console.log('\none payment cannot pay for two bills');
  // ==========================================================================================
  const shown = utr();
  const first = await sell(cashier, 'first', [{ method: 'UPI', amountPaise: price, reference: shown }]);
  ok('the first bill takes the UPI payment', first.sale.payments[0].reference === shown);
  // Found by Inventory's read-back, 7 Oct: the reference was on the bill but not on the event.
  const wired = toInventory('sale.completed', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: first.sale.invoiceNo, eventType: 'sale.completed' } })).payload) as any;
  eq('Inventory is sent the UPI reference on the payment', wired.payments?.[0]?.reference, shown);
  const again = await sell(cashier, 'first', [{ method: 'UPI', amountPaise: price, reference: shown }]);
  ok('the same bill sent again (a retry) is the same bill, never a duplicate', again.replayed === true);
  await refused('the same UTR on a second bill is stopped, naming the first',
    () => sell(cashier, 'second', [{ method: 'UPI', amountPaise: price, reference: shown }]),
    new RegExp(`already on bill ${first.sale.invoiceNo.replace(/\//g, '\\/')}`), 'APPROVAL_REQUIRED');
  await refused('the owner is stopped too: it is a check on the payment, not on who asks',
    () => sell(owner, 'second-owner', [{ method: 'UPI', amountPaise: price, reference: shown }]), /already on bill/, 'APPROVAL_REQUIRED');
  await refused('a wrong PIN does not let it through',
    () => sell(cashier, 'second-badpin', [{ method: 'UPI', amountPaise: price, reference: shown }], { approval: { pin: '0000', reason: 'Customer paid for both' } }), /PIN/);
  const allowed = await sell(cashier, 'second-ok', [{ method: 'UPI', amountPaise: price, reference: shown }], { approval: { pin: '2468', reason: 'One transfer for two bills, checked on the phone' } });
  ok('a manager can allow a genuine case, with a reason', !!allowed.sale.id);
  const approval = await prisma.approval.findFirst({ where: { clientId: DEV_CLIENT_ID, kind: 'DUPLICATE_REFERENCE', saleId: allowed.sale.id } });
  ok('and the yes is recorded against that bill', !!approval && /two bills/.test(approval.reason ?? ''), JSON.stringify(approval));

  const twice = utr();
  await refused('the same UTR typed twice on one bill is stopped',
    () => sell(cashier, 'twice', [{ method: 'UPI', amountPaise: 20000, reference: twice }, { method: 'UPI', amountPaise: price - 20000, reference: twice }]),
    /typed twice on this bill/, 'APPROVAL_REQUIRED');

  const slip = { cardLast4: '9876', approvalCode: 'Q' + String(Date.now()).slice(-5) }; // unique per run, or a rerun is (rightly) a duplicate
  const card1 = await sell(cashier, 'card1', [{ method: 'CARD', amountPaise: price, ...slip }]);
  const cardWire = toInventory('sale.completed', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: card1.sale.invoiceNo, eventType: 'sale.completed' } })).payload) as any;
  eq('and the card\'s last 4 / approval code', cardWire.payments?.[0]?.reference, `9876/${slip.approvalCode}`);
  await refused('one card slip shown for two bills is stopped the same way',
    () => sell(cashier, 'card2', [{ method: 'CARD', amountPaise: price, ...slip }]), new RegExp(`card payment 9876/${slip.approvalCode} is already on bill`), 'APPROVAL_REQUIRED');

  // A payment that never arrived does not block its reference: the customer may pay again for real.
  const lostRef = utr();
  const lost = await sell(cashier, 'lost', [{ method: 'UPI', amountPaise: price, unconfirmed: true }]);
  const pending = (await awaitingCheck(owner)).find(p => p.saleId === lost.sale.id)!;
  await resolve(owner, pending.id, { arrived: false, note: 'Not on the statement' });
  await sell(cashier, 'lost-ref-1', [{ method: 'UPI', amountPaise: price, reference: lostRef }]);
  ok('a UTR on a payment that never arrived (VOID) is not counted', true);

  // Offline: saved, never refused, and left for someone to check.
  const offline = await sell(cashier, 'offline', [{ method: 'UPI', amountPaise: price, reference: shown }], { madeOfflineAt: new Date(Date.now() - 60_000) });
  eq('a sale made offline with a used UTR is saved -- its payment waits on Payment checks', offline.sale.payments[0].status, 'NEEDS_CHECKING');

  // ==========================================================================================
  console.log('\nsettling a payment later, and collecting on an order');
  // ==========================================================================================
  const late = await sell(cashier, 'late', [{ method: 'UPI', amountPaise: price, unconfirmed: true }]);
  const lateRow = (await awaitingCheck(owner)).find(p => p.saleId === late.sale.id)!;
  await refused('settling it with a reference that is not a UTR is refused', () => resolve(owner, lateRow.id, { arrived: true, reference: 'seen on phone' }), /12-digit/, 'BAD_UPI_REFERENCE');
  await refused('settling it with a UTR already on another bill is refused', () => resolve(owner, lateRow.id, { arrived: true, reference: shown }), /already on bill/, 'DUPLICATE_REFERENCE');
  const lateUtr = utr();
  const settled = await resolve(owner, lateRow.id, { arrived: true, reference: lateUtr });
  eq('and with its own UTR it is settled', settled.status, 'COLLECTED');

  const { customer } = await findOrCreate(cashier, { phone: '9' + String(Date.now()).slice(-9), name: 'Reference test' });
  const kept = await completeSale(cashier, { onceKey: key('kept'), counterId, customerId: customer.id, kind: 'KEPT', lines: [{ itemId: blouse.id, qty: 1 }], payments: [] } as any);
  await refused('collecting on an order with a UTR already used is stopped',
    () => collect(cashier, kept.sale.id, { onceKey: key('col1'), counterId, payments: [{ method: 'UPI', amountPaise: 10000, reference: shown }] }), /already on bill/, 'APPROVAL_REQUIRED');
  const col = await collect(cashier, kept.sale.id, { onceKey: key('col2'), counterId, payments: [{ method: 'UPI', amountPaise: 10000, reference: utr() }] });
  ok('and with a fresh one it is taken', !!col);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
