/**
 * verify-offers-consent -- a yes to WhatsApp offers ticked at the counter goes to Inventory on that
 * bill as customer.whatsappOffers: true (12 Nov, owner; Inventory's customers.whatsapp_offers).
 * Only on the bill it was ticked at, never false, and absent when nobody asked.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-offers-consent.ts
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { findOrCreate } from '../services/customers';
import { saveItem } from '../services/item-import';
import { toInventory } from '../services/inventory-link/wire';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};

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
  console.log('\nverify-offers-consent\n');
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const cashier = await actorFor('dev-cashier');
  const run = randomUUID().slice(0, 5).toUpperCase();
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });
  await saveItem(owner, { code: `OC-${run}`, name: `Offers ${run}`, price: '500', gst: '5', qty: '20' });
  const item = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code: `OC-${run}` } } });
  const phone = (n: number) => `9${String(Date.now()).slice(-8)}${n}`;
  let k = 0;
  const bill = async (customerId: string) => {
    const { sale } = await completeSale(cashier, { onceKey: `oc-${run}-${++k}`, counterId, customerId, lines: [{ itemId: item.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 50000 }] } as any);
    const e = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, eventType: 'sale.completed', invoiceNo: sale.invoiceNo } });
    return toInventory('sale.completed', e.payload) as any;
  };

  try {
    const yes = (await findOrCreate(cashier, { phone: phone(1), name: `Yes ${run}`, marketingConsent: true })).customer;
    const first = await bill(yes.id);
    ok('ticked at the counter, then billed: Inventory is told yes on that bill', first.customer?.whatsappOffers === true, JSON.stringify(first.customer));
    const second = await bill(yes.id);
    ok('their next bill does not say it again, so a no set in Inventory since stays', !('whatsappOffers' in (second.customer ?? {})), JSON.stringify(second.customer));

    const laterPhone = phone(2);
    const asked = (await findOrCreate(cashier, { phone: laterPhone, name: `Later ${run}` })).customer;
    const before = await bill(asked.id);
    ok('a customer nobody asked: nothing about offers', !('whatsappOffers' in (before.customer ?? {})), JSON.stringify(before.customer));
    await findOrCreate(cashier, { phone: laterPhone, marketingConsent: true });
    const after = await bill(asked.id);
    ok('a known customer who says yes at a later bill: told on that bill', after.customer?.whatsappOffers === true, JSON.stringify(after.customer));

    const all = await prisma.webhookEvent.findMany({ where: { clientId: DEV_CLIENT_ID, eventType: 'sale.completed', payload: { path: ['customer', 'whatsappOffers'], equals: false } }, select: { id: true } });
    ok('never sent as false: the till never withdraws consent', all.length === 0);
  } finally {
    if (link) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: link.connected } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
