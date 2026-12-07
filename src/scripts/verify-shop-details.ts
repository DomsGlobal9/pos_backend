/**
 * verify-shop-details -- a standalone shop's owner keeps its own details (28 Oct): name, address, phone,
 * GSTIN, bill footer, cashier discount limit, return window. Bills freeze the seller they were issued by,
 * so a reprint after a change still shows what the customer was given.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-shop-details.ts
 */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale, getSale } from '../services/sale';
import { forTill, setShopDetails } from '../services/shop';
import { receiptDocument } from '../services/receipts';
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

/** A GSTIN that passes the checksum: state + PAN + entity + Z + the check character. */
function gstin(body14: string) {
  const C = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) { const p = C.indexOf(body14[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  return body14 + C[(36 - (sum % 36)) % 36];
}

async function main() {
  console.log('\nverify-shop-details\n');
  const { counterId } = await seed();
  const owner = await actorFor('dev-owner');
  const cashier = await actorFor('dev-cashier');
  const run = randomUUID().slice(0, 6);
  const keep = await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID } });
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  if (link?.connected) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });
  const blouse = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'BLO-101' }, select: { id: true, pricePaise: true } });
  const sell = (k: string) => completeSale(cashier, { onceKey: `shop-${run}-${k}`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: blouse.pricePaise }] } as any);
  const g1 = gstin('36AAPFU0939F1Z');
  const g2 = gstin('36ABCDE1234F1Z');

  try {
    // ==========================================================================================
    console.log('the owner changes them');
    // ==========================================================================================
    await setShopDetails(owner, { shopName: 'Lakshmi Silks', address: 'Shop 4, Abids\nHyderabad', phone: '040 2345 6789', gstin: g1.toLowerCase(), receiptFooter: 'Thank you. Exchange in 7 days.', manualDiscountMaxPercent: 10, returnWindowDays: 15 });
    const t = (await forTill(owner)).shop as any;
    eq('saved: the till reads the new details', [t.shopName, t.address, t.phone, t.gstin, t.receiptFooter, t.manualDiscountMaxPercent, t.returnWindowDays],
      ['Lakshmi Silks', 'Shop 4, Abids Hyderabad', '040 2345 6789', g1, 'Thank you. Exchange in 7 days.', 10, 15]);
    const before = await sell('1');

    await setShopDetails(owner, { shopName: 'Lakshmi Silks & Sarees', gstin: g2 });
    const audit = await prisma.auditLog.findFirst({ where: { clientId: DEV_CLIENT_ID, action: 'shop.details_set' }, orderBy: { createdAt: 'desc' } });
    const d = audit?.detail as any;
    ok('the change is in the activity log, from and to', d?.shopName?.from === 'Lakshmi Silks' && d?.shopName?.to === 'Lakshmi Silks & Sarees' && d?.gstin?.to === g2 && !('address' in d), JSON.stringify(d));
    await setShopDetails(owner, { shopName: 'Lakshmi Silks & Sarees' });
    eq('saving the same again writes nothing new', (await prisma.auditLog.count({ where: { clientId: DEV_CLIENT_ID, action: 'shop.details_set', createdAt: { gt: audit!.createdAt } } })), 0);

    // ==========================================================================================
    console.log('\na bill keeps the seller it was issued by');
    // ==========================================================================================
    const old = await getSale(owner, before.sale.id);
    eq('the bill made before the change still says the old name and GSTIN', [old.shop?.shopName, old.shop?.gstin], ['Lakshmi Silks', g1]);
    const text = receiptDocument(old as any, { receiptUrl: 'https://x' }).map((l: any) => l.text ?? '').join('\n');
    ok('and its reprint prints them', text.includes('Lakshmi Silks') && !text.includes('& Sarees') && text.includes(`GSTIN ${g1}`), text.slice(0, 300));
    const fresh = await getSale(owner, (await sell('2')).sale.id);
    eq('a bill made after says the new ones', [fresh.shop?.shopName, fresh.shop?.gstin], ['Lakshmi Silks & Sarees', g2]);
    // A bill as they were before the seller was frozen on it: made here, so the check never depends on old data
    // still being in the database (20 Nov: a long-lived local database had none left).
    const legacy = (await sell('legacy')).sale.id;
    await prisma.sale.update({ where: { id: legacy }, data: { seller: Prisma.DbNull } });
    const unfrozen = await prisma.sale.findFirst({ where: { id: legacy, clientId: DEV_CLIENT_ID, seller: { equals: Prisma.DbNull } }, select: { id: true } });
    ok('a bill from before (nothing frozen on it)', !!unfrozen);
    if (unfrozen) {
      eq('a bill from before this change (nothing frozen) prints the shop as it is now', (await getSale(owner, unfrozen.id)).shop?.shopName, 'Lakshmi Silks & Sarees');
    }

    // ==========================================================================================
    console.log('\nwhat is refused');
    // ==========================================================================================
    await refused('a GSTIN with a wrong check character', () => setShopDetails(owner, { gstin: g1.slice(0, 14) + (g1[14] === 'A' ? 'B' : 'A') }), /GSTIN|state code|check/i, 'BAD_GSTIN');
    await refused('a GSTIN too short', () => setShopDetails(owner, { gstin: '36AAPFU' }), /15 characters/, 'BAD_GSTIN');
    await refused('a name of one letter', () => setShopDetails(owner, { shopName: 'L' }), /name/, 'BAD_NAME');
    await refused('a phone that is not one', () => setShopDetails(owner, { phone: 'call me' }), /phone/, 'BAD_PHONE');
    await refused('a discount limit over 100%', () => setShopDetails(owner, { manualDiscountMaxPercent: 101 }), /0 to 100/, 'BAD_DISCOUNT');
    await refused('a return window of 400 days', () => setShopDetails(owner, { returnWindowDays: 400 }), /0 to 365/, 'BAD_RETURN_WINDOW');
    await refused('a cashier', () => setShopDetails(cashier, { shopName: 'Mine now' }), /owner/, 'NOT_PERMITTED');
    eq('nothing refused changed anything', ((await forTill(owner)).shop as any).shopName, 'Lakshmi Silks & Sarees');
    await prisma.inventoryLink.upsert({ where: { clientId: DEV_CLIENT_ID }, update: { connected: true }, create: { clientId: DEV_CLIENT_ID, connected: true, baseUrl: 'http://127.0.0.1:1', keyCipher: 'x', keyPrefix: 'x' } });
    await refused('a shop connected to Inventory is sent there', () => setShopDetails(owner, { shopName: 'X Silks' }), /Inventory/, 'FROM_INVENTORY');
    if (link) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: link.connected } });
    else await prisma.inventoryLink.delete({ where: { clientId: DEV_CLIENT_ID } });

    // A GSTIN on file from before the check (made up at setup) must not block other changes.
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { gstin: '33AABCL1234M1ZP' } });
    await setShopDetails(owner, { gstin: '33aabcl1234m1zp', address: 'New address, Chennai' });
    const kept = (await forTill(owner)).shop as any;
    eq('a GSTIN already on file, sent back unchanged, is not checked again: the address still saves', [kept.gstin, kept.address], ['33AABCL1234M1ZP', 'New address, Chennai']);
    await refused('but changing to a wrong one is refused', () => setShopDetails(owner, { gstin: '33AABCL1234M1Z' + (gstin('33AABCL1234M1Z').endsWith('A') ? 'B' : 'A') }), /GSTIN|check|state/i, 'BAD_GSTIN');

    // ==========================================================================================
    console.log('\nclearing');
    // ==========================================================================================
    await setShopDetails(owner, { gstin: '', returnWindowDays: null, phone: '' });
    const c = (await forTill(owner)).shop as any;
    eq('an empty GSTIN, return window and phone are cleared (no GSTIN, returns any time)', [c.gstin, c.returnWindowDays, c.phone], [null, null, null]);
  } finally {
    await prisma.shopSettings.update({
      where: { clientId: DEV_CLIENT_ID },
      data: { shopName: keep.shopName, address: keep.address, phone: keep.phone, gstin: keep.gstin, receiptFooter: keep.receiptFooter, manualDiscountMaxPercent: keep.manualDiscountMaxPercent, returnWindowDays: keep.returnWindowDays }
    });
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
