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

    console.log('\nworst cases');
    // Characters a database search treats as wildcards must match only themselves.
    await apply(`W-${run}`, [variant(`W1-${run}`, { sku: `50%_OFF-${run}` }), variant(`W2-${run}`, { sku: `50AB_OFF-${run}` }), variant(`W3-${run}`, { sku: `BACK\\SLASH-${run}` })]);
    const pct = await scan(`50%_OFF-${run}`);
    ok('a SKU with % and _ finds only itself, not look-alikes', pct.exact && pct.items.length === 1 && pct.items[0].code === `W1-${run}`, JSON.stringify(pct.items.map(i => i.code)));
    const wild = await scan(`50__OFF-${run}`);
    ok('...and _ typed as a wildcard finds nothing exact', !wild.exact);
    const bs = await scan(`BACK\\SLASH-${run}`);
    ok('a backslash in a SKU is matched as itself', bs.exact && bs.items[0]?.code === `W3-${run}`);
    // Leading zeros are part of the code.
    await apply(`Z-${run}`, [variant(`Z1-${run}`, { sku: `007${run}` }), variant(`Z2-${run}`, { sku: `7${run}` })]);
    ok('leading zeros matter: 007… finds only 007…', (await scan(`007${run}`)).items.map(i => i.code).join() === `Z1-${run}`);
    ok('...and 7… only 7…', (await scan(`7${run}`)).items.map(i => i.code).join() === `Z2-${run}`);
    // A SKU equal to the item's OWN barcode or code is one piece, not a choice.
    await apply(`S-${run}`, [variant(`SELF-${run}`, { barcode: `77700${run.slice(-6)}`, sku: `77700${run.slice(-6)}` }), variant(`SELF2-${run}`, { sku: `SELF2-${run}` })]);
    const selfB = await scan(`77700${run.slice(-6)}`);
    ok('a SKU equal to its own barcode: one piece, straight in', selfB.exact && selfB.items.length === 1);
    const selfC = await scan(`SELF2-${run}`);
    ok('a SKU equal to its own code: one piece, straight in', selfC.exact && selfC.items.length === 1);
    ok("...and the till's scan list holds it once, not twice", (await scanIndex(owner)).items.filter(i => i.code === `SELF2-${run}`).length === 1);
    // Older Inventory data: two SKUs differing only in letter case.
    await apply(`C-${run}`, [variant(`C1-${run}`, { sku: `case-${run}` }), variant(`C2-${run}`, { sku: `CASE-${run}` })]);
    const kase = await scan(`Case-${run}`);
    ok('two SKUs that differ only in case: both shown to pick from', !kase.exact && kase.items.length === 2);
    // An item off sale whose SKU is another's code: only the one on sale.
    await apply(`O-${run}`, [variant(`ON-${run}`), variant(`OFF-${run}`, { sku: `ON-${run}`, eligible: false })]);
    const onl = await scan(`ON-${run}`);
    ok('an item off sale never competes with one on sale', onl.exact && onl.items.length === 1 && onl.items[0].code === `ON-${run}`);
    // Indian lettering and stray spaces around a scan.
    await apply(`H-${run}`, [variant(`HI-${run}`, { sku: `साड़ी-${run}` })]);
    ok('a SKU in Hindi letters scans', (await scan(`साड़ी-${run}`)).items[0]?.code === `HI-${run}`);
    await prisma.item.update({ where: { clientId_code: { clientId, code: `SVM-1-${run}` } }, data: { active: true } });
    const spaced = await scan(`   OLD-${run}-A  `);
    ok('spaces around a scanned SKU are ignored: the piece is found', spaced.exact && spaced.items[0]?.code === `SVM-1-${run}`);
    // Inventory moves a SKU from one piece to another (fixing a mistake): both sides follow in one refresh.
    await apply(`M-${run}`, [variant(`M1-${run}`, { sku: `MOVE-${run}` }), variant(`M2-${run}`, { sku: `OTHER-${run}` })]);
    await apply(`M-${run}`, [variant(`M1-${run}`, { sku: `OTHER-${run}` }), variant(`M2-${run}`, { sku: `MOVE-${run}` })]);
    ok('a SKU moved to another piece in Inventory: the scan follows it', (await scan(`MOVE-${run}`)).items.map(i => i.code).join() === `M2-${run}`);
    ok('...and the old piece answers to its new SKU', (await scan(`OTHER-${run}`)).items.map(i => i.code).join() === `M1-${run}`);
    // Switched off in Inventory: its SKU stops selling it.
    await apply(`M-${run}`, [variant(`M1-${run}`, { sku: `OTHER-${run}`, eligible: false }), variant(`M2-${run}`, { sku: `MOVE-${run}` })]);
    ok('a piece switched off in Inventory is not found by its SKU', (await scan(`OTHER-${run}`)).items.length === 0);

    console.log('\nspeed, with a big shop');
    const many = Array.from({ length: 5000 }, (_, i) => ({ clientId, code: `BULK-${run}-${i}`, name: `Bulk piece ${i}`, pricePaise: 10_000, taxRate: 5, sku: `BSKU-${run}-${i}` }));
    await prisma.item.createMany({ data: many });
    const t0 = Date.now();
    const far = await scan(`bsku-${run}-4999`);
    const ms = Date.now() - t0;
    ok(`a SKU scan among 5,000 items answers quickly (${ms} ms)`, far.exact && far.items[0]?.code === `BULK-${run}-4999` && ms < 1500, `${ms} ms`);
    const t1 = Date.now();
    const idx = await scanIndex(owner);
    ok(`the till's scan list for 5,000 items loads (${Date.now() - t1} ms)`, idx.items.length >= 5000);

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
    const dupSheet = '\uFEFFItem Code,Name,Price,GST,SKU\r\n' + `D-1-${run},Kurta one,500,5,DUP-${run}\r\nD-2-${run},Kurta two,500,5,dup-${run}\r\n`;
    const dup = await importSheet(owner, { name: 'items.csv', base64: Buffer.from(dupSheet, 'utf8').toString('base64') }, false) as { notes?: string[]; problems?: string[] };
    ok('two rows with one SKU: allowed, with a note that a scan will ask which', (dup.problems ?? []).length === 0 && (dup.notes ?? []).some(n => /SKU .* is also on/.test(n)), JSON.stringify(dup).slice(0, 300));
    const again = '\uFEFFItem Code,Name,Price\r\n' + `S-1-${run},Cotton saree,1399\r\n`;
    await importSheet(owner, { name: 'items.csv', base64: Buffer.from(again, 'utf8').toString('base64') }, true).catch(() => null);
    eq('a later sheet without a SKU column leaves the SKU alone', (await itemOf(`S-1-${run}`))?.sku, `OLDS-${run}`);

    const { templateCsv, readSheet } = await import('../services/item-import');
    const tpl = await readSheet({ name: 'template.csv', base64: Buffer.from(templateCsv(), 'utf8').toString('base64') });
    ok('the Excel template offers a SKU column, read as the SKU', tpl.rows.length === 1 && tpl.ignored.length === 0 && Object.values(tpl.rows[0] ?? {}).includes('OLD-4471') && (tpl.rows[0] as Record<string, unknown>).sku === 'OLD-4471', JSON.stringify(tpl).slice(0, 300));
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
