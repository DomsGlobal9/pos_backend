/**
 * verify-fabric-details (16 Dec) -- what a fabric is, from Inventory's catalogue (moreDetails, kindType): kept tidy,
 * searchable at the till ("kanchi rich pallu"), shown on a search match, and NEVER on the bill (owner: "if we print
 * all on bill it will be long"; "proof numbers also no need"). On the LOCAL test database.
 *     npm run verify:fabric-details
 */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { search, scanIndex } from '../services/items';
import { completeSale, getSale } from '../services/sale';
import { detailsOf } from '../services/inventory-link/catalogue.service';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, a: unknown, e: unknown) => ok(name, JSON.stringify(a) === JSON.stringify(e), `expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);

async function actorFor(id: string): Promise<Actor> {
  const u = await prisma.user.findFirstOrThrow({ where: { id, clientId: DEV_CLIENT_ID }, select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } } });
  return { kind: 'USER', clientId: DEV_CLIENT_ID, id: u.id, name: u.name, roles: u.roles.map(r => r.role.name), permissions: [...new Set(u.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))] };
}

const KANCHI = [
  { label: 'Saree type', value: 'Kanchipuram' },
  { label: 'Pallu', value: 'Rich / grand pallu' },
  { label: 'Zari', value: 'Pure zari' },
  { label: 'Silk Mark', value: 'SM 0042 1187' }
];

async function main() {
  console.log('\nverify-fabric-details\n');

  console.log("taking Inventory's details");
  eq('an Inventory without the fields leaves the item alone', detailsOf({ productCode: 'P' }), {});
  const empty = detailsOf({ productCode: 'P', moreDetails: [], kindType: null });
  ok('an empty list clears them', empty.details === Prisma.DbNull && empty.detailsText === null);
  const k = detailsOf({ productCode: 'P', moreDetails: KANCHI, kindType: { key: 'KANCHIPURAM', label: 'Kanchipuram silk' } });
  eq('kept in order, as label and value', k.details, KANCHI);
  eq('searched in lower case, with the kind', k.detailsText, 'kanchipuram silk | kanchipuram | rich / grand pallu | pure zari | sm 0042 1187');
  const messy = detailsOf({ productCode: 'P', moreDetails: [{ label: '  Border ', value: ' Ganga\n  Jamuna ' }, { label: 'Pallu', value: '' }, { label: 7 as never, value: 'x' }, null as never] });
  eq('spaces tidied; blank, wrong and missing ones dropped', messy.details, [{ label: 'Border', value: 'Ganga Jamuna' }]);
  const long = detailsOf({ productCode: 'P', moreDetails: Array.from({ length: 40 }, (_, i) => ({ label: `L${i}`, value: 'v'.repeat(200) })) });
  ok('capped: 24 details, 80 letters each', Array.isArray(long.details) && (long.details as unknown[]).length === 24 && (long.details as { value: string }[])[0].value.length === 80);
  ok('...and the search words at 1,200 letters', (long.detailsText ?? '').length === 1200);

  const { counterId } = await seed();
  const manager = await actorFor('dev-manager');
  const run = randomUUID().slice(0, 6).toUpperCase();
  const made: string[] = [];
  const item = async (code: string, extra: Record<string, unknown>) => {
    const it = await prisma.item.create({ data: { clientId: DEV_CLIENT_ID, code: `${code}-${run}`, name: `Silk saree ${run}`, pricePaise: 1_200_000, taxRate: 5, hsn: '5007', cachedQty: 3, ...extra } });
    made.push(it.id);
    return it;
  };

  try {
    const kd = detailsOf({ productCode: 'P', moreDetails: KANCHI });
    const maroon = await item('KAN-M', { colour: 'Maroon', variantGroup: `G-${run}`, ...kd });
    const green = await item('KAN-G', { colour: 'Green', variantGroup: `G-${run}`, ...kd });
    const plain = await item('PLAIN', { ...detailsOf({ productCode: 'Q', moreDetails: [{ label: 'Saree type', value: 'Banarasi' }, { label: 'Pallu', value: 'Simple pallu' }] }) });
    const none = await item('NONE', {});

    console.log('\nsearching at the till');
    const ids = async (q: string) => (await search(manager, `${q}`)).items.map(i => i.id).filter(id => made.includes(id));
    const one = async (q: string) => (await search(manager, q)).items.filter(i => made.includes(i.id));

    ok('"kanchi" finds the saree by its type', (await ids(`kanchi ${run}`)).length === 1);
    const grouped = await one(`kanchi ${run}`);
    ok('...its two colours as one row', grouped.length === 1 && grouped[0].priceFromPaise !== null);
    eq('...with what it is, to show', grouped[0]?.details, KANCHI);
    ok('"rich pallu" finds it', (await ids(`rich pallu ${run}`)).some(id => id === maroon.id || id === green.id));
    ok('"rich pallu" does not find the simple-pallu saree', !(await ids(`rich pallu ${run}`)).includes(plain.id));
    ok('"KANCHIPURAM" in capitals finds it', (await ids(`KANCHIPURAM ${run}`)).length === 1);
    eq('"kanchi maroon": colour and fabric together narrow to one piece', await ids(`kanchi maroon ${run}`), [maroon.id]);
    ok('...shown with its details too', (await one(`kanchi maroon ${run}`))[0]?.details?.length === 4);
    eq('"banarasi" finds only the Banarasi', await ids(`banarasi ${run}`), [plain.id]);
    ok('"pallu" alone does not match on the label, only on what was set', !(await ids(`pallu ${run}`)).includes(none.id));
    eq('an item with no details has none on the screen', (await one(`${run}`)).find(i => i.id === none.id)?.details, undefined);
    ok('"%" is a letter, not "everything"', (await ids(`% ${run}`)).length === 0);
    ok('"zari" alone finds it among others', (await search(manager, 'zari')).items.some(i => i.id === maroon.id || i.id === green.id));
    const scanned = await search(manager, `KAN-M-${run}`);
    ok('a scan adds the piece as before', scanned.exact && scanned.items[0]?.id === maroon.id);
    const idx = await scanIndex(manager);
    ok('the scan list stays small: no details in it', idx.items.every(i => !('details' in i)));

    console.log('\nthe bill stays short');
    const sold: any = await completeSale(manager, { onceKey: `fd-${run}`, counterId, lines: [{ itemId: maroon.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 1_200_000 }] } as never);
    const bill = JSON.stringify(await getSale(manager, sold.sale.id));
    ok('the bill carries none of the details', !/Rich \/ grand pallu|Pure zari|Saree type/i.test(bill));
    ok('...not even the Silk Mark number', !bill.includes('SM 0042 1187'));
    await prisma.sale.update({ where: { id: sold.sale.id }, data: { createdAt: new Date(Date.now() - 400 * 86_400_000) } }).catch(() => {});

    console.log('\nInventory changes them');
    await prisma.item.update({ where: { id: green.id }, data: detailsOf({ productCode: 'P', moreDetails: [{ label: 'Saree type', value: 'Mysore silk' }] }) });
    ok('the new words find it', (await ids(`mysore ${run}`)).includes(green.id));
    ok('the old words no longer do', !(await ids(`kanchi green ${run}`)).includes(green.id));
    await prisma.item.update({ where: { id: green.id }, data: detailsOf({ productCode: 'P', moreDetails: [] }) });
    eq('cleared: nothing shown', (await one(`green ${run}`)).find(i => i.id === green.id)?.details, undefined);
  } finally {
    await prisma.item.updateMany({ where: { id: { in: made } }, data: { active: false } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });
