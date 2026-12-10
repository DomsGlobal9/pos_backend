/**
 * verify-till-collisions (10 Dec, owner: "test all the worst cases, with everything colliding") -- DIFFERENT actions on
 * the same bill, order, drawer or customer at the same instant, from several tills. (The same action pressed twice is
 * in each area's own suite.) Whoever wins, the money must add up, stock must add up, and the ones that lose are told
 * why in words. Each collision runs several rounds: a race that goes wrong one time in five still goes wrong.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:till-collisions
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale, getSale } from '../services/sale';
import { createReturn, createExchange } from '../services/returns';
import { collect, handOver, writeOff } from '../services/orders';
import { resolve } from '../services/payments';
import { open, move, close, cashFigures } from '../services/shifts';
import { payOutCredit } from '../services/store-credit';
import { park, recall, discard } from '../services/held-bills';
import { saveItem } from '../services/item-import';
import { findOrCreate } from '../services/customers';
import { applyCrmEvent } from '../services/crm/events.service';
import { eraseHere } from '../services/inventory-link/erasures.service';
import { seed } from './seed-dev';

/* eslint-disable @typescript-eslint/no-explicit-any */
let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail.slice(0, 500)}` : ''}`); }
};
const ROUNDS = 6;
const run = randomUUID().slice(0, 6).toUpperCase();
let n = 0;
const key = () => `tc-${run}-${++n}`;
const PRICE = 100_000;   // Rs 1,000, no GST: the sums can be done by eye

/** Everything a losing till may be told. Anything else (a database error, a crash) is a fault. */
const raw: string[] = [];
type Out = { ok: boolean; code: string; value?: any };
async function all(...calls: (() => Promise<any>)[]): Promise<Out[]> {
  // Started in a shuffled order: which call is first must never matter.
  const order = calls.map((c, i) => ({ c, i })).sort(() => Math.random() - 0.5);
  const out: Out[] = new Array(calls.length);
  await Promise.all(order.map(async ({ c, i }) => {
    try { out[i] = { ok: true, code: '', value: await c() }; }
    catch (e: any) {
      out[i] = { ok: false, code: String(e?.details?.code ?? e?.message ?? e).slice(0, 90) };
      if (e?.safe !== true) raw.push(`${e?.code ?? ''} ${String(e?.message ?? e).replace(/\s+/g, ' ').slice(-160)}`);
    }
  }));
  return out;
}
const codes = (o: Out[]) => o.map(x => (x.ok ? 'ok' : x.code)).join(', ');

async function actorFor(id: string): Promise<Actor> {
  const user = await prisma.user.findFirstOrThrow({
    where: { id, clientId: DEV_CLIENT_ID },
    select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } }
  });
  return { kind: 'USER', clientId: DEV_CLIENT_ID, id: user.id, name: user.name, roles: user.roles.map(r => r.role.name),
    permissions: [...new Set(user.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))] };
}

let manager: Actor, cashier: Actor, itemId: string, item2: string;
const counters: string[] = [];
const cash = (amountPaise: number) => ({ method: 'CASH', amountPaise });
const customer = async () => (await findOrCreate(cashier, { phone: '9' + String(Date.now()).slice(-5) + String(1000 + ++n).slice(-4), name: `Race ${run}` })).customer.id;
const sell = (extra: any = {}) => completeSale(manager, { onceKey: key(), counterId: counters[0], lines: [{ itemId, qty: 1 }], payments: [cash(PRICE)], ...extra } as any).then((r: any) => r.sale);
const back = (sale: any, qty: number, refund: any = { method: 'CASH' }, counterId = counters[1]) => createReturn(manager, sale.id, { onceKey: key(), counterId, lines: [{ saleLineId: sale.lines[0].id, qty }], reason: 'Wrong size', refund } as any);
const paid = (saleId: string, statuses: string[]) => prisma.payment.aggregate({ where: { saleId, status: { in: statuses as any } }, _sum: { amountPaise: true } }).then(r => r._sum.amountPaise ?? 0);
const credit = async (id: string) => (await prisma.customer.findUniqueOrThrow({ where: { id } })).storeCreditPaise;
const ledger = async (id: string) => (await prisma.storeCreditEntry.aggregate({ where: { customerId: id }, _sum: { amountPaise: true } }))._sum.amountPaise ?? 0;
const returnedQty = (saleId: string) => prisma.returnLine.aggregate({ where: { returnRow: { originalSaleId: saleId } }, _sum: { qty: true } }).then(r => r._sum?.qty ?? 0);
const qty = async (id: string) => (await prisma.item.findUniqueOrThrow({ where: { id } })).cachedQty;

