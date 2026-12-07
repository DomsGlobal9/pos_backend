/**
 * verify-inventory-e2e -- the POS against the REAL Inventory. Phase 8.
 *
 *     POS_E2E_URL=http://localhost:4006/api/v1/pos/v1 POS_E2E_KEY=sk_... POS_E2E_CODES=A,B,C \
 *       npx ts-node src/scripts/verify-inventory-e2e.ts
 *
 * Needs a throwaway Inventory tenant made for the purpose (the Inventory session makes one and
 * sends the key; it tears it down). Nothing here is a stand-in: connecting tries the real key, the
 * catalogue comes from Inventory's real feed, sales go to Inventory's real intake and stock is read
 * back from Inventory. The key is taken from the environment and never written to a file.
 *
 * On the POS side it makes a shop of its own (client id `e2e-<time>`) and deletes it at the end.
 *
 * SLOW BY NATURE: Inventory's database is in Singapore and one sale is ~a dozen statements in one
 * transaction -- 12 to 56 seconds each, measured. Expect a few minutes.
 */

import { prisma } from '../lib/prisma';

// A UPI reference is the customer's 12-digit UTR (rule since 7 Oct): a fresh one each time, never seen before.
let utrN = 0;
const utr = () => String(Date.now()).slice(-10) + String(utrN++ % 100).padStart(2, '0');
import { Actor, PERMISSIONS } from '../types/actor';
import { completeSale } from '../services/sale';
import { createReturn, createExchange } from '../services/returns';
import { findOrCreate } from '../services/customers';
import { resolve } from '../services/payments';
import { connect, status, syncCatalogue, deliverNext, checkSettlements, quoteBasket, __forgetQuote, COULD_NOT_CHECK, walletFor } from '../services/inventory-link';
import { call } from '../services/inventory-link/client';
import { toInventory } from '../services/inventory-link';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

const URL_ = process.env.POS_E2E_URL!;
const KEY = process.env.POS_E2E_KEY!;
const CODES = (process.env.POS_E2E_CODES ?? '').split(',').filter(Boolean);

