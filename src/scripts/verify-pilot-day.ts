/**
 * verify-pilot-day -- one full shop day, start to close, and it must balance. Phase 13 gate.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:pilot-day
 *
 * "A real-shop pilot balances through day close" (MASTER §15). Before the real day at sphl, this
 * rehearses one: a fresh shop set up exactly as sphl will be (the platform endpoint), the till
 * opened with a password, staff taking turns by PIN, the items imported from a spreadsheet, and a
 * busy day through the REAL server with REAL sign-ins -- no dev user, no service shortcuts.
 *
 * THE TEST KEEPS ITS OWN BOOKS. Every rupee that changes hands is added to a tally written here, from
 * what the test itself did -- never read back from the POS. At close the drawer, the day close,
 * the reports, the accountant's export and the public API must all agree with that tally, and with
 * each other, to the paisa. Then the closed day's bills must still open, reprint and take a return.
 */

import { spawn, execSync } from 'child_process';
import { randomUUID, randomBytes } from 'crypto';
import { prisma } from '../lib/prisma';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const rs = (p: number) => `Rs ${(p / 100).toLocaleString('en-IN')}`;

const PORT = 4011;
// POS_TEST_BASE: run against an already-running server (e.g. the production build on 4012) instead
// of starting one -- with that server's platform key in POS_PLATFORM_KEY.
const EXTERNAL = process.env.POS_TEST_BASE ?? null;
const BASE = EXTERNAL ?? `http://127.0.0.1:${PORT}/api/v1`;
const PLATFORM_KEY = EXTERNAL ? process.env.POS_PLATFORM_KEY! : randomBytes(24).toString('hex');

async function call(method: string, path: string, opts: { staff?: string; till?: string; platform?: string; key?: string; body?: unknown } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.staff ? { authorization: `Bearer ${opts.staff}` } : {}),
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.till ? { 'x-till-token': opts.till } : {}),
      ...(opts.platform ? { 'x-platform-key': opts.platform } : {})
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const ct = res.headers.get('content-type') ?? '';
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  if (ct.includes('json')) { try { json = JSON.parse(buf.toString('utf8')); } catch { /* none */ } }
  if (json && json.success === false && res.status >= 400) {
    // Every step of the day is meant to work; a refusal is a failure of the rehearsal, said in full.
    throw new Error(`${method} ${path} -> ${res.status}: ${json.message} ${JSON.stringify(json.details ?? {})}`);
  }
  return { status: res.status, json, data: json?.data, buf, ct };
}

// The shop's items: whole rupees, 5% and 12% GST.
const ITEMS = [
  ['SPH-01', 'Cotton saree', 1299, 5], ['SPH-02', 'Silk saree', 12999, 5], ['SPH-03', 'Blouse piece', 449, 5],
  ['SPH-04', 'Dupatta', 2499, 5], ['SPH-05', 'Kurta', 1899, 5], ['SPH-06', 'Lehenga', 8500, 12],
  ['SPH-07', 'Fall and pico', 150, 5], ['SPH-08', 'Georgette saree', 3299, 5]
] as const;