async function rush() {
  console.log('\na festival rush: forty different bills from four counters at once');
  const before = await qty(itemId);
  const r = await all(...Array.from({ length: 40 }, (_, i) => () => sell({ counterId: counters[i % counters.length] })));
  const done = r.filter(x => x.ok).map(x => x.value);
  ok('every bill is made', done.length === 40, codes(r.filter(x => !x.ok)));
  const nos = done.map(s => Number(/(\d+)$/.exec(s.invoiceNo)![1])).sort((a, b) => a - b);
  ok('forty different invoice numbers, in one unbroken run (GST)', new Set(nos).size === nos.length && nos[nos.length - 1] - nos[0] === nos.length - 1, `${nos[0]}..${nos[nos.length - 1]} for ${nos.length}`);
  ok('the shelf count drops by exactly forty', before! - (await qty(itemId))! === done.length, `${before} -> ${await qty(itemId)}`);
  const ids = done.map(s => s.id);
  ok('every bill has its own payment, forty thousand rupees in all', (await prisma.payment.aggregate({ where: { saleId: { in: ids }, status: 'COLLECTED' }, _sum: { amountPaise: true } }))._sum.amountPaise === PRICE * done.length);
}

async function sameBill() {
  console.log('\none bill, taken back at three tills: a refund, an exchange and store credit');
  let over = 0, none = 0; const said = new Set<string>();
  for (let i = 0; i < ROUNDS; i++) {
    const c = await customer();
    const s = await sell({ customerId: c });
    const r = await all(() => back(s, 1), () => back(s, 1, { method: 'STORE_CREDIT' }, counters[2]),
      () => createExchange(manager, s.id, { onceKey: key(), lines: [{ saleLineId: s.lines[0].id, qty: 1 }], reason: 'Wants the green one', newSale: { counterId: counters[3], lines: [{ itemId: item2, qty: 1 }], payments: [] } } as any));
    const won = r.filter(x => x.ok).length;
    if (won > 1 || (await returnedQty(s.id)) > 1) over++;
    if (won === 0) none++;
    r.filter(x => !x.ok).forEach(x => said.add(x.code));
  }
  ok('the piece comes back once, never twice', over === 0, `${over} of ${ROUNDS}`);
  ok('...and one of the three always goes through', none === 0, `${none} of ${ROUNDS} gave nobody anything: ${[...said].join(' | ')}`);

  let more = 0, few = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const s = await sell({ lines: [{ itemId, qty: 3 }], payments: [cash(PRICE * 3)] });
    const was = await qty(itemId);
    const r = await all(() => back(s, 2), () => back(s, 2, { method: 'CASH' }, counters[2]), () => back(s, 1, { method: 'CASH' }, counters[3]));
    const q = await returnedQty(s.id);
    if (q > 3) more++;
    if (r.filter(x => x.ok).length === 0) few++;
    const refunds = (await prisma.payment.aggregate({ where: { saleId: s.id, amountPaise: { lt: 0 } }, _sum: { amountPaise: true } }))._sum.amountPaise ?? 0;
    if (Math.abs(refunds) > q * PRICE || (await qty(itemId))! - was! !== q) more++;
  }
  ok('three bought, 2 + 2 + 1 brought back at once: never more than three, and stock matches', more === 0, `${more} of ${ROUNDS}`);
  ok('...and the returns that fit are taken', few === 0, `${few} of ${ROUNDS}`);
}

