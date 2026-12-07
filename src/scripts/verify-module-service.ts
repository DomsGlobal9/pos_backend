/**
 * verify-module-service -- the Boutique app billing retail through POS's /api/v1/service (20 Nov).
 *
 * The real routes, in this process, over HTTP; a key pair made here stands in for the Boutique app's, and a
 * small server stands in for Inventory's GET /pos/v1/boutique-link. On dev-shop; what it adds is left as
 * history (bills, the Boutique counter, the people), and the link to the test boutique is removed.
 *
 *   npx ts-node --transpile-only src/scripts/verify-module-service.ts
 */
import http from 'http';
import { AddressInfo } from 'net';
import { generateKeyPairSync, sign, randomUUID } from 'crypto';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const dir = mkdtempSync(path.join(tmpdir(), 'pos-svc-'));
const mine = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUB = path.join(dir, 'boutique-public.pem');
writeFileSync(PUB, mine.publicKey.export({ type: 'spki', format: 'pem' }));
process.env.BOUTIQUE_PUBLIC_KEY_PATH = PUB;
process.env.BOUTIQUE_KID = 'boutique-test-1';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function passFor(claims: Record<string, unknown>, opts: { key?: any; kid?: string; alg?: string } = {}) {
  const head = b64({ alg: opts.alg ?? 'RS256', typ: 'JWT', kid: opts.kid ?? 'boutique-test-1' });
  const body = b64(claims);
  const sig = opts.alg && opts.alg !== 'RS256' ? '' : sign('RSA-SHA256', Buffer.from(`${head}.${body}`), opts.key ?? mine.privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

async function main() {
  console.log('\nverify-module-service\n');
  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const { DEV_CLIENT_ID } = await import('../middleware/dev-actor.middleware');
  const { seed } = await import('./seed-dev');
  const apiRoutes = (await import('../routes')).default;
  const { errorHandler, notFoundHandler } = await import('../middleware/error.middleware');
  const { learnFor, changeModuleLink } = await import('../services/module-service/links.service');
  const { __forgetKey } = await import('../services/module-service/pass');
  const { env } = await import('../config/env');
  const { seal } = await import('../utils/credential');
  const staff = await import('../services/staff');
  const { PERMISSIONS } = await import('../types/actor');
  await seed();

  const run = randomUUID().slice(0, 8);
  const TENANT = `boutique-test-${run}`;
  const owner = { kind: 'USER', clientId: DEV_CLIENT_ID, id: null, name: 'Test owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) } as any;

  // Inventory's answer to this shop's till: which boutique it is.
  const inv = { tenant: TENANT as string | null, active: true, keys: [] as string[] };
  const invServer = http.createServer((req, res) => {
    inv.keys.push(String(req.headers['x-storefront-key'] ?? ''));
    if (req.url === '/pos/v1/boutique-link') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: true, data: { tenant: inv.tenant, linkedAt: '2026-11-20T05:00:00Z', active: inv.active } })); }
    else { res.writeHead(404); res.end('{}'); }
  });
  await new Promise<void>(r => invServer.listen(0, '127.0.0.1', () => r()));
  const INV = `http://127.0.0.1:${(invServer.address() as AddressInfo).port}/pos/v1`;
  const before = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });

  const app = express();
  app.use(express.json());
  app.use('/api/v1', apiRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const API = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/service`;

  const now = () => Math.floor(Date.now() / 1000);
  const claims = (who: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    iss: 'scaleezy-boutique', aud: 'scaleezy-pos', iat: now(), exp: now() + 300, tenant: TENANT,
    onBehalfOf: { userId: `u-cashier-${run}`, name: 'Lakshmi (boutique)', can: ['pos:sell'], ...who }, ...extra
  });
  const cashierPass = () => passFor(claims());
  const managerPass = () => passFor(claims({ userId: `u-manager-${run}`, name: 'Swathy (boutique manager)', can: ['pos:sell', 'pos:manager'] }));
  const hit = async (method: string, p: string, opts: { pass?: string | null; body?: unknown; key?: string } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const pass = opts.pass === undefined ? cashierPass() : opts.pass;
    if (pass) headers.authorization = `Bearer ${pass}`;
    if (opts.key) headers['idempotency-key'] = opts.key;
    const res = await fetch(`${API}${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const type = res.headers.get('content-type') ?? '';
    const body: any = type.includes('json') ? await res.json() : await res.arrayBuffer();
    return { status: res.status, body, headers: res.headers };
  };

  try {
    console.log('Switched off, and the menu');
    (env as any).BOUTIQUE_PUBLIC_KEY_PATH = undefined; __forgetKey();
    const off = await hit('GET', '/me');
    ok('no Boutique key configured: the service says it is not switched on (503)', off.status === 503 && off.body.details?.code === 'SERVICE_OFF', JSON.stringify(off.body));
    (env as any).BOUTIQUE_PUBLIC_KEY_PATH = PUB; __forgetKey();
    const menu = await hit('GET', '/menu', { pass: null });
    ok('the menu is published without a pass, every call with its scope', menu.status === 200 && menu.body.data.calls.length > 20 && menu.body.data.calls.every((c: any) => 'scope' in c));

    console.log('Passes');
    const code = async (name: string, pass: string | null, want: string, status = 401) => {
      const r = await hit('GET', '/me', { pass });
      ok(name, r.status === status && r.body.details?.code === want, `${r.status} ${JSON.stringify(r.body)}`);
    };
    await code('no pass: refused', null, 'NO_PASS');
    await code('nonsense: refused', 'not.a.pass', 'BAD_PASS');
    await code('signed by another key: refused', passFor(claims(), { key: stranger.privateKey }), 'BAD_PASS');
    await code('a key id POS does not know: refused', passFor(claims(), { kid: 'other' }), 'BAD_PASS');
    await code('"alg: none": refused', passFor(claims(), { alg: 'none' }), 'BAD_PASS');
    await code('an HS256 pass (public key as a secret): refused', passFor(claims(), { alg: 'HS256' }), 'BAD_PASS');
    await code('the same app\'s pass for Inventory (aud inventory): refused here', passFor(claims({}, { aud: 'inventory' })), 'WRONG_AUDIENCE');
    await code('another issuer: refused', passFor(claims({}, { iss: 'scaleezy-crm' })), 'WRONG_AUDIENCE');
    await code('run out: refused', passFor(claims({}, { iat: now() - 900, exp: now() - 600 })), 'PASS_EXPIRED');
    await code('a pass made to last an hour: refused', passFor(claims({}, { exp: now() + 3600 })), 'PASS_EXPIRED');
    await code('a pass from "the system", naming nobody: refused', passFor(claims({ userId: 'system', name: 'CRM-B' })), 'NO_PERSON');
    await code('a boutique POS does not know: refused, in words', cashierPass(), 'NOT_LINKED', 403);

    console.log('Learning the link from Inventory');
    await prisma.inventoryLink.upsert({
      where: { clientId: DEV_CLIENT_ID },
      update: { connected: true, baseUrl: INV, keyCipher: seal(`till-key-${run}`) },
      create: { clientId: DEV_CLIENT_ID, connected: true, baseUrl: INV, keyCipher: seal(`till-key-${run}`), keyPrefix: 'test' }
    });
    ok('asked with this till\'s own key, Inventory names the boutique: linked', (await learnFor(DEV_CLIENT_ID)) === 'LINKED' && inv.keys.at(-1) === `till-key-${run}`);
    const link = await prisma.moduleLink.findUnique({ where: { module_tenant: { module: 'boutique', tenant: TENANT } }, include: { counter: true } });
    ok('...with its own counter, and everything allowed to start with', link?.counter.name === 'Boutique counter' && link.scopes.length === 6);
    ok('asked again: nothing changes', (await learnFor(DEV_CLIENT_ID)) === 'UNCHANGED');
    // Not a shop selling through Inventory for the rest: the sales here stay local.
    await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });

    console.log('The person billing');
    await code('a person the Boutique app does not let bill: refused', passFor(claims({ can: [] })), 'NOT_ALLOWED', 403);
    const me = await hit('GET', '/me');
    ok('/me: the shop, the Boutique counter, the person as a cashier', me.status === 200 && me.body.data.counter?.name === 'Boutique counter' && me.body.data.person.role === 'CASHIER', JSON.stringify(me.body));
    const cashierUser = await prisma.user.findUnique({ where: { clientId_externalRef: { clientId: DEV_CLIENT_ID, externalRef: `boutique:u-cashier-${run}` } } });
    ok('...a POS user of this shop, by the Boutique app\'s id, with no password and no PIN', !!cashierUser && !cashierUser.passwordHash && !cashierUser.approvalPinHash && cashierUser.name === 'Lakshmi (boutique)');
    await hit('GET', '/me', { pass: passFor(claims({ name: 'Lakshmi R.' })) });
    ok('...renamed in the Boutique app: renamed here on the next call, still one person', (await prisma.user.count({ where: { clientId: DEV_CLIENT_ID, externalRef: `boutique:u-cashier-${run}` } })) === 1
      && (await prisma.user.findUnique({ where: { id: cashierUser!.id } }))!.name === 'Lakshmi R.');
    const pinTry = await staff.update(owner, cashierUser!.id, { pin: '1234' }).then(() => null, (e: any) => e);
    ok('the owner cannot give them a till PIN or password (they bill through the Boutique app)', pinTry?.details?.code === 'FROM_ANOTHER_APP', pinTry?.message);
    ok('...and the staff list says where they bill from', (await staff.list(owner) as any[]).some(u => u.id === cashierUser!.id && u.fromBoutique));

    console.log('Customers and a bill');
    const phone = `+9198${String(Date.now() % 100000000).padStart(8, '0')}`;
    const c1 = await hit('POST', '/customers', { body: { phone, name: 'Boutique walk-in' } });
    const c2 = await hit('POST', '/customers', { body: { phone } });
    ok('a customer added, and found again by the same number', c1.status === 201 && c2.status === 200 && c1.body.data.customer.id === c2.body.data.customer.id, JSON.stringify(c1.body).slice(0, 200));
    const customerId = c1.body.data.customer.id;
    const cot = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: 'COT-010' } });
    const bill = (lines: unknown, extra: Record<string, unknown> = {}) => ({ customerId, lines, payments: [{ method: 'CASH', amountPaise: cot.pricePaise }], ...extra });

    const noKey = await hit('POST', '/bills', { body: bill([{ code: 'COT-010', qty: 1 }]) });
    ok('a write with no Idempotency-Key is refused before anything happens', noKey.status === 400 && noKey.body.details?.code === 'NO_IDEMPOTENCY_KEY');
    const unknown = await hit('POST', '/bills', { key: `b-unknown-${run}`, body: bill([{ code: 'NOPE-1', qty: 1 }]) });
    ok('an item code the shop does not sell: refused, naming it', unknown.status === 400 && unknown.body.details?.code === 'ITEM_UNKNOWN' && /NOPE-1/.test(unknown.body.message));
    const otherCounter = await prisma.counter.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, name: { not: 'Boutique counter' } } });
    const made = await hit('POST', '/bills', { key: `b-one-${run}`, body: bill([{ code: 'COT-010', qty: 1 }], { counterId: otherCounter.id }) });
    ok('a bill made by code, paid in cash', made.status === 201 && !!made.body.data.sale?.id, JSON.stringify(made.body).slice(0, 300));
    const saleId = made.body.data.sale?.id;
    const sale = saleId ? await prisma.sale.findUnique({ where: { id: saleId } }) : null;
    ok('...at the Boutique counter whatever counter was sent, and named for the person who billed it', sale?.counterId === link!.counterId && sale?.cashierId === cashierUser!.id);
    ok('...with the shop\'s own GST invoice number', /\d/.test(sale?.invoiceNo ?? ''), sale?.invoiceNo);
    const again = await hit('POST', '/bills', { key: `b-one-${run}`, body: bill([{ code: 'COT-010', qty: 1 }]) });
    ok('the same Idempotency-Key again (a retry after a dropped line): the same bill, never a second', again.status === 200 && again.body.data.sale?.id === saleId && again.headers.get('idempotent-replayed') === 'true');

    // The Boutique app's own item code: Inventory lists it as BV-<code>.
    const bvCode = `BV-T${run}`;
    await prisma.item.create({ data: { clientId: DEV_CLIENT_ID, code: bvCode, name: 'Boutique ready blouse', pricePaise: 89900, taxRate: 5, hsn: '6206', cachedQty: 3 } as any });
    const bv = await hit('POST', '/bills', { key: `b-bv-${run}`, body: { customerId, lines: [{ boutiqueCode: `T${run}`, qty: 1 }], payments: [{ method: 'UPI', amountPaise: 89900, reference: String(Date.now()).slice(-12).padStart(12, '7') }] } });
    ok('a line by the Boutique app\'s own item code finds Inventory\'s "BV-" item', bv.status === 201 && !!bv.body.data.sale?.id, JSON.stringify(bv.body).slice(0, 300));

    console.log('A manager, not a PIN');
    const big = (key: string, pass: string) => hit('POST', '/bills', { key, pass, body: { customerId, lines: [{ code: 'COT-010', qty: 1 }], billDiscountPaise: 60000, payments: [{ method: 'CASH', amountPaise: cot.pricePaise - 60000 }], approval: { pin: '2468', reason: 'friend of the owner' } } });
    const cashierBig = await big(`b-big-c-${run}`, cashierPass());
    ok('a cashier\'s discount over the limit: refused as needing a manager, a PIN sent along is ignored', cashierBig.status === 403 && cashierBig.body.details?.code === 'APPROVAL_REQUIRED', JSON.stringify(cashierBig.body).slice(0, 200));
    const managerBig = await big(`b-big-m-${run}`, managerPass());
    ok('...the manager, under their own pass, gives it', managerBig.status === 201, JSON.stringify(managerBig.body).slice(0, 200));
    const mgrUser = await prisma.user.findUnique({ where: { clientId_externalRef: { clientId: DEV_CLIENT_ID, externalRef: `boutique:u-manager-${run}` } }, include: { roles: { include: { role: true } } } });
    ok('...and holds the shop\'s Manager role, never the owner\'s', mgrUser?.roles.map(r => r.role.name).join() === 'MANAGER');

    console.log('Reading, receipts, returns');
    const read = await hit('GET', `/bills/${saleId}`);
    ok('the bill can be read back', read.status === 200 && read.body.data.id === saleId);
    const pdf = await hit('GET', `/bills/${saleId}/receipt.pdf`);
    ok('...and its GST invoice as a PDF', pdf.status === 200 && pdf.headers.get('content-type') === 'application/pdf');
    // The Boutique Counter prints it on 80 mm paper: the slip stays the default here (2 Dec); A4 only when asked.
    const mediaOf = (b: ArrayBuffer) => (Buffer.from(b).toString('latin1').match(/MediaBox\s*\[\s*0 0 ([\d.]+)/) ?? [])[1];
    ok('...80 mm wide by default, for the Counter\'s printer', Math.abs(Number(mediaOf(pdf.body)) - 226.77) < 0.5, mediaOf(pdf.body));
    const a4 = await hit('GET', `/bills/${saleId}/receipt.pdf?format=invoice`);
    ok('...and the customer\'s A4 invoice when asked (?format=invoice)', a4.status === 200 && Math.abs(Number(mediaOf(a4.body)) - 595.28) < 0.5, mediaOf(a4.body));
    const line = await prisma.saleLine.findFirstOrThrow({ where: { saleId }, select: { id: true } });
    const cashierBack = await hit('POST', `/bills/${saleId}/returns`, { key: `r-c-${run}`, body: { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'Colour not right', refund: { method: 'STORE_CREDIT' } } });
    ok("a cashier's return needs a manager at this shop: refused as such", cashierBack.status === 403 && cashierBack.body.details?.code === 'APPROVAL_REQUIRED', JSON.stringify(cashierBack.body).slice(0, 200));
    const back = await hit('POST', `/bills/${saleId}/returns`, { pass: managerPass(), key: `r-one-${run}`, body: { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'Colour not right', refund: { method: 'STORE_CREDIT' } } });
    ok('...the manager takes it back, to store credit, at the Boutique counter', back.status === 201, JSON.stringify(back.body).slice(0, 300));
    const back2 = await hit('POST', `/bills/${saleId}/returns`, { pass: managerPass(), key: `r-one-${run}`, body: { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'Colour not right', refund: { method: 'STORE_CREDIT' } } });
    ok('...the same key again: the same return, not a second credit', back2.status === 200);

    console.log('The drawer');
    // A drawer an earlier run left open on this counter (its count would differ): closed first.
    await prisma.shift.updateMany({ where: { clientId: DEV_CLIENT_ID, counterId: link!.counterId, closedAt: null }, data: { closedAt: new Date() } });
    const open = await hit('POST', '/drawer/open', { pass: managerPass(), body: { openingCashPaise: 100000 } });
    ok('the Boutique counter\'s drawer opens', open.status === 201, JSON.stringify(open.body).slice(0, 200));
    const cash = await hit('POST', '/drawer/cash', { pass: managerPass(), key: `cash-${run}`, body: { direction: 'IN', amountPaise: 5000, reason: 'Change from the bank' } });
    ok('...cash in, once', cash.status === 201, JSON.stringify(cash.body).slice(0, 200));
    const closed = await hit('POST', '/drawer/close', { pass: managerPass(), body: { countedCashPaise: 105000 } });
    ok('...counted and closed', closed.status === 200, JSON.stringify(closed.body).slice(0, 200));

    console.log('Small things at the counter');
    const scanned = await hit('POST', '/bills', { key: `b-bar-${run}`, body: bill([{ barcode: cot.barcode, qty: 1 }]) });
    ok('a line by scanned barcode', scanned.status === 201, JSON.stringify(scanned.body).slice(0, 200));
    const reused = await hit('POST', '/bills', { key: `b-one-${run}`, body: bill([{ code: 'COT-010', qty: 2 }], { payments: [{ method: 'CASH', amountPaise: cot.pricePaise * 2 }] }) });
    ok('the same Idempotency-Key for a DIFFERENT basket: refused, naming the first bill (never handed back as if new)', reused.status === 409 && reused.body.details?.code === 'SALE_ALREADY_COMPLETED' && reused.body.details?.invoiceNo === sale?.invoiceNo, JSON.stringify(reused.body).slice(0, 200));
    // A till bill made with a once-key; the Boutique app happens to send the same string: a new bill, not the till's.
    const { completeSale: tillSale } = await import('../services/sale');
    const tillCashier = { kind: 'USER', clientId: DEV_CLIENT_ID, id: 'dev-cashier', name: 'Dev cashier', roles: ['CASHIER'], permissions: ['sale:create'] } as any;
    const shared = `shared-key-${run}`;
    const till = await tillSale(tillCashier, { onceKey: shared, counterId: otherCounter.id, lines: [{ itemId: cot.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: cot.pricePaise }] } as any);
    const same = await hit('POST', '/bills', { key: shared, body: bill([{ code: 'COT-010', qty: 1 }]) });
    ok('a Boutique key that matches a till\'s own once-key makes its own bill, never replays the till\'s', same.status === 201 && same.body.data.sale?.id !== till.sale.id);
    const silk = await prisma.item.create({ data: { clientId: DEV_CLIENT_ID, code: `SILK-B${run}`, name: `Boutique silk ${run}`, pricePaise: 450, taxRate: 5, hsn: '5007', soldBy: 'METRE', unitFactor: 100, minCut: 25, cachedQty: 2275, cachedQtyAt: new Date() } as any });
    const cloth = await hit('POST', '/bills', { key: `b-cloth-${run}`, body: { customerId, lines: [{ code: silk.code, qty: 225 }], payments: [{ method: 'CASH', amountPaise: 101300 }] } });
    ok('fabric by the metre: 2.25 m (225 cm) at Rs 450 a metre, rounded to the rupee as at the till (Rs 1,013)', cloth.status === 201 && cloth.body.data.sale?.totalPaise === 101300, JSON.stringify(cloth.body).slice(0, 200));
    const oddCut = await hit('POST', '/bills', { key: `b-cut-${run}`, body: { customerId, lines: [{ code: silk.code, qty: 230 }], payments: [{ method: 'CASH', amountPaise: 230 * 450 }] } });
    ok('...a cut that is not in 25 cm steps is refused, as at the till', oddCut.status === 400, JSON.stringify(oddCut.body).slice(0, 200));
    const kept = await hit('POST', '/bills', { key: `b-kept-${run}`, body: { customerId, kind: 'KEPT', lines: [{ code: 'COT-010', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 50000 }] } });
    ok('a piece kept for the customer with an advance', kept.status === 201 && kept.body.data.sale?.status === 'BALANCE_DUE', JSON.stringify(kept.body).slice(0, 200));
    const rest = await hit('POST', `/bills/${kept.body.data.sale?.id}/collect`, { key: `c-kept-${run}`, body: { payments: [{ method: 'CASH', amountPaise: cot.pricePaise - 50000 }] } });
    ok('...the rest taken later, at the Boutique counter', rest.status === 201, JSON.stringify(rest.body).slice(0, 200));
    const parked = await hit('POST', '/held-bills', { body: { counterId: otherCounter.id, label: `Saree for Mrs R ${run}`, payload: { lines: [{ id: cot.id, qty: 1 }], customer: { id: customerId } } } });
    ok('a bill parked, at the Boutique counter whatever counter was sent', parked.status === 201 && (await prisma.heldBill.findUnique({ where: { id: parked.body.data.id } }))?.counterId === link!.counterId, JSON.stringify(parked.body).slice(0, 200));
    const heldList = await hit('GET', '/held-bills');
    ok('...listed with this counter\'s parked bills', heldList.status === 200 && JSON.stringify(heldList.body.data).includes(`Saree for Mrs R ${run}`));
    // A bill parked at ANOTHER counter of the shop is not this counter's (7 Dec audit: the list carried no counter,
    // so the route's "this counter's only" filter let every counter's parked bills through).
    const elsewhere = await prisma.heldBill.create({ data: { clientId: DEV_CLIENT_ID, counterId: otherCounter.id, label: `Elsewhere ${run}`, payload: { lines: [] } } });
    const heldAgain = await hit('GET', '/held-bills');
    ok('...and not the bills parked at another counter of the shop', heldAgain.status === 200 && !JSON.stringify(heldAgain.body.data).includes(`Elsewhere ${run}`), JSON.stringify(heldAgain.body.data).slice(0, 200));
    await prisma.heldBill.delete({ where: { id: elsewhere.id } });
    const recalled = await hit('POST', `/held-bills/${parked.body.data.id}/recall`);
    ok('...and taken back', recalled.status === 200, JSON.stringify(recalled.body).slice(0, 200));
    const found = await hit('GET', '/items?q=COT-010');
    ok('items found by code for the counter screen', found.status === 200 && JSON.stringify(found.body.data).includes('COT-010'));
    ok('a customer found by number', (await hit('GET', `/customers/by-phone/${encodeURIComponent(phone)}`)).body.data?.id === customerId);
    ok('the bills list', (await hit('GET', '/bills')).status === 200);
    ok('a receipt link for the customer', (await hit('POST', `/bills/${saleId}/receipt-link`)).status === 200);
    ok('the day\'s figures', (await hit('GET', `/day/${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)}`, { pass: managerPass() })).status === 200);
    const exchangeLine = await prisma.saleLine.findFirstOrThrow({ where: { saleId: scanned.body.data.sale.id }, select: { id: true } });
    const swap = await hit('POST', `/bills/${scanned.body.data.sale.id}/exchanges`, { pass: managerPass(), key: `x-${run}`, body: { lines: [{ saleLineId: exchangeLine.id, qty: 1 }], reason: 'Wanted another colour', newSale: { lines: [{ code: 'COT-010', qty: 1 }], payments: [] } } });
    ok('an exchange, the new goods by code', swap.status === 201, JSON.stringify(swap.body).slice(0, 300));
    const otherShopSale = await prisma.sale.findFirst({ where: { clientId: { not: DEV_CLIENT_ID } }, select: { id: true } });
    if (otherShopSale) ok('another shop\'s bill cannot be read from here', (await hit('GET', `/bills/${otherShopSale.id}`)).status === 404);
    const bigName = 'ಲಕ್ಷ್ಮಿ '.repeat(20);
    ok('a long name in Kannada is kept, cut to 80 characters', (await hit('GET', '/me', { pass: passFor(claims({ userId: `u-kn-${run}`, name: bigName })) })).status === 200
      && ((await prisma.user.findUnique({ where: { clientId_externalRef: { clientId: DEV_CLIENT_ID, externalRef: `boutique:u-kn-${run}` } } }))?.name ?? '').length <= 80);
    ok('a numeric user id (as Django sends) is one person', (await hit('GET', '/me', { pass: passFor(claims({ userId: 4242 })) })).status === 200
      && !!(await prisma.user.findUnique({ where: { clientId_externalRef: { clientId: DEV_CLIENT_ID, externalRef: 'boutique:4242' } } })));
    ok('the boutique account in capitals finds the same link', (await hit('GET', '/me', { pass: passFor(claims({}, { tenant: TENANT.toUpperCase() })) })).status === 200);
    await staff.update(owner, cashierUser!.id, { active: false });
    const stopped = await hit('GET', '/me');
    ok('the owner stops a Boutique person billing here: refused, by name', stopped.status === 403 && stopped.body.details?.code === 'PERSON_STOPPED', JSON.stringify(stopped.body));
    await staff.update(owner, cashierUser!.id, { active: true });
    ok('...and lets them again', (await hit('GET', '/me')).status === 200);
    const cashierClose = await hit('POST', `/day/${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)}/close`, { body: {} });
    ok('a cashier cannot close the shop\'s day', cashierClose.status === 403, JSON.stringify(cashierClose.body).slice(0, 200));

    console.log('The owner\'s say, and Inventory\'s');
    await changeModuleLink(owner, { scopes: ['pos:customer', 'pos:bill:create', 'pos:bill:read', 'pos:payment', 'pos:day'] });
    const noReturns = await hit('POST', `/bills/${saleId}/returns`, { key: `r-two-${run}`, body: { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'x', refund: { method: 'CASH' } } });
    ok('the owner takes returns away: a return is refused, naming what is missing', noReturns.status === 403 && noReturns.body.details?.code === 'SCOPE_MISSING' && /pos:return/.test(noReturns.body.message));
    await changeModuleLink(owner, { active: false });
    const paused = await hit('GET', '/me');
    ok('the owner pauses it: every call is refused, in words', paused.status === 403 && paused.body.details?.code === 'PAUSED');
    await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: true } });
    await learnFor(DEV_CLIENT_ID);
    ok('...and Inventory\'s next refresh does not undo the owner\'s pause', (await hit('GET', '/me')).body.details?.code === 'PAUSED');
    await changeModuleLink(owner, { active: true });
    inv.tenant = null;
    ok('Inventory says the shop has no boutique any more: the link ends', (await learnFor(DEV_CLIENT_ID)) === 'UNLINKED' && (await hit('GET', '/me')).body.details?.code === 'NOT_LINKED');
  } finally {
    srv.close(); invServer.close();
    await prisma.moduleLink.deleteMany({ where: { clientId: DEV_CLIENT_ID, module: 'boutique' } });
    if (before) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: before.connected, baseUrl: before.baseUrl, keyCipher: before.keyCipher, platformClientId: before.platformClientId } });
    else await prisma.inventoryLink.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
