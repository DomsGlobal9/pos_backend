/**
 * verify-customers -- the phone number is the identity, so getting it wrong splits a person in two.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:customers
 *
 * The failure this file is written against is quiet and permanent: a cashier types the same number
 * a different way, a second customer record appears, and from then on that person has two visit
 * counts, two lifetime spends and a loyalty balance split across both. Nobody notices until the
 * customer says "I have shopped here for years" and the screen says it is their first visit.
 */

import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { normalisePhone, displayPhone, maskPhone, sameNumber } from '../utils/phone';
import { findByPhone, findOrCreate, search, detail, updateDetails } from '../services/customers';
import { getSale } from '../services/sale';
import { receiptDocument } from '../services/receipts';
import { salesExport, hsnSummary } from '../services/exports';
import { createReturn } from '../services/returns';
import { gstinProblem } from '../utils/gstin';
import { toInventory } from '../services/inventory-link';
import { completeSale } from '../services/sale';
import { seed } from './seed-dev';

const actor: Actor = {
  kind: 'USER', clientId: DEV_CLIENT_ID, id: 'dev-cashier', name: 'Dev cashier',
  roles: ['OWNER'], permissions: Object.values(PERMISSIONS)
};

let passed = 0;
let failed = 0;

const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};

const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

function refused(name: string, run: () => unknown, expect: RegExp) {
  try {
    run();
    failed++;
    console.error(`  FAIL  ${name}\n          it was allowed, and should not have been`);
  } catch (error: any) {
    ok(name, expect.test(error.message ?? ''), `message was: ${error.message}`);
  }
}

async function refusedAsync(name: string, run: () => Promise<unknown>, expect: RegExp) {
  try {
    await run();
    failed++;
    console.error(`  FAIL  ${name}\n          it was allowed, and should not have been`);
  } catch (error: any) {
    ok(name, expect.test(error.message ?? ''), `message was: ${error.message}`);
  }
}