async function orders() {
  console.log('\na kept order: two tills collect the balance while a third hands it over');
  let over = 0, lost = 0, gone = 0; const said = new Set<string>();
  for (let i = 0; i < ROUNDS; i++) {
    const s = await sell({ kind: 'KEPT', customerId: await customer(), payments: [cash(30_000)] });
    const r = await all(() => collect(manager, s.id, { onceKey: key(), counterId: counters[0], payments: [cash(70_000)] } as any), () => collect(manager, s.id, { onceKey: key(), counterId: counters[1], payments: [cash(70_000)] } as any),
      () => handOver(manager, s.id, { acceptDue: true }), () => handOver(manager, s.id, { acceptDue: true }));
    const got = await paid(s.id, ['COLLECTED']);
    if (got > PRICE) over++;
    if (got !== PRICE) lost++;
    if (r.slice(2).filter(x => x.ok).length !== 1) gone++;
    r.filter(x => !x.ok).forEach(x => said.add(x.code));
  }
  ok('the balance is taken once, never twice', over === 0, `${over} of ${ROUNDS} over-collected`);
  ok('...and it is taken', lost === 0, `${lost} of ${ROUNDS}: ${[...said].join(' | ')}`);
  ok('...the goods go out once', gone === 0, `${gone} of ${ROUNDS}`);

  console.log('\na credit bill: paid at one till, written off at another, brought back at a third');
  let wrong = 0, both = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const c = await customer();
    const s = await sell({ payLater: true, customerId: c, payments: [] });
    const r = await all(() => collect(manager, s.id, { onceKey: key(), counterId: counters[0], payments: [cash(PRICE)] } as any), () => writeOff(manager, s.id, { onceKey: key(), reason: 'Will never pay' }), () => back(s, 1, { method: 'STORE_CREDIT' }));
    const got = await paid(s.id, ['COLLECTED']), off = await paid(s.id, ['WRITTEN_OFF']);
    const held = await credit(c);
    if (got + off > PRICE) both++;
    // Credit given back only for money that really came in.
    if (held > Math.max(0, got) || held !== await ledger(c)) wrong++;
    if (r.every(x => !x.ok)) wrong++;
  }
  ok('never both paid and written off', both === 0, `${both} of ${ROUNDS}`);
  ok('...and no store credit given back for money that never came', wrong === 0, `${wrong} of ${ROUNDS}`);
}

