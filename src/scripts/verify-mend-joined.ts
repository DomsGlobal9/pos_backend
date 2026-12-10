/**
 * verify-mend-joined (10 Dec) -- what was left on a customer CRM joined into another comes home: bills, returns, parked
 * bills and store credit, once, with the ledger adding up, and undoing the join still puts everything back. A shop
 * connected to Inventory keeps its money where it is (it is Inventory's). On the LOCAL test database.
 *     npm run verify:mend-joined
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { mendJoined } from '../services/crm/mend-joined.service';
import { applyCrmEvent } from '../services/crm/events.service';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const run = randomUUID().slice(0, 6);
const SHOP = `mend-${run}`;          // a shop connected to Inventory
let n = 0;
const person = (clientId: string, extra: Record<string, unknown> = {}) => prisma.customer.create({ data: { clientId, phone: `+9170${String(Date.now()).slice(-5)}${String(100 + ++n)}`, name: `Mend ${run} ${n}`, ...extra } });
const credit = async (id: string) => (await prisma.customer.findUniqueOrThrow({ where: { id } })).storeCreditPaise;
const ledger = async (id: string) => (await prisma.storeCreditEntry.aggregate({ where: { customerId: id }, _sum: { amountPaise: true } }))._sum.amountPaise ?? 0;
const give = async (clientId: string, id: string, paise: number) => { await prisma.customer.update({ where: { id }, data: { storeCreditPaise: { increment: paise } } }); await prisma.storeCreditEntry.create({ data: { clientId, customerId: id, amountPaise: paise, balanceAfterPaise: paise } }); };
const bills = (id: string) => prisma.sale.count({ where: { customerId: id } });

async function main() {
  console.log('\nverify-mend-joined\n');
  const { counterId } = await seed();
  const made: string[] = [];
  // A bill of this run's own, put straight on a customer: how the old fault left it.
  const billOn = async (customerId: string) => {
    const like = await prisma.sale.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, status: 'COMPLETED' }, orderBy: { createdAt: 'desc' } });
    const { id: _id, ...rest } = like;
    const s = await prisma.sale.create({ data: { ...rest, customerId, counterId, invoiceNo: `MEND/${run}/${++n}`, onceKey: `mend-${run}-${n}`, receiptToken: null } as never });
    made.push(s.id);
    return s;
  };
  const was = await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID }, select: { platformClientId: true, platformModules: true } });
  const people: string[] = [];
  try {
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { platformClientId: `crm-mend-${run}`, platformModules: ['pos', 'crm'] } });
    const join = async (from: { id: string }, into: { id: string }, tag: string) => {
      for (const [c, crm] of [[from, `${tag}-from-${run}`], [into, `${tag}-into-${run}`]] as const) await prisma.crmCustomerLink.upsert({ where: { customerId: c.id }, update: { crmCustomerId: crm }, create: { customerId: c.id, clientId: DEV_CLIENT_ID, crmCustomerId: crm } });
      await applyCrmEvent({ id: `ev-${tag}-${run}`, kind: 'customer.merged', clientId: `crm-mend-${run}`, payload: { from: `${tag}-from-${run}`, into: `${tag}-into-${run}` } });
    };

    const a = await person(DEV_CLIENT_ID), b = await person(DEV_CLIENT_ID), c = await person(DEV_CLIENT_ID);
    people.push(a.id, b.id, c.id);
    await billOn(a.id);
    await give(DEV_CLIENT_ID, a.id, 20_000);
    await join(a, b, 'ab');
    ok('(joined: the first one is empty, the second has it all)', (await credit(a.id)) === 0 && (await credit(b.id)) === 20_000 && (await bills(b.id)) === 1);

    // Left behind, as the old fault left it.
    await billOn(a.id); await billOn(a.id);
    await give(DEV_CLIENT_ID, a.id, 100_000);
    const parked = await prisma.heldBill.create({ data: { clientId: DEV_CLIENT_ID, counterId, label: `Mend ${run}`, payload: { customer: { id: a.id, name: 'x' }, lines: [] } } as never });
    const r = await mendJoined(DEV_CLIENT_ID);
    ok('the store credit comes home', (await credit(a.id)) === 0 && (await credit(b.id)) === 120_000, `${await credit(a.id)} / ${await credit(b.id)}`);
    ok('...both ledgers add up to the balance', (await ledger(a.id)) === 0 && (await ledger(b.id)) === 120_000);
    ok('...the bills too, none left behind', (await bills(a.id)) === 0 && (await bills(b.id)) === 3);
    ok('...and the parked bill', ((await prisma.heldBill.findUniqueOrThrow({ where: { id: parked.id } })).payload as { customer: { id: string } }).customer.id === b.id);
    ok('...it says what it did', r.customers >= 1 && r.bills >= 2 && r.creditPaise >= 100_000, JSON.stringify(r));
    ok('...and the shop\'s Activity has it', !!(await prisma.auditLog.findFirst({ where: { clientId: DEV_CLIENT_ID, action: 'customer.merged', subject: b.id, detail: { path: ['by'], string_contains: 'left behind' } } })));
    const again = await mendJoined(DEV_CLIENT_ID);
    ok('run again: nothing to do, nothing doubled', again.customers === 0 && (await credit(b.id)) === 120_000, JSON.stringify(again));

    console.log('\njoined twice, and run on two servers at once');
    await join(b, c, 'bc');
    await billOn(a.id); await give(DEV_CLIENT_ID, a.id, 5_000);
    await Promise.all([mendJoined(DEV_CLIENT_ID), mendJoined(DEV_CLIENT_ID), mendJoined(DEV_CLIENT_ID)]);
    ok('it follows both joins to the last one, counted once', (await credit(a.id)) === 0 && (await credit(b.id)) === 0 && (await credit(c.id)) === 125_000 && (await bills(c.id)) === 4, `${await credit(a.id)} / ${await credit(b.id)} / ${await credit(c.id)}; ${await bills(c.id)} bills`);
    ok('...ledgers still add up', (await ledger(c.id)) === 125_000 && (await ledger(b.id)) === 0 && (await ledger(a.id)) === 0);

    console.log('\nand undone in CRM afterwards');
    const undo = (tag: string) => applyCrmEvent({ id: `ev-undo-${tag}-${run}`, kind: 'customer.unmerged', clientId: `crm-mend-${run}`, payload: { restored: `${tag}-from-${run}`, from: `${tag}-into-${run}` } });
    await undo('bc'); await undo('ab');
    ok('everything is the first one\'s again: their bills and all their credit', (await bills(a.id)) === 4 && (await credit(a.id)) === 125_000 && (await credit(b.id)) === 0 && (await credit(c.id)) === 0, `${await bills(a.id)} bills; ${await credit(a.id)} / ${await credit(b.id)} / ${await credit(c.id)}`);
    const after = await mendJoined(DEV_CLIENT_ID);
    ok('...and the repair leaves them alone, as they are joined to nobody', after.customers === 0 && (await credit(a.id)) === 125_000);

    console.log('\nwhere it must not touch the money');
    const gone = await person(DEV_CLIENT_ID, { deletedAt: new Date() }), left = await person(DEV_CLIENT_ID);
    people.push(gone.id, left.id);
    await give(DEV_CLIENT_ID, left.id, 7_000);
    await prisma.customer.update({ where: { id: left.id }, data: { mergedIntoId: gone.id } });
    await mendJoined(DEV_CLIENT_ID);
    ok('the one they were joined into has been erased: nothing is put on them', (await credit(gone.id)) === 0 && (await credit(left.id)) === 7_000);
    await prisma.inventoryLink.create({ data: { clientId: SHOP, connected: true, baseUrl: 'http://127.0.0.1:9', keyCipher: 'x', keyPrefix: 'x' } });
    const k = await person(SHOP, { storeCreditPaise: 30_000 }), d = await person(SHOP, { storeCreditPaise: 30_000, mergedIntoId: k.id });
    people.push(k.id, d.id);
    await mendJoined(SHOP);
    ok('a shop connected to Inventory: its credit is Inventory\'s, so the till\'s copy is not added on', (await credit(k.id)) === 30_000 && (await credit(d.id)) === 30_000, `${await credit(k.id)} / ${await credit(d.id)}`);
    await prisma.heldBill.deleteMany({ where: { id: parked.id } });
  } finally {
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: was });
    await prisma.sale.deleteMany({ where: { id: { in: made } } }).catch(() => undefined);
    await prisma.inventoryLink.deleteMany({ where: { clientId: SHOP } });
    await prisma.storeCreditEntry.deleteMany({ where: { customerId: { in: people } } });
    await prisma.crmCustomerLink.deleteMany({ where: { customerId: { in: people } } });
    await prisma.crmCustomerMerge.deleteMany({ where: { droppedCustomerId: { in: people } } });
    await prisma.customer.updateMany({ where: { id: { in: people } }, data: { mergedIntoId: null } });
    await prisma.customer.deleteMany({ where: { id: { in: people } } }).catch(() => undefined);
  }
}

main()
  .catch(e => { console.error(e); failed++; })
  .finally(async () => { console.log(`\n${passed} passed, ${failed} failed\n`); await prisma.$disconnect(); process.exit(failed ? 1 : 0); });