async function main() {
  console.log('\nverify-customers\n');
  const { counterId } = await seed();
  const item = await prisma.item.findFirst({
    where: { clientId: DEV_CLIENT_ID, code: 'BLO-101' }, select: { id: true, pricePaise: true }
  });
  const run = randomUUID().slice(0, 6);

  // A number nobody else in this database has.
  const digits = '9' + String(Date.now()).slice(-9);
  const e164 = '+91' + digits;

  // ==========================================================================================
  console.log('one person, however they write their number');
  // ==========================================================================================
  eq('ten digits', normalisePhone(digits).e164, e164);
  eq('with spaces', normalisePhone(`${digits.slice(0, 5)} ${digits.slice(5)}`).e164, e164);
  eq('with a country code', normalisePhone(`+91 ${digits}`).e164, e164);
  eq('with a leading zero', normalisePhone(`0${digits}`).e164, e164);
  eq('with 091', normalisePhone(`091${digits}`).e164, e164);
  eq('with dashes and brackets', normalisePhone(`(0${digits.slice(0, 3)}) ${digits.slice(3)}`).e164, e164);
  eq('already normalised', normalisePhone(e164).e164, e164);
  // 3 Dec: the trunk 0 after +91 was kept, a second key for the same person.
  eq('+91 then a leading zero', [normalisePhone(`+91 0${digits}`).e164, normalisePhone(`+910${digits}`).e164, normalisePhone(`+91-0${digits.slice(0, 5)}-${digits.slice(5)}`).e164], [e164, e164, e164]);
  ok('...and it is the same person', sameNumber(`+91 0${digits}`, digits));
  ok('so all of those are the same person',
    sameNumber(digits, `+91 ${digits}`) && sameNumber(`0${digits}`, e164));

  eq('a foreign number keeps its own country code',
    normalisePhone('+44 7700 900123').e164, '+447700900123');

  // ==========================================================================================
  console.log('\nand a number that cannot be saved is refused, not guessed');
  // ==========================================================================================
  refused('nothing typed', () => normalisePhone(''), /Enter a phone number/);
  refused('too short', () => normalisePhone('12345'), /10-digit mobile number/);
  refused('ten digits starting with 5', () => normalisePhone('5123456789'),
    /starts with 6, 7, 8 or 9/);
  refused('letters', () => normalisePhone('not a number'), /does not look like a phone number/);
  refused('far too long', () => normalisePhone('+1234567890123456789'),
    /does not look like a phone number/);

  // ==========================================================================================
  console.log('\nwhat a person reads, and what a receipt may show');
  // ==========================================================================================
  eq('grouped the way an Indian number is read',
    displayPhone('+919876543210'), '+91 98765 43210');
  eq('a foreign number is left alone rather than grouped wrongly',
    displayPhone('+447700900123'), '+447700900123');
  eq('a receipt shows only the last four', maskPhone('+919876543210'), '••••3210');
  ok('which is enough to recognise and not enough to call',
    !maskPhone('+919876543210').includes('98765'));

  // ==========================================================================================
  console.log('\nadding someone at the counter');
  // ==========================================================================================
  const first = await findOrCreate(actor, { phone: digits, name: 'Priya' });
  ok('a new customer is created', first.created === true);
  eq('stored in one canonical form', first.customer.phone, e164);
  eq('and shown the way it is read', first.customer.phoneDisplay, displayPhone(e164));
  eq('with no visits yet', first.customer.visitCount, 0);
  eq('and no consent unless it was asked for', first.customer.marketingConsent, false);

  const again = await findOrCreate(actor, { phone: `+91 ${digits}`, name: 'Priya' });
  ok('the same number written differently finds them', again.created === false);
  eq('and it is the same record', again.customer.id, first.customer.id);

  const count = await prisma.customer.count({ where: { clientId: DEV_CLIENT_ID, phone: e164 } });
  eq('so there is exactly one of them', count, 1);

  // ==========================================================================================
  console.log('\ntwo cashiers, same number, same moment');
  // ==========================================================================================
  const raceDigits = '9' + String(Date.now() + 1).slice(-9);
  const racers = await Promise.all(
    Array.from({ length: 5 }, () => findOrCreate(actor, { phone: raceDigits, name: 'Race' }))
  );
  eq('five attempts make one customer', new Set(racers.map(r => r.customer.id)).size, 1);
  eq('and the database agrees',
    await prisma.customer.count({ where: { clientId: DEV_CLIENT_ID, phone: '+91' + raceDigits } }), 1);

  // ==========================================================================================
  console.log('\nwhat a second visit may and may not change');
  // ==========================================================================================
  const noName = await findOrCreate(actor, { phone: '9' + String(Date.now() + 2).slice(-9) });
  eq('someone can be added with no name at all', noName.customer.name, null);

  const named = await findOrCreate(actor, { phone: noName.customer.phone, name: 'Anjali Raman' });
  eq('and named later', named.customer.name, 'Anjali Raman');

  const renamed = await findOrCreate(actor, { phone: noName.customer.phone, name: 'A' });
  eq('but a hurried retype does not overwrite the full name', renamed.customer.name, 'Anjali Raman');

  // ==========================================================================================
  console.log('\nconsent only ever goes on');
  // ==========================================================================================
  eq('starts off', renamed.customer.marketingConsent, false);

  const consented = await findOrCreate(actor, {
    phone: noName.customer.phone, marketingConsent: true
  });
  eq('the cashier ticks it, and it is recorded', consented.customer.marketingConsent, true);

  const withRecord = await prisma.customer.findFirst({
    where: { id: consented.customer.id }, select: { consentAt: true }
  });
  ok('with the moment it was given', Boolean(withRecord?.consentAt));

  /*
   * A counter screen WITHOUT the tick is not the customer saying no -- it is usually nobody
   * having asked. So a later sale that does not mention consent must not silently withdraw it.
   */
  const laterSale = await findOrCreate(actor, { phone: noName.customer.phone, name: 'A' });
  eq('and a later sale with the box unticked does NOT withdraw it',
    laterSale.customer.marketingConsent, true);

  // ==========================================================================================
  console.log('\nvisits and lifetime spend');
  // ==========================================================================================
  for (let i = 0; i < 3; i++) {
    await completeSale(actor, {
      onceKey: `cust-${run}-${i}`,
      counterId,
      customerId: first.customer.id,
      lines: [{ itemId: item!.id, qty: 1 }],
      payments: [{ method: 'CASH', amountPaise: item!.pricePaise }]
    });
  }

  const afterThree = await findByPhone(actor, digits);
  eq('three sales is three visits', afterThree?.visitCount, 3);
  eq('and their lifetime spend adds up', afterThree?.lifetimeSpentPaise, item!.pricePaise * 3);
  ok('with a first and last seen date', Boolean(afterThree?.firstSeenAt && afterThree?.lastSeenAt));

  const card = await detail(actor, first.customer.id);
  eq('the detail shows their recent bills', card.recent.length, 3);
  ok('newest first', card.recent[0].createdAt >= card.recent[2].createdAt);

  // ==========================================================================================
  console.log('\nfinding them again');
  // ==========================================================================================
  const byName = await search(actor, 'Priya');
  ok('by name', byName.some(c => c.id === first.customer.id));

  const byPartial = await search(actor, digits.slice(-6));
  ok('by the last six digits of their number', byPartial.some(c => c.id === first.customer.id));

  const bySpaced = await search(actor, `${digits.slice(0, 5)} ${digits.slice(5)}`);
  ok('by a number typed with a space in it', bySpaced.some(c => c.id === first.customer.id));

  // Suggest-as-you-type, the rule every module shares (7 Dec): 4 digits anywhere, a trunk 0 and +91 ignored.
  ok('by five digits from the middle of the number', (await search(actor, digits.slice(2, 7))).some(c => c.id === first.customer.id));
  ok('by the start of it with the 0 people put in front', (await search(actor, `0${digits.slice(0, 6)}`)).some(c => c.id === first.customer.id));
  ok('by the start of it with +91', (await search(actor, `+91 ${digits.slice(0, 5)}`)).some(c => c.id === first.customer.id));
  ok('three digits are not a number yet: no phone match', !(await search(actor, digits.slice(-3))).some(c => c.id === first.customer.id));

  const nobody = await search(actor, 'zzzz-nobody');
  eq('and a search matching nobody returns nobody', nobody.length, 0);

  const missing = await findByPhone(actor, '9' + String(Date.now() + 9).slice(-9));
  eq('an unknown number is null, not an error -- we simply have not met them', missing, null);

  // ==========================================================================================
  console.log('\nanother shop');
  // ==========================================================================================
  const otherShop = { ...actor, clientId: 'some-other-shop' };
  eq('cannot find them by number', await findByPhone(otherShop, digits), null);
  eq('nor by search', (await search(otherShop, 'Priya')).length, 0);
  await refusedAsync('nor open them by id',
    () => detail(otherShop, first.customer.id), /not found/i);

  /*
   * The same number in two different shops is two different customers. A person who shops at two
   * saree shops is not one record shared between them.
   */
  const elsewhere = await findOrCreate(otherShop, { phone: digits, name: 'Someone else' });
  ok('and the same number there is a different person', elsewhere.customer.id !== first.customer.id);
  eq('with their own visit count', elsewhere.customer.visitCount, 0);

  // ==========================================================================================
  console.log('\nthe sale');
  // ==========================================================================================
  const withCustomer = await completeSale(actor, {
    onceKey: `cust-${run}-linked`,
    counterId,
    customerId: first.customer.id,
    lines: [{ itemId: item!.id, qty: 1 }],
    payments: [{ method: 'CASH', amountPaise: item!.pricePaise }]
  });
  eq('a sale can carry a customer', withCustomer.sale.customer?.id, first.customer.id);
  eq('and the receipt masks their number', withCustomer.sale.customer?.phoneMasked, maskPhone(e164));

  const anonymous = await completeSale(actor, {
    onceKey: `cust-${run}-anon`,
    counterId,
    lines: [{ itemId: item!.id, qty: 1 }],
    payments: [{ method: 'CASH', amountPaise: item!.pricePaise }]
  });
  eq('and a sale with NO customer still works -- this must never break',
    anonymous.sale.customer, null);

  await refusedAsync('a sale cannot borrow another shop\'s customer',
    () => completeSale(actor, {
      onceKey: `cust-${run}-tenant`,
      counterId,
      customerId: elsewhere.customer.id,
      lines: [{ itemId: item!.id, qty: 1 }],
      payments: [{ method: 'CASH', amountPaise: item!.pricePaise }]
    }),
    /customer was not found/i);

  await refusedAsync('nor one that does not exist',
    () => completeSale(actor, {
      onceKey: `cust-${run}-ghost`,
      counterId,
      customerId: randomUUID(),
      lines: [{ itemId: item!.id, qty: 1 }],
      payments: [{ method: 'CASH', amountPaise: item!.pricePaise }]
    }),
    /customer was not found/i);

  // ==========================================================================================
  console.log('\na business buyer (B2B tax invoice, Rule 46)');
  // ==========================================================================================
  ok('a real GSTIN passes the check', gstinProblem('27AAPFU0939F1ZV') === null && gstinProblem('29aagcb7383j1z4') === null);
  ok('one mistyped character is caught by the check character', /mistyped character/.test(gstinProblem('27AAPFU0939F1ZW') ?? ''));
  ok('a short or odd one is told the shape', /15 characters/.test(gstinProblem('27AAPFU0939') ?? '') && /15 characters/.test(gstinProblem('<b>27AAPFU</b>') ?? ''));
  ok('a state code that is not one', /state code/.test(gstinProblem('00AAPFU0939F1ZV') ?? ''));
  await refusedAsync('a mistyped GSTIN is refused when the customer is added',
    () => findOrCreate(actor, { phone: '9811122233', gstin: '27AAPFU0939F1ZW' }), /mistyped/);
  await refusedAsync('a GSTIN with no address is refused: the invoice must show both',
    () => updateDetails(actor, first.customer.id, { gstin: '27AAPFU0939F1ZV' }), /address/);
  const biz = await updateDetails(actor, first.customer.id, { name: 'Lakshmi Boutique', gstin: ' 27aapfu0939f1zv ', address: '4 Market Road, Pune 411001' });
  eq('typed in lower case with spaces, kept as the GSTIN', biz.gstin, '27AAPFU0939F1ZV');
  // A swapped GSTIN sends a business's tax credit to someone else: a cashier may add one, not change one.
  const cashierOnly: Actor = { ...actor, id: 'dev-cashier-only', roles: ['CASHIER'], permissions: [PERMISSIONS.SELL] };
  await refusedAsync('a cashier cannot change a GSTIN already on the customer',
    () => updateDetails(cashierOnly, first.customer.id, { gstin: '29AAGCB7383J1Z4' }), /needs a manager/);
  await refusedAsync('nor clear it', () => updateDetails(cashierOnly, first.customer.id, { gstin: null }), /needs a manager/);
  eq('but can send it back unchanged, and fix the address', (await updateDetails(cashierOnly, first.customer.id, { gstin: '27aapfu0939f1zv', address: '4 Market Road, Pune 411001' })).gstin, '27AAPFU0939F1ZV');
  const todayIst = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const hsnRow = async (supply: string) => {
    const lineHsn = (await prisma.item.findUniqueOrThrow({ where: { id: item!.id }, select: { hsn: true, taxRate: true } }));
    return (await hsnSummary(actor, todayIst, todayIst)).find(r => r.supply === supply && r.hsn === (lineHsn.hsn ?? 'NO HSN') && r.rate === Number(lineHsn.taxRate)) ?? { qty: 0, taxable: 0, value: 0 };
  };
  const b2bBefore = await hsnRow('B2B');
  const b2b: any = await completeSale(actor, { onceKey: `cust-${run}-b2b`, counterId, customerId: first.customer.id, lines: [{ itemId: item!.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item!.pricePaise }] });
  const b2bAfter = await hsnRow('B2B');
  const line0 = b2b.sale.lines[0];
  eq('GSTR-1 HSN summary: the bill counts once under B2B, by its HSN and rate, at its taxable value',
    [b2bAfter.qty - b2bBefore.qty, Math.round((b2bAfter.taxable - b2bBefore.taxable) * 100)], [1, line0.lineTotalPaise - line0.taxPaise]);
  await createReturn(actor, b2b.sale.id, { onceKey: `cust-${run}-b2b-ret`, counterId, lines: [{ saleLineId: line0.id, qty: 1 }], reason: 'test', refund: { method: 'CASH' } } as any);
  eq('and its credit note takes it off again', (await hsnRow('B2B')).qty - b2bBefore.qty, 0);
  eq('the bill carries the buyer as issued', [b2b.sale.buyerName, b2b.sale.buyerGstin, b2b.sale.buyerAddress], ['Lakshmi Boutique', '27AAPFU0939F1ZV', '4 Market Road, Pune 411001']);
  const doc = receiptDocument(b2b.sale).map((l: any) => l.text ?? `${l.left ?? ''} ${l.right ?? ''}`);
  const at = doc.indexOf('Bill to');
  eq('and its PDF prints Bill to, the name, the address and the GSTIN', doc.slice(at, at + 4), ['Bill to', 'Lakshmi Boutique', '4 Market Road, Pune 411001', 'GSTIN 27AAPFU0939F1ZV']);
  // Found live 7 Oct: "Begum Bazaar" ran into "Hyderabad" -- the PDF's text cleaner dropped the line break.
  const twoLines = receiptDocument({ ...b2b.sale, buyerAddress: 'Plot 12, Begum Bazaar\r\nHyderabad 500012\n', shop: { ...b2b.sale.shop, address: '12 Test Street\nHyderabad' } }).map((l: any) => l.text ?? '');
  ok('an address typed on two lines prints on two lines, the buyer\'s and the shop\'s',
    ['Plot 12, Begum Bazaar', 'Hyderabad 500012', '12 Test Street', 'Hyderabad'].every(t => twoLines.includes(t)), JSON.stringify(twoLines.slice(0, 14)));
  await updateDetails(actor, first.customer.id, { gstin: null, address: null, name: 'Lakshmi' });
  eq('editing the customer later never changes a bill already given', (await getSale(actor, b2b.sale.id)).buyerGstin, '27AAPFU0939F1ZV');
  const b2c: any = await completeSale(actor, { onceKey: `cust-${run}-b2c`, counterId, customerId: first.customer.id, lines: [{ itemId: item!.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item!.pricePaise }] });
  eq('and with the GSTIN cleared, the next bill is a consumer bill', b2c.sale.buyerGstin, null);
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const { rows } = await salesExport(actor, today, today);
  const row = (n: string) => rows.find((r: any) => r.number === n);
  eq('the accountant\'s export lists the GSTIN each bill was issued to', [row(b2b.sale.invoiceNo)?.gstin, row(b2c.sale.invoiceNo)?.gstin], ['27AAPFU0939F1ZV', '']);
  const wire = async (n: string) => (toInventory('sale.completed', (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: n, eventType: 'sale.completed' } })).payload) as any).customer;
  eq('Inventory is sent the buyer as issued on the B2B bill', await wire(b2b.sale.invoiceNo), { name: 'Lakshmi Boutique', gstin: '27AAPFU0939F1ZV', phone: e164, address: '4 Market Road, Pune 411001' });
  eq('and on a consumer bill, no gstin or address at all', await wire(b2c.sale.invoiceNo), { name: 'Lakshmi', phone: e164 });

  // RULE 46: an unregistered customer on a tax invoice of Rs 50,000 or more is named, with address and state.
  const bigQty = Math.ceil(5_600_000 * 1.2 / item!.pricePaise); // comfortably over Rs 50,000 before GST, whatever the item
  const big: any = { customerId: first.customer.id, lines: [{ itemId: item!.id, qty: bigQty }], payments: [{ method: 'CASH', amountPaise: item!.pricePaise * bigQty }] };
  await updateDetails(actor, first.customer.id, { name: 'Meena Rao', address: '12 Temple Street\nMadurai 625001' });
  const bridal: any = await completeSale(actor, { onceKey: `cust-${run}-big`, counterId, ...big });
  ok('the bill is over Rs 50,000 before GST', bridal.sale.totalPaise - bridal.sale.taxPaise >= 5_000_000, String(bridal.sale.totalPaise - bridal.sale.taxPaise));
  eq('a large bill to a customer without a GSTIN carries their name and address', [bridal.sale.buyerName, bridal.sale.buyerGstin, bridal.sale.buyerAddress], ['Meena Rao', null, '12 Temple Street\nMadurai 625001']);
  const bridalDoc = receiptDocument(bridal.sale).map((l: any) => l.text ?? '');
  const bt = bridalDoc.indexOf('Bill to');
  eq('and the bill prints them with the state (the shop\'s, for a counter sale)', bridalDoc.slice(bt, bt + 5), ['Bill to', 'Meena Rao', '12 Temple Street', 'Madurai 625001', 'State Tamil Nadu (33)']);
  // The same bill charged IGST (3 Dec): it went to another state, so not the shop's own.
  const igstDoc = receiptDocument({ ...bridal.sale, lines: bridal.sale.lines.map((l: any) => ({ ...l, igstPaise: (l.cgstPaise ?? 0) + (l.sgstPaise ?? 0), cgstPaise: 0, sgstPaise: 0 })) }).map((l: any) => l.text ?? l.left ?? '');
  ok('...but an IGST bill does not print the shop\'s state as the buyer\'s', !igstDoc.some((t: string) => /^State /.test(t)) && igstDoc.some((t: string) => /^IGST /.test(t)), JSON.stringify(igstDoc.slice(igstDoc.indexOf('Bill to'), igstDoc.indexOf('Bill to') + 6)));
  ok('with nothing to tell the cashier', !(bridal.notes ?? []).some((n: string) => /rule 46/i.test(n)), JSON.stringify(bridal.notes));
  eq('Inventory is sent them as printed, with no gstin', await wire(bridal.sale.invoiceNo), { name: 'Meena Rao', phone: e164, address: '12 Temple Street\nMadurai 625001' });
  await updateDetails(actor, first.customer.id, { address: null });
  const noAddr: any = await completeSale(actor, { onceKey: `cust-${run}-big-noaddr`, counterId, ...big });
  ok('without their address the sale still goes -- never refused for it', !!noAddr.sale.id);
  ok('and the cashier is told what the bill is missing', (noAddr.notes ?? []).some((n: string) => /name and address, which GST rule 46 asks for/.test(n)), JSON.stringify(noAddr.notes));
  const smallBill: any = await completeSale(actor, { onceKey: `cust-${run}-small`, counterId, customerId: first.customer.id, lines: [{ itemId: item!.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item!.pricePaise }] });
  eq('a bill under Rs 50,000 needs no Bill to for a consumer', [smallBill.sale.buyerName, smallBill.sale.buyerAddress], [null, null]);
  await updateDetails(actor, first.customer.id, { name: 'Lakshmi' });

  // GST IS OPTIONAL (7 Oct): a shop with no GSTIN sells and prints normally -- a plain receipt, no GST.
  const shopWas = await prisma.shopSettings.findUniqueOrThrow({ where: { clientId: DEV_CLIENT_ID }, select: { gstin: true, gstRegistration: true } });
  await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { gstin: null, gstRegistration: 'REGULAR' } });
  try {
    await updateDetails(actor, first.customer.id, { gstin: '27AAPFU0939F1ZV', address: '4 Market Road, Pune 411001' });
    const plain: any = await completeSale(actor, { onceKey: `cust-${run}-nogst`, counterId, customerId: first.customer.id, lines: [{ itemId: item!.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item!.pricePaise }] });
    eq('no GSTIN: a plain receipt with no GST, though the registration column says REGULAR', [plain.sale.documentKind, plain.sale.taxPaise], ['RECEIPT', 0]);
    eq('and a business buyer gets no Bill to on it: only a tax invoice carries one', plain.sale.buyerGstin, null);
    const lines = receiptDocument(plain.sale).map((l: any) => l.text ?? l.left ?? '');
    ok('nothing on it says GST', !lines.some((t: string) => /GSTIN|CGST|SGST|TAX INVOICE/.test(t)), JSON.stringify(lines));
  } finally {
    await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: shopWas });
    await updateDetails(actor, first.customer.id, { gstin: null, address: null });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error('\nthe suite itself broke:\n', error);
  await prisma.$disconnect();
  process.exit(1);
});
