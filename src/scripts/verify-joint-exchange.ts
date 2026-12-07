/**
 * verify-joint-exchange -- with the Inventory session (3 Dec): an exchange of a bill paid partly by gift voucher,
 * against Inventory's LOCAL copy and a throwaway shop it made for this. The till sends refunds [VOUCHER, CASH];
 * Inventory then checks the voucher went 500 -> 400 -> 500 and the bill's rows.
 *
 *   JX_URL=http://localhost:4036/api/v1/pos/v1 JX_KEY_FILE=<joint-exchange.json> JX_CODE=TWV-... JX_VOUCHER=GV-...
 *     npx ts-node --transpile-only src/scripts/verify-joint-exchange.ts
 *
 * The key is read from the file Inventory wrote and never printed. The POS side is a shop of its own (jx-<time>),
 * kept afterwards so both sides can look.
 */
import { readFileSync } from 'fs';
import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { completeSale } from '../services/sale';
import { createExchange } from '../services/returns';
import { connect, syncCatalogue, deliverNext, toInventory } from '../services/inventory-link';

let passed = 0, failed = 0;
const ok = (name: string, c: boolean, detail = '') => { if (c) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };

async function deliverAll(clientId: string, label: string) {
  const out: string[] = [];
  for (let i = 0; i < 12; i++) {
    const r = await deliverNext(clientId);
    out.push(`${r.outcome}${r.sequence ? `#${r.sequence}` : ''}`);
    if (r.outcome === 'DELIVERED') continue;
    if (r.outcome === 'RETRY_LATER' && i < 8) {
      await new Promise(res => setTimeout(res, 3000));
      await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
      continue;
    }
    const row = await prisma.inventoryLink.findUnique({ where: { clientId }, select: { lastError: true, blockedMessage: true } });
    if (row?.blockedMessage ?? row?.lastError) out.push(`<- ${row?.blockedMessage ?? row?.lastError}`);
    break;
  }
  console.log(`      (${label}: ${out.join(', ')})`);
}

async function main() {
  const url = process.env.JX_URL!, file = process.env.JX_KEY_FILE!, code = process.env.JX_CODE!, voucher = process.env.JX_VOUCHER!;
  if (!url || !file || !code || !voucher) throw new Error('Set JX_URL, JX_KEY_FILE, JX_CODE and JX_VOUCHER.');
  if (!/^http:\/\/localhost:\d+\//.test(url)) throw new Error('This joint test runs against a LOCAL Inventory only.');
  const text = readFileSync(file, 'utf8');
  const key = JSON.parse(text.slice(text.indexOf('{'))).tillKey as string;   // the file starts with log lines
  console.log('\nverify-joint-exchange  (local Inventory, throwaway shop)\n');

  const tag = String(Date.now()).slice(-6);
  const clientId = `jx-${Date.now()}`;
  const owner: Actor = { kind: 'USER', clientId, id: null, name: 'JX owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) };
  await prisma.shopSettings.create({ data: { clientId, shopName: 'Joint exchange test', enabledPaymentMethods: ['CASH', 'UPI', 'CARD'], invoicePrefix: `JX${tag}`, creditNotePrefix: `JXC${tag}` } });
  const counter = await prisma.counter.create({ data: { clientId, name: 'JX counter' }, select: { id: true } });

  const linked = await connect(owner, { key, baseUrl: url });
  ok('the local Inventory accepts the throwaway shop\'s key', linked.mode === 'CONNECTED', JSON.stringify(linked).slice(0, 200));
  await syncCatalogue(owner);
  const saree = await prisma.item.findFirst({ where: { clientId, code } });
  ok(`the throwaway saree ${code} is in the till`, !!saree);
  if (!saree) return;
  console.log(`      (saree at ${saree.pricePaise / 100})`);

  const bill = 2 * saree.pricePaise;
  const sale = await completeSale(owner, {
    onceKey: `jx-${tag}-sale`, counterId: counter.id, lines: [{ itemId: saree.id, qty: 2 }],
    payments: [{ method: 'VOUCHER', amountPaise: 10000, reference: voucher } as any, { method: 'CASH', amountPaise: bill - 10000 }]
  } as any);
  ok(`bill of 2 sarees: Rs 100 by voucher ${voucher}, the rest cash`, !!sale.sale.invoiceNo);
  console.log(`      (invoice ${sale.sale.invoiceNo})`);
  await deliverAll(clientId, 'the sale');

  const ex = await createExchange(owner, sale.sale.id, {
    onceKey: `jx-${tag}-ex`, lines: [{ saleLineId: sale.sale.lines[0].id, qty: 2 }], reason: 'Joint test with Inventory',
    newSale: { counterId: counter.id, lines: [{ itemId: saree.id, qty: 1 }], payments: [] }, refund: { method: 'CASH' }
  } as any);
  const ev = toInventory('sale.exchanged', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, eventType: 'sale.exchanged' } })).payload) as any;
  const parts = Object.fromEntries((ev.refunds ?? []).map((r: any) => [r.method, r.amountPaise]));
  ok('the exchange sends refunds [VOUCHER 10000, CASH 90000], refund.method CASH',
    JSON.stringify(parts) === JSON.stringify({ VOUCHER: 10000, CASH: saree.pricePaise - 10000 }) && ev.refund?.method === 'CASH', JSON.stringify({ refund: ev.refund, refunds: ev.refunds }));
  console.log(`      (credit note ${ex.creditNote.creditNoteNo}, new bill ${(ex as any).sale?.invoiceNo ?? '?'})`);
  await deliverAll(clientId, 'the exchange');

  const last = await prisma.webhookEvent.findFirst({ where: { clientId }, orderBy: { sequence: 'desc' }, select: { sequence: true } });
  const link = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } });
  ok('Inventory took both: nothing left waiting to send, no warning back',
    String(link.deliveredSequence) === String(last?.sequence) && !link.blockedMessage && !link.recentWarnings,
    JSON.stringify({ delivered: String(link.deliveredSequence), last: String(last?.sequence), warn: link.recentWarnings, blocked: link.blockedMessage }));
  console.log(`\n${passed} passed, ${failed} failed  (POS shop ${clientId} kept for a look)`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