async function checks() {
  console.log('\na UPI payment being checked: one person says it came, another says it never did');
  let two = 0, torn = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const s = await sell({ customerId: await customer(), payments: [{ method: 'UPI', amountPaise: PRICE, unconfirmed: true }] });
    const p = await prisma.payment.findFirstOrThrow({ where: { saleId: s.id } });
    const ref = String(Date.now()).slice(-8) + String(1000 + ++n).slice(-4);
    const r = await all(() => resolve(manager, p.id, { arrived: true, reference: ref }), () => resolve(manager, p.id, { arrived: false, note: 'Not in the bank statement' }), () => resolve(manager, p.id, { arrived: true, reference: ref }));
    if (r.filter(x => x.ok).length !== 1) two++;
    const now = await prisma.payment.findUniqueOrThrow({ where: { id: p.id } });
    const won = r.findIndex(x => x.ok);
    if (now.status !== (won === 1 ? 'VOID' : 'COLLECTED')) torn++;
  }
  ok('one answer counts, the others are told it is settled', two === 0, `${two} of ${ROUNDS}`);
  ok('...and the payment is what the winner said', torn === 0, `${torn} of ${ROUNDS}`);

  console.log('\none UPI payment shown at four tills for four different bills');
  const utr = () => String(Date.now()).slice(-8) + String(3000 + ++n).slice(-4);
  let many = 0, none = 0, mixed = 0; const said = new Set<string>();
  for (let i = 0; i < ROUNDS; i++) {
    const ref = utr();
    const r = await all(...[0, 1, 2, 3].map(t => () => sell({ counterId: counters[t], payments: [{ method: 'UPI', amountPaise: PRICE, reference: ref }] })));
    const won = r.filter(x => x.ok).length;
    if (won > 1) many++;
    if (won === 0) none++;
    r.filter(x => !x.ok).forEach(x => said.add(x.code));
    // The same reference on a new bill, on an order's balance, and typed on Payment checks.
    const ref2 = utr();
    const kept = await sell({ kind: 'KEPT', customerId: await customer(), payments: [cash(30_000)] });
    const waiting = await sell({ customerId: await customer(), payments: [{ method: 'UPI', amountPaise: PRICE, unconfirmed: true }] });
    const wp = await prisma.payment.findFirstOrThrow({ where: { saleId: waiting.id } });
    const q = await all(() => sell({ payments: [{ method: 'UPI', amountPaise: PRICE, reference: ref2 }] }),
      () => collect(manager, kept.id, { onceKey: key(), counterId: counters[1], payments: [{ method: 'UPI', amountPaise: 70_000, reference: ref2 }] } as any),
      () => resolve(manager, wp.id, { arrived: true, reference: ref2 }));
    const rows = await prisma.payment.count({ where: { clientId: DEV_CLIENT_ID, reference: ref2, status: { in: ['COLLECTED', 'NEEDS_CHECKING'] } } });
    if (q.filter(x => x.ok).length !== 1 || rows !== 1) mixed++;
  }
  ok('it pays for one bill only', many === 0, `${many} of ${ROUNDS} paid for more than one`);
  ok('...and one of them does go through', none === 0 && [...said].every(c => c === 'APPROVAL_REQUIRED'), `${none}; ${[...said].join(' | ')}`);
  ok('a new bill, an order\'s balance and Payment checks with the same reference at once: one of the three', mixed === 0, `${mixed} of ${ROUNDS}`);
}

async function drawer() {
  console.log('\nRs 1,000 in the drawer, and everyone wants Rs 800 of it');
  let below = 0, many = 0; const said = new Set<string>();
  for (let i = 0; i < ROUNDS; i++) {
    const c = await prisma.counter.create({ data: { clientId: DEV_CLIENT_ID, name: `Race drawer ${run}-${i}` } });
    const cust = await customer();
    const s = await sell({ customerId: cust, lines: [{ itemId, qty: 1 }] });
    await back(s, 1, { method: 'STORE_CREDIT' });                          // Rs 1,000 of credit to pay out
    const s2 = await sell({ counterId: counters[1] });
    const { shift } = await open(manager, { counterId: c.id, openingCashPaise: 100_000 }) as any;
    const id = shift?.id ?? (await prisma.shift.findFirstOrThrow({ where: { counterId: c.id, closedAt: null } })).id;
    const r = await all(
      () => move(manager, { counterId: c.id, direction: 'OUT', amountPaise: 80_000, reason: 'To the bank', onceKey: key() }),
      () => move(manager, { counterId: c.id, direction: 'OUT', amountPaise: 80_000, reason: 'Tailor paid', onceKey: key() }),
      () => back(s2, 1, { method: 'CASH' }, c.id),
      () => payOutCredit(manager, cust, { amountPaise: 80_000, method: 'CASH', counterId: c.id, onceKey: key() } as any));
    const fig = await cashFigures(prisma, id, 100_000);
    if ((fig as any).expectedPaise < 0) below++;
    if (r.filter(x => x.ok).length !== 1) many++;
    r.filter(x => !x.ok).forEach(x => said.add(x.code));
  }
  ok('the drawer never goes below nothing', below === 0, `${below} of ${ROUNDS}`);
  ok('...exactly one of them gets the cash', many === 0, `${many} of ${ROUNDS}; said: ${[...said].join(' | ')}`);

  console.log('\nthe drawer being closed while cash still moves');
  let off = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const c = await prisma.counter.create({ data: { clientId: DEV_CLIENT_ID, name: `Race close ${run}-${i}` } });
    await open(manager, { counterId: c.id, openingCashPaise: 100_000 });
    const id = (await prisma.shift.findFirstOrThrow({ where: { counterId: c.id, closedAt: null } })).id;
    await all(() => close(manager, id, { countedCashPaise: 100_000, note: 'Race' }),
      ...Array.from({ length: 4 }, () => () => sell({ counterId: c.id })),
      () => move(manager, { counterId: c.id, direction: 'OUT', amountPaise: 20_000, reason: 'Tea', onceKey: key() }),
      () => close(manager, id, { countedCashPaise: 100_000, note: 'Race' }));
    const shut = await prisma.shift.findUniqueOrThrow({ where: { id } });
    const fig: any = await cashFigures(prisma, id, 100_000);
    if (!shut.closedAt || (shut as any).expectedCashPaise !== fig.expectedPaise) off++;
  }
  ok('what the close wrote down is exactly what went through that drawer', off === 0, `${off} of ${ROUNDS}`);
}

