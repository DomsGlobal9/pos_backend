/**
 * verify-instant-send (16 Dec, owner: "send instantly") -- a bill reaches Inventory the moment it is saved, not at the
 * next 15-second pass: in order, once each, never one that was rolled back, never hammering an Inventory that is down,
 * never past a bill Inventory refused. The server's own loop is started (with its pass an hour apart, so only the
 * instant send can deliver within the test), against a stand-in Inventory, on the LOCAL test database.
 *     npm run verify:instant-send
 */
import http from 'http';
import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { seal } from '../utils/credential';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { startDeliveryLoop } from '../services/inventory-link';
import { onEventSaved } from '../services/events/saved';
import { completeSale } from '../services/sale';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const run = randomUUID().slice(0, 6);
const SHOP = `instant-${run}`;

// The stand-in Inventory: what arrived, and when; `down` answers 503 as Inventory restarting does.
const got: { invoiceNo: string; body: string; at: number }[] = [];
let down = false;
let calls = 0;
const inventory = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  // Only bills sent count: the local server's own item refresh may ask this stand-in too.
  if (req.method === 'POST' && req.url === '/events') calls++;
  const send = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (down) return send(503, { success: false, message: 'restarting' });
  if (req.method === 'POST' && req.url === '/events') {
    const body = JSON.parse(raw || '{}');
    got.push({ invoiceNo: String(body.invoiceNo ?? body.payload?.invoiceNo ?? body.data?.invoiceNo ?? ''), body: raw, at: Date.now() });
    return send(200, { success: true, data: { answer: 'APPLIED' } });
  }
  send(404, { success: false });
});

