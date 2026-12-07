/**
 * local-crm-send -- ONE scripted send from the LOCAL till to the LOCAL CRM (28 Oct, owner's go), to see a
 * counter customer arrive in CRM. Never for production.
 *
 *     CRM_BASE_URL=http://localhost:4008 CRM_SOURCE_SECRET=<local pos secret> \
 *       npx ts-node src/scripts/local-crm-send.ts <CRM's local platform id for the shop>
 *
 * The local "dev-shop" is not linked to Inventory, and the till only sends for linked shops. So for the
 * length of this script it is marked linked under the platform id CRM gave, one customer is made at the
 * counter (with consent), the outbox is sent once over real HTTP, and the shop is put back exactly as it
 * was. No background jobs run, so nothing tries to reach Inventory.
 */
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { findOrCreate } from '../services/customers';
import { sendCrm } from '../services/crm';
import { seed } from './seed-dev';

async function main() {
  const platformId = process.argv[2];
  if (!platformId) throw new Error('Give the platform id CRM knows the shop by.');
  if (process.env.RENDER || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.CRM_BASE_URL ?? '')) throw new Error('Local CRM only.');
  await seed();
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (!link) throw new Error('dev-shop has no link row to borrow.');
  const before = await prisma.crmOutbox.count({ where: { clientId: DEV_CLIENT_ID } });
  // Only this one customer: the hundreds of test customers from the suites must not flood local CRM, so
  // the one-time backfill is marked done for this run, and the mark removed after.
  const MARK = { clientId_idempotencyKey: { clientId: DEV_CLIENT_ID, idempotencyKey: 'pos:backfill' } };
  const hadMark = !!(await prisma.crmOutbox.findUnique({ where: MARK }));
  if (!hadMark) await prisma.crmOutbox.create({ data: { clientId: DEV_CLIENT_ID, kind: 'backfill.done', payload: { customers: 0, localTest: true }, idempotencyKey: 'pos:backfill', occurredAt: new Date(), sentAt: new Date() } });
  try {
    await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: true, platformClientId: platformId } });
    const cashier = await prisma.user.findFirstOrThrow({ where: { id: 'dev-cashier', clientId: DEV_CLIENT_ID }, select: { id: true, name: true } });
    const actor = { kind: 'USER' as const, clientId: DEV_CLIENT_ID, id: cashier.id, name: cashier.name, roles: ['CASHIER'], permissions: ['sale:create'] };
    const phone = `9000${String(Date.now()).slice(-6)}`;
    const made = await findOrCreate(actor, { phone, name: 'Local CRM test', address: 'Counter test, Hyderabad', marketingConsent: true });
    console.log(`till customer id: ${made.customer.id}  phone: +91 ${phone.slice(0, 5)} ${phone.slice(5)}`);
    // The first send for a shop backfills every customer it has; send until this one is out.
    for (let i = 0; i < 20; i++) {
      const r = await sendCrm(DEV_CLIENT_ID);
      console.log(`send ${i + 1}: ${r.outcome}${r.sent ? ` (${r.sent} events)` : ''}`);
      const mine = await prisma.crmOutbox.findMany({ where: { clientId: DEV_CLIENT_ID, payload: { path: ['customerId'], equals: made.customer.id } }, select: { kind: true, sentAt: true, lastError: true } });
      if (mine.length && mine.every(m => m.sentAt)) { console.log(`sent: ${mine.map(m => m.kind).join(', ')}`); break; }
      if (r.outcome !== 'SENT' && r.outcome !== 'SET_ASIDE') { console.log(`stopped: ${mine.map(m => m.lastError).filter(Boolean)[0] ?? r.outcome}`); break; }
    }
  } finally {
    await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: link.connected, platformClientId: link.platformClientId } });
    if (!hadMark) await prisma.crmOutbox.deleteMany({ where: MARK.clientId_idempotencyKey });
    console.log(`dev-shop put back (connected ${link.connected}); outbox rows before ${before}, now ${await prisma.crmOutbox.count({ where: { clientId: DEV_CLIENT_ID } })}`);
    await prisma.$disconnect();
  }
}

main().catch(async (error) => {
  console.error(error.message ?? error);
  await prisma.$disconnect();
  process.exit(1);
});