async function creditRace() {
  console.log('\none customer\'s store credit: paid out, spent on a bill, and added to, all at once');
  let neg = 0, sum = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const c = await customer();
    const a = await sell({ customerId: c }), b = await sell({ customerId: c });
    await back(a, 1, { method: 'STORE_CREDIT' });
    await all(() => payOutCredit(manager, c, { amountPaise: PRICE, method: 'UPI', reference: String(Date.now()).slice(-8) + String(2000 + ++n).slice(-4), onceKey: key() } as any),
      () => sell({ customerId: c, payments: [{ method: 'CREDIT', amountPaise: PRICE }] }),
      () => back(b, 1, { method: 'STORE_CREDIT' }));
    const now = await credit(c);
    if (now < 0) neg++;
    if (now !== await ledger(c)) sum++;
  }
  ok('never below nothing', neg === 0, `${neg} of ${ROUNDS}`);
  ok('...and the ledger always adds up to the balance', sum === 0, `${sum} of ${ROUNDS}`);
}

async function parked() {
  console.log('\na parked bill: brought back at one till while another deletes it');
  let wrong = 0; const seen: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const held: any = await park(cashier, { counterId: counters[0], label: `Race ${run} ${i}`, payload: { lines: [{ itemId, qty: 1 }] } } as any);
    const r = await all(() => recall(cashier, held.id), () => discard(manager, held.id), () => recall(manager, held.id));
    if (r.filter(x => x.ok).length !== 1) { wrong++; seen.push(codes(r)); }
  }
  ok('it is brought back once or deleted, never both', wrong === 0, `${wrong} of ${ROUNDS}: ${seen.join(' / ')}`);
}

