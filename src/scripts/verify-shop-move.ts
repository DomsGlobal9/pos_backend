/**
 * verify-shop-move (8 Dec) -- a shop Inventory absorbed under a new id: enable from the new id with formerClientId
 * moves the POS shop along (same shop, same bills), lifts the "key for another shop" stop, and leaves a record.
 * Nothing moves when the new id already has a POS shop of its own.
 *
 * Found live: the Boutique account test-aditigmailcom_c822afbf had POS on as Inventory's boutique-only shop
 * boutique-test-aditigmailcom-c822afbf; Inventory then absorbed it into aditi-boutique and POS was never told.
 *
 * In process, on the LOCAL test database; its shops are its own and deleted at the end.
 *     npm run verify:shop-move
 */
import { prisma } from '../lib/prisma';
import { moveFormerShop } from '../services/module-service/inventory-door.service';

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const codeOf = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e) { return String((e as { details?: { code?: unknown } }).details?.code ?? (e as Error).message); } };

const run = Date.now().toString(36);
const OLD = `boutique-old-${run}`;           // Inventory's boutique-only shop, as POS knew it
const NEW = `real-client-${run}`;            // the real client Inventory absorbed it into
const POS = `pos-shop-${run}`;               // the POS shop itself (its own id never changes)
const OTHER = `pos-other-${run}`;
const shops = [POS, OTHER];

const shop = (clientId: string, platformClientId: string) => prisma.shopSettings.create({ data: {
  clientId, shopName: 'Move test', receiptFooter: 'Thank you.', invoicePrefix: 'INV', creditNotePrefix: 'CN',
  enabledPaymentMethods: ['CASH'], manualDiscountMaxPercent: 10, returnWindowDays: 7, holdThresholdQty: 3, platformClientId
} });
const link = (clientId: string, platformClientId: string, extra: Record<string, unknown> = {}) => prisma.inventoryLink.create({ data: {
  clientId, connected: true, baseUrl: 'http://127.0.0.1:9', keyCipher: 'x', keyPrefix: 'x', platformClientId, ...extra
} });
const linkOf = (clientId: string) => prisma.inventoryLink.findUnique({ where: { clientId } });

async function main() {
  console.log('\nverify-shop-move\n');
  await shop(POS, OLD);
  await link(POS, OLD, { blockedSequence: BigInt(4), blockedCode: 'SHOP_CHANGED', blockedMessage: `This key is for the Inventory shop "${NEW}"...` });

  ok('no formerClientId: an ordinary switch-on, nothing moves', await moveFormerShop({}, NEW, 'Inventory') === null && (await linkOf(POS))!.platformClientId === OLD);
  ok('a formerClientId that is not an id is refused', await codeOf(() => moveFormerShop({ formerClientId: 'not an id!' }, NEW, 'Inventory')) === 'BAD_FORMER_ID');
  ok('an old id POS never had: nothing to move', await moveFormerShop({ formerClientId: `nobody-${run}` }, NEW, 'Inventory') === null);

  const moved = await moveFormerShop({ formerClientId: OLD }, NEW, 'Inventory');
  const l = await linkOf(POS);
  const s = await prisma.shopSettings.findUnique({ where: { clientId: POS } });
  ok('the old id with POS on: that POS shop moves', moved === POS, String(moved));
  ok('...its link now goes to the new Inventory shop', l!.platformClientId === NEW, String(l!.platformClientId));
  ok('...the "key for another shop" stop is lifted, so its sales go', l!.blockedCode === null && l!.blockedSequence === null && l!.blockedMessage === null);
  ok('...same POS shop, still connected, same key', l!.clientId === POS && l!.connected && l!.keyCipher === 'x');
  ok('...its platform id follows', s!.platformClientId === NEW, String(s!.platformClientId));
  const audit = await prisma.auditLog.findFirst({ where: { clientId: POS, action: 'inventory.shop_moved' } });
  ok('...and the shop\'s Activity says so, from and to', !!audit && JSON.stringify(audit.detail).includes(OLD) && JSON.stringify(audit.detail).includes(NEW));
  ok('sent again (Inventory retries): nothing more happens', await moveFormerShop({ formerClientId: OLD }, NEW, 'Inventory') === null && (await linkOf(POS))!.platformClientId === NEW);

  // Another stop (a sale Inventory refused) is not the old id's doing: it stays for a person.
  await prisma.inventoryLink.update({ where: { clientId: POS }, data: { platformClientId: OLD, blockedSequence: BigInt(9), blockedCode: 'REJECTED', blockedMessage: 'refused' } });
  await prisma.shopSettings.update({ where: { clientId: POS }, data: { platformClientId: OLD } });
  await moveFormerShop({ formerClientId: OLD }, NEW, 'Inventory');
  const k = await linkOf(POS);
  ok('a stop for another reason stays for a person', k!.platformClientId === NEW && k!.blockedCode === 'REJECTED' && k!.blockedSequence === BigInt(9));

  // The new id already has a POS shop of its own: never merged by POS.
  await prisma.inventoryLink.update({ where: { clientId: POS }, data: { platformClientId: OLD } });
  await prisma.shopSettings.update({ where: { clientId: POS }, data: { platformClientId: OLD } });
  await shop(OTHER, NEW);
  await link(OTHER, NEW);
  ok('the new id already has its own POS shop: refused, a person chooses', await codeOf(() => moveFormerShop({ formerClientId: OLD }, NEW, 'Inventory')) === 'BOTH_ON_POS');
  ok('...and nothing moved', (await linkOf(POS))!.platformClientId === OLD && (await linkOf(OTHER))!.platformClientId === NEW);
}

main()
  .catch(e => { console.error(e); failed++; })
  .finally(async () => {
    await prisma.auditLog.deleteMany({ where: { clientId: { in: shops } } });
    await prisma.inventoryLink.deleteMany({ where: { clientId: { in: shops } } });
    await prisma.shopSettings.deleteMany({ where: { clientId: { in: shops } } });
    console.log(`\n${passed} passed, ${failed} failed\n`);
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  });
