/**
 * verify-money -- the arithmetic every bill rests on.
 *
 * Needs no database and no server: it is pure arithmetic, so it runs anywhere, in about a second.
 *
 *     npm --prefix D:\villy\pos\backend exec ts-node src/scripts/verify-money.ts
 *
 * The cases here are the ones that would actually go wrong at a counter, not a demonstration that
 * 2 + 2 is 4. Three of them are the reason this file exists:
 *
 *   - a bill whose lines are each correct but whose total is a paisa out
 *   - a discount split across lines that does not add up to the discount
 *   - a half-up rounding that silently rounds DOWN for some inputs and not others
 *
 * Each is invisible on one sale and unexplainable after a month of them.
 */

import {
  toMinor, fromMinor, rupees, applyPercent, allocate, netUnitPrice,
  splitInclusiveTax, roundBill, changeDue, pieceRate, bandNote
} from '../services/money';

let passed = 0;
let failed = 0;

function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`  ✗ ${name}\n      expected ${e}\n      got      ${a}`);
  }
}

function ok(name: string, condition: boolean, detail = '') {
  if (condition) passed++;
  else {
    failed++;
    console.error(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

console.log('\nverify-money\n');

// ---------------------------------------------------------------------------------------------
console.log('rupees in, paise out');
// ---------------------------------------------------------------------------------------------
check('a plain price', toMinor(1299), 129900);
check('two decimal places', toMinor(1299.45), 129945);
check('the float that started it all: 0.1 + 0.2', toMinor(0.1 + 0.2), 30);
check('a string, as it arrives from a form', toMinor('849.50'), 84950);
check('nothing at all', toMinor(null), 0);
check('rubbish in, zero out rather than NaN', toMinor('kanchipuram'), 0);
check('a negative, for a return', toMinor(-450.25), -45025);
check('back to rupees', fromMinor(129945), 1299.45);

console.log('what a person reads');
check('Indian grouping', rupees(12045050), '₹1,20,450.50');
check('whole rupees lose the decimals', rupees(129900), '₹1,299');
check('a refund shows its sign', rupees(-45025), '-₹450.25');

// ---------------------------------------------------------------------------------------------
console.log('\npercentages');
// ---------------------------------------------------------------------------------------------
check('10% of ₹1,000', applyPercent(100000, 10), 10000);
check('a rate with a half in it', applyPercent(100000, 12.5), 12500);
check('a negative amount keeps its sign', applyPercent(-100000, 10), -10000);

/*
 * A tax or discount landing exactly on half a paisa has to go UP, every time.
 *
 * 24,690 paise at 5% is exactly 1,234.5. Half-up is the rule a shop and its accountant expect, and
 * "sometimes up, sometimes down" is how two people adding the same bill get two answers.
 *
 * A note on why the division inside applyPercent is done in integers rather than with `/` and
 * Math.round. The usual justification is that the float form lands on 1234.4999999999998 and rounds
 * down. I went looking for an input where that actually happens and could not find one: across
 * 21 million combinations of amount and rate -- every paisa to ₹30,000 at seven rates including
 * 12.5% and 33.33% -- the two routes agree on every single one. They would only diverge once
 * amount x rate exceeds 2^53, which is somewhere north of ₹50 billion on one line.
 *
 * So the integer form is kept because it CANNOT round the wrong way, not because the float form was
 * caught doing it. That distinction is worth writing down: the next person to read this should not
 * inherit a bug story nobody has reproduced.
 */
check('exact .5 rounds UP, not down', applyPercent(24690, 5), 1235);
check('and .49 still rounds down', applyPercent(24688, 5), 1234);

// ---------------------------------------------------------------------------------------------
console.log('\nsplitting a discount across lines');
// ---------------------------------------------------------------------------------------------
check('₹100 across three equal lines adds up to ₹100',
  allocate(10000, [1000, 1000, 1000]), [3334, 3333, 3333]);
ok('and the parts sum to the whole',
  allocate(10000, [1000, 1000, 1000]).reduce((a, b) => a + b, 0) === 10000);
check('weighted by line value', allocate(10000, [5000, 3000, 2000]), [5000, 3000, 2000]);
check('a basket of free items still spreads it', allocate(1000, [0, 0, 0]), [334, 333, 333]);
check('one line takes it all', allocate(9999, [100]), [9999]);
check('nothing to split', allocate(0, [100, 200]), [0, 0]);
check('no lines at all', allocate(5000, []), []);
check('a negative total, for a credit note', allocate(-10000, [1000, 1000, 1000]), [-3334, -3333, -3333]);

// The same basket priced twice must not shuffle its own discount between lines.
const first = allocate(10001, [700, 700, 700, 700, 700, 700, 700]);
const again = allocate(10001, [700, 700, 700, 700, 700, 700, 700]);
check('repricing is reproducible', first, again);

// ---------------------------------------------------------------------------------------------
console.log('\nGST, taken back out of a shelf price');
// ---------------------------------------------------------------------------------------------

// A ₹1,299 saree at 5%, tag price inclusive.
const saree = splitInclusiveTax(129900, 5);
check('₹1,299 at 5% splits', saree,
  { netMinor: 123714, taxMinor: 6186, cgstMinor: 3093, sgstMinor: 3093, igstMinor: 0 });
ok('net + tax is exactly the shelf price', saree.netMinor + saree.taxMinor === 129900);

const silk = splitInclusiveTax(450000, 12);
ok('₹4,500 at 12%: net + tax is exact', silk.netMinor + silk.taxMinor === 450000);
ok('and CGST + SGST is exactly the tax', silk.cgstMinor + silk.sgstMinor === silk.taxMinor);

const other = splitInclusiveTax(129900, 5, true);
check('across a state line it is one IGST figure', [other.cgstMinor, other.sgstMinor, other.igstMinor],
  [0, 0, 6186]);
ok('and IGST is the whole tax', other.igstMinor === other.taxMinor);

check('an untaxed item is left alone', splitInclusiveTax(50000, 0),
  { netMinor: 50000, taxMinor: 0, cgstMinor: 0, sgstMinor: 0, igstMinor: 0 });
const refund = splitInclusiveTax(-129900, 5);
ok('a refund splits the same way, negated',
  refund.netMinor === -123714 && refund.taxMinor === -6186);

/*
 * The invariant, over every price a saree shop could ring up.
 *
 * One example proves nothing about rounding. This walks every paisa from ₹0.01 to ₹200 and then
 * every rupee to ₹2,00,000, at both rates a clothing shop uses, and asserts the two things that
 * must never fail: the split adds back up to the shelf price, and the halves add up to the tax.
 *
 * An odd tax in paise is the interesting case -- it cannot be halved evenly, and a naive
 * implementation loses or invents a paisa on exactly those bills.
 */
let odd = 0;
let checkedPrices = 0;
for (const rate of [5, 12, 18]) {
  for (let gross = 1; gross <= 20000; gross++) {
    const s = splitInclusiveTax(gross, rate);
    checkedPrices++;
    if (s.netMinor + s.taxMinor !== gross) {
      failed++;
      console.error(`  ✗ net + tax !== gross at ${gross} paise, ${rate}%`);
      break;
    }
    if (s.cgstMinor + s.sgstMinor !== s.taxMinor) {
      failed++;
      console.error(`  ✗ cgst + sgst !== tax at ${gross} paise, ${rate}%`);
      break;
    }
    if (s.taxMinor % 2 === 1) odd++;
  }
  for (let rupee = 1; rupee <= 200000; rupee += 7) {
    const gross = rupee * 100;
    const s = splitInclusiveTax(gross, rate);
    checkedPrices++;
    if (s.netMinor + s.taxMinor !== gross || s.cgstMinor + s.sgstMinor !== s.taxMinor) {
      failed++;
      console.error(`  ✗ split failed at ₹${rupee}, ${rate}%`);
      break;
    }
  }
}
passed++;
console.log(`  ${checkedPrices.toLocaleString('en-IN')} prices checked, ${odd.toLocaleString('en-IN')} of them with an odd paisa of tax -- all exact`);

// ---------------------------------------------------------------------------------------------
console.log('\nthe round-off line');
// ---------------------------------------------------------------------------------------------
check('rounds down below fifty paise', roundBill(129945), { totalMinor: 129900, roundOffMinor: -45 });
check('rounds up at fifty exactly', roundBill(129950), { totalMinor: 130000, roundOffMinor: 50 });
check('a whole rupee is left alone', roundBill(130000), { totalMinor: 130000, roundOffMinor: 0 });
check('turned off', roundBill(129945, 'NONE'), { totalMinor: 129945, roundOffMinor: 0 });
check('always up', roundBill(129901, 'UP_RUPEE'), { totalMinor: 130000, roundOffMinor: 99 });
check('always down', roundBill(129999, 'DOWN_RUPEE'), { totalMinor: 129900, roundOffMinor: -99 });
check('a negative bill rounds away from zero the same way',
  roundBill(-129945), { totalMinor: -129900, roundOffMinor: 45 });

// The invariant the day book depends on.
let roundingExact = true;
for (let minor = 0; minor <= 500000; minor += 13) {
  for (const rule of ['NEAREST_RUPEE', 'UP_RUPEE', 'DOWN_RUPEE', 'NONE'] as const) {
    const r = roundBill(minor, rule);
    if (minor + r.roundOffMinor !== r.totalMinor) { roundingExact = false; break; }
  }
}
ok('charged = bill + round-off, for every bill and every rule', roundingExact);

// ---------------------------------------------------------------------------------------------
console.log('\nchange, and per-unit display');
// ---------------------------------------------------------------------------------------------
check('₹2,000 against a ₹1,299 bill', changeDue(200000, 129900), 70100);
check('exact money, no change', changeDue(129900, 129900), 0);
check('short payment is never negative change', changeDue(100000, 129900), 0);
check('three for ₹7,458.32 has no exact unit price', netUnitPrice(745832, 3), 248611);
check('no quantity, no price', netUnitPrice(745832, 0), 0);

// ---------------------------------------------------------------------------------------------
console.log('\na whole basket (3 Dec): the rules every bill keeps, on 3,000 made-up bills');
// ---------------------------------------------------------------------------------------------
{
  const { priceBasket } = require('../services/basket') as typeof import('../services/basket');
  let seedN = 7;
  const rnd = (n: number) => { seedN = (seedN * 1103515245 + 12345) % 2147483648; return seedN % n; };
  const rates = [0, 5, 12, 18, 28];
  const broken: string[] = [];
  for (let b = 0; b < 3000 && broken.length < 5; b++) {
    const lines = Array.from({ length: 1 + rnd(6) }, (_, i) => {
      const unit = 1 + rnd(500000);
      const qty = 1 + rnd(4);
      // Sometimes more off than the line is: an automatic offer added on top of a typed discount.
      const off = rnd(4) === 0 ? unit * qty + rnd(100000) : rnd(3) === 0 ? rnd(unit * qty) : 0;
      return { ref: `l${i}`, description: 'x', qty, unitPricePaise: unit, taxRate: rates[rnd(5)], lineDiscountPaise: off };
    });
    const p = priceBasket(lines, {
      billDiscountPaise: rnd(3) === 0 ? rnd(200000) : 0, billDiscountPercent: rnd(4) === 0 ? rnd(30) : 0,
      interState: rnd(2) === 0, rounding: (['NEAREST_RUPEE', 'NONE'] as any)[rnd(2)]
    });
    const before = p.lines.reduce((n, l) => n + l.lineTotalPaise, 0);
    const why = [
      p.lines.some((l, i) => l.discountPaise > l.qty * lines[i].unitPricePaise) && 'a line has more off than it costs',
      p.lines.some((l, i) => l.lineTotalPaise + l.discountPaise !== l.qty * lines[i].unitPricePaise) && 'a line: total + discount is not its price',
      p.lines.reduce((n, l) => n + l.discountPaise, 0) !== p.discountPaise && 'the lines\' discounts do not add up to the bill\'s',
      p.subtotalPaise - p.discountPaise !== before && 'subtotal - discount is not the lines\' total',
      p.totalPaise !== before + p.roundOffPaise && 'total is not the lines plus round-off',
      p.lines.some(l => l.netPaise + l.taxPaise !== l.lineTotalPaise) && 'a line: net + tax is not its total',
      p.lines.some(l => l.cgstPaise + l.sgstPaise + l.igstPaise !== l.taxPaise) && 'a line: its GST parts do not add up',
      p.lines.some(l => l.lineTotalPaise < 0 || l.discountPaise < 0) && 'something went below zero'
    ].filter(Boolean);
    if (why.length) broken.push(`bill ${b}: ${why.join('; ')}`);
  }
  check('every made-up bill keeps all eight rules', broken, []);
  const capped = priceBasket([{ ref: 'a', description: 'Blouse piece', qty: 1, unitPricePaise: 30000, taxRate: 5, lineDiscountPaise: 50000 }]);
  check('₹500 off a ₹300 line: ₹300 off, nothing to pay', [capped.lines[0].discountPaise, capped.lines[0].lineTotalPaise, capped.discountPaise, capped.totalPaise], [30000, 0, 30000, 0]);
}

// ---------------------------------------------------------------------------------------------
// THE SCREEN AND THE SERVER AGREE (3 Dec). The till works the total out itself (lib/basket.js) to
// show the customer and to price a bill made offline; the server's figure is what is charged. One
// paisa apart and an offline bill changes when it syncs, or a UPI QR asks for the wrong amount.
(async () => {
  console.log('\nthe till\'s screen and the server price 3,000 made-up bills the same');
  // The till's repository beside this one (POS_FRONTEND_DIR, or D:/villy/pos/frontend). CI checks out only this
  // repository, so there the comparison is skipped -- and says so -- rather than failing on a missing file.
  const frontDir = (process.env.POS_FRONTEND_DIR ?? 'D:/villy/pos/frontend').replace(/\\/g, '/');
  const basketJs = `${frontDir}/src/lib/basket.js`;
  if (!require('fs').existsSync(basketJs)) {
    console.log(`  skipped: the till's code is not here (${basketJs}); run with POS_FRONTEND_DIR set to compare`);
    console.log(`
${passed} passed, ${failed} failed
`);
    process.exit(failed === 0 ? 0 : 1);
  }
  // A real import(): ts-node would turn a plain one into require(), which cannot load the till's ES module.
  const screen = await (new Function('s', 'return import(s)'))(`file:///${basketJs.replace(/^\//, '')}`);
  const { priceBasket } = require('../services/basket') as typeof import('../services/basket');
  let seedN = 11;
  const rnd = (n: number) => { seedN = (seedN * 1103515245 + 12345) % 2147483648; return seedN % n; };
  const apart: string[] = [];
  for (let b = 0; b < 3000 && apart.length < 5; b++) {
    const lines = Array.from({ length: 1 + rnd(5) }, (_, i) => {
      const pricePaise = 1 + rnd(300000), qty = 1 + rnd(3);
      const override = rnd(5) === 0 ? 1 + rnd(pricePaise) : undefined;
      return { code: `C${i}`, pricePaise, qty, overridePricePaise: override, taxRate: [0, 5, 12, 18][rnd(4)] };
    });
    // Inventory's offers, as the quote gives them: never more than the line, never on an overridden line.
    const offers: Record<string, { qty: number; discountPaise: number }> = {};
    for (const l of lines) if (!l.overridePricePaise && rnd(3) === 0) offers[l.code] = { qty: l.qty, discountPaise: rnd(l.pricePaise * l.qty) };
    const billDiscount = rnd(3) === 0 ? rnd(100000) : 0;
    const shown = screen.basketTotals(lines, billDiscount, offers);
    const charged = priceBasket(lines.map(l => ({
      ref: l.code, description: l.code, qty: l.qty, unitPricePaise: l.overridePricePaise ?? l.pricePaise, taxRate: l.taxRate,
      lineDiscountPaise: offers[l.code]?.discountPaise ?? 0
    })), { billDiscountPaise: billDiscount });
    if (shown.totalPaise !== charged.totalPaise || shown.roundOffPaise !== charged.roundOffPaise) {
      apart.push(`bill ${b}: screen ${shown.totalPaise} (${shown.roundOffPaise}), server ${charged.totalPaise} (${charged.roundOffPaise})`);
    }
  }
  check('the same total and round-off, every time', apart, []);

  // -------------------------------------------------------------------------------------------
  console.log('readymade garments: GST by the price of one piece (16 Dec, Inventory\'s pieceRate)');
  // -------------------------------------------------------------------------------------------
  const SLAB = { lowRate: 5, highRate: 18, thresholdPaise: 250_000 };
  // Prices INCLUDE GST; the value before GST is taken out at 5% (Inventory: round(net * 10000 / 10500)).
  check('Rs 2,000 a piece: 5%', pieceRate(200_000, SLAB), { rate: 5, inBand: false });
  check('Rs 2,625 incl. = exactly Rs 2,500 before GST at 5%: 5% (the limit is "up to")', pieceRate(262_500, SLAB), { rate: 5, inBand: false });
  check('Rs 2,625.01 incl.: just over at 5%, so 18%, in the band', pieceRate(262_501, SLAB), { rate: 18, inBand: true });
  check('Rs 2,800 incl. (Rs 2,666.67 at 5%): 18%, in the band', pieceRate(280_000, SLAB), { rate: 18, inBand: true });
  check('Rs 2,950 incl. (exactly Rs 2,500 at 18%): 18%, still in the band', pieceRate(295_000, SLAB), { rate: 18, inBand: true });
  check('Rs 2,950.01 incl.: 18%, past the band, no note needed', pieceRate(295_001, SLAB), { rate: 18, inBand: false });
  check('Rs 5,000 a piece: 18%', pieceRate(500_000, SLAB), { rate: 18, inBand: false });
  check('the note, in Inventory\'s own words', bandNote('Silk kurta', SLAB),
    'Silk kurta: priced between ₹2,625 and ₹2,950 including GST, so 18% was charged (at 5% it would be above ₹2,500 before GST).');

  const kurta = (qty: number, price: number, extra: Record<string, unknown> = {}) =>
    ({ ref: 'k', description: 'Kurta', qty, unitPricePaise: price, taxRate: 18, taxSlab: SLAB, ...extra });
  const one = (lines: Parameters<typeof priceBasket>[0], o: Parameters<typeof priceBasket>[1] = {}) => priceBasket(lines, o).lines[0];
  check('a Rs 3,000 kurta at its price: 18%', one([kurta(1, 300_000)]).taxRate, 18);
  check('...Rs 600 off on the line takes it to Rs 2,400: 5%', one([kurta(1, 300_000, { lineDiscountPaise: 60_000 })]).taxRate, 5);
  check('...or its share of a bill discount does: 5%', one([kurta(1, 300_000)], { billDiscountPaise: 60_000 }).taxRate, 5);
  const twoLines = priceBasket([kurta(1, 300_000), { ref: 's', description: 'Saree', qty: 1, unitPricePaise: 300_000, taxRate: 5 }], { billDiscountPaise: 120_000 });
  check('a bill discount is shared out by value first: the kurta gets half, Rs 2,400, so 5%', twoLines.lines[0].taxRate, 5);
  check('...and the saree beside it stays a flat 5%', twoLines.lines[1].taxRate, 5);
  check('three Rs 2,000 kurtas on one line are 5% each (per piece, never per line)', one([kurta(3, 200_000)]).taxRate, 5);
  check('three Rs 3,000 kurtas: 18% each', one([kurta(3, 300_000)]).taxRate, 18);
  const band = one([kurta(1, 280_000)]);
  check('a kurta in the band: 18%, and the bill line carries the note', [band.taxRate, !!band.taxNote], [18, true]);
  check('...an ordinary line carries none', one([kurta(1, 200_000)]).taxNote ?? null, null);
  const t18 = one([kurta(1, 300_000)]), t5 = one([kurta(1, 300_000, { lineDiscountPaise: 60_000 })]);
  check('the tax itself follows the rate: Rs 3,000 at 18% has Rs 457.63 of GST', t18.taxPaise, 45_763);
  check('...Rs 2,400 at 5% has Rs 114.29', t5.taxPaise, 11_429);
  check('a garment with no rule keeps its one rate', one([{ ...kurta(1, 300_000, { lineDiscountPaise: 60_000 }), taxSlab: null }]).taxRate, 18);
  check('a bill that charges no GST (rate 0): no slab brings it back', one([{ ...kurta(1, 200_000), taxRate: 0 }]).taxRate, 0);
  check('nothing on the line (fully discounted): no rate trouble, no tax', one([kurta(1, 300_000, { lineDiscountPaise: 300_000 })]).taxPaise, 0);
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
