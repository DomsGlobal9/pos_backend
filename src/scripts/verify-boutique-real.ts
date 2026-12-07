/**
 * verify-boutique-real -- POS against Inventory's REAL local server (4036), for the Boutique counter (20 Nov).
 *
 * Two POS test shops of their own, each with a real till key Inventory made for this (read from Inventory's
 * file; never printed): one whose Inventory shop is linked to the boutique "pos-boutique-e2e", one with none.
 * POS learns the link through the real GET /pos/v1/boutique-link; the boutique is switched off and on with
 * Inventory's own script (the Platform Console's code); then a Boutique-app bill goes through POS's service and
 * on to the real Inventory over /pos/v1.
 *
 *   npx ts-node --transpile-only src/scripts/verify-boutique-real.ts
 */
import { readFileSync, writeFileSync, mkdtempSync, existsSync, unlinkSync } from 'fs';
import { generateKeyPairSync, sign, randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';

const KEYS = 'C:/Users/HP/AppData/Local/Temp/claude/dfd4850f2e59a5a2/5d24222c-282d-4b53-b59a-879e59097c98/scratchpad/pos-e2e/keys.json';
const SWITCH = 'C:/Users/HP/AppData/Local/Temp/claude/dfd4850f2e59a5a2/5d24222c-282d-4b53-b59a-879e59097c98/scratchpad/pos-e2e/pos-boutique-e2e.ts';
const INVENTORY_DIR = 'D:/villy/inventory/backend';
const LINKED_POS = 'pos-boutique-e2e-till';
const NONE_POS = 'pos-no-boutique-till';

const dir = mkdtempSync(path.join(tmpdir(), 'pos-real-'));
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
writeFileSync(path.join(dir, 'pub.pem'), pair.publicKey.export({ type: 'spki', format: 'pem' }));
process.env.BOUTIQUE_PUBLIC_KEY_PATH = path.join(dir, 'pub.pem');
process.env.BOUTIQUE_KID = 'boutique-real-1';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const passFor = (claims: Record<string, unknown>) => {
  const h = b64({ alg: 'RS256', typ: 'JWT', kid: 'boutique-real-1' }); const b = b64(claims);
  return `${h}.${b}.${sign('RSA-SHA256', Buffer.from(`${h}.${b}`), pair.privateKey).toString('base64url')}`;
};
// Inventory's switch: prints the state only (no keys).
// HAND_SWITCH=<folder> (3 Dec): POS never runs Inventory's code from its folder (its .env fills in Inventory's
// own service keys). The run pauses, says which step it needs, and goes on once <folder>/switch-<step>-done
// exists -- made after the Inventory session has run the step itself.
const HAND = process.env.HAND_SWITCH ?? '';
const boutique = (step: 'on' | 'off' | 'state'): string => {
  if (!HAND) return execFileSync('npx', ['tsx', SWITCH, step], { cwd: INVENTORY_DIR, shell: true, encoding: 'utf8', timeout: 120_000 });
  const done = `${HAND}/switch-${step}-done`;
  console.log(`  [waiting for Inventory: "${step}"]`);
  const until = Date.now() + 20 * 60_000;
  while (!existsSync(done)) {
    if (Date.now() > until) throw new Error(`No "${step}" from Inventory in 20 minutes.`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  const said = readFileSync(done, 'utf8');
  unlinkSync(done);
  return said || `${step} done`;
};

async function main() {
  console.log('\nverify-boutique-real\n');
  const keys = JSON.parse(readFileSync(KEYS, 'utf8'));
  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const { createShop } = await import('../services/shop-setup');
  const { seal } = await import('../utils/credential');
  const { learnFor } = await import('../services/module-service/links.service');
  const { syncCatalogue, drain, retry, leaveOut, checkSettlements } = await import('../services/inventory-link');
  const apiRoutes = (await import('../routes')).default;
  const { errorHandler, notFoundHandler } = await import('../middleware/error.middleware');
  const { PERMISSIONS } = await import('../types/actor');

  for (const [clientId, name, k] of [[LINKED_POS, 'POS boutique e2e', keys.linked], [NONE_POS, 'POS no boutique', keys.none]] as const) {
    if (!(await prisma.shopSettings.findFirst({ where: { clientId } }))) {
      await createShop({ clientId, shopName: name, owner: { name: `${name} owner`, email: `${clientId}@example.test`, password: `pw-${randomUUID()}`, pin: '7391' } } as any);
    }
    await prisma.inventoryLink.upsert({
      where: { clientId },
      update: { connected: true, baseUrl: keys.baseUrl, keyCipher: seal(k.tillKey), keyPrefix: 'e2e', platformClientId: k.clientId },
      create: { clientId, connected: true, baseUrl: keys.baseUrl, keyCipher: seal(k.tillKey), keyPrefix: 'e2e', platformClientId: k.clientId }
    });
  }

  console.log('Learning the link from the real Inventory');
  boutique('on');
  ok('the boutique\'s shop: POS learns it through the real /boutique-link', (await learnFor(LINKED_POS)) !== 'NO_ANSWER');
  const link = await prisma.moduleLink.findUnique({ where: { clientId_module: { clientId: LINKED_POS, module: 'boutique' } }, include: { counter: true } });
  ok('...the boutique account as Inventory keeps it, with the Boutique counter', link?.tenant === keys.linked.tenant && link!.active && link!.counter.name === 'Boutique counter', JSON.stringify({ tenant: link?.tenant, active: link?.active }));
  ok('the other shop (no boutique), with its own till key, learns nothing', (await learnFor(NONE_POS)) === 'NONE' && !(await prisma.moduleLink.findFirst({ where: { clientId: NONE_POS } })));

  console.log('Off and on, with Inventory\'s own switch');
  boutique('off');
  ok('switched off in Inventory: POS ends exactly that link', (await learnFor(LINKED_POS)) === 'UNLINKED' && !(await prisma.moduleLink.findUniqueOrThrow({ where: { id: link!.id } })).active);
  boutique('on');
  ok('switched on again: linked again', (await learnFor(LINKED_POS)) === 'LINKED');
  const again = await prisma.moduleLink.findUniqueOrThrow({ where: { id: link!.id } });
  ok('...the same Boutique counter as before (its drawer and bills stay together)', again.active && again.counterId === link!.counterId);

  console.log('A Boutique-app bill, through POS, on to Inventory');
  // The thread an earlier run put on POS by hand (a stale catalogue) is not the catalogue's to take off: cleared here.
  await prisma.item.updateMany({ where: { clientId: LINKED_POS, code: 'BV-E2E-THREAD' }, data: { active: false } });
  const owner = { kind: 'USER', clientId: LINKED_POS, id: null, name: 'e2e owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) } as any;
  const synced = await syncCatalogue(owner, { full: true }) as any;
  const codes = (await prisma.item.findMany({ where: { clientId: LINKED_POS, active: true }, select: { code: true } })).map(i => i.code).sort();
  ok('the boutique shop\'s catalogue reaches POS: the blouse, the silk and the kurta', ['BV-E2E-BLOUSE', 'BV-E2E-SILK', 'PRD-E2E01-RED-M'].every(c => codes.includes(c)), `${codes.join(', ')} ${JSON.stringify(synced).slice(0, 200)}`);
  ok('...and never the zari thread (a material, not for sale)', !codes.includes('BV-E2E-THREAD'));
  const silkItem = await prisma.item.findFirst({ where: { clientId: LINKED_POS, code: 'BV-E2E-SILK' } });
  ok('...the silk sold by the metre, in centimetres', silkItem?.soldBy === 'METRE' && silkItem?.unitFactor === 100, JSON.stringify({ soldBy: silkItem?.soldBy, f: silkItem?.unitFactor }));

  const app = express(); app.use(express.json()); app.use('/api/v1', apiRoutes); app.use(notFoundHandler); app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const API = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/service`;
  const passOf = (userId: string, name: string, can: string[]) => { const now = Math.floor(Date.now() / 1000); return passFor({ iss: 'scaleezy-boutique', aud: 'scaleezy-pos', iat: now, exp: now + 300, tenant: keys.linked.tenant, onBehalfOf: { userId, name, can } }); };
  const cashier = () => passOf('e2e-1', 'Boutique e2e cashier', ['pos:sell']);
  const manager = () => passOf('e2e-2', 'Boutique e2e manager', ['pos:sell', 'pos:manager']);
  const run = randomUUID().slice(0, 8);
  const call = async (method: string, p: string, body?: unknown, opts: { pass?: string; key?: string } = {}) => {
    const res = await fetch(`${API}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.pass ?? cashier()}`, ...(opts.key ? { 'idempotency-key': opts.key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
  const bills: string[] = [];
  // Invoice numbers this run never used before (25 Nov): the test shop was made again once, its series restarted,
  // and Inventory rightly took the repeated numbers as bills it already had. A floor from the clock moves past them all.
  const floor = Math.floor(Date.now() / 1000) - 1_764_000_000;
  await prisma.invoiceSeries.updateMany({ where: { clientId: LINKED_POS, lastNumber: { lt: floor } }, data: { lastNumber: floor } });
  // Sending runs one at a time per shop: a pass already under way (BUSY) is waited for, and its count kept.
  const send = async () => { let sent = 0; for (let i = 0; i < 60; i++) { const r = await drain(LINKED_POS); sent += r.sent; if (r.stoppedBecause === 'RETRY_LATER') { const l = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: LINKED_POS }, select: { lastError: true, nextAttemptAt: true } }); console.log(`  (Inventory said try later: ${l.lastError ?? 'a bill first, then its money'})`); await new Promise(w => setTimeout(w, Math.min(20_000, Math.max(1000, (l.nextAttemptAt?.getTime() ?? 0) - Date.now() + 200)))); continue; } if (r.stoppedBecause !== 'BUSY') return { sent, stoppedBecause: r.stoppedBecause }; await new Promise(w => setTimeout(w, 1000)); } return { sent, stoppedBecause: 'BUSY' }; };
  // Thread bills an earlier run made from the stale catalogue: left out first, as the owner would.
  // Inventory's verdicts come a moment after it queues a bill (202): asked now, as the server's own pass does.
  const verdicts = async () => { for (let i = 0; i < 20; i++) { await prisma.inventorySettlement.updateMany({ where: { clientId: LINKED_POS, settledAt: null }, data: { nextCheckAt: new Date(0) } }); const r = await checkSettlements(LINKED_POS, 50); if (!(await prisma.inventorySettlement.count({ where: { clientId: LINKED_POS, settledAt: null } }))) return r; await new Promise(w => setTimeout(w, 1500)); } return null; };
  const blockedBill = async () => { const l = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: LINKED_POS }, select: { blockedSequence: true, blockedMessage: true } }); if (l.blockedSequence === null) return null; const st = await prisma.inventorySettlement.findFirst({ where: { clientId: LINKED_POS, sequence: l.blockedSequence }, select: { invoiceNo: true } }); return { invoiceNo: st?.invoiceNo ?? null, message: l.blockedMessage ?? '' }; };
  // The queue stops at the first refused bill; the owner leaves it out, the rest is sent again, and the next stop shows.
  for (let i = 0; i < 60; i++) {
    await verdicts();
    const b = await blockedBill();
    if (!b) { const r = await send(); await verdicts(); if (r.stoppedBecause !== 'BLOCKED' && !(await blockedBill())) break; continue; }
    if (!b.invoiceNo || !/material/i.test(b.message)) break;
    await leaveOut(owner, { document: b.invoiceNo, reason: 'Test: a material billed from a stale catalogue; Inventory refused it as never sold.' });
  }
  // A queue an earlier run left stopped (Inventory refused its first event): sent again now.
  if ((await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: LINKED_POS } })).blockedSequence !== null) await retry(owner);
  try {
    const quote = await call('POST', '/quote', { lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 1 }, { code: 'PRD-E2E01-RED-M', qty: 1 }] });
    ok('a price check with the real Inventory\'s offers (an answer either way, never an error)', quote.status === 200 && typeof quote.body.data?.ok === 'boolean', JSON.stringify(quote.body).slice(0, 300));

    const blouse = await call('POST', '/bills', { lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 149900 }] }, { key: `real-blouse-${run}` });
    ok('the ready blouse, by the Boutique app\'s own code, Rs 1,499 cash', blouse.status === 201, JSON.stringify(blouse.body).slice(0, 300));
    const silk = await call('POST', '/bills', { lines: [{ barcode: 'SVM-9ZE5RNVK', qty: 225 }], payments: [{ method: 'CASH', amountPaise: 101300 }] }, { key: `real-silk-${run}` });
    ok('2.25 m of Kanchi silk by its scanned barcode, Rs 1,013 (rounded)', silk.status === 201, JSON.stringify(silk.body).slice(0, 300));
    const kurta = await call('POST', '/bills', { lines: [{ barcode: 'SVM-S7MGLGRN', qty: 1 }], payments: [{ method: 'UPI', amountPaise: 200000, reference: String(Date.now()).slice(-12) }] }, { key: `real-kurta-${run}` });
    ok('the retail kurta by barcode, Rs 2,000 by UPI', kurta.status === 201, JSON.stringify(kurta.body).slice(0, 300));
    const thread = await call('POST', '/bills', { lines: [{ boutiqueCode: 'E2E-THREAD', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 1000 }] }, { key: `real-thread-${run}` });
    ok('the zari thread (a material) cannot be billed: POS does not sell it', thread.status === 400 && ['ITEM_UNKNOWN', 'ITEM_NOT_SOLD'].includes(thread.body.details?.code), JSON.stringify(thread.body).slice(0, 200));
    for (const b of [blouse, silk, kurta]) if (b.body.data?.sale?.invoiceNo) bills.push(b.body.data.sale.invoiceNo);

    // Whoever sends them (this script, or a local server's own pass), what counts is Inventory's verdict on each.
    // Inventory's own verdict on each document (its /events/status, asked with the till's key): an on-the-spot APPLIED leaves POS nothing to wait on.
    const verdictOf = async (doc: string) => { const r = await fetch(`${keys.baseUrl}/events/status?invoiceNo=${encodeURIComponent(doc)}`, { headers: { 'x-storefront-key': keys.linked.tillKey } }); const b: any = await r.json().catch(() => null); return r.status === 200 ? String(b?.data?.status ?? 'UNKNOWN') : r.status === 404 ? 'NOT SENT' : `HTTP ${r.status}`; };
    await send(); await verdicts();
    const three = await Promise.all(bills.map(verdictOf));
    ok('the three bills reach the real Inventory over /pos/v1, and Inventory applies each', three.every(v => v === 'APPLIED'), JSON.stringify(three));

    const line = await prisma.saleLine.findFirstOrThrow({ where: { saleId: blouse.body.data.sale.id }, select: { id: true } });
    const ret = await call('POST', `/bills/${blouse.body.data.sale.id}/returns`, { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'Size did not fit', refund: { method: 'CASH' } }, { pass: manager(), key: `real-ret-${run}` });
    ok('the blouse comes back, cash refunded, by the manager', ret.status === 201, JSON.stringify(ret.body).slice(0, 300));
    const cnRow = await prisma.return.findFirst({ where: { clientId: LINKED_POS, originalSaleId: blouse.body.data.sale.id }, orderBy: { createdAt: 'desc' }, select: { creditNoteNo: true } });
    if (cnRow?.creditNoteNo) bills.push(cnRow.creditNoteNo);
    await send(); await verdicts();
    const cn = bills.at(-1)!;
    ok('...the return reaches Inventory too, and is applied', cn.startsWith('CN/') && (await verdictOf(cn)) === 'APPLIED', `${cn} ${await verdictOf(cn)}`);

    // The shop's day, closed from the Boutique app; a bill after it; "close again" takes it in (20 Nov).
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const first = await call('POST', `/day/${today}/close`, { acceptOpenShifts: true, note: 'e2e close' }, { pass: manager() });
    ok('a manager closes the shop\'s day from the Boutique app (or it was closed already today)', first.status === 200 || first.body.details?.code === 'ALREADY_CLOSED', JSON.stringify(first.body).slice(0, 200));
    const after = await call('POST', '/bills', { lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 200000 }] }, { key: `real-after-close-${run}` });
    ok('...a bill after the close is still taken', after.status === 201, JSON.stringify(after.body).slice(0, 200));
    const plain = await call('POST', `/day/${today}/close`, { acceptOpenShifts: true }, { pass: manager() });
    ok('...closing once more without "again" is refused, in words', plain.status === 409 && plain.body.details?.code === 'ALREADY_CLOSED', JSON.stringify(plain.body).slice(0, 200));
    const noReason = await call('POST', `/day/${today}/close`, { acceptOpenShifts: true, again: true }, { pass: manager() });
    ok('..."close again" needs a reason, as at the till', noReason.body.details?.code === 'REASON_REQUIRED', JSON.stringify(noReason.body).slice(0, 200));
    const again = await call('POST', `/day/${today}/close`, { acceptOpenShifts: true, again: true, note: 'A late customer after closing' }, { pass: manager() });
    ok('..."close again" takes the later bill in', again.status === 200, JSON.stringify(again.body).slice(0, 200));
    const cashierClose = await call('POST', `/day/${today}/close`, { again: true });
    ok('...a cashier cannot close the day', cashierClose.status === 403, JSON.stringify(cashierClose.body).slice(0, 200));

    // A catalogue gone stale: the material is on POS as if it were for sale. Inventory itself refuses it.
    const stale = await prisma.item.upsert({ where: { clientId_code: { clientId: LINKED_POS, code: 'BV-E2E-THREAD' } }, update: { active: true }, create: { clientId: LINKED_POS, code: 'BV-E2E-THREAD', name: 'Zari thread (stale)', pricePaise: 1000, taxRate: 5, hsn: '5605', cachedQty: 50 } as any });
    const staleBill = await call('POST', '/bills', { lines: [{ code: 'BV-E2E-THREAD', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 1000 }] }, { key: `real-stale-${run}` });
    ok('(a stale catalogue lets POS bill the thread)', staleBill.status === 201, JSON.stringify(staleBill.body).slice(0, 200));
    const refused = await send();
    await verdicts();
    const linkRow = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: LINKED_POS }, select: { blockedSequence: true, blockedCode: true, blockedMessage: true } });
    ok('...Inventory refuses that sale ("a material is never sold"), and POS holds it for the owner, in Inventory\'s words', linkRow.blockedSequence !== null && /material/i.test(linkRow.blockedMessage ?? ''), JSON.stringify({ refused, linkRow }, (_k, v) => typeof v === 'bigint' ? String(v) : v));
    if (staleBill.body.data?.sale?.invoiceNo) {
      // The owner leaves it out of Inventory, with a reason, and the queue moves on.
      await leaveOut(owner, { document: staleBill.body.data.sale.invoiceNo, reason: 'Test: a material billed from a stale catalogue; Inventory refused it as never sold.' });
      const after = await send();
      ok('...the owner leaves it out, with a reason, and the queue moves on', (await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: LINKED_POS } })).blockedSequence === null, JSON.stringify(after));
      console.log(`  (stale-catalogue bill ${staleBill.body.data.sale.invoiceNo}: left out of Inventory)`);
    }
    await prisma.item.update({ where: { id: stale.id }, data: { active: false } });
  } finally { srv.close(); }
  console.log(`\n  Bills and credit note for Inventory to check: ${bills.join(', ')}`);

  console.log(`\n  (Inventory's link state now: ${boutique('state').trim().split('\n').pop()})`);
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
