/**
 * verify-orders -- goods kept for a customer, money owed, handing over. Phase 5.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:orders
 *
 * The situation this exists for: a customer buys a silk saree, leaves it for fall and pico and a
 * blouse to be stitched, pays 2,000 now, and will collect on Saturday. Between now and Saturday the
 * shop has to know it is waiting, then that it is ready, how much is still owed, and -- when she
 * comes -- whether it is all right to hand it over.
 *
 * The two cases that would cost a shop real money if they were wrong:
 *
 *   - two cashiers collecting the same balance at the same moment
 *   - a UPI still being checked showing up as "owed", so somebody asks her to pay it again
 */

import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale, getSale } from '../services/sale';
import { receiptDocument, money } from '../services/receipts';
import { report } from '../services/reports';
import { eligibility } from '../services/returns';
import { list, collect, writeOff, sendPastWriteOffs, markReady, handOver, needsAttention, summary, owedByCustomer } from '../services/orders';
import { resolve, awaitingCheck } from '../services/payments';
import { findOrCreate, findByPhone, updateDetails, detail as customerDetail } from '../services/customers';
import { seed } from './seed-dev';
import { toInventory } from '../services/inventory-link';

// Real-looking, unique per run: a UPI reference is a 12-digit UTR, and one used twice is now stopped.
let utrN = 0;
const utr = () => String(Date.now()).slice(-8) + String(++utrN).padStart(4, '0');
const cardRef = () => `CARD-${Date.now()}-${++utrN}`;


let passed = 0;
let failed = 0;

const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};

const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

async function refused(name: string, run: () => Promise<unknown>, expect: RegExp, code?: string) {
  try {
    await run();
    failed++;
    console.error(`  FAIL  ${name}\n          it was allowed, and should not have been`);
  } catch (error: any) {
    const codeOk = !code || error.details?.code === code;
    ok(name, expect.test(error.message ?? '') && codeOk,
      `message was: ${error.message}${code ? ` / code ${error.details?.code}` : ''}`);
  }
}

async function actorFor(userId: string): Promise<Actor> {
  const user = await prisma.user.findFirstOrThrow({
    where: { id: userId, clientId: DEV_CLIENT_ID },
    select: {
      id: true, name: true,
      roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } }
    }
  });
  return {
    kind: 'USER', clientId: DEV_CLIENT_ID, id: user.id, name: user.name,
    roles: user.roles.map(r => r.role.name),
    permissions: [...new Set(user.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))]
  };
}

async function main() {
  console.log('\nverify-orders\n');
  const { counterId } = await seed();
  const cashier = await actorFor('dev-cashier');

  const saree = await prisma.item.findFirstOrThrow({
    where: { clientId: DEV_CLIENT_ID, code: 'COT-010' }, select: { id: true, pricePaise: true }
  }); // 1,299.00
  const run = randomUUID().slice(0, 8);
  const runStart = new Date();
  const key = (n: string) => `ord-${run}-${n}`;

  const { customer } = await findOrCreate(cashier, {
    phone: '9' + String(Date.now()).slice(-9), name: 'Priya (orders test)'
  });

  const saturday = new Date();
  saturday.setDate(saturday.getDate() + 3);

  /** Keep one saree for Priya with the given advance payments. */
  const keep = (name: string, payments: any[], extra: any = {}) => completeSale(cashier, {
    onceKey: key(name),
    counterId,
    kind: 'KEPT',
    customerId: customer.id,
    lines: [{ itemId: saree.id, qty: 1 }],
    payments,
    promisedAt: saturday,
    note: 'Fall and pico, blouse to be stitched',
    ...extra
  });

  // ==========================================================================================
  console.log('keeping something for a customer');
  // ==========================================================================================
  await refused('needs to know who it is being kept for',
    () => completeSale(cashier, {
      onceKey: key('nocust'), counterId, kind: 'KEPT',
      lines: [{ itemId: saree.id, qty: 1 }], payments: []
    }),
    /needs a customer/, 'CUSTOMER_REQUIRED');

  const kept = await keep('main', [{ method: 'CASH', amountPaise: 50000 }]);
  eq('a 500 advance on a 1,299 saree is taken', kept.sale.payments.length, 1);
  eq('it is kept, not handed over', kept.sale.fulfilment, 'WAITING');
  eq('and 799 is still owed', kept.sale.owedPaise, 79900);
  eq('so the bill is due', kept.sale.status, 'BALANCE_DUE');
  ok('it has an invoice number -- a kept order is a real sale', /^INV\//.test(kept.sale.invoiceNo));
  eq('the note is kept', kept.sale.note, 'Fall and pico, blouse to be stitched');
  ok('and so is the collection date', Boolean(kept.sale.promisedAt));

  const noAdvance = await keep('noadvance', []);
  eq('a trusted regular can leave it with no advance at all', noAdvance.sale.owedPaise, 129900);

  const paidUp = await keep('paidup', [{ method: 'CASH', amountPaise: 129900 }]);
  eq('paid in full but still at the tailor\'s: not due', paidUp.sale.status, 'COMPLETED');
  eq('and still waiting', paidUp.sale.fulfilment, 'WAITING');

  await refused('an advance bigger than the bill',
    () => keep('toomuch', [{ method: 'CASH', amountPaise: 150000 }]),
    /more than the ₹1,299 bill/);

  const yesterday = new Date(Date.now() - 86_400_000);
  await refused('a collection date that has already passed',
    () => keep('pastdate', [], { promisedAt: yesterday }),
    /already passed/);

  // A normal counter sale is untouched by any of this.
  const counter = await completeSale(cashier, {
    onceKey: key('counter'), counterId,
    lines: [{ itemId: saree.id, qty: 1 }],
    payments: [{ method: 'CASH', amountPaise: 129900 }]
  });
  eq('a counter sale is handed over the moment it is made', counter.sale.fulfilment, 'HANDED_OVER');
  await refused('and still has to be paid in full',
    () => completeSale(cashier, {
      onceKey: key('counter-short'), counterId,
      lines: [{ itemId: saree.id, qty: 1 }],
      payments: [{ method: 'CASH', amountPaise: 50000 }]
    }),
    /still to pay/);

  // ==========================================================================================
  console.log('\nthe Orders screen');
  // ==========================================================================================
  // Orders kept by earlier runs pile up in the dev shop and push this run's past the list's first
  // 100 (254 by 8 Oct). They are test data: collect them, so this run sees only its own.
  // Their unpaid ones are closed too, or they fill the Due list instead (each run has its own customer).
  await prisma.sale.updateMany({ where: { clientId: DEV_CLIENT_ID, kind: 'KEPT', createdAt: { lt: runStart }, OR: [{ fulfilment: { not: 'HANDED_OVER' } }, { status: 'BALANCE_DUE' }] }, data: { fulfilment: 'HANDED_OVER', status: 'COMPLETED', handedOverAt: new Date() } });
  await prisma.sale.updateMany({ where: { clientId: DEV_CLIENT_ID, status: 'BALANCE_DUE', createdAt: { lt: runStart } }, data: { status: 'COMPLETED' } });
  const waiting = await list(cashier, 'WAITING');
  ok('it appears under Waiting', waiting.some(o => o.id === kept.sale.id));
  const due = await list(cashier, 'DUE');
  ok('and under Due -- both at once, because both are true', due.some(o => o.id === kept.sale.id));
  const complete = await list(cashier, 'COMPLETE');
  ok('and not under Complete', !complete.some(o => o.id === kept.sale.id));

  const everywhere = [...waiting, ...due, ...complete, ...(await list(cashier, 'ALL'))];
  ok('a counter sale never appears on the Orders screen at all',
    !everywhere.some(o => o.id === counter.sale.id));

  ok('paid up but still waiting is Waiting, not Due',
    waiting.some(o => o.id === paidUp.sale.id) && !due.some(o => o.id === paidUp.sale.id));

  const found = await list(cashier, 'ALL', 'Priya (orders');
  ok('found by the customer\'s name', found.some(o => o.id === kept.sale.id));
  const byInvoice = await list(cashier, 'ALL', kept.sale.invoiceNo.slice(-4));
  ok('and by the tail of the invoice number', byInvoice.some(o => o.id === kept.sale.id));

  // Soonest promise first -- the order a shop actually works through them in.
  const sooner = new Date(); sooner.setDate(sooner.getDate() + 1);
  const soon = await keep('soon', [], { promisedAt: sooner });
  const ordered = (await list(cashier, 'WAITING')).map(o => o.id);
  ok('the one promised for tomorrow is above the one promised for Saturday',
    ordered.indexOf(soon.sale.id) < ordered.indexOf(kept.sale.id));

  // Overdue can only be made by time passing, so the clock is moved here -- in the test setup, not
  // in the thing being tested.
  const late = await keep('late', []);
  await prisma.sale.update({ where: { id: late.sale.id }, data: { promisedAt: yesterday } });
  const lateRow = (await list(cashier, 'WAITING')).find(o => o.id === late.sale.id);
  eq('a promise that has passed is flagged overdue', lateRow?.overdue, true);
  eq('one that has not, is not', (await list(cashier, 'WAITING')).find(o => o.id === kept.sale.id)?.overdue, false);

  // ==========================================================================================
  console.log('\nIncome-tax 269ST: under ₹2,00,000 in cash on one bill, instalments together');
  // ==========================================================================================
  const bridalQty = Math.ceil(25_000_000 / saree.pricePaise);
  const bridal = await keep('bridal-269st', [{ method: 'CASH', amountPaise: 15_000_000 }], { lines: [{ itemId: saree.id, qty: bridalQty }] });
  await refused('a ₹60,000 cash instalment on a bill that took ₹1,50,000 in cash is refused, with the most allowed',
    () => collect(cashier, bridal.sale.id, { onceKey: key('269st-over'), payments: [{ method: 'CASH', amountPaise: 6_000_000 }] }),
    /at most ₹49,999 in cash/, 'CASH_LIMIT');
  const upTo = await collect(cashier, bridal.sale.id, { onceKey: key('269st-ok'), payments: [{ method: 'CASH', amountPaise: 4_999_900 }] });
  ok('₹49,999 more in cash is taken (₹1,99,999 in all)', upTo.order.owedPaise === bridalQty * saree.pricePaise - 19_999_900);
  await refused('after that, even ₹1 more in cash is refused',
    () => collect(cashier, bridal.sale.id, { onceKey: key('269st-one'), payments: [{ method: 'CASH', amountPaise: 100 }] }),
    /has had its cash/, 'CASH_LIMIT');
  await prisma.sale.update({ where: { id: bridal.sale.id }, data: { status: 'COMPLETED' } });

  // ==========================================================================================
  console.log('\nshe pays some more');
  // ==========================================================================================
  const part = await collect(cashier, kept.sale.id, {
    onceKey: key('collect-1'),
    payments: [{ method: 'CASH', amountPaise: 30000 }]
  });
  eq('300 more comes off what is owed', part.order.owedPaise, 49900);

  await refused('she cannot be charged more than she owes',
    () => collect(cashier, kept.sale.id, { onceKey: key('collect-over'), payments: [{ method: 'CASH', amountPaise: 60000 }] }),
    /Only ₹499 is still owed/, 'OVERPAYMENT');

  const again = await collect(cashier, kept.sale.id, {
    onceKey: key('collect-1'),
    payments: [{ method: 'CASH', amountPaise: 30000 }]
  });
  ok('the same collection pressed twice is recorded once', again.replayed === true);
  eq('and nothing extra came off', again.order.owedPaise, 49900);

  const split = await collect(cashier, kept.sale.id, {
    onceKey: key('collect-split'),
    payments: [
      { method: 'CASH', amountPaise: 19900 },
      { method: 'UPI', amountPaise: 30000, reference: utr() }
    ]
  });
  eq('the rest, split across cash and UPI, clears it', split.order.owedPaise, 0);
  const cleared = await prisma.sale.findUniqueOrThrow({ where: { id: kept.sale.id }, select: { status: true } });
  eq('and the bill is no longer due', cleared.status, 'COMPLETED');

  await refused('nothing more can be collected once it is clear',
    () => collect(cashier, kept.sale.id, { onceKey: key('collect-extra'), payments: [{ method: 'CASH', amountPaise: 100 }] }),
    /Nothing is owed/, 'NOTHING_OWED');

  await refused('a counter sale has nothing to collect',
    () => collect(cashier, counter.sale.id, { onceKey: key('collect-counter'), payments: [{ method: 'CASH', amountPaise: 100 }] }),
    /taken at the counter/);

  await refused('another shop cannot collect on it',
    () => collect({ ...cashier, clientId: 'some-other-shop' }, noAdvance.sale.id,
      { onceKey: key('collect-tenant'), payments: [{ method: 'CASH', amountPaise: 100 }] }),
    /not found/);

  // ==========================================================================================
  console.log('\ntwo cashiers, one balance, the same moment');
  // ==========================================================================================
  /*
   * Without the row lock, both read "1,299 owed", both take 1,299, and the customer has paid twice
   * for one saree. Five at once, each trying to take the whole balance.
   */
  const racers = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) => collect(cashier, noAdvance.sale.id, {
      onceKey: key(`race-${i}`),
      payments: [{ method: 'CASH', amountPaise: 129900 }]
    }))
  );
  eq('exactly one of five succeeds', racers.filter(r => r.status === 'fulfilled').length, 1);
  const paidIn = await prisma.payment.aggregate({
    where: { saleId: noAdvance.sale.id }, _sum: { amountPaise: true }
  });
  eq('and she has paid the saree\'s price exactly once', paidIn._sum.amountPaise, 129900);

  // ==========================================================================================
  console.log('\nmoney being checked is not money owed');
  // ==========================================================================================
  const checking = await keep('checking', [{ method: 'CASH', amountPaise: 29900 }]);
  const pending = await collect(cashier, checking.sale.id, {
    onceKey: key('checking-upi'),
    payments: [{ method: 'UPI', amountPaise: 100000, unconfirmed: true }]
  });
  /*
   * She sent 1,000 by UPI and the shop's phone has not dinged. If this showed 1,000 owed, the
   * Orders screen would tell the next cashier to ask her for it -- the one thing the till must
   * never do. It is the bank's question, not hers.
   */
  eq('an unconfirmed UPI is NOT shown as owed', pending.order.owedPaise, 0);
  ok('so the order is not under Due', !(await list(cashier, 'DUE')).some(o => o.id === checking.sale.id));

  // And the other way: the bank says it never arrived.
  const toCheck = (await awaitingCheck(cashier)).find(p => p.saleId === checking.sale.id)!;
  await resolve(cashier, toCheck.id, { arrived: false, note: 'Not on the statement', approval: { pin: '2468', reason: 'Not on the statement' } });
  const afterVoid = await prisma.sale.findUniqueOrThrow({
    where: { id: checking.sale.id }, select: { status: true }
  });
  /*
   * Found while writing this phase, not reported: before refreshMoneyStatus existed, resolving a
   * payment as never-arrived left the bill saying COMPLETED while money was genuinely owed on it.
   */
  eq('once the bank says it never arrived, the order IS due again', afterVoid.status, 'BALANCE_DUE');
  ok('and back under Due', (await list(cashier, 'DUE')).some(o => o.id === checking.sale.id));

  // Found 9 Oct, writing the help: a COUNTER sale whose UPI never arrived owed money that was on no
  // list, not on the customer's card, and could not be collected at all.
  const counterUpi: any = await completeSale(cashier, {
    onceKey: key('counter-upi'), counterId, customerId: customer.id,
    lines: [{ itemId: saree.id, qty: 1 }], payments: [{ method: 'UPI', amountPaise: saree.pricePaise, unconfirmed: true }]
  });
  const owedBeforeVoid = await owedByCustomer(DEV_CLIENT_ID, customer.id);
  const cuCheck = (await awaitingCheck(cashier)).find(p => p.saleId === counterUpi.sale.id)!;
  await resolve(cashier, cuCheck.id, { arrived: false, note: 'Not on the statement', approval: { pin: '2468', reason: 'Not on the statement' } });
  ok('a counter sale whose UPI never arrived is under Due too', (await list(cashier, 'DUE')).some(o => o.id === counterUpi.sale.id));
  eq('and on the customer\'s card', await owedByCustomer(DEV_CLIENT_ID, customer.id) - owedBeforeVoid, saree.pricePaise);
  const cuPaid = await collect(cashier, counterUpi.sale.id, { onceKey: key('counter-upi-pay'), payments: [{ method: 'CASH', amountPaise: saree.pricePaise }] });
  eq('and it can be collected, like any money owed', cuPaid.order.owedPaise, 0);

  // ==========================================================================================
  console.log('\nready, and handing over');
  // ==========================================================================================
  const ready = await markReady(cashier, kept.sale.id);
  eq('the tailor sends it back -- ready', ready.order.fulfilment, 'READY');
  const readyTwice = await markReady(cashier, kept.sale.id);
  eq('pressing ready twice is not an error', readyTwice.order.fulfilment, 'READY');
  ok('it moves from Waiting to Ready', (await list(cashier, 'READY')).some(o => o.id === kept.sale.id)
    && !(await list(cashier, 'WAITING')).some(o => o.id === kept.sale.id));

  const handed = await handOver(cashier, kept.sale.id);
  eq('paid in full, it is handed over without a question', handed.order.fulfilment, 'HANDED_OVER');
  ok('and it is Complete', (await list(cashier, 'COMPLETE')).some(o => o.id === kept.sale.id));
  const plain = await prisma.sale.findUniqueOrThrow({
    where: { id: kept.sale.id }, select: { handoverDuePaise: true, handedOverById: true }
  });
  eq('with nothing owed recorded against the handover', plain.handoverDuePaise, null);
  eq('and who handed it over', plain.handedOverById, 'dev-cashier');

  await refused('it cannot be handed over twice',
    () => handOver(cashier, kept.sale.id), /already handed over/, 'ALREADY_HANDED_OVER');
  await refused('nor marked ready after it has gone',
    () => markReady(cashier, kept.sale.id), /already handed over/);

  // With money still owed.
  const owing = await keep('owing', [{ method: 'CASH', amountPaise: 50000 }]);
  await refused('with money owed, it is refused -- and says how much',
    () => handOver(cashier, owing.sale.id),
    /₹799 is still owed/, 'HANDOVER_WITH_DUE');

  // 13 Oct audit: goods out with money owed is credit -- a cashier needs a manager, as at the counter.
  await refused('a cashier cannot hand it over owing on their own say-so',
    () => handOver(cashier, owing.sale.id, { acceptDue: true }), /manager needs to approve/, 'APPROVAL_REQUIRED');
  const trusted = await handOver(cashier, owing.sale.id, { acceptDue: true, approval: { pin: '2468', reason: 'Regular, pays Saturday' } });
  eq('a trusted regular can take it anyway, when a manager says so', trusted.order.fulfilment, 'HANDED_OVER');
  ok('and the approval is on the bill', !!(await prisma.approval.findFirst({ where: { saleId: owing.sale.id, kind: 'PAY_LATER' } })));
  const trustRecord = await prisma.sale.findUniqueOrThrow({
    where: { id: owing.sale.id }, select: { handoverDuePaise: true }
  });
  eq('and what was owed at that moment is recorded', trustRecord.handoverDuePaise, 79900);
  ok('it stays under Due, because she still owes it', (await list(cashier, 'DUE')).some(o => o.id === owing.sale.id));
  ok('and is NOT Complete', !(await list(cashier, 'COMPLETE')).some(o => o.id === owing.sale.id));
  const trustAudit = await prisma.auditLog.findFirst({
    where: { clientId: DEV_CLIENT_ID, action: 'order.handed_over_with_due', subject: owing.sale.invoiceNo },
    select: { actorName: true }
  });
  eq('and the decision is in the audit trail, with a name', trustAudit?.actorName, 'Dev cashier');

  const early = await keep('early', [{ method: 'CASH', amountPaise: 129900 }]);
  const straight = await handOver(cashier, early.sale.id);
  eq('she arrives early and it is already done: straight from Waiting to handed over',
    straight.order.fulfilment, 'HANDED_OVER');

  // ==========================================================================================
  console.log('\nwhat Home and the customer card say');
  // ==========================================================================================
  const attention = await needsAttention(cashier);
  ok('Home counts the overdue ones', attention.overdue >= 1);
  ok('and the ones with money due', attention.dueCount >= 1 && attention.duePaise > 0);

  /*
   * Counted from the orders THIS run made, by id. The first version filtered the Due list by the
   * customer's NAME -- and every run creates a new customer with the same name, so from the second
   * run on it added up other people's debts. It passed once and failed on the rerun, which is the
   * worst kind of test: the code was right, the check was not.
   */
  const card = await customerDetail(cashier, customer.id);
  const mine = new Set([
    kept.sale.id, noAdvance.sale.id, paidUp.sale.id, soon.sale.id,
    late.sale.id, checking.sale.id, owing.sale.id, early.sale.id
  ]);
  const expectedOwed = (await list(cashier, 'DUE'))
    .filter(o => mine.has(o.id))
    .reduce((sum, o) => sum + o.owedPaise, 0);
  eq('her card shows what she owes across every order', card.owedPaise, expectedOwed);
  ok('which is more than nothing', card.owedPaise > 0);

  // ==========================================================================================
  console.log('\nthe same rule reaches a counter sale');
  // ==========================================================================================
  /*
   * refreshMoneyStatus is not only for kept orders. A counter sale paid by a UPI that later turns
   * out never to have arrived is genuinely short, and its bill has to say so.
   */
  const counterUnsure = await completeSale(cashier, {
    onceKey: key('counter-unsure'), counterId,
    lines: [{ itemId: saree.id, qty: 1 }],
    payments: [{ method: 'UPI', amountPaise: 129900, unconfirmed: true }]
  });
  eq('it completes while being checked', counterUnsure.sale.status, 'COMPLETED');
  const counterPending = (await awaitingCheck(cashier)).find(p => p.saleId === counterUnsure.sale.id)!;
  await resolve(cashier, counterPending.id, { arrived: false, approval: { pin: '2468', reason: 'Not on the statement' } });
  const counterAfter = await prisma.sale.findUniqueOrThrow({
    where: { id: counterUnsure.sale.id }, select: { status: true }
  });
  eq('and says it is short once the bank says no', counterAfter.status, 'BALANCE_DUE');
  ok('but it is still not an order', !(await list(cashier, 'ALL')).some(o => o.id === counterUnsure.sale.id));

  // ============================================================================================
  console.log('\nselling on credit (udhaar)');
  // ============================================================================================
  {
    /*
     * The goods go home now and the rest is owed. A kept order handed over at once, so the Due tab,
     * collecting later and the customer's total all work as they do -- and because the shop is
     * lending, a cashier needs a manager whenever anything is left owing.
     */
    const owner = await actorFor('dev-owner');
    const credit = (actor: Actor, name: string, payments: any[], extra: any = {}) => completeSale(actor, {
      onceKey: key(name), counterId, customerId: customer.id, payLater: true,
      lines: [{ itemId: saree.id, qty: 1 }], payments, ...extra
    } as any);
    const owedBefore = await owedByCustomer(DEV_CLIENT_ID, customer.id);

    await refused('a cashier cannot sell on credit alone', () => credit(cashier, 'c-alone', [{ method: 'CASH', amountPaise: 29900 }]), /approve selling on credit/, 'APPROVAL_REQUIRED');
    await refused('a walk-in cannot buy on credit: it is owed by a person',
      () => completeSale(cashier, { onceKey: key('c-walkin'), counterId, payLater: true, lines: [{ itemId: saree.id, qty: 1 }], payments: [] } as any), /kept for|customer/i);

    const c1 = await credit(cashier, 'c1', [{ method: 'CASH', amountPaise: 29900 }], { approval: { pin: '2468', reason: 'Regular customer, pays Saturday' } });
    // Asked again for this customer, the manager is told what they already owe (10 Oct).
    const askAgain = await credit(cashier, 'c-again', [{ method: 'CASH', amountPaise: 29900 }]).then(() => null, (e: any) => e.details);
    eq('a second credit sale: the manager sees what is already owed, and on how many bills',
      [askAgain?.code, askAgain?.alreadyOwedPaise, askAgain?.alreadyOwedBills > 0],
      ['APPROVAL_REQUIRED', owedBefore + saree.pricePaise - 29900, true]);
    eq('with a manager\u2019s PIN: the goods go home now, Rs 1,000 owed',
      [c1.sale.fulfilment, c1.sale.status, c1.sale.handoverDuePaise, c1.sale.owedPaise], ['HANDED_OVER', 'BALANCE_DUE', 100000, 100000]);
    eq('the customer\u2019s total owed includes it', await owedByCustomer(DEV_CLIENT_ID, customer.id), owedBefore + 100000);
    ok('it is on the Due list (found by its bill number, as a shop with a long list would)', (await list(cashier, 'DUE', c1.sale.invoiceNo)).some((o: any) => o.id === c1.sale.id));
    ok('the manager\u2019s yes is recorded', (await prisma.approval.count({ where: { saleId: c1.sale.id, kind: 'PAY_LATER' as any } })) === 1);

    const c2 = await credit(owner, 'c2', []);
    eq('the owner sells on credit on their own authority, nothing paid now', [c2.sale.fulfilment, c2.sale.owedPaise], ['HANDED_OVER', saree.pricePaise]);
    ok('and it is recorded as goods handed over with money owed',
      (await prisma.auditLog.count({ where: { clientId: DEV_CLIENT_ID, subject: c2.sale.invoiceNo, action: 'order.handed_over_with_due' } })) === 1);

    const c3 = await credit(cashier, 'c3', [{ method: 'CASH', amountPaise: saree.pricePaise }]);
    eq('paid in full "on credit" lends nothing, so no manager is needed', [c3.sale.status, c3.sale.owedPaise], ['COMPLETED', 0]);

    await collect(cashier, c1.sale.id, { onceKey: key('c1-pay'), payments: [{ method: 'CASH', amountPaise: 100000 }] });
    eq('collected later from the Due list: paid in full', (await summary(cashier, c1.sale.id)).order.owedPaise, 0);
    const doc = receiptDocument(await getSale(owner, c2.sale.id)).map((l: any) => l.text ?? '').join('|');
    ok('the bill says ON CREDIT, not "kept for collection"', doc.includes('ON CREDIT') && !doc.includes('KEPT FOR COLLECTION'), doc);
    // Reprinted later, a bill says where things stand now (live, 8 Oct: INV/0025 paid up still said ON CREDIT).
    const settled = receiptDocument(await getSale(owner, c1.sale.id)).map((l: any) => l.text ?? '').join('|');
    ok('once the credit is paid, its reprint says CREDIT PAID IN FULL', settled.includes('CREDIT PAID IN FULL') && !settled.includes('|ON CREDIT'), settled);
    const collected = receiptDocument(await getSale(owner, kept.sale.id)).map((l: any) => l.text ?? '').join('|');
    ok('and a kept order already collected says COLLECTED, with no "collect on" date', collected.includes('COLLECTED') && !collected.includes('KEPT FOR COLLECTION'), collected);

    // CREDIT ALLOWED (15 Oct): within what a manager set, a cashier lends without calling anyone.
    console.log('\ncredit allowed, per customer');
    const regular = (await findOrCreate(cashier, { phone: `+9193${String(Date.now()).slice(-8)}`, name: 'Credit regular' })).customer;
    eq('a new customer: no credit allowed, so a manager every time', regular.creditLimitPaise, null);
    await refused('a cashier cannot set how much credit a customer gets',
      () => updateDetails(cashier, regular.id, { creditLimitPaise: 500000 }), /Only a manager or the owner/, 'NOT_PERMITTED');
    const manager = await actorFor('dev-manager');
    eq('a manager sets ₹5,000', (await updateDetails(manager, regular.id, { creditLimitPaise: 500000 })).creditLimitPaise, 500000);
    const onCredit = (name: string, paidPaise: number) => completeSale(cashier, {
      onceKey: key(name), counterId, customerId: regular.id, payLater: true,
      lines: [{ itemId: saree.id, qty: 1 }], payments: paidPaise ? [{ method: 'CASH', amountPaise: paidPaise }] : []
    } as any);
    const within = await onCredit('cl-within', saree.pricePaise - 300000);
    eq('₹3,000 owed of ₹5,000 allowed: the cashier sells on credit, no manager', [within.sale.owedPaise, within.sale.fulfilment], [300000, 'HANDED_OVER']);
    ok('and it is still recorded as goods out with money owed, within the limit',
      (await prisma.auditLog.count({ where: { clientId: DEV_CLIENT_ID, subject: within.sale.invoiceNo, action: 'order.handed_over_with_due' } })) === 1);
    const over = await onCredit('cl-over', saree.pricePaise - 300000).then(() => null, (e: any) => e.details);
    eq('another ₹3,000 would make ₹6,000: over the ₹5,000, so a manager, told the limit',
      [over?.code, over?.creditLimitPaise, over?.alreadyOwedPaise], ['APPROVAL_REQUIRED', 500000, 300000]);
    const card = await findByPhone(cashier, regular.phone);
    eq('the till sees what they owe and what they are allowed', [card?.owedPaise, card?.creditLimitPaise], [300000, 500000]);
    // A kept order handed over owing, inside the limit: no manager either.
    const keptReg = await completeSale(cashier, { onceKey: key('cl-kept'), counterId, customerId: regular.id, kind: 'KEPT', lines: [{ itemId: saree.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: saree.pricePaise - 100000 }] } as any);
    eq('a kept order handed over owing ₹1,000 (₹4,000 in all, under ₹5,000): no manager',
      (await handOver(cashier, keptReg.sale.id, { acceptDue: true })).order.fulfilment, 'HANDED_OVER');

    // 23 Oct: Inventory filed every till bill as taken now; kept orders, and their hand-over, now say so.
    const sent = async (invoiceNo: string, type: string) => {
      const ev = await prisma.webhookEvent.findFirst({ where: { clientId: DEV_CLIENT_ID, invoiceNo, eventType: type }, orderBy: { createdAt: 'desc' } });
      return ev ? (toInventory(type, ev.payload) as any) : null;
    };
    eq('a kept order goes to Inventory as KEEP_FOR_CUSTOMER', (await sent(keptReg.sale.invoiceNo, 'sale.completed'))?.handover, 'KEEP_FOR_CUSTOMER');
    eq('a credit sale\'s goods leave at once: TAKEN_NOW', (await sent(within.sale.invoiceNo, 'sale.completed'))?.handover, 'TAKEN_NOW');
    const ho = await sent(keptReg.sale.invoiceNo, 'order.handed_over');
    ok('handing it over records order.handed_over, with what was still owed', ho?.kind === 'order.handed_over' && ho.duePaise === 100000 && !!ho.handedOverAt, JSON.stringify(ho));
    const { STOCK_EVENTS } = await import('../services/inventory-link/delivery.service');
    ok('and it is sent to Inventory (Inventory f3bbfc5 reads it)', STOCK_EVENTS.includes('order.handed_over'));
    const promised = await completeSale(cashier, { onceKey: key('kept-promised'), counterId, customerId: regular.id, kind: 'KEPT', promisedAt: new Date(2027, 0, 20), lines: [{ itemId: saree.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: saree.pricePaise }] } as any);
    eq('and a kept order carries the day it was promised for', (await sent(promised.sale.invoiceNo, 'sale.completed'))?.promisedAt, '2027-01-20');
    await updateDetails(manager, regular.id, { creditLimitPaise: null });
    eq('cleared: a manager every time again', (await findByPhone(cashier, regular.phone))?.creditLimitPaise, null);

    // WRITING OFF udhaar never paid (owner's go-ahead, 8 Oct): manager only, the bill unchanged.
    console.log('\nwriting off what will never be paid');
    const owedC2 = (await summary(owner, c2.sale.id)).order.owedPaise;
    const stillHere = await keep('wo-wait', [{ method: 'CASH', amountPaise: 50000 }]);
    const before = await report(owner, {});
    const eventsBefore = await prisma.webhookEvent.count({ where: { clientId: DEV_CLIENT_ID, invoiceNo: c2.sale.invoiceNo } });
    await refused('a cashier cannot write off on their own', () => writeOff(cashier, c2.sale.id, { onceKey: key('wo-c'), reason: 'Moved away' }), /manager needs to approve/, 'APPROVAL_REQUIRED');
    await refused('nor without saying why', () => writeOff(owner, c2.sale.id, { onceKey: key('wo-r'), reason: ' ' }), /Say why/, 'REASON_REQUIRED');
    await refused('nor on goods still in the shop', () => writeOff(owner, stillHere.sale.id, { onceKey: key('wo-k'), reason: 'Never came' }), /still in the shop/, 'NOT_HANDED_OVER');
    const off = await writeOff(cashier, c2.sale.id, { onceKey: key('wo'), reason: 'Moved away, not reachable', approval: { pin: '2468', reason: 'Six months, no answer' } });
    eq('with a manager\'s PIN: nothing owed now, and the order is complete', [off.order.owedPaise, (await getSale(owner, c2.sale.id)).status], [0, 'COMPLETED']);
    ok('it has left the Due list', !(await list(owner, 'DUE')).some(o => o.id === c2.sale.id));
    eq('pressed twice: once', (await writeOff(cashier, c2.sale.id, { onceKey: key('wo'), reason: 'Moved away, not reachable', approval: { pin: '2468', reason: 'x' } })).replayed, true);
    const woDoc = receiptDocument(await getSale(owner, c2.sale.id)).map((l: any) => `${l.left ?? l.text ?? ''} ${l.right ?? ''}`.trim()).join('|');
    ok('the bill says BALANCE WRITTEN OFF, with the amount -- never as money paid', woDoc.includes('BALANCE WRITTEN OFF') && woDoc.includes(`Written off ${money(owedC2)}`), woDoc);
    const after = await report(owner, {});
    eq('the report counts it as written off', after.writtenOff.amountPaise - before.writtenOff.amountPaise, owedC2);
    eq('and not as money taken', after.paidIn.reduce((n: number, p: any) => n + p.amountPaise, 0), before.paidIn.reduce((n: number, p: any) => n + p.amountPaise, 0));
    eq('Inventory is told once, as a write-off -- not as money', await prisma.webhookEvent.count({ where: { clientId: DEV_CLIENT_ID, invoiceNo: c2.sale.invoiceNo } }), eventsBefore + 1);
    const woEvent = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: c2.sale.invoiceNo, eventType: 'order.written_off' } });
    const woBody = woEvent.payload as any;
    eq('in Inventory\'s shape, with the reason and who approved it',
      [woBody.invoiceNo, woBody.idempotencyKey.startsWith(`${c2.sale.invoiceNo}:off:`), woBody.amountPaise, woBody.reason, typeof woBody.by],
      [c2.sale.invoiceNo, true, owedC2, 'Moved away, not reachable', 'string']);
    eq('and the bill takes no return: the credit it would give back was never paid', (await eligibility(owner, c2.sale.id)).blocked?.code, 'WRITTEN_OFF');
    ok('the audit says who wrote off what, and why', (await prisma.auditLog.count({ where: { clientId: DEV_CLIENT_ID, subject: c2.sale.invoiceNo, action: 'order.written_off' } })) === 1);

    // And then the customer turns up and pays after all: money is money.
    await refused('no more than was written off', () => collect(cashier, c2.sale.id, { onceKey: key('wo-over'), payments: [{ method: 'CASH', amountPaise: owedC2 + 100 }] }), /still owed/, 'OVERPAYMENT');
    const part = await collect(cashier, c2.sale.id, { onceKey: key('wo-part'), payments: [{ method: 'CASH', amountPaise: 50000 }] });
    const partBill = await getSale(owner, c2.sale.id);
    eq('paid in part after the write-off: that much of it goes away', partBill.payments.filter((p: any) => p.status === 'WRITTEN_OFF').reduce((n: number, p: any) => n + p.amountPaise, 0), owedC2 - 50000);
    eq('still nothing owed', part.order.owedPaise, 0);
    eq('and it is money for Inventory, an ordinary collection', await prisma.webhookEvent.count({ where: { clientId: DEV_CLIENT_ID, invoiceNo: c2.sale.invoiceNo, eventType: 'payment.updated' } }), 1);
    await collect(cashier, c2.sale.id, { onceKey: key('wo-rest'), payments: [{ method: 'UPI', amountPaise: owedC2 - 50000, reference: String(Date.now()).slice(-12).padStart(12, '7') }] });
    const settledBill = await getSale(owner, c2.sale.id);
    ok('paid in full after all: no write-off left, and the bill says so', !settledBill.payments.some((p: any) => p.status === 'WRITTEN_OFF') && receiptDocument(settledBill).some((l: any) => l.text === 'CREDIT PAID IN FULL'));
    eq('and it can be returned again like any paid bill', (await eligibility(owner, c2.sale.id)).blocked?.code ?? null, null);

    // Write-offs made before Inventory could hear of them (INV/0026): sent once, at start-up.
    const old = await credit(owner, 'past-wo', []);
    await writeOff(owner, old.sale.id, { onceKey: key('past-wo-off'), reason: 'From before the event existed' });
    await collect(cashier, old.sale.id, { onceKey: key('past-wo-pay'), payments: [{ method: 'CASH', amountPaise: 10000 }] });
    await prisma.webhookEvent.deleteMany({ where: { clientId: DEV_CLIENT_ID, invoiceNo: old.sale.invoiceNo, eventType: 'order.written_off' } });
    await sendPastWriteOffs();
    const past = await prisma.webhookEvent.findMany({ where: { clientId: DEV_CLIENT_ID, invoiceNo: old.sale.invoiceNo, eventType: 'order.written_off' } });
    eq('an earlier write-off is sent once, for what is still written off, with its reason',
      past.map(e => [(e.payload as any).amountPaise, (e.payload as any).reason]), [[old.sale.totalPaise - 10000, 'From before the event existed']]);
    await sendPastWriteOffs();
    eq('and run again, nothing more', await prisma.webhookEvent.count({ where: { clientId: DEV_CLIENT_ID, invoiceNo: old.sale.invoiceNo, eventType: 'order.written_off' } }), 1);

    // ========================================================================================
    console.log('\nbank transfer and cheque (10 Oct): counted, and sent to Inventory, only once cleared');
    // ========================================================================================
    const methodsBefore = (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } })).enabledPaymentMethods;
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { enabledPaymentMethods: ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE'] } });
    try {
      const chequeNo = String(Date.now()).slice(-6);
      const wire = async (invoiceNo: string, kind: string) => (await prisma.webhookEvent.findMany({ where: { clientId: DEV_CLIENT_ID, invoiceNo, eventType: kind } }))
        .map(e => (toInventory(kind, e.payload) as any).payments);
      const bySale = await completeSale(cashier, { onceKey: key('cheque-sale'), counterId, lines: [{ itemId: saree.id, qty: 1 }],
        payments: [{ method: 'CHEQUE', amountPaise: saree.pricePaise, reference: `${chequeNo} / HDFC` } as any] });
      const chq = (await getSale(owner, bySale.sale.id)).payments[0];
      eq('a cheque at the counter waits to clear, as "number / bank"', [chq.method, chq.status, chq.reference], ['CHEQUE', 'NEEDS_CHECKING', `${chequeNo} / HDFC`]);
      eq('the bill Inventory gets leaves it out: that much still due there', await wire(bySale.sale.invoiceNo, 'sale.completed'), [[]]);
      await resolve(owner, chq.id, { arrived: true });
      eq('cleared: sent as payment.updated, CHEQUE with its reference', await wire(bySale.sale.invoiceNo, 'payment.updated'),
        [[{ method: 'CHEQUE', reference: `${chequeNo} / HDFC`, amountPaise: saree.pricePaise }]]);

      const bounce = await completeSale(cashier, { onceKey: key('cheque-bounce'), counterId, lines: [{ itemId: saree.id, qty: 1 }],
        payments: [{ method: 'CHEQUE', amountPaise: saree.pricePaise, reference: `${String(Number(chequeNo) + 1).padStart(6, '0').slice(-6)} / SBI` } as any] });
      const bp = (await getSale(owner, bounce.sale.id)).payments[0];
      await resolve(owner, bp.id, { arrived: false, note: 'Cheque bounced, returned by the bank' });
      const after = await getSale(owner, bounce.sale.id);
      ok('bounced: nothing sent to Inventory, and the bill is owed again', (await wire(bounce.sale.invoiceNo, 'payment.updated')).length === 0 && after.status === 'BALANCE_DUE');

      const utr = `HDFCN${String(Date.now()).slice(-12)}`;
      const byBank = await completeSale(cashier, { onceKey: key('transfer-sale'), counterId, lines: [{ itemId: saree.id, qty: 1 }],
        payments: [{ method: 'BANK_TRANSFER', amountPaise: saree.pricePaise, reference: utr } as any] });
      const bt = (await getSale(owner, byBank.sale.id)).payments[0];
      await resolve(owner, bt.id, { arrived: true });
      eq('a bank transfer: waited, then sent as BANK_TRANSFER with its UTR', [bt.status, await wire(byBank.sale.invoiceNo, 'payment.updated')],
        ['NEEDS_CHECKING', [[{ method: 'BANK_TRANSFER', reference: utr, amountPaise: saree.pricePaise }]]]);
      await prisma.sale.updateMany({ where: { id: { in: [bounce.sale.id] } }, data: { status: 'COMPLETED' } });
    } finally {
      await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { enabledPaymentMethods: methodsBefore } });
    }
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error('\nthe suite itself broke:\n', error);
  await prisma.$disconnect();
  process.exit(1);
});