async function mergedInCrm() {
  console.log('\nCRM joins two customers into one while the tills are serving them');
  const crmShop = `crm-race-${run}`;
  const was = await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID }, select: { platformClientId: true, platformModules: true } });
  await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { platformClientId: crmShop, platformModules: ['pos', 'crm'] } });
  const linked = async (id: string, crm: string) => { await prisma.crmCustomerLink.upsert({ where: { customerId: id }, update: { crmCustomerId: crm, linkedAt: new Date() }, create: { customerId: id, clientId: DEV_CLIENT_ID, crmCustomerId: crm, linkedAt: new Date() } }); };
  const bad = { money: [] as string[], stray: [] as string[], undo: [] as string[], applied: 0 };
  try {
    for (let i = 0; i < ROUNDS * 2; i++) {
      const d = await customer(), k = await customer();
      await linked(d, `crm-d-${run}-${i}`); await linked(k, `crm-k-${run}-${i}`);
      const a = await sell({ customerId: d }), b = await sell({ customerId: d });
      await back(a, 1, { method: 'STORE_CREDIT' });                                  // Rs 1,000 of credit on the one being joined
      const r = await all(
        () => applyCrmEvent({ id: `ev-race-${run}-${i}`, kind: 'customer.merged', clientId: crmShop, payload: { from: `crm-d-${run}-${i}`, into: `crm-k-${run}-${i}` } }),
        () => sell({ customerId: d, payments: [{ method: 'CREDIT', amountPaise: PRICE }] }),
        () => back(b, 1, { method: 'STORE_CREDIT' }),
        () => sell({ customerId: d, counterId: counters[3] }),
        () => payOutCredit(manager, d, { amountPaise: 50_000, method: 'UPI', reference: String(Date.now()).slice(-8) + String(4000 + ++n).slice(-4), onceKey: key() } as any));
      if (r[0].ok && r[0].value.applied) bad.applied++;
      const [cd, ck, ld, lk] = [await credit(d), await credit(k), await ledger(d), await ledger(k)];
      if (cd !== 0 || ck < 0 || cd !== ld || ck !== lk) bad.money.push(`joined one has ${cd} (ledger ${ld}), kept one ${ck} (ledger ${lk})`);
      const left = await prisma.sale.count({ where: { customerId: d } }) + await prisma.return.count({ where: { customerId: d } });
      if (left) bad.stray.push(String(left));
      // And undone in CRM while the kept one spends.
      const u = await sell({ customerId: k }); await back(u, 1, { method: 'STORE_CREDIT' });
      await all(() => applyCrmEvent({ id: `ev-undo-${run}-${i}`, kind: 'customer.unmerged', clientId: crmShop, payload: { restored: `crm-d-${run}-${i}`, from: `crm-k-${run}-${i}` } }),
        () => sell({ customerId: k, payments: [{ method: 'CREDIT', amountPaise: PRICE }] }));
      const [xd, xk] = [await credit(d), await credit(k)];
      if (xd < 0 || xk < 0 || xd !== await ledger(d) || xk !== await ledger(k)) bad.undo.push(`${xd} / ${xk}`);
    }
  } finally { await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: was }); }
  const of = ROUNDS * 2;
  ok('every join is applied', bad.applied === of, `${bad.applied} of ${of}`);
  ok('no store credit is made, lost or left behind: nobody below zero, both ledgers add up', bad.money.length === 0, `${bad.money.length} of ${of}: ${bad.money.slice(0, 3).join('; ')}`);
  ok('no bill or return is left on the one that was joined', bad.stray.length === 0, `${bad.stray.length} of ${of}`);
  ok('undone while the kept one is spending: still nobody below zero, ledgers add up', bad.undo.length === 0, `${bad.undo.length} of ${of}: ${bad.undo.slice(0, 3).join('; ')}`);
}

