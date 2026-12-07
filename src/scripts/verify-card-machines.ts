/**
 * verify-card-machines -- the till sends the amount to the shop's card machine (24 Oct): Pine Labs
 * Cloud and Razorpay POS, against stand-ins built from their public documents.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-card-machines.ts
 *
 * What must hold: only "approved for exactly this amount" is money in; anything unclear is a payment to
 * check, never "declined"; one request pays one bill; the keys never leave the server.
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { paymentSchema } from '../services/sale/sale.schema';
import {
  listMachines, addMachine, changeMachine, startRequest, requestStatus, cancelRequest,
  confirmCardPayments, useTransport, readPine, readRazorpayPos
} from '../services/card-machines';
import { collect } from '../services/orders';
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

/** Pine Labs and Razorpay POS as their documents describe them. `down` makes them unreachable. */
const stand = {
  calls: [] as { url: string; body: any }[],
  down: false,
  pine: new Map<string, { amount: number; state: 'UPLOADED' | 'APPROVED' | 'CANCELLED' | 'ODD'; paid?: number }>(),
  ezetap: new Map<string, { amount: number; status: string; code: string; paid?: number }>(),
  n: 10_000_000 + Math.floor(Math.random() * 80_000_000)
};
useTransport(async (url, body: any) => {
  stand.calls.push({ url, body });
  if (stand.down) return null;
  const path = url.split('/').pop();
  if (url.includes('plutuscloudservice')) {
    if (body.SecurityToken !== 'pine-secret-token') return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'INVALID SECURITY TOKEN' } };
    if (path === 'UploadBilledTransaction') {
      const ref = String(++stand.n);
      stand.pine.set(ref, { amount: Number(body.Amount), state: 'UPLOADED' });
      return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'APPROVED', PlutusTransactionReferenceID: Number(ref), AdditionalInfo: null } };
    }
    const t = stand.pine.get(String(body.PlutusTransactionReferenceID));
    if (!t) return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'INVALID PLUTUS TXN REF ID' } };
    if (path === 'CancelTransaction') {
      if (t.state === 'APPROVED') return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'TXN ALREADY APPROVED' } };
      t.state = 'CANCELLED';
      return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'APPROVED' } };
    }
    if (t.state === 'UPLOADED') return { status: 200, body: { ResponseCode: 1001, ResponseMessage: 'TXN UPLOADED', PlutusTransactionReferenceID: Number(body.PlutusTransactionReferenceID) } };
    if (t.state === 'CANCELLED') return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'TRANSACTION CANCELLED BY USER' } };
    if (t.state === 'ODD') return { status: 200, body: { ResponseCode: 7, ResponseMessage: 'HOST NOT REACHABLE' } };
    const paid = t.paid ?? t.amount;
    return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'TXN APPROVED', PlutusTransactionReferenceID: Number(body.PlutusTransactionReferenceID), TransactionData: [
      { Tag: 'TID', Value: 'f7874878' }, { Tag: 'PaymentMode', Value: 'CARD' }, { Tag: 'Amount', Value: String(paid / 100) },
      { Tag: 'RRN', Value: '000792514130' }, { Tag: 'ApprovalCode', Value: String(body.PlutusTransactionReferenceID).slice(-6) }, { Tag: 'Card Number', Value: '************5664' },
      { Tag: 'Card Type', Value: 'VISA' }, { Tag: 'AmountInPaisa', Value: String(paid) }
    ] } };
  }
  if (url.includes('ezetap.com')) {
    if (body.appKey !== 'rzp-pos-key') return { status: 200, body: { success: false, message: 'Invalid credentials' } };
    if (path === 'pay') {
      const id = `p2p${++stand.n}`;
      stand.ezetap.set(id, { amount: Math.round(Number(body.amount) * 100), status: 'PENDING', code: 'P2P_STATUS_QUEUED' });
      return { status: 200, body: { success: true, p2pRequestId: id } };
    }
    const t = stand.ezetap.get(body.origP2pRequestId);
    if (!t) return { status: 200, body: { success: false, message: 'Unknown request' } };
    if (path === 'cancel') {
      if (t.status === 'AUTHORIZED') return { status: 200, body: { success: false, message: 'Already done' } };
      t.status = 'FAILED'; t.code = 'P2P_DEVICE_CANCELED';
      return { status: 200, body: { success: true } };
    }
    return { status: 200, body: t.status === 'AUTHORIZED'
      ? { success: true, status: 'AUTHORIZED', messageCode: 'P2P_DEVICE_TXN_DONE', amount: (t.paid ?? t.amount) / 100, authCode: `R${body.origP2pRequestId.slice(-5)}`, cardLastFourDigit: '1111', rrNumber: '412345678901' }
      : { success: true, status: t.status, messageCode: t.code } };
  }
  return { status: 404, body: null };
});