async function deliverAll(clientId: string, label: string) {
  const out: string[] = [];
  let nudges = 0;
  for (let i = 0; i < 20; i++) {
    const t = Date.now();
    const r = await deliverNext(clientId);
    out.push(`${r.outcome}${r.sequence ? `#${r.sequence}` : ''} in ${((Date.now() - t) / 1000).toFixed(1)}s`);
    if (r.outcome !== 'DELIVERED') {
      // Why, not just what. RETRY_LATER and BLOCKED both read as a bare word in the log, and the
      // sentence that says which of the two it really was is sitting on the link row.
      const row = await prisma.inventoryLink.findUnique({ where: { clientId }, select: { lastError: true, blockedMessage: true } });
      const why = row?.blockedMessage ?? row?.lastError;
      if (why) out.push(`<- ${why}`);
      /*
       * A race, not a fault: Inventory answers 409 SALE_NOT_YET_APPLIED when a return or an
       * exchange reaches it while the bill it is against is still being applied (Inventory,
       * 5 Oct). The link already treats that as retryable -- refusal() matches on the ANSWER
       * code, so it holds for any kind -- and the real backoff is 30 s. The till can wait 30 s;
       * a test run should not, so the clock is wound forward here. Bounded, and every nudge is
       * printed: if this ever needs more than a few, something slower than a race is wrong.
       */
      if (r.outcome === 'RETRY_LATER' && nudges < 6) {
        nudges++;
        await new Promise(res => setTimeout(res, 3000));
        await prisma.inventoryLink.update({ where: { clientId }, data: { nextAttemptAt: null } });
        out.push('(waited, sending again)');
        continue;
      }
      break;
    }
  }
  console.log(`      (${label}: ${out.join(', ')})`);
  return out;
}

/** Ask Inventory how accepted bills ended until none is left, or give up after `ms`. */
async function settleAll(clientId: string, ms = 240_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    await prisma.inventorySettlement.updateMany({ where: { clientId, settledAt: null }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
    await checkSettlements(clientId, 20);
    if ((await prisma.inventorySettlement.count({ where: { clientId, settledAt: null } })) === 0) break;
    await new Promise(r => setTimeout(r, 3000));
  }
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  console.log(`      (settled in ${secs}s)`);
  return prisma.inventorySettlement.findMany({ where: { clientId }, orderBy: { sequence: 'asc' } });
}

async function main() {
  if (!URL_ || !KEY || CODES.length < 3) throw new Error('Set POS_E2E_URL, POS_E2E_KEY and POS_E2E_CODES (three codes).');
  console.log('\nverify-inventory-e2e  (against the real Inventory)\n');

  const clientId = `e2e-${Date.now()}`;
  /*
   * A PREFIX OF ITS OWN, PER RUN -- what makes this suite re-runnable against the same tenant.
   *
   * The POS deletes its shop at the end, so its invoice series restarts at 0001 every run. But
   * Inventory keeps the orders, and uq_external_order is (tenant, externalOrderId) -- so a second
   * run's E2E/2026-27/0001 IS the first run's bill to Inventory. It answered ALREADY_APPLIED and
   * moved no stock, which is exactly right of it and looked like five broken assertions here
   * (5 Oct). The run tag makes every bill number new.
   */
  const tag = String(Date.now()).slice(-6);
  const owner: Actor = { kind: 'USER', clientId, id: null, name: 'E2E owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) };
  await prisma.shopSettings.create({
    data: {
      clientId, shopName: 'E2E test shop', enabledPaymentMethods: ['CASH', 'UPI', 'CARD'], invoicePrefix: `E2E${tag}`, creditNotePrefix: `ECN${tag}`,
      // A GST-registered shop, as the tax checks below assume. The Inventory tenant says "not
      // registered" (its owner never chose); a shop with a GSTIN keeps issuing tax invoices (7 Oct).
      gstin: '36AAAAA0000A1Z5'
    }
  });
  const counter = await prisma.counter.create({ data: { clientId, name: 'E2E counter' }, select: { id: true } });

  try {
    // ==========================================================================================
    console.log('connect and load the catalogue');
    // ==========================================================================================
    const linked = await connect(owner, { key: KEY, baseUrl: URL_ });
    eq('the real key is accepted by the real Inventory', linked.mode, 'CONNECTED');

    const sync = await syncCatalogue(owner);
    const reg = (await prisma.shopSettings.findUniqueOrThrow({ where: { clientId } })).gstRegistration;
    ok('a shop with a GSTIN stays GST-registered whatever the tenant says, and the owner is told if they disagree',
      reg === 'REGULAR' && (sync.problems.every(p => !/not GST registered/.test(p)) || sync.problems.some(p => /carry GSTIN/.test(p))), `${reg} | ${sync.problems.join(' | ')}`);
    // added OR updated: a tenant that has been run against before already has these variants.
    ok('the catalogue arrives', sync.added + sync.updated >= 3, JSON.stringify(sync));
    const items = await prisma.item.findMany({ where: { clientId, code: { in: CODES } }, orderBy: { code: 'asc' } });
    eq('all three test products are in the till', items.length, 3);
    /*
     * Stop here rather than three steps later with "cannot read properties of undefined". The
     * usual cause is the previous run: the oversold case leaves a variant below zero, Inventory
     * sets `eligible` from stock.sellable, and the item never reaches the till at all.
     */
    if (items.length < 3) {
      throw new Error(
        `Only ${items.length} of the 3 test products reached the till. A variant left below zero by ` +
        `an earlier run is ineligible in Inventory and does not come down the catalogue -- ask the ` +
        `Inventory session to restock ${CODES.join(', ')} before running again.`
      );
    }
    console.log('      ' + items.map(i => `${i.code} ${i.name} ${i.pricePaise} paise ${i.taxRate}% HSN ${i.hsn} qty ${i.cachedQty}`).join('\n      '));
    ok('prices came across as paise integers', items.every(i => Number.isInteger(i.pricePaise) && i.pricePaise > 0));
    ok('GST as the shop typed it: 5, 5, 18', JSON.stringify(items.map(i => i.taxRate)) === '[5,5,18]', JSON.stringify(items.map(i => i.taxRate)));
    /*
     * Whatever Inventory says, not a fixed 25. The oversold case below deliberately sells a
     * variant past zero, so a second run against the same tenant starts from different counts --
     * and a variant left BELOW zero drops out of the catalogue entirely (Inventory sets
     * `eligible` from stock.sellable), which is a restock, not a POS fault. Asserting 25 turned
     * that into five confusing failures instead of one clear one.
     */
    ok('stock came across as Inventory has it', items.every(i => Number.isInteger(i.cachedQty)), JSON.stringify(items.map(i => i.cachedQty)));
    /*
     * The shelf as it stands BEFORE this run sells anything. Every count below is judged against
     * this, never against a fixed number: a tenant that has been run on before does not start at
     * 25, and asserting that it does turns one reused tenant into four confusing failures that
     * say nothing at all about the POS (found 5 and again 6 Oct).
     */
    const start: Record<string, number> = Object.fromEntries(items.map(i => [i.code, i.cachedQty ?? 0]));
    ok('and there is enough of each to run on (restock the tenant if not)',
      items.every(i => (i.cachedQty ?? 0) >= 4), JSON.stringify(items.map(i => `${i.code}:${i.cachedQty}`)));
    if (sync.problems.length) console.log('      problems: ' + sync.problems.join(' | '));
    // By role, not by code order (3 Dec: a new test shop's codes did not run cheap to dear): the 18% piece,
    // then the other two cheapest first -- the exchange below swaps a cheaper piece for a dearer one.
    const lehenga = items.find(i => Number(i.taxRate) === 18) ?? items[2];
    const [cotton, silk] = items.filter(i => i !== lehenga).sort((a, b) => a.pricePaise - b.pricePaise);

    // ==========================================================================================
    console.log('\nsell: a walk-in, a customer with a phone, an 18% piece');
    // ==========================================================================================
    const s1 = await completeSale(owner, {
      onceKey: `${clientId}-s1`, counterId: counter.id, lines: [{ itemId: cotton.id, qty: 2 }],
      payments: [{ method: 'CASH', amountPaise: cotton.pricePaise * 2 }]
    });
    // The seed's mistake, on purpose: silk at 12% in the till against 5% in Inventory.
    await prisma.item.update({ where: { id: silk.id }, data: { taxRate: 12 } });
    const { customer } = await findOrCreate(owner, { phone: '9' + String(Date.now()).slice(-9), name: 'E2E customer' });
    const s2 = await completeSale(owner, {
      onceKey: `${clientId}-s2`, counterId: counter.id, customerId: customer.id, lines: [{ itemId: silk.id, qty: 1 }],
      payments: [{ method: 'UPI', amountPaise: silk.pricePaise, reference: utr() }]
    });
    const s3 = await completeSale(owner, {
      onceKey: `${clientId}-s3`, counterId: counter.id, lines: [{ itemId: lehenga.id, qty: 1 }],
      payments: [{ method: 'CARD', amountPaise: lehenga.pricePaise, reference: 'E2E-CARD' }]
    });
    eq('the till made three bills', [s1, s2, s3].map(x => !!x.sale.invoiceNo), [true, true, true]);

    // ==========================================================================================
    console.log('\ndeliver them to Inventory');
    // ==========================================================================================
    const sent = await deliverAll(clientId, 'sales');
    eq('all three taken in, in order', sent.filter(x => x.startsWith('DELIVERED')).length, 3);
    const secs = sent.filter(x => x.startsWith('DELIVERED')).map(x => Number(x.split(' in ')[1].replace('s', '')));
    ok('each answered in seconds, not the 8-12 s it used to take', secs.every(x => x < 5), JSON.stringify(secs));
    const accepted = await prisma.inventorySettlement.findMany({ where: { clientId } });
    ok('each with Inventory\'s reference, being applied', accepted.length === 3 && accepted.every(a => !!a.reference && !a.settledAt), JSON.stringify(accepted.map(a => [a.status, a.reference])));
    const settled = await settleAll(clientId);
    eq('Inventory applied all three', settled.map(x => x.status), ['APPLIED', 'APPLIED', 'APPLIED']);
    const st: any = await status(owner);
    eq('nothing waiting, nothing still being applied', [st.waiting, st.settling], [0, 0]);
    eq('the queue is not stopped', st.blocked, null);
    console.log('      warnings: ' + JSON.stringify(st.warnings.map((w: any) => w.text)));
    ok('Inventory noted the 12% vs 5% silk, and recorded it anyway', st.warnings.some((w: any) => /12%/.test(w.text) && /5%/.test(w.text)));

    const stock = await call({ baseUrl: URL_, keyCipher: (await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } })).keyCipher }, 'GET', `/stock?codes=${CODES.join(',')}`, undefined, 60_000);
    const byCode = Object.fromEntries(((stock as any).body?.data ?? []).map((x: any) => [x.variantCode, x.available]));
    console.log('      Inventory stock now: ' + JSON.stringify(byCode));
    eq('Inventory stock moved: two off the cotton, one off each of the others',
      [byCode[cotton.code] - start[cotton.code], byCode[silk.code] - start[silk.code], byCode[lehenga.code] - start[lehenga.code]],
      [-2, -1, -1]);

    // ==========================================================================================
    console.log('\nthe same sale again');
    // ==========================================================================================
    const first = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: s1.sale.invoiceNo } });
    const link = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId } });
    const again = await call(link, 'POST', '/events', toInventory(first.eventType, first.payload), 90_000);
    const againBody: any = (again as any).body;
    console.log('      replay answer: ' + JSON.stringify(againBody?.data ?? againBody));
    ok('sending the walk-in sale again is ALREADY_APPLIED', (again as any).status < 300 && againBody?.data?.answer === 'ALREADY_APPLIED');
    const stock2: any = await call(link, 'GET', `/stock?codes=${cotton.code}`, undefined, 60_000);
    eq('and the stock did not move again', stock2.body?.data?.[0]?.available - start[cotton.code], -2);

    // Sent twice while Inventory is still applying it: the same reference, no second sale.
    const s4 = await completeSale(owner, {
      onceKey: `${clientId}-s4`, counterId: counter.id, lines: [{ itemId: cotton.id, qty: 1 }],
      payments: [{ method: 'CASH', amountPaise: cotton.pricePaise }]
    });
    await deliverAll(clientId, 'one more');
    const ev4 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: s4.sale.invoiceNo } });
    const queued = await call(link, 'POST', '/events', toInventory(ev4.eventType, ev4.payload), 90_000) as any;
    const ref4 = (await prisma.inventorySettlement.findFirstOrThrow({ where: { clientId, invoiceNo: s4.sale.invoiceNo } })).reference;
    console.log('      resend answer: ' + queued.status + ' ' + JSON.stringify(queued.body?.data));
    ok('resent while being applied: the same reference, or already applied -- never a new one',
      (queued.status === 202 && queued.body?.data?.reference === ref4) || queued.body?.data?.answer === 'ALREADY_APPLIED');
    await settleAll(clientId);
    const stock3: any = await call(link, 'GET', `/stock?codes=${cotton.code}`, undefined, 60_000);
    eq('one piece off for it, not two', stock3.body?.data?.[0]?.available - start[cotton.code], -3);

    // ==========================================================================================
    console.log('\na return (Inventory writes it, 27 Sep)');
    // ==========================================================================================
    const r1 = await createReturn(owner, s1.sale.id, {
      onceKey: `${clientId}-r1`, counterId: counter.id, lines: [{ saleLineId: s1.sale.lines[0].id, qty: 1 }],
      reason: 'E2E return', refund: { method: 'CASH' }
    });
    const rsent = await deliverAll(clientId, 'return');
    ok('the return is taken in, like a sale', rsent[0]?.startsWith('DELIVERED'), JSON.stringify(rsent));
    const rsettled = await settleAll(clientId);
    const rrow = rsettled.find(x => x.invoiceNo === r1.creditNote.creditNoteNo);
    // Asserted as the answer we want, not "not the errors we thought of" -- Inventory's advice, 27 Sep.
    eq('and APPLIED, asked about by its credit note number', rrow?.status, 'APPLIED');
    const st2: any = await status(owner);
    eq('the queue is not stopped', st2.blocked, null);
    const stock4: any = await call(link, 'GET', `/stock?codes=${cotton.code}`, undefined, 60_000);
    eq('the piece is back on the shelf, one up on where the sales left it',
      stock4.body?.data?.[0]?.available - start[cotton.code], -2);

    // Oversold, then one back (Inventory's warning, 27 Sep): the POS sells past zero on purpose, and a
    // return onto a shelf that is below zero used to be refused. Two features, built apart, tested together.
    const lehengaNow = (await call(link, 'GET', `/stock?codes=${lehenga.code}`, undefined, 60_000) as any).body?.data?.[0]?.available;
    const over = lehengaNow + 2;
    const big = await completeSale(owner, {
      onceKey: `${clientId}-s5`, counterId: counter.id, lines: [{ itemId: lehenga.id, qty: over }],
      payments: [{ method: 'UPI', amountPaise: lehenga.pricePaise * over, reference: utr() }]
    });
    await deliverAll(clientId, 'oversold sale');
    const bigSettled = (await settleAll(clientId)).find(x => x.invoiceNo === big.sale.invoiceNo);
    eq(`selling ${over} of ${lehengaNow}: applied anyway, as agreed`, bigSettled?.status, 'APPLIED');
    const minus: any = await call(link, 'GET', `/stock?codes=${lehenga.code}`, undefined, 60_000);
    // `available` stops at 0 (nothing can be promised from an empty shelf); `quantity` is the real count.
    eq('Inventory\'s shelf is now below zero (quantity; available shows 0)', [minus.body?.data?.[0]?.quantity, minus.body?.data?.[0]?.available], [-2, 0]);
    const r2 = await createReturn(owner, big.sale.id, {
      onceKey: `${clientId}-r2`, counterId: counter.id, lines: [{ saleLineId: big.sale.lines[0].id, qty: 1 }],
      reason: 'E2E oversold return', refund: { method: 'UPI', reference: utr() }
    });
    await deliverAll(clientId, 'return onto a negative shelf');
    const r2Settled = (await settleAll(clientId)).find(x => x.invoiceNo === r2.creditNote.creditNoteNo);
    eq('a return onto a shelf below zero is APPLIED', r2Settled?.status, 'APPLIED');
    const back: any = await call(link, 'GET', `/stock?codes=${lehenga.code}`, undefined, 60_000);
    eq('and the shelf comes up by one: -2 to -1', back.body?.data?.[0]?.quantity, -1);
    /*
     * LEAVE THE SHELF AS IT WAS FOUND. A variant below zero is ineligible in Inventory and does not
     * come down the catalogue, so leaving the lehenga at -1 made every NEXT run stop at "only 2 of 3
     * products" until someone restocked by hand (6 and 7 Oct). The rest of the oversold pieces go
     * back, which brings the shelf to where this run started.
     */
    const r3 = await createReturn(owner, big.sale.id, {
      onceKey: `${clientId}-r3`, counterId: counter.id, lines: [{ saleLineId: big.sale.lines[0].id, qty: over - 1 }],
      reason: 'E2E puts the shelf back', refund: { method: 'UPI', reference: utr() }
    });
    await deliverAll(clientId, 'the rest of the oversold pieces back');
    eq('the rest back: APPLIED', (await settleAll(clientId)).find(x => x.invoiceNo === r3.creditNote.creditNoteNo)?.status, 'APPLIED');
    const restored: any = await call(link, 'GET', `/stock?codes=${lehenga.code}`, undefined, 60_000);
    eq('and the shelf is where this run found it', restored.body?.data?.[0]?.quantity, lehengaNow);
    eq('nothing stopped the queue', (await status(owner) as any).blocked, null);

    // A wrong amount, sent by hand: Inventory must refuse it with both figures.
    const ev = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: r1.creditNote.creditNoteNo } });
    const tampered: any = JSON.parse(JSON.stringify(ev.payload));
    tampered.lines[0].amountPaise += 500;
    const wrong: any = await call(link, 'POST', '/events', toInventory(ev.eventType, tampered), 90_000);
    console.log('      tampered answer: ' + JSON.stringify(wrong.body?.data ?? wrong.body));
    // Inventory checks "already applied?" before the amounts (its 3 Dec code): the same credit note again,
    // whatever it now says, changes nothing.
    eq('the same credit note again, Rs 5 more on it: ALREADY_APPLIED, nothing changes', wrong.body?.data?.answer, 'ALREADY_APPLIED');
    // The wrong amount under a number Inventory has not seen: refused with both figures.
    const fresh = { ...tampered, creditNoteNo: `${tampered.creditNoteNo}-T` };
    const wrongFresh: any = await call(link, 'POST', '/events', toInventory(ev.eventType, fresh), 90_000);
    console.log('      tampered (new number) answer: ' + JSON.stringify(wrongFresh.body?.data ?? wrongFresh.body));
    eq('a return worth Rs 5 more than the POS worked out is refused as AMOUNT_MISMATCH', wrongFresh.body?.data?.answer, 'AMOUNT_MISMATCH');

    // ==========================================================================================
    console.log('\nan exchange, and money that arrives after it');
    // ==========================================================================================
    /*
     * The case this suite did not have, and the reason a broken exchange wire survived a week
     * (5 Oct). Inventory keys an exchange on `exchangeNo` and reads its outgoing lines from
     * `sold`; the POS was sending no key at all and calling the lines `taken`, which is what the
     * contract said. Every exchange would have answered BAD_PAYLOAD -- a 422, which stops the
     * shop's queue and holds every sale taken after it behind it.
     *
     * The field names are the easy half. The half only a real Inventory can prove is the CHOICE
     * of key: `exchangeNo` becomes the new order's externalOrderId there, and payment.updated
     * finds its order by externalOrderId = invoiceNo. Keyed on the credit note, the exchange
     * would be accepted and applied and look entirely fine -- and a balance collected against
     * the new bill days later would quietly find no order. So the last assertion here, not the
     * first, is the one that earns this section.
     */
    const stockX: any = await call(link, 'GET', `/stock?codes=${cotton.code},${silk.code}`, undefined, 60_000);
    const beforeX: Record<string, number> = Object.fromEntries((stockX.body?.data ?? []).map((r: any) => [r.variantCode ?? r.code, r.available]));
    const s6 = await completeSale(owner, {
      onceKey: `${clientId}-s6`, counterId: counter.id, lines: [{ itemId: cotton.id, qty: 2 }],
      payments: [{ method: 'CASH', amountPaise: cotton.pricePaise * 2 }]
    });
    await deliverAll(clientId, 'the bill the exchange is against');
    eq('that bill applied first', (await settleAll(clientId)).find(x => x.invoiceNo === s6.sale.invoiceNo)?.status, 'APPLIED');

    // One cotton back, one silk out -- dearer, so the customer pays the difference. By UPI that
    // still needs checking, so there is money to confirm afterwards.
    const diff = silk.pricePaise - cotton.pricePaise;
    const x1 = await createExchange(owner, s6.sale.id, {
      onceKey: `${clientId}-x1`,
      lines: [{ saleLineId: s6.sale.lines[0].id, qty: 1 }],
      reason: 'E2E exchange',
      newSale: {
        counterId: counter.id,
        lines: [{ itemId: silk.id, qty: 1 }],
        payments: [{ method: 'UPI', amountPaise: diff, reference: utr(), unconfirmed: true }]
      }
    });
    const newBill = x1.sale!.invoiceNo;
    const xsent = await deliverAll(clientId, 'exchange');
    ok('the exchange is taken in, not refused', xsent[0]?.startsWith('DELIVERED'), JSON.stringify(xsent));
    eq('the queue did not stop on it', (await status(owner) as any).blocked, null);

    /*
     * Settled under the NEW bill, not the credit note. The POS files its own outbox row under the
     * credit note (one act, to the till) but asks /events/status for the number Inventory filed
     * under -- delivery.service's lookupKey. Asking for the credit note 404s forever.
     */
    const xrow = (await settleAll(clientId)).find(x => x.invoiceNo === newBill);
    eq('APPLIED, and asked about by the new bill number', xrow?.status, 'APPLIED');

    const xstatus: any = await call(link, 'GET', `/events/status?invoiceNo=${encodeURIComponent(newBill)}`, undefined, 60_000);
    eq('Inventory has the exchange under the new bill', xstatus.body?.data?.status, 'APPLIED');

    const xstock: any = await call(link, 'GET', `/stock?codes=${cotton.code},${silk.code}`, undefined, 60_000);
    const by = Object.fromEntries((xstock.body?.data ?? []).map((r: any) => [r.variantCode ?? r.code, r.available]));
    // Relative to what was there before the exchange: the sale took 2 cotton, the exchange put 1
    // back and took 1 silk. Absolute numbers depend on what earlier runs left behind.
    eq('one cotton back on the shelf, one silk off it',
      [by[cotton.code] - beforeX[cotton.code], by[silk.code] - beforeX[silk.code]], [-1, -1]);

    /*
     * THE ASSERTION THIS SECTION EXISTS FOR. Inventory looks a payment's order up by
     * externalOrderId = invoiceNo. It resolves only because the exchange was keyed on the new
     * bill; keyed on the credit note it would answer UNKNOWN_ORDER and stop the queue, days after
     * the exchange itself looked perfectly fine.
     */
    const pending = await prisma.payment.findFirstOrThrow({
      where: { clientId, saleId: x1.sale!.id, status: 'NEEDS_CHECKING' }, select: { id: true }
    });
    await resolve(owner, pending.id, { arrived: true, reference: utr() });
    const psent = await deliverAll(clientId, 'the UPI, confirmed after the exchange');
    ok('the confirmed money is sent, not stuck behind the bill', psent[0]?.startsWith('DELIVERED'), JSON.stringify(psent));
    const payEvent = await prisma.webhookEvent.findFirstOrThrow({
      where: { clientId, eventType: 'payment.updated' }, orderBy: { sequence: 'desc' }, select: { sequence: true }
    });
    const prow = (await settleAll(clientId)).find(x => x.sequence === payEvent.sequence);
    eq("and Inventory found the new bill's order to put it against", prow?.status, 'APPLIED');
    eq('nothing stopped the queue', (await status(owner) as any).blocked, null);

    // ==========================================================================================
    console.log('\noffers at the till, against the real Inventory (contract §9)');
    // ==========================================================================================
    /*
     * The tenant carries two offers made for this run (Inventory session, 6 Oct): "E2E ten percent
     * off", automatic on every line; and code E2E10, Rs 100 off a bill of Rs 5,000 or more,
     * stacking on the ten percent. Every answer below is the figure Inventory said to expect.
     */
    {
      // The two offers' ids and the code's minimum, for whichever tenant this run uses (3 Dec: the figures
      // were written for the 6 Oct tenant's Rs 3,000 saree). Every amount below is worked out from the price.
      const TEN = process.env.POS_E2E_TEN_ID ?? '6b9861de-0191-48a8-9e96-97687c124891';
      const HUNDRED = process.env.POS_E2E_HUNDRED_ID ?? 'd7c8fc2b-b0b9-467a-8854-282635dcfaf9';
      const MIN = Number(process.env.POS_E2E_COUPON_MIN_PAISE ?? 500000);
      const P = cotton.pricePaise, OFF = Math.round(P / 10), AFTER = P - OFF;
      const rsN = (paise: number) => `Rs ${(paise / 100).toLocaleString('en-IN')}`;
      const N = Math.max(2, Math.ceil(MIN / AFTER));   // enough pieces to reach the code's minimum
      const landed: string[] = [];
      const statusOf = async (invoiceNo: string) => {
        const r: any = await call(link, 'GET', `/events/status?invoiceNo=${encodeURIComponent(invoiceNo)}`, undefined, 60_000);
        return r.body?.data ?? {};
      };
      const sell = async (key: string, body: any) => {
        const r: any = await completeSale(owner, { onceKey: `${clientId}-${key}`, counterId: counter.id, ...body });
        const sent = await deliverAll(clientId, `offer bill ${key}`);
        const rows = await settleAll(clientId);
        const row = rows[rows.length - 1];
        const st = await statusOf(r.sale.invoiceNo);
        landed.push(`${key}: ${r.sale.invoiceNo} -> ${st.orderNumber ?? '?'} (${st.status ?? row?.status}) warnings=${JSON.stringify(st.warnings ?? [])}`);
        console.log('      ' + landed[landed.length - 1]);
        return { r, sent, st };
      };

      // (a) one basket, quoted and completed
      const qa = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: 1 }] });
      ok('(a) the real /quote answers', qa.ok, JSON.stringify(qa));
      if (!qa.ok) throw new Error('no quote from the real Inventory');
      const la = qa.quote.lines[0];
      eq('(a) 10% off the cheaper piece, to the paisa Inventory said', [la.listUnitPaise, la.discountPaise, la.lineTotalPaise, la.offers?.[0]?.offerId, qa.quote.totalPaise], [P, OFF, AFTER, TEN, AFTER]);
      const a = await sell('o1', { quoteId: qa.quote.quoteId, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: AFTER }] });
      eq(`(a) the bill is ${rsN(AFTER)} with the offer on its line`, [a.r.sale.totalPaise, a.r.sale.discountPaise], [AFTER, OFF]);
      eq('(a) Inventory applied it with no warnings', [a.st.status, (a.st.warnings ?? []).length], ['APPLIED', 0]);

      // (b) the same basket again: a NEW quote, counted on its own
      const qb = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: 1 }] });
      if (!qb.ok) throw new Error('no quote');
      ok('(b) the same basket after a sale gets a new quoteId -- the first was spent', qb.quote.quoteId !== qa.quote.quoteId);
      const b = await sell('o2', { quoteId: qb.quote.quoteId, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: AFTER }] });
      eq('(b) applied, no warnings', [b.st.status, (b.st.warnings ?? []).length], ['APPLIED', 0]);

      // (c) a price typed over one line: that line goes with no offers, the other keeps its own
      const qc = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: 1 }, { itemId: silk.id, qty: 1 }] });
      if (!qc.ok) throw new Error('no quote');
      const c = await sell('o3', { quoteId: qc.quote.quoteId, lines: [{ itemId: cotton.id, qty: 1 }, { itemId: silk.id, qty: 1, overridePricePaise: 1200000 }], payments: [{ method: 'CASH', amountPaise: AFTER + 1200000 }] });
      const cLines = c.r.sale.lines;
      eq('(c) cotton keeps its offer, the overridden silk sells at the typed price with none',
        [cLines.find((l: any) => l.itemId === cotton.id).lineTotalPaise, cLines.find((l: any) => l.itemId === silk.id).lineTotalPaise, cLines.find((l: any) => l.itemId === silk.id).discountPaise], [AFTER, 1200000, 0]);
      // The silk carries this suite's deliberate 12%-vs-5% GST warning from the sell section; only an offer warning would be a fault here.
      eq('(c) applied; Inventory counts the unchanged line and says nothing about the other', [c.st.status, (c.st.warnings ?? []).filter((w: string) => /quote|offer/i.test(w)).length], ['APPLIED', 0]);

      // (d) the code: under the minimum, over it, and unknown
      const qd1 = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: 1 }], couponCode: 'E2E10' });
      ok(`(d) E2E10 on ${rsN(AFTER)} is refused, with the gap to the minimum`, qd1.ok && qd1.quote.coupon?.accepted === false && (qd1.quote.coupon?.reason ?? '').includes(`Spend ${((MIN - AFTER) / 100).toFixed(2)} more`), JSON.stringify((qd1 as any).quote?.coupon));
      const qd2 = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: N }], couponCode: 'e2e10' });
      if (!qd2.ok) throw new Error('no quote');
      const ld = qd2.quote.lines[0];
      eq(`(d) ${N} pieces with e2e10: 10% then Rs 100, both offers on the line, code accepted`,
        [ld.discountPaise, ld.lineTotalPaise, (ld.offers ?? []).map(o => o.offerId).sort().join(','), qd2.quote.coupon?.accepted, qd2.quote.totalPaise],
        [N * OFF + 10000, N * AFTER - 10000, [TEN, HUNDRED].sort().join(','), true, N * AFTER - 10000]);
      const d = await sell('o4', { quoteId: qd2.quote.quoteId, couponCode: 'e2e10', lines: [{ itemId: cotton.id, qty: N }], payments: [{ method: 'CASH', amountPaise: N * AFTER - 10000 }] });
      const dEvent: any = (await prisma.webhookEvent.findFirstOrThrow({ where: { clientId, invoiceNo: d.r.sale.invoiceNo, eventType: 'sale.completed' } })).payload;
      eq('(d) the event carries the code as Inventory spelt it and both offers on the line', [dEvent.couponCode, (dEvent.lines[0].offers ?? []).length], ['E2E10', 2]);
      eq('(d) applied, no warnings', [d.st.status, (d.st.warnings ?? []).length], ['APPLIED', 0]);
      const qd3 = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: 1 }], couponCode: 'NOPE99' });
      ok('(d) an unknown code is refused in words and the quote still stands', qd3.ok && qd3.quote.coupon?.accepted === false && /no offer with that code/.test(qd3.quote.coupon?.reason ?? '') && qd3.quote.lines[0].lineTotalPaise === AFTER, JSON.stringify((qd3 as any).quote?.coupon));

      // (e) a quote this server lost (a restart): asked again of the real Inventory at Complete, and
      // the offer price the cashier took stands -- with a NEW quoteId, counted like any other.
      const qe = await quoteBasket(owner, { lines: [{ itemId: cotton.id, qty: 1 }] });
      if (!qe.ok) throw new Error('no quote');
      __forgetQuote(qe.quote.quoteId);
      const e = await sell('o5', { quoteId: qe.quote.quoteId, lines: [{ itemId: cotton.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: AFTER }] });
      eq(`(e) a lost quote is asked again: ${rsN(AFTER)} with the offer, nothing for the cashier to worry about`, [e.r.sale.totalPaise, (e.r.notes ?? []).includes(COULD_NOT_CHECK)], [AFTER, false]);
      eq('(e) applied, no warnings', [e.st.status, (e.st.warnings ?? []).length], ['APPLIED', 0]);
      console.log('\n      FOR THE INVENTORY SESSION:\n      ' + landed.join('\n      ') + '\n');
    }

    // ==========================================================================================
    console.log('\npoints and store credit, against the real Inventory (contract §10)');
    // ==========================================================================================
    /*
     * Seeded by the Inventory session, 7 Oct: "Points Test", +919800000077, 1,000 points at Rs 1 each,
     * Rs 500 of store credit; 1 point per full Rs 100 paid in money, 100 points to start, points pay
     * up to half a bill. Every figure below is the one Inventory said to expect.
     */
    {
      const { customer: pt } = await findOrCreate(owner, { phone: '9800000077', name: 'Points Test' });
      eq('the till holds the number exactly as Inventory knows it', pt.phone, '+919800000077');
      const landed: string[] = [];
      const plain = (key: string, payments: any[]) => completeSale(owner, {
        onceKey: `${clientId}-${key}`, counterId: counter.id, customerId: pt.id, lines: [{ itemId: cotton.id, qty: 1 }], payments
      });
      const settle = async (key: string, invoiceNo: string) => {
        await deliverAll(clientId, `points bill ${key}`);
        await settleAll(clientId);
        const r: any = await call(link, 'GET', `/events/status?invoiceNo=${encodeURIComponent(invoiceNo)}`, undefined, 60_000);
        const st = r.body?.data ?? {};
        landed.push(`${key}: ${invoiceNo} -> ${st.orderNumber ?? '?'} (${st.status}) warnings=${JSON.stringify(st.warnings ?? [])}`);
        console.log('      ' + landed[landed.length - 1]);
        return st;
      };

      // L1 the wallet
      // Store credit the honest way (3 Dec): Inventory has no "give credit" call, credit comes only from a
      // return. A tenant without Rs 100 of it gets a piece sold and returned as store credit, through the till.
      const before = await walletFor(owner, pt.id, 300000);
      if (before.ok && (before.wallet.credit?.balancePaise ?? 0) < 10000) {
        const buy = await completeSale(owner, { onceKey: `${clientId}-pt-credit`, counterId: counter.id, customerId: pt.id, lines: [{ itemId: lehenga.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: lehenga.pricePaise }] });
        await settle('pt-credit-sale', buy.sale.invoiceNo);
        const back = await createReturn(owner, buy.sale.id, { onceKey: `${clientId}-pt-credit-ret`, lines: [{ saleLineId: buy.sale.lines[0].id, qty: 1 }], reason: 'E2E store credit for Points Test', refund: { method: 'STORE_CREDIT' } } as any);
        const st = await settle('pt-credit-return', back.creditNote.creditNoteNo);
        ok(`(her store credit topped up the real way: ${back.creditNote.creditNoteNo} as credit, ${st.status})`, st.status === 'APPLIED', JSON.stringify(st));
      }
      const w1 = await walletFor(owner, pt.id, 300000);
      ok('L1 the real wallet answers', w1.ok, JSON.stringify(w1));
      if (!w1.ok) throw new Error('no wallet from the real Inventory');
      // Measured from wherever the balance stands, so the suite can run again and again.
      const P0 = w1.wallet.points?.balance ?? 0, C0 = w1.wallet.credit?.balancePaise ?? 0;
      eq('L1 the customer, at Rs 1 a point', [w1.wallet.customerName, w1.wallet.points?.pointValuePaise], ['Points Test', 100]);
      ok('L1 usable is the balance, capped at half the bill', w1.wallet.points?.usablePaise === Math.min(P0 * 100, 150000), JSON.stringify(w1.wallet.points));
      if (P0 < 500 || C0 < 10000) throw new Error(`Points Test needs at least 500 points and Rs 100 of credit (has ${P0}, Rs ${C0 / 100}). Ask the Inventory session to top it up.`);

      // L2 points
      const l2 = await plain('pt-l2', [{ method: 'POINTS', points: 500, amountPaise: 50000 }, { method: 'CASH', amountPaise: 250000 }]);
      const l2pay = await prisma.payment.findFirstOrThrow({ where: { saleId: l2.sale.id, method: 'POINTS' } });
      ok('L2 500 points held and confirmed before the receipt', !!l2pay.holdId && !!l2pay.holdConfirmedAt, JSON.stringify(l2pay));
      const s2 = await settle('L2', l2.sale.invoiceNo);
      eq('L2 applied, no warnings', [s2.status, (s2.warnings ?? []).length], ['APPLIED', 0]);

      // L3 store credit
      const l3 = await plain('pt-l3', [{ method: 'CREDIT', amountPaise: 10000 }, { method: 'CASH', amountPaise: 290000 }]);
      const l3pay = await prisma.payment.findFirstOrThrow({ where: { saleId: l3.sale.id, method: 'CREDIT' } });
      ok('L3 Rs 100 of credit held and confirmed', !!l3pay.holdId && !!l3pay.holdConfirmedAt, JSON.stringify(l3pay));
      const s3 = await settle('L3', l3.sale.invoiceNo);
      eq('L3 applied, no warnings', [s3.status, (s3.warnings ?? []).length], ['APPLIED', 0]);
      const w3 = await walletFor(owner, pt.id, 300000);
      const P3 = P0 - 500 + 25 + 29, C3 = C0 - 10000; // L3 pays Rs 2,900 in money: 29 points
      eq('after L2 and L3: points less 500, plus 25 and 29 earned; credit less Rs 100',
        w3.ok ? [w3.wallet.points?.balance, w3.wallet.credit?.balancePaise] : null, [P3, C3]);
      eq('and the till credit figure follows Inventory', (await prisma.customer.findUniqueOrThrow({ where: { id: pt.id } })).storeCreditPaise, C3);

      // L4 more than is left
      try {
        await plain('pt-l4', [{ method: 'POINTS', points: P3 + 1, amountPaise: (P3 + 1) * 100 }, { method: 'CASH', amountPaise: 300000 - (P3 + 1) * 100 }]);
        ok('L4 more points than are left is refused', false);
      } catch (e: any) {
        ok('L4 refused in the words Inventory uses', new RegExp(`The customer has ${P3} points, not ${P3 + 1}`).test(e.message) && /another way/.test(e.message), e.message);
      }
      eq('L4 no sale was written', await prisma.sale.count({ where: { clientId, onceKey: `${clientId}-pt-l4` } }), 0);

      // L5 held, then the sale fails: released, and the balance is whole again
      try {
        await plain('pt-l5', [{ method: 'POINTS', points: 100, amountPaise: 10000 }, { method: 'CASH', amountPaise: 270000 }]); // 100: enough left whatever the start
        ok('L5 a short payment is refused', false);
      } catch (e: any) {
        ok('L5 the short payment is refused as ever', /still to pay/.test(e.message), e.message);
      }
      const w5 = await walletFor(owner, pt.id, 300000);
      eq('L5 the hold was let go: every point usable again, at once', w5.ok ? w5.wallet.points?.balance : null, P3);
      // L6 the L2 bill comes back whole: the 500 points go back AS POINTS by Inventory, the till
      // refunds the Rs 2,500 paid in money, and the 25 earned on it are taken back. 552 + 500 - 25.
      const l6 = await createReturn(owner, l2.sale.id, { onceKey: `${clientId}-pt-l6`, counterId: counter.id, lines: [{ saleLineId: l2.sale.lines[0].id, qty: 1 }], reason: 'E2E points return', refund: { method: 'CASH' } } as any);
      const cn6 = await prisma.return.findUniqueOrThrow({ where: { id: l6.creditNote.id }, include: { refunds: true } });
      eq('L6 the whole 500 points back as points, Rs 2,500 refunded in money', [cn6.pointsBack, cn6.pointsBackPaise, cn6.refunds.reduce((n, r) => n + r.amountPaise, 0)], [500, 50000, 250000]);
      const s6 = await settle('L6', cn6.creditNoteNo);
      eq('L6 applied, no warnings -- Inventory agrees with the split', [s6.status, (s6.warnings ?? []).length], ['APPLIED', 0]);
      const w6 = await walletFor(owner, pt.id, 300000);
      eq('L6 points: 500 back, less the 25 earned on that bill', w6.ok ? w6.wallet.points?.balance : null, P3 + 500 - 25);
      console.log('\n      FOR THE INVENTORY SESSION (points):\n      ' + landed.join('\n      ') + '\n');
    }
  } finally {
    const saleIds = (await prisma.sale.findMany({ where: { clientId }, select: { id: true } })).map(s => s.id);
    // Store credit's ledger first: it points at the customer, the credit note and the bill (3 Dec).
    await prisma.storeCreditEntry.deleteMany({ where: { clientId } });
    await prisma.returnRefund.deleteMany({ where: { clientId } });
    await prisma.returnLine.deleteMany({ where: { returnRow: { clientId } } });
    await prisma.approval.deleteMany({ where: { clientId } });
    await prisma.return.deleteMany({ where: { clientId } });
    await prisma.payment.deleteMany({ where: { saleId: { in: saleIds } } });
    await prisma.saleLine.deleteMany({ where: { saleId: { in: saleIds } } });
    await prisma.sale.deleteMany({ where: { clientId } });
    await prisma.webhookEvent.deleteMany({ where: { clientId } });
    await prisma.inventorySettlement.deleteMany({ where: { clientId } });
    await prisma.inventoryLink.deleteMany({ where: { clientId } });
    await prisma.item.deleteMany({ where: { clientId } });
    await prisma.customer.deleteMany({ where: { clientId } });
    await prisma.auditLog.deleteMany({ where: { clientId } });
    await prisma.invoiceSeries.deleteMany({ where: { clientId } });
    await prisma.counter.deleteMany({ where: { clientId } });
    await prisma.shopSettings.deleteMany({ where: { clientId } });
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