async function erased() {
  console.log('\na customer erased in Inventory while a till is billing them');
  let stray = 0, held = 0;
  for (let i = 0; i < ROUNDS * 2; i++) {
    const c = await customer();
    const phone = (await prisma.customer.findUniqueOrThrow({ where: { id: c } })).phone;
    const a = await sell({ customerId: c });
    await all(() => eraseHere(DEV_CLIENT_ID, { id: i, phone, erasedAt: new Date().toISOString() }), () => sell({ customerId: c }), () => back(a, 1, { method: 'STORE_CREDIT' }), () => sell({ customerId: c, counterId: counters[2] }));
    const now = await prisma.customer.findUniqueOrThrow({ where: { id: c } });
    if (!now.deletedAt) continue;                                                      // kept: they bought again after the erasure
    if (await prisma.sale.count({ where: { customerId: c, createdAt: { gt: now.deletedAt } } })) stray++;
    if (now.storeCreditPaise !== 0) held++;
  }
  // What an erased customer's old bill says from then on.
  const c = await customer();
  const phone = (await prisma.customer.findUniqueOrThrow({ where: { id: c } })).phone;
  const old = await sell({ customerId: c }), old2 = await sell({ customerId: c });
  await eraseHere(DEV_CLIENT_ID, { id: 'x', phone, erasedAt: new Date().toISOString() });
  const shown = JSON.stringify(await getSale(manager, old.id));
  const cn = await back(old, 1);
  const told = await prisma.webhookEvent.findFirst({ where: { clientId: DEV_CLIENT_ID, invoiceNo: cn.creditNote.creditNoteNo, eventType: 'sale.returned' }, orderBy: { sequence: 'desc' } });
  ok('their old bill no longer shows or sends "erased:..." as a phone number', !/erased:|••••/.test(shown) && !!told && !JSON.stringify(told.payload).includes('erased:'), `${shown.match(/.{30}(erased:|••••).{20}/)?.[0] ?? ''} ${told ? JSON.stringify(told.payload).slice(0, 160) : 'no event'}`);
  ok('...it can still be brought back', !!cn);
  const now2 = await customer();
  const given = await all(() => createReturn(manager, old2.id, { onceKey: key(), counterId: counters[1], customerId: now2, lines: [{ saleLineId: old2.lines[0].id, qty: 1 }], reason: 'Wrong size', refund: { method: 'STORE_CREDIT' } } as any));
  ok('...and as store credit, to the person standing there now', given[0].ok && (await credit(now2)) === PRICE, given[0].code);
  ok('no new bill is put on a customer who is already erased', stray === 0, `${stray} of ${ROUNDS * 2}`);
  ok('...and no store credit is given to one', held === 0, `${held} of ${ROUNDS * 2}`);
}

async function main() {
  console.log('\nverify-till-collisions');
  await seed();
  manager = await actorFor('dev-manager');
  cashier = await actorFor('dev-cashier');
  const owner = await actorFor('dev-owner');
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) throw new Error('dev-shop is connected to an Inventory here: this suite is for a shop on its own.');
  await saveItem(owner, { code: `TC-${run}`, name: `Race saree ${run}`, price: '1000', gst: '0', qty: '1000' });
  await saveItem(owner, { code: `TD-${run}`, name: `Race saree green ${run}`, price: '1000', gst: '0', qty: '1000' });
  const id = async (code: string) => (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code } } })).id;
  itemId = await id(`TC-${run}`); item2 = await id(`TD-${run}`);
  // Counters of this run's own, each with its drawer open and full, so cash rules are the ones under test.
  for (let i = 0; i < 4; i++) {
    const c = await prisma.counter.create({ data: { clientId: DEV_CLIENT_ID, name: `Race ${run}-${i + 1}` } });
    counters.push(c.id);
    await open(manager, { counterId: c.id, openingCashPaise: 10_000_000 });
  }
  for (const part of [rush, sameBill, orders, checks, drawer, creditRace, parked, mergedInCrm, erased]) {
    try { await part(); } catch (e: any) { ok(`${part.name} ran to its end`, false, e?.stack ?? String(e)); }
  }
  ok('nobody, in any of it, was shown a database error', raw.length === 0, `${raw.length}: ${[...new Set(raw)].slice(0, 4).join(' || ')}`);
}

main()
  .catch(e => { console.error(e); failed++; })
  .finally(async () => {
    // Bills stay (a local test shop), but out of "today": hundreds of them trip the next suite that reads the day's
    // bills through the API's per-minute limit. The counters go out of the way of the till's own.
    await prisma.$executeRaw`UPDATE sales SET created_at = created_at - interval '400 days' WHERE client_id = ${DEV_CLIENT_ID} AND once_key LIKE ${'tc-' + run + '-%'}`.catch(() => undefined);
    await prisma.shift.updateMany({ where: { counter: { name: { contains: run } }, closedAt: null }, data: { closedAt: new Date() } }).catch(() => undefined);
    await prisma.counter.updateMany({ where: { clientId: DEV_CLIENT_ID, name: { contains: run } }, data: { active: false } }).catch(() => undefined);
    console.log(`\n${passed} passed, ${failed} failed\n`);
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  });