async function main() {
  console.log('\nverify-pilot-day\n');
  const run = randomUUID().slice(0, 8);
  // A real-looking UTR, new each run: the till takes only 12 digits for UPI (since 8 Oct).
  const utr = (n: number) => String(Date.now()).slice(-8) + String(n).padStart(4, '0');
  const SHOP = `pilot-${run}`;
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = new Date();
  const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  const server = EXTERNAL ? null : spawn('npx', ['ts-node', '-T', 'src/server.ts'], {
    cwd: process.cwd(), shell: true, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DISABLE_BACKGROUND_JOBS: 'true', REQUIRE_SIGN_IN: 'true', PLATFORM_SETUP_KEY: PLATFORM_KEY }
  });
  const stop = () => { if (!server) return; try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ } };
  process.on('exit', stop);
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* starting */ }
    await wait(1000);
  }

  // ---- the test's own books ----------------------------------------------------------------
  const T = {
    bills: 0, net: 0, returns: 0, returnsTotal: 0,
    inCash: 0, inUpi: 0, inCard: 0, outCash: 0, cashIn: 0, cashOut: 0, float: 200000
  };
  const price = Object.fromEntries(ITEMS.map(([c, , p]) => [c, p * 100]));
  const paid = (ps: { method: string; amountPaise: number; unconfirmed?: boolean }[]) => {
    for (const p of ps) {
      if (p.unconfirmed) continue; // counts when the bank says it arrived
      if (p.method === 'CASH') T.inCash += p.amountPaise;
      if (p.method === 'UPI') T.inUpi += p.amountPaise;
      if (p.method === 'CARD') T.inCard += p.amountPaise;
    }
  };

  try {
    // ==========================================================================================
    console.log('morning: the shop is set up and the till opened');
    // ==========================================================================================
    const ownerEmail = `owner-${run}@pilot.test`;
    let r = await call('POST', '/platform/shops', { platform: PLATFORM_KEY, body: {
      clientId: SHOP, shopName: 'Pilot day shop', gstin: '33AABCS1234M1ZP', address: 'T Nagar, Chennai',
      owner: { name: 'Priya', email: ownerEmail, password: 'counter-open-1', pin: '2580' }
    } });
    ok('ScaleEzy sets the shop up', r.status === 201);
    r = await call('POST', '/auth/open', { body: { login: ownerEmail, password: 'counter-open-1', deviceId: `pilot-${run}` } });
    const till = r.data.tillToken;
    const owner = r.data.staffToken;
    ok('the owner opens the till', !!till && !!owner);

    const ravi = (await call('POST', '/staff', { staff: owner, body: { name: 'Ravi', role: 'CASHIER', pin: '4826' } })).data;
    const meena = (await call('POST', '/staff', { staff: owner, body: { name: 'Meena', role: 'CASHIER', pin: '6042' } })).data;
    const suresh = (await call('POST', '/staff', { staff: owner, body: { name: 'Suresh', role: 'MANAGER', pin: '7319' } })).data;
    ok('three staff added', !!ravi?.id && !!meena?.id && !!suresh?.id);

    const csv = 'code,name,price,gst,qty\n' + ITEMS.map(([c, n, p, g]) => `${c},${n},${p},${g},40`).join('\n') + '\n';
    r = await call('POST', '/connections/items/import', { staff: owner, body: { file: { name: 'items.csv', base64: Buffer.from(csv).toString('base64') }, commit: true } });
    eq('the item list imported from a spreadsheet', [r.data?.added, r.data?.saved], [ITEMS.length, true]);
    const items = await prisma.item.findMany({ where: { clientId: SHOP }, select: { id: true, code: true } });
    const id = (code: string) => items.find(i => i.code === code)!.id;

    const as = async (person: { id: string }, pin: string) => (await call('POST', '/auth/switch', { till, body: { userId: person.id, pin } })).data.staffToken as string;
    const R = await as(ravi, '4826');
    const M = await as(meena, '6042');
    const counterId = (await call('GET', '/shop', { staff: R })).data.counters[0].id;

    r = await call('POST', '/shifts', { staff: R, body: { counterId, openingCashPaise: T.float } });
    const shiftId = r.data?.open?.id ?? (await call('GET', `/shifts/counter/${counterId}`, { staff: R })).data.open.id;
    ok(`Ravi opens the drawer with a ${rs(T.float)} float`, !!shiftId);

    // ==========================================================================================
    console.log('\nthe day: two cashiers, every kind of bill');
    // ==========================================================================================
    let n = 0;
    const saleIds: Record<string, any> = {};
    async function sell(who: string, lines: [string, number, number?][], payments: any[], extra: any = {}, tag?: string) {
      n++;
      const expected = lines.reduce((s, [c, q, o]) => s + (o ?? price[c]) * q, 0) - (extra.billDiscountPaise ?? 0);
      const body = {
        onceKey: `pilot-${run}-${n}`, counterId,
        lines: lines.map(([c, q, o]) => ({ itemId: id(c), qty: q, ...(o ? { overridePricePaise: o } : {}) })),
        payments, ...extra
      };
      const res = await call('POST', '/sales', { staff: who, body });
      if (res.data.sale.totalPaise !== expected) ok(`bill ${n} comes to what the tags say`, false, `${res.data.sale.totalPaise} vs ${expected}`);
      T.bills++; T.net += expected; paid(payments);
      if (tag) saleIds[tag] = res.data.sale;
      return res.data.sale;
    }
    const methods = ['CASH', 'UPI', 'CARD', 'SPLIT'];
    const codes = ITEMS.map(i => i[0]);
    let mismatches = 0;
    const before = failed;
    for (let i = 0; i < 24; i++) {
      const who = i < 12 ? R : M;
      const a = codes[i % codes.length];
      const b = codes[(i * 3 + 1) % codes.length];
      const lines: [string, number][] = i % 3 === 0 ? [[a, 1], [b, 2]] : [[a, 1 + (i % 2)]];
      const total = lines.reduce((s, [c, q]) => s + price[c] * q, 0);
      const disc = i % 7 === 3 ? Math.floor(total * 0.05 / 100) * 100 : 0; // 5%, within the cashier's own limit
      const due = total - disc;
      const m = methods[i % 4];
      const payments = m === 'SPLIT'
        ? [{ method: 'CASH', amountPaise: Math.floor(due / 200) * 100 }, { method: 'UPI', amountPaise: due - Math.floor(due / 200) * 100, reference: utr(i) }]
        : [{ method: m, amountPaise: due, ...(m === 'UPI' ? { reference: utr(100 + i) } : m !== 'CASH' ? { reference: `${m}-${run}-${i}` } : {}) }];
      await sell(who, lines, payments, disc ? { billDiscountPaise: disc } : {}, `s${i}`);
    }
    mismatches = failed - before;
    ok('24 bills across both cashiers, each coming to what the tags say', mismatches === 0);

    // A 15% discount: over Meena's limit, so Suresh's PIN approves it in place.
    const big = price['SPH-02'];
    const d15 = Math.floor(big * 0.15 / 100) * 100;
    await sell(M, [['SPH-02', 1]], [{ method: 'CASH', amountPaise: big - d15 }], { billDiscountPaise: d15, approval: { pin: '7319', reason: 'Regular customer' } }, 'disc15');
    ok('a 15% discount, approved by the manager\'s PIN', !!saleIds.disc15);
    // A price change: Meena cannot on her own; Suresh approves.
    await sell(M, [['SPH-04', 1, 219900]], [{ method: 'CASH', amountPaise: 219900 }], { approval: { pin: '7319', reason: 'Damaged edge' } }, 'override');
    ok('a price change, approved', !!saleIds.override);
    // UPI the customer says they paid, not yet seen in the bank.
    const upiCheck = await sell(M, [['SPH-05', 1]], [{ method: 'UPI', amountPaise: price['SPH-05'], unconfirmed: true }], {}, 'upicheck');

    // A kept order: blouse to be stitched, Rs 500 now, the rest at pickup.
    const cust = (await call('POST', '/customers', { staff: M, body: { phone: '9' + String(Date.now()).slice(-9), name: 'Kamala' } })).data;
    const customerId = (cust.customer ?? cust).id;
    const kept = await sell(M, [['SPH-02', 1], ['SPH-07', 1]], [{ method: 'CASH', amountPaise: 50000 }], { kind: 'KEPT', customerId, note: 'Fall and pico' }, 'kept');
    ok('a kept order with Rs 500 advance', kept.kind === 'KEPT');

    // Petty cash out (Meena needs Suresh), and change brought in.
    await call('POST', '/shifts/cash', { staff: M, body: { counterId, direction: 'OUT', amountPaise: 30000, reason: 'Tea and courier', onceKey: `pilot-${run}-out`, approval: { pin: '7319', reason: 'Petty cash' } } });
    T.cashOut += 30000;
    await call('POST', '/shifts/cash', { staff: M, body: { counterId, direction: 'IN', amountPaise: 50000, reason: 'Change from the bank', onceKey: `pilot-${run}-in` } });
    T.cashIn += 50000;
    ok('petty cash out (approved) and change in', true);

    // ==========================================================================================
    console.log('\nafternoon: a return, an exchange, a balance collected, the bank checked');
    // ==========================================================================================
    const s1 = saleIds.s1; // a bill with no discount
    const back = s1.lines[0];
    await call('POST', `/returns/bill/${s1.id}`, { staff: R, body: {
      onceKey: `pilot-${run}-r1`, counterId, lines: [{ saleLineId: back.id, qty: 1 }], reason: 'Wrong colour', refund: { method: 'CASH' },
      approval: { pin: '7319', reason: 'Checked the piece' }
    } });
    T.returns++; T.returnsTotal += back.unitPricePaise; T.outCash += back.unitPricePaise;
    ok(`a return, cash back ${rs(back.unitPricePaise)}, approved`, true);

    // Exchange: a Rs 1,299 saree for a Rs 3,299 one, Rs 2,000 more in cash.
    const s4 = saleIds.s8; // SPH-01 x1 per the loop (i=8: a=codes[0], one line, qty 1)
    const x = s4.lines.find((l: any) => l.unitPricePaise === price['SPH-01']);
    const diff = price['SPH-08'] - price['SPH-01'];
    await call('POST', `/returns/bill/${s4.id}/exchange`, { staff: R, body: {
      onceKey: `pilot-${run}-x1`, lines: [{ saleLineId: x.id, qty: 1 }], reason: 'Size',
      approval: { pin: '7319', reason: 'Exchange' },
      newSale: { counterId, lines: [{ itemId: id('SPH-08'), qty: 1 }], payments: [{ method: 'CASH', amountPaise: diff }] }
    } });
    T.returns++; T.returnsTotal += price['SPH-01'];
    T.bills++; T.net += price['SPH-08']; T.inCash += diff;
    ok(`an exchange: only the ${rs(diff)} difference changes hands`, true);

    // The kept order's balance, collected at pickup by card.
    const rest = kept.totalPaise - 50000;
    await call('POST', `/orders/${kept.id}/collect`, { staff: R, body: { onceKey: `pilot-${run}-c1`, counterId, payments: [{ method: 'CARD', amountPaise: rest, reference: `CARD-${run}-kept` }] } });
    T.inCard += rest;
    ok(`the kept order's ${rs(rest)} collected`, true);

    // The bank shows the UPI arrived.
    const S = await as(suresh, '7319');
    const check = (await call('GET', '/payments/awaiting-check', { staff: S })).data;
    const pay = (check.payments ?? check).find((p: any) => p.invoiceNo === upiCheck.invoiceNo || p.saleId === upiCheck.id);
    await call('POST', `/payments/${pay.id}/resolve`, { staff: S, body: { arrived: true, reference: utr(9001) } });
    T.inUpi += price['SPH-05'];
    ok('the UPI checked against the bank: it arrived', true);

    // ==========================================================================================
    console.log('\nclosing: the drawer, then the day');
    // ==========================================================================================
    const expectedDrawer = T.float + T.inCash - T.outCash + T.cashIn - T.cashOut;
    r = await call('POST', `/shifts/${shiftId}/close`, { staff: S, body: { countedCashPaise: expectedDrawer } });
    eq(`the drawer: counted ${rs(expectedDrawer)}, the till expected the same, no difference`, [r.data?.expectedPaise, r.data?.differencePaise], [expectedDrawer, 0]);

    r = await call('POST', `/day-close/${today}`, { staff: S, body: { note: 'Pilot rehearsal' } });
    const f = r.data?.closed?.figures;
    ok('the day is closed', !!r.data?.closed);
    eq('bills: count and net, to the paisa', [f?.bills?.count, f?.bills?.netPaise], [T.bills, T.net]);
    eq('returns: count and total', [f?.returns?.count, f?.returns?.totalPaise], [T.returns, T.returnsTotal]);
    eq('money in by method: cash, UPI, card', [f?.paidIn?.CASH, f?.paidIn?.UPI, f?.paidIn?.CARD], [T.inCash, T.inUpi, T.inCard]);
    eq('cash refunded', f?.paidOut?.CASH ?? 0, T.outCash);
    eq('the cash position', f?.cash?.positionPaise, expectedDrawer);
    eq('counted, with no variance', [f?.cash?.countedPaise, f?.cash?.variancePaise], [expectedDrawer, 0]);
    eq('nothing left to check, nothing waiting on a till', [f?.paymentsToCheck, f?.pendingSync], [0, 0]);

    // The same day, read four other ways, must say the same.
    const rep = (await call('GET', `/reports?from=${today}&to=${today}`, { staff: S })).data;
    eq('the report agrees: bills and net', [rep?.sales?.bills, rep?.sales?.netPaise], [T.bills, T.net]);
    const out = await call('GET', `/connections/exports/sales.csv?from=${today}&to=${today}`, { staff: owner });
    const rows = out.buf.toString('utf8').trim().split('\r\n').slice(1).map(l => l.split(','));
    const header = out.buf.toString('utf8').replace(/^﻿/, '').split('\r\n')[0].split(',');
    const totalCol = header.indexOf('Total');
    const csvNet = Math.round(rows.reduce((s, c) => s + Number(c[totalCol]), 0) * 100);
    eq('the accountant\'s export: bills minus credit notes', csvNet, T.net - T.returnsTotal);
    const key = (await call('POST', '/connections/api-keys', { staff: owner, body: { name: 'Pilot books', scopes: ['day:read'] } })).data.key;
    const api = (await call('GET', `/integration/day-close/${today}`, { key })).data;
    eq('the public API reads the same closed day', [api?.closed, api?.figures?.bills?.netPaise, api?.figures?.cash?.positionPaise], [true, T.net, expectedDrawer]);
    const audit = await prisma.auditLog.count({ where: { clientId: SHOP, action: { in: ['approval.granted', 'till.opened', 'day.closed', 'return.created', 'exchange.created'] } } });
    ok('the day is on the audit trail: approvals, opening, returns, the close', audit >= 7, String(audit));

    // ==========================================================================================
    console.log('\nafter the close: history stays readable, reprintable, returnable');
    // ==========================================================================================
    const s2 = saleIds.s2;
    r = await call('GET', `/bills/${s2.id}`, { staff: R });
    eq('a closed day\'s bill opens, as it was charged', [r.data?.invoiceNo, r.data?.totalPaise], [s2.invoiceNo, s2.totalPaise]);
    r = await call('GET', `/bills/${s2.id}/receipt.pdf`, { staff: R });
    ok('and reprints as a PDF', r.buf.subarray(0, 5).toString() === '%PDF-');
    await call('POST', `/returns/bill/${s2.id}`, { staff: R, body: {
      onceKey: `pilot-${run}-late`, counterId, lines: [{ saleLineId: s2.lines[0].id, qty: 1 }], reason: 'Came back after close', refund: { method: 'UPI', reference: utr(9002) },
      approval: { pin: '7319', reason: 'Late return' }
    } });
    const after = (await call('GET', `/day-close/${today}`, { staff: S })).data;
    ok('a return after the close is taken', true);
    ok('the closed figures do not move; it shows "since closing" instead', after.closed.figures.bills.netPaise === T.net && after.closed.since?.returnsPaise === s2.lines[0].unitPricePaise,
      JSON.stringify(after.closed.since));

    console.log(`\n      the day: ${T.bills} bills, ${rs(T.net)} sold, ${T.returns} returned (${rs(T.returnsTotal)}), drawer ${rs(expectedDrawer)}`);
  } finally {
    stop();
    const cid = SHOP;
    await prisma.webhookDelivery.deleteMany({ where: { clientId: cid } });
    await prisma.approval.deleteMany({ where: { clientId: cid } });
    await prisma.returnRefund.deleteMany({ where: { clientId: cid } });
    await prisma.returnLine.deleteMany({ where: { returnRow: { clientId: cid } } });
    await prisma.return.deleteMany({ where: { clientId: cid } });
    await prisma.payment.deleteMany({ where: { clientId: cid } });
    await prisma.saleLine.deleteMany({ where: { sale: { clientId: cid } } });
    await prisma.sale.deleteMany({ where: { clientId: cid } });
    await prisma.webhookEvent.deleteMany({ where: { clientId: cid } });
    await prisma.cashMovement.deleteMany({ where: { clientId: cid } }).catch(() => undefined);
    await prisma.shift.deleteMany({ where: { clientId: cid } });
    await prisma.dayClose.deleteMany({ where: { clientId: cid } });
    await prisma.invoiceSeries.deleteMany({ where: { clientId: cid } });
    await prisma.item.deleteMany({ where: { clientId: cid } });
    await prisma.customer.deleteMany({ where: { clientId: cid } });
    await prisma.apiKey.deleteMany({ where: { clientId: cid } });
    await prisma.tillSession.deleteMany({ where: { clientId: cid } });
    await prisma.auditLog.deleteMany({ where: { clientId: cid } });
    await prisma.userRole.deleteMany({ where: { user: { clientId: cid } } });
    await prisma.user.deleteMany({ where: { clientId: cid } });
    await prisma.rolePermission.deleteMany({ where: { role: { clientId: cid } } });
    await prisma.role.deleteMany({ where: { clientId: cid } });
    await prisma.device.deleteMany({ where: { clientId: cid } });
    await prisma.counter.deleteMany({ where: { clientId: cid } });
    await prisma.shopSettings.deleteMany({ where: { clientId: cid } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });
