/**
 * local-metre-e2e -- ONE real run of selling cloth by the metre, LOCAL till against Inventory's LOCAL copy
 * (16-17 Nov; key from the sales chat in D:\villy\local-test-keys, never printed). Never for production.
 *
 *     npx ts-node --transpile-only src/scripts/local-metre-e2e.ts
 *
 * Borrows dev-shop's link for the run: starts after every event already written (so no old test bill
 * reaches Inventory), connects to the local Inventory, refreshes items, then: 2.25 m refused (the cloth's
 * own cut is 50 cm), 2.50 m sold and applied, 1 m back and applied. Puts the link back as it was.
 */
import fs from 'fs';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { connect, syncCatalogue, drain, checkSettlements } from '../services/inventory-link';
import { completeSale, getSale } from '../services/sale';
import { createReturn } from '../services/returns';
import { seed } from './seed-dev';

const BASE = 'http://localhost:4036/api/v1/pos/v1';
const KEY_FILE = 'D:/villy/local-test-keys/inventory-local-till-key.txt';

async function actorFor(userId: string): Promise<Actor> {
  const user = await prisma.user.findFirstOrThrow({
    where: { id: userId, clientId: DEV_CLIENT_ID },
    select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } }
  });
  return { kind: 'USER', clientId: DEV_CLIENT_ID, id: user.id, name: user.name, roles: user.roles.map(r => r.role.name),
    permissions: [...new Set(user.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))] };
}

const step = (s: string) => console.log(`\n== ${s}`);
const settle = async (invoiceNo: string) => {
  for (let i = 0; i < 20; i++) {
    await checkSettlements(DEV_CLIENT_ID);
    const s = await prisma.inventorySettlement.findFirst({ where: { clientId: DEV_CLIENT_ID, invoiceNo }, orderBy: { acceptedAt: 'desc' } });
    if (s?.settledAt) return `${s.status}${s.detail ? `: ${s.detail}` : ''}`;
    await new Promise(r => setTimeout(r, 1500));
  }
  return 'still settling after 30 s';
};

async function main() {
  if (process.env.RENDER) throw new Error('Local only.');
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const cashier = await actorFor('dev-cashier');
  const manager = await actorFor('dev-manager');
  const before = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  const latest = (await prisma.webhookEvent.aggregate({ where: { clientId: DEV_CLIENT_ID }, _max: { sequence: true } }))._max.sequence ?? BigInt(0);

  try {
    step('connect to the local Inventory');
    // Nothing written before now goes to Inventory: only this run's bill and return.
    if (before) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { deliveredSequence: latest, blockedSequence: null, blockedCode: null, blockedMessage: null, catalogueCursor: null } });
    let st: any;
    try { st = await connect(owner, { key, baseUrl: BASE }); }
    catch (e: any) {
      if (e.details?.code !== 'SHOP_CHANGED') throw e;
      st = await connect(owner, { key, baseUrl: BASE, moveTo: e.details.now });
    }
    console.log(`connected: ${st.mode}`);
    const synced = await syncCatalogue(owner);
    const link = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } });
    console.log(`items: +${synced.added} ~${synced.updated}; Inventory shop: ${link.platformClientId}`);

    const silk = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'FAB-MAROON-SILK-V' } });
    console.log(`cloth: ${silk.name} soldBy=${silk.soldBy} factor=${silk.unitFactor} minCut=${silk.minCut} price/cm=${silk.pricePaise} returnable=${silk.cutReturnable} stock=${silk.cachedQty} cm`);

    step('2.25 m: not a step of its 50 cm cut');
    try {
      await completeSale(cashier, { onceKey: `metre-e2e-bad-${Date.now()}`, counterId, lines: [{ itemId: silk.id, qty: 225 }], payments: [{ method: 'CASH', amountPaise: Math.round(225 * silk.pricePaise / 100) * 100 }] } as any);
      console.log('UNEXPECTED: it was sold');
    } catch (e: any) { console.log(`refused at the till (${e.details?.code}): ${e.message}`); }

    step('2.50 m sold');
    const total = 250 * silk.pricePaise;
    const sale = (await completeSale(cashier, { onceKey: `metre-e2e-${Date.now()}`, counterId, lines: [{ itemId: silk.id, qty: 250 }], payments: [{ method: 'CASH', amountPaise: Math.round(total / 100) * 100 }] } as any)).sale;
    const line = (await getSale(cashier, sale.id) as any).lines[0];
    console.log(`bill ${sale.invoiceNo}: ${line.qty} cm x ${line.unitPricePaise} = ${line.lineTotalPaise} paise (${line.soldBy})`);
    const d1 = await drain(DEV_CLIENT_ID);
    console.log(`sent: ${d1.sent} (${d1.stoppedBecause}); Inventory: ${await settle(sale.invoiceNo)}`);

    step('1 m back');
    const ret = await createReturn(manager, sale.id, { onceKey: `metre-e2e-r-${Date.now()}`, lines: [{ saleLineId: line.id, qty: 100 }], reason: 'Too much', refund: { method: 'CASH' } } as any) as any;
    const cn = ret?.creditNote?.creditNoteNo ?? ret?.creditNoteNo ?? (await prisma.return.findFirst({ where: { originalSaleId: sale.id }, orderBy: { createdAt: 'desc' } }))?.creditNoteNo;
    const d2 = await drain(DEV_CLIENT_ID);
    const after = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } });
    console.log(`credit note ${cn}: sent ${d2.sent} (${d2.stoppedBecause}); blocked: ${after.blockedCode ?? 'no'} ${after.blockedMessage ?? ''}`);

    step('stock after, from Inventory');
    await syncCatalogue(owner);
    const silkNow = await prisma.item.findUniqueOrThrow({ where: { id: silk.id } });
    console.log(`stock: ${silk.cachedQty} cm before, ${silkNow.cachedQty} cm now (expect -250 +100 = -150)`);
  } finally {
    step('put dev-shop back');
    await prisma.item.updateMany({ where: { clientId: DEV_CLIENT_ID, soldBy: { not: 'PIECE' } }, data: { active: false } });
    const end = (await prisma.webhookEvent.aggregate({ where: { clientId: DEV_CLIENT_ID }, _max: { sequence: true } }))._max.sequence ?? latest;
    if (before) {
      const { clientId, ...rest } = before as any;
      await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { ...rest, deliveredSequence: end } });
    } else {
      await prisma.inventoryLink.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
    }
    console.log('restored');
    await prisma.$disconnect();
  }
}

main().catch(async (e) => { console.error(e?.message ?? e); await prisma.$disconnect(); process.exit(1); });
