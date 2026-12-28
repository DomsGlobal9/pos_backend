/**
 * verify-sku (28 Dec, owner: "old stickers must scan on every ScaleEzy app") -- a shop that moved to ScaleEzy keeps
 * its old software's SKU on each item, and a scan of that old sticker finds the piece at the till, as Inventory's
 * own screens do. On the LOCAL test database, in a throwaway shop.
 *     npm run verify:sku
 */
import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { search, scanIndex, listForManaging } from '../services/items';
import { saveItem, importSheet } from '../services/item-import';
import { mapHeadings } from '../services/item-import/parse';
import { applyProduct, skuOf } from '../services/inventory-link/catalogue.service';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, a: unknown, b: unknown) =>
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

async function main() {
  console.log('\nverify-sku\n');
  const run = Date.now().toString(36).toUpperCase();
  const clientId = `sku-${run.toLowerCase()}`;
  const owner: Actor = { kind: 'USER', clientId, id: null, name: 'Owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) };
  await prisma.shopSettings.create({ data: { clientId, shopName: 'SKU test shop' } });
  const variant = (code: string, extra: Record<string, unknown> = {}) => ({ variantCode: code, pricePaise: 129_900, taxRateBps: 500, hsn: '6204', stock: { available: 4 }, ...extra });
  const apply = (productCode: string, variants: Record<string, unknown>[]) =>
    applyProduct(clientId, { productCode, title: `Kurta ${productCode}`, variants } as never, { added: 0, updated: 0, skipped: 0, switchedOff: 0 }, []);
  const itemOf = (code: string) => prisma.item.findUnique({ where: { clientId_code: { clientId, code } }, select: { sku: true, barcode: true } });

  try {
    console.log("what the till keeps from Inventory's feed");
    eq('a SKU is trimmed text', skuOf('  OLD-1234 '), 'OLD-1234');
    eq('a number SKU becomes text', skuOf(9876), '9876');
    eq('blank is no SKU', skuOf('   '), null);
    eq('...and so is null', skuOf(null), null);
    eq('a SKU up to 200 letters is kept whole', (skuOf('x'.repeat(200)) ?? '').length, 200);
    eq('a longer one is not kept at all, never cut (a cut one could scan to another piece)', skuOf('x'.repeat(201)), null);

    await apply(`P1-${run}`, [variant(`SVM-1-${run}`, { barcode: `8900000${run.slice(-5)}1`, sku: `OLD-${run}-A` })]);
    eq('a variant with a SKU keeps it', (await itemOf(`SVM-1-${run}`))?.sku, `OLD-${run}-A`);
    await apply(`P1-${run}`, [variant(`SVM-1-${run}`, { barcode: `8900000${run.slice(-5)}1` })]);
    eq('an older Inventory that sends no SKU leaves it as it was', (await itemOf(`SVM-1-${run}`))?.sku, `OLD-${run}-A`);
    await apply(`P1-${run}`, [variant(`SVM-1-${run}`, { barcode: `8900000${run.slice(-5)}1`, sku: `OLD-${run}-B` })]);
    eq('a changed SKU in Inventory changes here', (await itemOf(`SVM-1-${run}`))?.sku, `OLD-${run}-B`);
    await apply(`P1-${run}`, [variant(`SVM-1-${run}`, { barcode: `8900000${run.slice(-5)}1`, sku: null })]);
    eq('a SKU removed in Inventory is removed here', (await itemOf(`SVM-1-${run}`))?.sku, null);
    await apply(`P1-${run}`, [variant(`SVM-1-${run}`, { barcode: `8900000${run.slice(-5)}1`, sku: `OLD-${run}-A` })]);

    console.log('\nscanning an old sticker at the till');
    const scan = (q: string) => search(owner, q);
    const a = await scan(`OLD-${run}-A`);
    ok('the old SKU finds the piece, straight into the bill', a.exact && a.items.length === 1 && a.items[0].code === `SVM-1-${run}`, JSON.stringify(a.items.map(i => i.code)));
    const lower = await scan(`old-${run.toLowerCase()}-a`);
    ok('...in small letters too', lower.exact && lower.items[0]?.code === `SVM-1-${run}`);
    const svm = await scan(`8900000${run.slice(-5)}1`);
    ok('the new ScaleEzy barcode still finds it', svm.exact && svm.items[0]?.code === `SVM-1-${run}`);
    const own = await scan(`SVM-1-${run}`);
    ok('...and its own code', own.exact && own.items[0]?.code === `SVM-1-${run}`);
    ok('the found item carries its SKU', a.items[0]?.sku === `OLD-${run}-A`);
    const index = await scanIndex(owner);
    ok("the till's scan list knows the SKU (scans answered from memory)", index.items.some(i => i.code === `SVM-1-${run}` && i.sku === `OLD-${run}-A`));

    console.log('\nwhen one code means two pieces');
    // Item 2's SKU is item 3's own code: the cashier must pick, never get the wrong piece silently.
    await apply(`P2-${run}`, [variant(`SVM-2-${run}`, { sku: `SVM-3-${run}` }), variant(`SVM-3-${run}`)]);
    const both = await scan(`SVM-3-${run}`);
    ok("one item's SKU and another's code: both shown to pick from", !both.exact && both.items.length === 2, JSON.stringify(both.items.map(i => i.code)));
    // Old software that gave two pieces one SKU.
    await apply(`P4-${run}`, [variant(`SVM-4-${run}`, { sku: `SHARED-${run}` }), variant(`SVM-5-${run}`, { sku: `SHARED-${run}` })]);
    const shared = await scan(`SHARED-${run}`);
    ok('two items with one SKU: both shown to pick from', !shared.exact && shared.items.length === 2, JSON.stringify(shared.items.map(i => i.code)));
    // An old SKU that is a longer code's start does not jump into the bill while the cashier is still typing.
    await apply(`P6-${run}`, [variant(`SVM-6-${run}`, { sku: `PRE-${run}` }), variant(`SVM-7-${run}`, { sku: `PRE-${run}0` })]);
    const prefix = await scan(`PRE-${run}`);
    ok('a SKU that starts a longer one is found, but waits for Enter', prefix.exact && prefix.prefixOfOthers === true);

    console.log('\ntyping part of a SKU');
    const typed = await scan(`${run}-A`);
    ok('part of an old SKU finds it in the list', typed.items.some(i => i.code === `SVM-1-${run}`), JSON.stringify(typed.items.map(i => i.code)));
    const listed = await listForManaging(owner, { q: `OLD-${run}` });
    ok("the owner's item list finds it by SKU, and shows it", listed.items.some(i => i.code === `SVM-1-${run}` && i.sku === `OLD-${run}-A`));
    await prisma.item.update({ where: { clientId_code: { clientId, code: `SVM-1-${run}` } }, data: { active: false } });
    const off = await scan(`OLD-${run}-A`);
    ok('an item taken off sale is not found by its SKU', off.items.length === 0);

    console.log('\na POS-only shop: its sheet and its item form');
    eq('a sheet with only a SKU column: it is the code, as before', mapHeadings(['SKU', 'Name', 'Price', 'GST']).map, { 0: 'code', 1: 'name', 2: 'price', 3: 'gst' });
    eq('a sheet with a code AND a SKU column: SKU is the old sticker code', mapHeadings(['Item Code', 'Name', 'Price', 'GST', 'SKU']).map, { 0: 'code', 1: 'name', 2: 'price', 3: 'gst', 4: 'sku' });
    eq('"Old code" is read as the SKU too', mapHeadings(['Code', 'Name', 'Price', 'GST', 'Old code']).map[4], 'sku');
    const sheet = '\uFEFFItem Code,Name,Price,GST,SKU\r\n' + `S-1-${run},Cotton saree,1299,5,OLDS-${run}\r\nS-2-${run},Silk saree,9999,5,\r\n`;
    const done = await importSheet(owner, { name: 'items.csv', base64: Buffer.from(sheet, 'utf8').toString('base64') }, true);
    ok('the sheet imports', !('problems' in done && Array.isArray((done as { problems?: unknown[] }).problems) && (done as { problems: unknown[] }).problems.length), JSON.stringify(done).slice(0, 300));
    eq('...with the SKU kept', (await itemOf(`S-1-${run}`))?.sku, `OLDS-${run}`);
    const sheetScan = await scan(`OLDS-${run}`);
    ok('...and its old sticker scans', sheetScan.exact && sheetScan.items[0]?.code === `S-1-${run}`);
    const again = '\uFEFFItem Code,Name,Price\r\n' + `S-1-${run},Cotton saree,1399\r\n`;
    await importSheet(owner, { name: 'items.csv', base64: Buffer.from(again, 'utf8').toString('base64') }, true).catch(() => null);
    eq('a later sheet without a SKU column leaves the SKU alone', (await itemOf(`S-1-${run}`))?.sku, `OLDS-${run}`);

    const formed = await saveItem(owner, { code: `F-1-${run}`, name: 'Linen shirt', price: '899', gst: '5', sku: ` FORM-${run} ` });
    eq('the item form keeps a SKU, trimmed', formed.item.sku, `FORM-${run}`);
    ok('...and it scans', (await scan(`FORM-${run}`)).items[0]?.code === `F-1-${run}`);
    await saveItem(owner, { code: `F-1-${run}`, name: 'Linen shirt', price: '899', gst: '5', sku: '' });
    eq('clearing it on the form removes it', (await itemOf(`F-1-${run}`))?.sku, null);
    let refused = '';
    await saveItem(owner, { code: `F-2-${run}`, name: 'Long', price: '100', gst: '5', sku: 'y'.repeat(201) }).catch(e => { refused = String(e?.message ?? e); });
    ok('a SKU over 200 letters on the form is refused, not cut', /longer than 200/.test(refused), refused);
  } finally {
    await prisma.stockMove.deleteMany({ where: { clientId } }).catch(() => null);
    await prisma.item.deleteMany({ where: { clientId } });
    await prisma.auditLog.deleteMany({ where: { clientId } });
    await prisma.shopSettings.deleteMany({ where: { clientId } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