async function main() {
  console.log('\nverify-instant-send\n');
  await seed();
  await new Promise<void>(r => inventory.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(inventory.address() as AddressInfo).port}`;
  // A real bill's event, as the till writes it, to copy: the wire form Inventory reads.
  const like = await prisma.webhookEvent.findFirst({ where: { eventType: 'sale.completed' }, orderBy: { sequence: 'desc' } });
  if (!like) throw new Error('No sale.completed event to copy: run the till once first.');
  await prisma.inventoryLink.create({ data: { clientId: SHOP, connected: true, baseUrl, keyCipher: seal(`sk_instant_${run}_0123456789`), keyPrefix: 'sk_insta' } });

  // The bill is saved in a transaction, as the till saves it; the event is announced inside it, as events.write does.
  let n = 0;
  const { eventSaved } = await import('../services/events/saved');
  const bill = async (commit = true, hold = 0, kind = 'sale.completed', clientId = SHOP, base: { eventVersion: number; payload: unknown } = like, no?: string) => {
    const invoiceNo = no ?? `INST/${run}/${++n}`;
    const t0 = Date.now();
    await prisma.$transaction(async tx => {
      const e = await tx.webhookEvent.create({ data: { clientId, eventType: kind, eventVersion: base.eventVersion, invoiceNo, payload: { ...(base.payload as object), invoiceNo, ...(kind === 'sale.returned' || kind === 'sale.exchanged' ? { creditNoteNo: invoiceNo } : {}) } } });
      eventSaved(clientId, e.id, kind);
      if (hold) await wait(hold);                              // a slow bill: still saving when it is announced
      if (!commit) throw new Error('rolled back');
    }).catch(e => { if (commit) throw e; });
    return { invoiceNo, t0 };
  };
  // A return or an exchange goes under its credit note's number, not the bill's: found by the number anywhere in it.
  const arrived = (no: string) => got.find(g => g.invoiceNo === no || g.body.includes(no));

  startDeliveryLoop(60 * 60_000);
  try {
    console.log('one bill');
    const a = await bill();
    for (let i = 0; i < 40 && !arrived(a.invoiceNo); i++) await wait(50);
    const took = arrived(a.invoiceNo) ? arrived(a.invoiceNo)!.at - a.t0 : null;
    ok('a bill reaches Inventory within two seconds of being saved, not at the next pass', took !== null && took < 2_000, `${took} ms`);

    console.log('\nfive bills from two tills in the same second');
    const five = await Promise.all([bill(), bill(), bill(), bill(), bill()]);
    for (let i = 0; i < 60 && five.some(b => !arrived(b.invoiceNo)); i++) await wait(50);
    ok('all five arrive within three seconds', five.every(b => arrived(b.invoiceNo) && arrived(b.invoiceNo)!.at - b.t0 < 3_000));
    const order = got.map(g => g.invoiceNo).filter(no => five.some(b => b.invoiceNo === no));
    ok('...each once', order.length === 5 && new Set(order).size === 5, order.join(', '));
    const seqs = await prisma.webhookEvent.findMany({ where: { clientId: SHOP, invoiceNo: { in: order } }, select: { invoiceNo: true, sequence: true } });
    const bySeq = [...seqs].sort((x, y) => Number(x.sequence - y.sequence)).map(s => s.invoiceNo);
    ok('...in the order they were saved', JSON.stringify(order) === JSON.stringify(bySeq), `${order.join(',')} vs ${bySeq.join(',')}`);

    console.log('\na slow bill, and one that never saves');
    const slow = await bill(true, 1_200);
    for (let i = 0; i < 40 && !arrived(slow.invoiceNo); i++) await wait(50);
    ok('a bill still saving when announced is sent once it is saved', !!arrived(slow.invoiceNo) && arrived(slow.invoiceNo)!.at - slow.t0 >= 1_200);
    const before = got.length;
    const gone = await bill(false);
    await wait(1_500);
    ok('a bill that was rolled back is never sent', !arrived(gone.invoiceNo) && got.length === before);

    console.log('\nevery kind Inventory takes, and the ones it does not');
    for (const kind of ['sale.returned', 'sale.exchanged', 'order.handed_over', 'order.written_off']) {
      const real = await prisma.webhookEvent.findFirst({ where: { eventType: kind, clientId: { not: SHOP } }, orderBy: { sequence: 'desc' } });
      if (!real) { ok(`(a ${kind} to copy)`, false, 'run the returns and orders suites once first'); continue; }
      const one = await bill(true, 0, kind, SHOP, real);
      for (let i = 0; i < 40 && !arrived(one.invoiceNo); i++) await wait(50);
      ok(`${kind}: sent at once too`, !!arrived(one.invoiceNo) && arrived(one.invoiceNo)!.at - one.t0 < 2_000);
    }
    // Money that came after the bill: sent once its bill is (Inventory needs the bill first).
    const paidLater = await prisma.webhookEvent.findFirst({ where: { eventType: 'payment.updated', clientId: { not: SHOP } }, orderBy: { sequence: 'desc' } });
    if (paidLater) {
      const its = await bill();
      for (let i = 0; i < 40 && !arrived(its.invoiceNo); i++) await wait(50);
      const pay = await bill(true, 0, 'payment.updated', SHOP, paidLater, its.invoiceNo);
      for (let i = 0; i < 40 && got.filter(g => g.invoiceNo === pay.invoiceNo).length < 2; i++) await wait(50);
      ok('payment.updated (money confirmed after the bill): sent at once, after its bill', got.filter(g => g.invoiceNo === its.invoiceNo).length === 2);
    } else ok('(a payment.updated to copy)', false, 'run the payments suite once first');
    const c9 = calls;
    const closed = await prisma.$transaction(async tx => {
      const e = await tx.webhookEvent.create({ data: { clientId: SHOP, eventType: 'day.closed', eventVersion: like.eventVersion, invoiceNo: null, payload: { date: '2026-12-16' } } });
      eventSaved(SHOP, e.id, 'day.closed');
      return e;
    });
    await wait(1_200);
    ok('a day close is not sent at once: Inventory never takes it', calls === c9);
    await prisma.webhookEvent.deleteMany({ where: { id: closed.id } });
    const LOOSE = `instant-off-${run}`;
    await prisma.inventoryLink.create({ data: { clientId: LOOSE, connected: false, baseUrl, keyCipher: seal(`sk_off_${run}_0123456789`), keyPrefix: 'sk_off' } });
    const c10 = calls;
    await bill(true, 0, 'sale.completed', LOOSE);
    await wait(1_200);
    ok('a shop not connected to Inventory sends nothing', calls === c10);
    await prisma.webhookEvent.deleteMany({ where: { clientId: LOOSE } });
    await prisma.inventoryLink.deleteMany({ where: { clientId: LOOSE } });

    console.log('\nInventory away');
    down = true;
    const c0 = calls;
    for (let i = 0; i < 6; i++) { await bill(); await wait(150); }
    await wait(1_500);
    ok('Inventory restarting: asked once, then left to its back-off -- six bills do not make six calls', calls - c0 <= 2, `${calls - c0} calls`);
    const link = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: SHOP } });
    ok('...and the shop is told when it will try again', !!link.nextAttemptAt && link.attempts >= 1);
    down = false;

    console.log('\na shop stopped at a refused bill');
    await prisma.inventoryLink.update({ where: { clientId: SHOP }, data: { nextAttemptAt: null, attempts: 0, blockedSequence: BigInt(1), blockedCode: 'REJECTED', blockedMessage: 'refused' } });
    const c1 = calls;
    const blocked = await bill();
    await wait(1_200);
    ok('nothing goes past a refused bill', calls === c1 && !arrived(blocked.invoiceNo));

    console.log('\nthe till\'s own sale announces itself');
    const heard: string[] = [];
    onEventSaved((clientId, _id, type) => { if (clientId === DEV_CLIENT_ID) heard.push(type); });
    const item = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'COT-010' } });
    const counter = await prisma.counter.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, active: true } });
    const owner = { kind: 'USER', clientId: DEV_CLIENT_ID, id: 'dev-owner', name: 'Owner', roles: ['OWNER'], permissions: [] } as never;
    await completeSale(owner, { onceKey: `instant-${run}`, counterId: counter.id, lines: [{ itemId: item.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item.pricePaise }] } as never).catch(() => undefined);
    ok('a sale at the till announces its event to the sender', heard.includes('sale.completed'), heard.join(','));
  } finally {
    onEventSaved(null);
    await prisma.webhookEvent.deleteMany({ where: { clientId: SHOP } });
    await prisma.inventorySettlement.deleteMany({ where: { clientId: SHOP } });
    await prisma.inventoryLink.deleteMany({ where: { clientId: SHOP } });
    inventory.close();
  }
}

main()
  .catch(e => { console.error(e); failed++; })
  .finally(async () => { console.log(`\n${passed} passed, ${failed} failed\n`); await prisma.$disconnect(); process.exit(failed ? 1 : 0); });