async function main() {
  console.log('\nverify-card-machines\n');
  const { counterId } = await seed();
  const cashier = await actorFor('dev-cashier');
  const owner = await actorFor('dev-owner');
  const blouse = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'BLO-101' }, select: { id: true, pricePaise: true } });
  const price = blouse.pricePaise;
  const run = randomUUID().slice(0, 8);
  const key = (n: string) => `cm-${run}-${n}`;
  const sell = (k: string, payments: any[]) =>
    completeSale(cashier, { onceKey: key(k), counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments } as any);
  const lastPine = () => [...stand.pine.keys()].at(-1)!;
  await prisma.cardMachine.deleteMany({ where: { clientId: DEV_CLIENT_ID } });

  // ==========================================================================================
  console.log('reading the providers\' answers');
  // ==========================================================================================
  const approvedSample = { ResponseCode: 0, ResponseMessage: 'TXN APPROVED', TransactionData: [{ Tag: 'Card Number', Value: '************5664' }, { Tag: 'ApprovalCode', Value: '849035' }, { Tag: 'RRN', Value: '000792514130' }, { Tag: 'AmountInPaisa', Value: '35100' }] };
  eq('Pine Labs: TXN APPROVED is approved, with the last 4, approval code and the amount in paise',
    readPine(approvedSample, 35100), { state: 'APPROVED', amountPaise: 35100, last4: '5664', approvalCode: '849035', rrn: '000792514130' });
  eq('Pine Labs: TXN UPLOADED is waiting for the card', readPine({ ResponseCode: 1001, ResponseMessage: 'TXN UPLOADED' }, 100).state, 'WAITING');
  eq('Pine Labs: approved with no transaction data is not taken as paid yet', readPine({ ResponseCode: 0, ResponseMessage: 'TXN APPROVED', TransactionData: [] }, 100).state, 'WAITING');
  eq('Pine Labs: TXN VOIDED is cancelled', readPine({ ResponseCode: 1008, ResponseMessage: 'TXN VOIDED' }, 100).state, 'CANCELLED');
  eq('Pine Labs: an answer wrapped in "Response" (as some of their examples are) is read the same',
    [readPine({ Response: { ResponseCode: 1008, ResponseMessage: 'TXN VOIDED' } }, 100).state, readPine({ Response: approvedSample }, 35100).state], ['CANCELLED', 'APPROVED']);
  eq('Pine Labs: a decline is a decline', readPine({ ResponseCode: 1, ResponseMessage: 'TXN DECLINED' }, 100).state, 'DECLINED');
  eq('Pine Labs: words the till does not know are UNKNOWN, never "declined"', readPine({ ResponseCode: 7, ResponseMessage: 'HOST NOT REACHABLE' }, 100).state, 'UNKNOWN');
  eq('Pine Labs: no answer at all is UNKNOWN', readPine(null, 100).state, 'UNKNOWN');
  eq('Razorpay POS: AUTHORIZED is approved, rupees turned into paise',
    readRazorpayPos({ status: 'AUTHORIZED', amount: 12.5, authCode: 'a1b2c3', cardLastFourDigit: '1111', rrNumber: '412345678901' }, 1250),
    { state: 'APPROVED', amountPaise: 1250, last4: '1111', approvalCode: 'A1B2C3', rrn: '412345678901' });
  eq('Razorpay POS: queued on the device is waiting', readRazorpayPos({ status: 'PENDING', messageCode: 'P2P_STATUS_QUEUED' }, 1).state, 'WAITING');
  eq('Razorpay POS: cancelled on the device is cancelled', readRazorpayPos({ status: 'FAILED', messageCode: 'P2P_DEVICE_CANCELED' }, 1).state, 'CANCELLED');
  eq('Razorpay POS: something else is UNKNOWN', readRazorpayPos({ success: false }, 1).state, 'UNKNOWN');

  // ==========================================================================================
  console.log('\nsetting a machine up is the owner\'s; its keys never leave');
  // ==========================================================================================
  const pineCfg = { merchantId: '26838', securityToken: 'pine-secret-token', storeId: '1217807', clientId: '318462' };
  await refused('a cashier cannot add a card machine', () => addMachine(cashier, { name: 'Counter 1', provider: 'PINELABS_CLOUD', config: pineCfg }), /owner/, 'NOT_PERMITTED');
  await refused('an unknown company is refused', () => addMachine(owner, { name: 'X', provider: 'ACME', config: {} }), /company/, 'UNKNOWN_PROVIDER');
  await refused('a missing id is named', () => addMachine(owner, { name: 'X', provider: 'PINELABS_CLOUD', config: { ...pineCfg, storeId: '' } }), /Store ID/, 'MISSING_FIELD');
  const pine = await addMachine(owner, { name: 'Counter 1 Pine Labs', provider: 'PINELABS_CLOUD', counterId, config: pineCfg });
  eq('a new machine starts on the provider\'s test system', pine.testMode, true);
  const listed = JSON.stringify(await listMachines(cashier));
  ok('the cashier sees it by name, with the store and terminal ids', listed.includes('Counter 1 Pine Labs') && listed.includes('318462'));
  ok('but never the security token', !listed.includes('pine-secret-token'));
  const row = await prisma.cardMachine.findUniqueOrThrow({ where: { id: pine.id } });
  ok('the token is stored encrypted, not as typed', !row.configCipher.includes('pine-secret-token'));
  await changeMachine(owner, pine.id, { name: 'Counter 1 Pine Labs', config: { ...pineCfg, securityToken: '' } });
  const audit = await prisma.auditLog.findFirst({ where: { clientId: DEV_CLIENT_ID, action: 'card_machine.added' }, orderBy: { createdAt: 'desc' } });
  ok('adding it is in the audit log, without the token', !!audit && !JSON.stringify(audit.detail).includes('secret'));

  // ==========================================================================================
  console.log('\nsending the amount, and the card going through');
  // ==========================================================================================
  stand.calls = [];
  const once = `cm-${run}-r1`;
  const r1 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: once, billRef: 'C1-0042' });
  ok('the amount is on the machine', r1.ok && r1.status === 'WAITING', JSON.stringify(r1));
  const up = stand.calls.find(c => c.url.endsWith('/UploadBilledTransaction'));
  ok('sent to Pine Labs\' test system (UAT), in paise, card only, the token kept after a blank change',
    !!up && up.url.startsWith('https://www.plutuscloudserviceuat.in:8201/API/CloudBasedIntegration/V1/') && up.body.Amount === String(price) && up.body.AllowedPaymentMode === '1' && up.body.SecurityToken === 'pine-secret-token',
    JSON.stringify(up));
  const r1b = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: once });
  ok('pressing Send twice is one amount on the machine, not two', r1b.ok && r1.ok && r1b.requestId === r1.requestId && stand.calls.filter(c => c.url.endsWith('/UploadBilledTransaction')).length === 1);
  if (!r1.ok) throw new Error('no request');
  eq('while the customer has not tapped: waiting', (await requestStatus(cashier, r1.requestId)).status, 'WAITING');
  stand.pine.get(lastPine())!.state = 'APPROVED';
  const s1 = await requestStatus(cashier, r1.requestId);
  eq('approved on the machine: the till sees the last 4 and approval code', [s1.status, s1.last4, s1.approvalCode], ['APPROVED', '5664', lastPine().slice(-6)]);
  const sale1 = await sell('1', [{ method: 'CARD', amountPaise: price, cardRequestId: r1.requestId }]);
  const p1 = await prisma.payment.findFirstOrThrow({ where: { saleId: sale1.sale.id } });
  eq('Complete: collected, with the slip\'s reference, nothing typed', [p1.status, p1.reference, p1.cardRequestId], ['COLLECTED', `5664/${s1.approvalCode}`, r1.requestId]);

  const sale2 = await sell('2', [{ method: 'CARD', amountPaise: price, cardRequestId: r1.requestId }]);
  const p2 = await prisma.payment.findFirstOrThrow({ where: { saleId: sale2.sale.id } });
  eq('the same approval shown for a second bill pays nothing: a payment to check, not linked',
    [p2.status, p2.cardRequestId], ['NEEDS_CHECKING', null]);

  // ==========================================================================================
  console.log('\nnothing the screen says is taken as paid');
  // ==========================================================================================
  const parsed = paymentSchema.parse({ method: 'CARD', amountPaise: 100, cardRequestId: r1.requestId, gatewayVerified: true });
  ok('"verified" sent by a screen is dropped before it reaches a sale', !('gatewayVerified' in parsed));
  const r2 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r2` });
  if (!r2.ok) throw new Error('no request 2');
  const sale3 = await sell('3', [{ method: 'CARD', amountPaise: price, cardRequestId: r2.requestId, gatewayVerified: true }]);
  const p3 = await prisma.payment.findFirstOrThrow({ where: { saleId: sale3.sale.id } });
  eq('Complete before the card went through: the sale is made, the payment waits to be checked', [p3.status, p3.cardRequestId], ['NEEDS_CHECKING', r2.requestId]);
  stand.pine.get(lastPine())!.state = 'APPROVED';
  eq('the sweep settles it the moment the machine says approved', await confirmCardPayments(DEV_CLIENT_ID), 1);
  const p3b = await prisma.payment.findUniqueOrThrow({ where: { id: p3.id } });
  eq('collected, with its reference and who confirmed it', [p3b.status, p3b.reference, p3b.checkedNote], ['COLLECTED', `5664/${lastPine().slice(-6)}`, 'Confirmed by the card machine']);

  const r3 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r3` });
  if (!r3.ok) throw new Error('no request 3');
  Object.assign(stand.pine.get(lastPine())!, { state: 'APPROVED', paid: price - 100 });
  const s3 = await requestStatus(cashier, r3.requestId);
  ok('approved for a different amount is not this payment: still not paid, and the cashier is told', s3.status === 'WAITING' && /not counted/.test(s3.detail ?? ''), JSON.stringify(s3));

  const r4 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r4` });
  if (!r4.ok) throw new Error('no request 4');
  stand.pine.get(lastPine())!.state = 'ODD';
  const s4 = await requestStatus(cashier, r4.requestId);
  ok('words the till cannot read keep it waiting, with what Pine Labs said', s4.status === 'WAITING' && /HOST NOT REACHABLE/.test(s4.detail ?? ''), JSON.stringify(s4));

  // ==========================================================================================
  console.log('\nthe cashier takes another way');
  // ==========================================================================================
  const r5 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r5` });
  if (!r5.ok) throw new Error('no request 5');
  eq('cancelled on the machine before a card', (await cancelRequest(cashier, r5.requestId)).status, 'CANCELLED');
  const r6 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r6` });
  if (!r6.ok) throw new Error('no request 6');
  stand.pine.get(lastPine())!.state = 'APPROVED';
  eq('cancelling one the customer already paid: APPROVED, so the till takes it, never asks twice', (await cancelRequest(cashier, r6.requestId)).status, 'APPROVED');

  stand.down = true;
  const r7 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r7` });
  stand.down = false;
  ok('Pine Labs not answering: the till says so and the slip is typed instead', !r7.ok && /could not be reached.*Type the slip/.test((r7 as any).reason), JSON.stringify(r7));

  const other = await prisma.cardMachine.create({ data: { clientId: 'another-shop', name: 'Theirs', provider: 'PINELABS_CLOUD', configCipher: row.configCipher } });
  const r8 = await startRequest(cashier, { machineId: other.id, amountPaise: price, idempotencyKey: `cm-${run}-r8` });
  ok('another shop\'s machine cannot be used from this till', !r8.ok);
  await prisma.cardMachine.delete({ where: { id: other.id } });
  await changeMachine(owner, pine.id, { active: false });
  const r9 = await startRequest(cashier, { machineId: pine.id, amountPaise: price, idempotencyKey: `cm-${run}-r9` });
  ok('a machine the owner switched off is not offered', !r9.ok && !JSON.stringify(await listMachines(cashier)).includes(pine.id));
  await changeMachine(owner, pine.id, { active: true });

  // ==========================================================================================
  console.log('\nRazorpay POS');
  // ==========================================================================================
  const rzp = await addMachine(owner, { name: 'Counter 2 Razorpay', provider: 'RAZORPAY_POS', config: { username: 'shop1', appKey: 'rzp-pos-key', deviceId: '1490087|ezetap_android' } });
  stand.calls = [];
  const z1 = await startRequest(cashier, { machineId: rzp.id, amountPaise: price, idempotencyKey: `cm-${run}-z1` });
  const pay = stand.calls.find(c => c.url.endsWith('/pay'));
  ok('pushed to the device on the demo system, in rupees, card only',
    !!pay && pay.url === 'https://demo.ezetap.com/api/3.0/p2padapter/pay' && pay.body.amount === (price / 100).toFixed(2) && pay.body.pushTo.deviceId === '1490087|ezetap_android' && pay.body.mode === 'CARD', JSON.stringify(pay));
  if (!z1.ok) throw new Error('no rzp request');
  const zt = [...stand.ezetap.values()].at(-1)!; zt.status = 'AUTHORIZED'; zt.code = 'P2P_DEVICE_TXN_DONE';
  const zs = await sell('z1', [{ method: 'CARD', amountPaise: price, cardRequestId: z1.requestId }]);
  const zp = await prisma.payment.findFirstOrThrow({ where: { saleId: zs.sale.id } });
  eq('AUTHORIZED: collected at Complete with its reference', [zp.status, zp.reference], ['COLLECTED', `1111/R${z1.requestId ? [...stand.ezetap.keys()].at(-1)!.slice(-5) : ''}`]);
  await changeMachine(owner, rzp.id, { testMode: false });
  stand.calls = [];
  await startRequest(cashier, { machineId: rzp.id, amountPaise: price, idempotencyKey: `cm-${run}-z2` });
  ok('switched to live, it goes to the real system', stand.calls[0]?.url === 'https://www.ezetap.com/api/3.0/p2padapter/pay');

  // ==========================================================================================
  console.log('\na kept order\'s balance, on the machine');
  // ==========================================================================================
  // Its own customer when the shop has none yet (a fresh database: no suite before this one made one).
  const customer = await prisma.customer.findFirst({ where: { clientId: DEV_CLIENT_ID, deletedAt: null } })
    ?? await prisma.customer.create({ data: { clientId: DEV_CLIENT_ID, phone: `+91977${String(Date.now()).slice(-7)}`, name: 'Card machine test customer' } });
  const kept = (await completeSale(cashier, { onceKey: key('kept'), counterId, kind: 'KEPT', customerId: customer.id, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 100 }] } as any)).sale;
  const due = price - 100;
  const k1 = await startRequest(cashier, { machineId: pine.id, amountPaise: due, idempotencyKey: `cm-${run}-k1` });
  if (!k1.ok) throw new Error('no kept request');
  stand.pine.get(lastPine())!.state = 'APPROVED';
  await collect(cashier, kept.id, { onceKey: key('kept-pay'), counterId, payments: [{ method: 'CARD', amountPaise: due, cardRequestId: k1.requestId } as any] });
  const kp = await prisma.payment.findFirstOrThrow({ where: { saleId: kept.id, method: 'CARD' } });
  eq('collected on the machine: the balance is in, with the slip\'s reference', [kp.status, kp.reference, kp.cardRequestId], ['COLLECTED', `5664/${lastPine().slice(-6)}`, k1.requestId]);
  eq('and the order owes nothing', (await prisma.sale.findUniqueOrThrow({ where: { id: kept.id }, select: { status: true } })).status, 'COMPLETED');

  // ==========================================================================================
  console.log('\ntyping the slip still works for every other machine');
  // ==========================================================================================
  const m = await sell('manual', [{ method: 'CARD', amountPaise: price, cardLast4: '9876', approvalCode: run.slice(0, 6).toUpperCase() }]);
  const mp = await prisma.payment.findFirstOrThrow({ where: { saleId: m.sale.id } });
  eq('the last 4 and approval code typed by hand', [mp.status, mp.reference, mp.cardRequestId], ['COLLECTED', `9876/${run.slice(0, 6).toUpperCase()}`, null]);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.cardMachine.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
