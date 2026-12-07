/**
 * verify-items -- the owner's own item list, for a shop that does not use Inventory.
 *
 * Until now the only way to put an item in the till was a spreadsheet, which is a strange thing to
 * ask of someone who wants to sell one saree. The checks here are the IMPORT's checks, deliberately:
 * a price typed on the screen and a price uploaded in a sheet must not be validated differently.
 */
import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { saveItem } from '../services/item-import';
import { listForManaging, search } from '../services/items';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, a: unknown, b: unknown) =>
  ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
async function refused(name: string, run: () => Promise<unknown>, like: RegExp) {
  try { await run(); ok(name, false, 'it was allowed'); }
  catch (e: any) { ok(name, like.test(e?.message ?? ''), e?.message); }
}

async function main() {
  console.log('\nverify-items\n');
  const run = Date.now().toString(36);
  const clientId = `items-${run}`;
  const owner: Actor = { kind: 'USER', clientId, id: null, name: 'Owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) };
  const cashier: Actor = { kind: 'USER', clientId, id: null, name: 'Cashier', roles: ['CASHIER'], permissions: [PERMISSIONS.SELL] };
  await prisma.shopSettings.create({ data: { clientId, shopName: 'Items test shop' } });

  try {
    console.log('adding one item, the way an owner would');
    const added = await saveItem(owner, { code: `S-${run}`, name: 'Cotton saree', price: '1,299.00', gst: '5', hsn: '5208', qty: '4' });
    ok('it is added', added.added === true);
    eq('the price is kept in paise, not rupees', added.item.pricePaise, 129900);
    eq('the GST rate is kept as typed', added.item.taxRate, 5);
    eq('and the count', added.item.qty, 4);

    const found = await search(owner, `S-${run}`);
    ok('and it can be sold at once -- no refresh, no import', found.items.length === 1 && found.items[0].pricePaise === 129900,
      JSON.stringify(found.items));

    // Part of a code or of a barcode finds it as you type (7 Dec, the rule every module shares).
    const bar = '89' + String(Date.now()).slice(-11);
    await saveItem(owner, { code: `B-${run}`, name: 'Barcode saree', price: '999', gst: '5', barcode: bar });
    ok('the middle of a barcode finds the item', (await search(owner, bar.slice(4, 10))).items.some(i => i.code === `B-${run}`));
    ok('the end of a code finds it too', (await search(owner, `-${run}`.slice(0, 6))).items.some(i => i.code === `B-${run}` || i.code === `S-${run}`));

    console.log('\ncorrecting one, which is the same screen');
    const fixed = await saveItem(owner, { code: `S-${run}`, name: 'Cotton saree', price: '1399', gst: '5' });
    ok('the same code corrects the price rather than being refused', fixed.added === false && fixed.item.pricePaise === 139900,
      JSON.stringify(fixed.item));
    eq('and what the sheet never mentioned is left alone', [fixed.item.hsn, fixed.item.qty], ['5208', 4]);

    console.log('\nwhat it will not accept');
    await refused('no price', () => saveItem(owner, { code: `B-${run}`, name: 'No price', gst: '5' } as any), /price/i);
    await refused('a price that is not money', () => saveItem(owner, { code: `B-${run}`, name: 'Bad', price: 'free', gst: '5' }), /price/i);
    await refused('a GST rate that is not a rate', () => saveItem(owner, { code: `B-${run}`, name: 'Bad', price: '100', gst: 'five' }), /gst|rate/i);
    await refused('a barcode already on another item',
      () => saveItem(owner, { code: `B2-${run}`, name: 'Twin', price: '100', gst: '5', barcode: '8901234500099' })
        .then(() => saveItem(owner, { code: `B3-${run}`, name: 'Twin two', price: '100', gst: '5', barcode: '8901234500099' })), /barcode/i);
    await refused('a cashier cannot change the price list', () => saveItem(cashier, { code: `C-${run}`, name: 'No', price: '1', gst: '5' }), /owner/i);

    console.log('\nthe list the owner reads');
    await saveItem(owner, { code: `OFF-${run}`, name: 'Last season', price: '500', gst: '5', active: false });
    const list = await listForManaging(owner, {});
    ok('shows items that are switched off too -- they are the ones you came to fix',
      list.items.some(i => i.code === `OFF-${run}` && i.active === false), JSON.stringify(list.items.map(i => i.code)));
    ok('and the sell screen does not offer them', (await search(owner, `OFF-${run}`)).items.length === 0);
    eq('a cashier cannot read the price list', await listForManaging(cashier, {}).then(() => 'allowed').catch(() => 'refused'), 'refused');
    ok('finding one by code', (await listForManaging(owner, { q: `S-${run}` })).items.length === 1);

    console.log('\na shop whose items come from Inventory');
    await prisma.inventoryLink.create({ data: { clientId, connected: true, baseUrl: 'http://x', keyCipher: '', keyPrefix: 'sk_test', deliveredSequence: 0 } });
    await refused('typing an item is refused, saying where items come from',
      () => saveItem(owner, { code: `I-${run}`, name: 'No', price: '1', gst: '5' }), /come from Inventory/);
    ok('and the screen is told, so it can hide its own form', (await listForManaging(owner, {})).fromInventory === true);
  } finally {
    await prisma.item.deleteMany({ where: { clientId } });
    await prisma.inventoryLink.deleteMany({ where: { clientId } });
    await prisma.auditLog.deleteMany({ where: { clientId } });
    await prisma.shopSettings.deleteMany({ where: { clientId } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
