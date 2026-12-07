/**
 * verify-integrations -- the public API, webhooks, and the spreadsheet paths. Phase 12.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:integrations
 *
 * THE PHASE 12 GATE: "contract / retry / security tests pass".
 *
 * Real HTTP against a real server (this suite starts its own on 4009 with background jobs OFF, so a
 * dev server's webhook sender cannot race the checks), a real receiving server for webhooks that
 * checks every signature, and real CSV and .xlsx files read and written -- the .xlsx read back with
 * exceljs, the same library a shop's accountant's Excel would disagree with if it were wrong.
 *
 * Stop any other POS server with background jobs ON while this runs (the dev server on 4007): its
 * webhook sender claims the same rows.
 */

import http from 'http';
import { AddressInfo } from 'net';
import { spawn, execSync } from 'child_process';
import { randomUUID } from 'crypto';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { completeSale } from '../services/sale';
import { createReturn } from '../services/returns';
import { findOrCreate } from '../services/customers';
import { closeDay, todayString } from '../services/day-close';
import * as apiKeys from '../services/api-keys';
import * as webhooks from '../services/webhooks';
import { importSheet, templateCsv, readSheet } from '../services/item-import';
import { salesCsv, salesXlsx } from '../services/exports';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
async function refused(name: string, run: () => Promise<unknown>, expect: RegExp, code?: string) {
  try { await run(); failed++; console.error(`  FAIL  ${name}\n          it was allowed`); }
  catch (e: any) { ok(name, expect.test(e.message ?? '') && (!code || e.details?.code === code), `message: ${e.message} / ${e.details?.code}`); }
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function actorFor(userId: string): Promise<Actor> {
  const user = await prisma.user.findFirstOrThrow({
    where: { id: userId, clientId: DEV_CLIENT_ID },
    select: { id: true, name: true, roles: { select: { role: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } } } } }
  });
  return {
    kind: 'USER', clientId: DEV_CLIENT_ID, id: user.id, name: user.name,
    roles: user.roles.map(r => r.role.name),
    permissions: [...new Set(user.roles.flatMap(r => r.role.permissions.map(p => p.permission.key)))]
  };
}
const ownerOf = (clientId: string): Actor => ({ kind: 'USER', clientId, id: null, name: 'Test owner', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) });

// ------------------------------------------------------------------------------------------------
// The API server under test, and a receiver standing in for a shop's own software.
// ------------------------------------------------------------------------------------------------
const PORT = 4009;
const API = `http://127.0.0.1:${PORT}/api/v1/integration`;
async function call(method: string, path: string, key?: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

const hook = {
  got: [] as { headers: http.IncomingHttpHeaders; body: string }[],
  answers: [] as number[],
  hang: false
};
function receiver(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      if (hook.hang) return; // never answers
      hook.got.push({ headers: req.headers, body: raw });
      const status = hook.answers.length ? hook.answers.shift()! : 200;
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status < 300 ? 'ok' : 'broken on purpose');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  console.log('\nverify-integrations\n');
  await seed();
  const run = randomUUID().slice(0, 8);
  const cashier = await actorFor('dev-cashier');
  const manager = await actorFor('dev-manager');
  const owner = ownerOf(DEV_CLIENT_ID);
  const counterId = (await prisma.counter.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, name: { not: { startsWith: 'zz ' } } }, orderBy: { name: 'asc' } })).id;
  const item = (code: string) => prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code } });
  const cotton = await item('COT-010');
  const blouse = await item('BLO-101');

  const server = spawn('npx', ['ts-node', '-T', 'src/server.ts'], {
    cwd: process.cwd(), shell: true, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DISABLE_BACKGROUND_JOBS: 'true' }
  });
  const stop = () => { try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ } };
  process.on('exit', stop);
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/v1/health`)).ok) break; } catch { /* starting */ }
    await wait(1000);
  }

  const rx = await receiver();
  const hookUrl = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/hook`;
  const others = [`itest-${run}`, `imp-${run}`];
  const itemCodes: string[] = [];
  const endpointIds: string[] = [];
  const keyIds: string[] = [];

  try {
    // ==========================================================================================
    console.log('API keys');
    // ==========================================================================================
    await refused('a cashier cannot make a key', () => apiKeys.create(cashier, { name: 'x', scopes: ['sales:read'] }), /Only the owner/, 'NOT_PERMITTED');
    await refused('a key needs a name', () => apiKeys.create(owner, { name: ' ', scopes: ['sales:read'] }), /Name the key/);
    await refused('and something it may do', () => apiKeys.create(owner, { name: 'Tally', scopes: [] }), /at least one/);
    await refused('an unknown scope is named', () => apiKeys.create(owner, { name: 'Tally', scopes: ['sales:delete'] }), /sales:delete/);

    const salesKey = await apiKeys.create(owner, { name: `Tally ${run}`, scopes: ['sales:read', 'customers:read', 'day:read'] });
    keyIds.push(salesKey.apiKey.id);
    ok('POS-API-001 the owner makes a key and sees it once', salesKey.key.startsWith('pos_live_') && salesKey.key.length > 40);
    const listed = (await apiKeys.list(owner)).find(k => k.id === salesKey.apiKey.id)!;
    ok('afterwards only its first characters are shown', !JSON.stringify(listed).includes(salesKey.key) && salesKey.key.startsWith(listed.keyPrefix));
    const stored = await prisma.apiKey.findUniqueOrThrow({ where: { id: salesKey.apiKey.id } });
    ok('it is kept only as a hash', stored.keyHash !== salesKey.key && /^[0-9a-f]{64}$/.test(stored.keyHash));

    const today = todayString();
    let r = await call('GET', `/sales?from=${today}&to=${today}`);
    eq('no key: refused, saying how to send one', [r.status, r.json?.details?.code], [401, 'NO_KEY']);
    r = await call('GET', `/sales?from=${today}&to=${today}`, salesKey.key.slice(0, -2) + 'xx');
    eq('a wrong key: refused', [r.status, r.json?.details?.code], [401, 'BAD_KEY']);
    r = await call('GET', `/sales?from=${today}&to=${today}`, salesKey.key);
    eq('the right key: answered, versioned', [r.status, r.json?.apiVersion], [200, 1]);
    r = await call('POST', '/items', salesKey.key, { items: [] });
    eq('a key without items:write cannot push items', [r.status, r.json?.details?.code], [403, 'SCOPE_MISSING']);
    ok('...and is told which scope it lacks', /items:write/.test(r.json?.message ?? ''));

    // ==========================================================================================
    console.log('\nreading sales  (POS-API-002, -003)');
    // ==========================================================================================
    const { customer } = await findOrCreate(manager, { phone: '97' + String(Date.now()).slice(-8), name: `API customer ${run}` });
    const s1 = await completeSale(cashier, { onceKey: `api-${run}-s1`, counterId, lines: [{ itemId: cotton.id, qty: 2 }], payments: [{ method: 'CASH', amountPaise: 259800 }] });
    // A real-looking UTR: 12 digits, new each run (the till refuses anything else since 8 Oct).
    const upiRef = String(Date.now()).slice(-12).padStart(12, '7');
    const s2 = await completeSale(cashier, { onceKey: `api-${run}-s2`, counterId, customerId: customer.id, lines: [{ itemId: blouse.id, qty: 1 }, { itemId: cotton.id, qty: 1 }], payments: [{ method: 'UPI', amountPaise: 174800, reference: upiRef }] });
    const s3 = await completeSale(cashier, { onceKey: `api-${run}-s3`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CARD', amountPaise: 44900, reference: `CARD-${run}` }] });
    const ret = await createReturn(manager, s2.sale.id, {
      onceKey: `api-${run}-r1`, counterId, lines: [{ saleLineId: s2.sale.lines.find((l: any) => l.unitPricePaise === 44900)!.id, qty: 1 }],
      reason: 'Size', refund: { method: 'CASH' }
    });
    const ours = [s1, s2, s3].map(x => x.sale.invoiceNo);

    const seen: string[] = [];
    const seenRows: any[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      r = await call('GET', `/sales?from=${today}&to=${today}&limit=20${after ? `&after=${after}` : ''}`, salesKey.key);
      if (r.status !== 200) { ok('paging answered', false, `${r.status} ${r.text.slice(0, 200)}`); break; }
      seen.push(...r.json.data.sales.map((x: any) => x.invoiceNo));
      seenRows.push(...r.json.data.sales);
      after = r.json.data.nextCursor;
      pages++;
    } while (after && pages < 500);
    ok('pages of 20 with a cursor: every bill of the day, each once', ours.every(n => seen.includes(n)) && new Set(seen).size === seen.length, `${seen.length} seen`);
    const listRow = seenRows.find((x: any) => x.invoiceNo === s2.sale.invoiceNo);
    eq('a bill in the list: total, customer, how it was paid', [listRow?.totalPaise, listRow?.customer?.name, listRow?.paidBy?.[0]?.method], [s2.sale.totalPaise, `API customer ${run}`, 'UPI']);
    ok('no internal ids anywhere in the answer', !seenRows.some(x => UUID.test(JSON.stringify(x))));

    r = await call('GET', `/sales/${encodeURIComponent(s2.sale.invoiceNo)}`, salesKey.key);
    const bill = r.json?.data;
    eq('one bill by its number (URL-encoded)', [r.status, bill?.invoiceNo], [200, s2.sale.invoiceNo]);
    eq('with its lines as charged: codes, qty, GST split', bill?.lines?.map((l: any) => [l.itemCode, l.qty, l.cgstPaise + l.sgstPaise + l.igstPaise === l.taxPaise]).sort(),
      [['BLO-101', 1, true], ['COT-010', 1, true]]);
    eq('its payment, with the reference', [bill?.payments?.[0]?.method, bill?.payments?.[0]?.reference], ['UPI', upiRef]);
    eq('and the credit note against it', bill?.returns?.map((x: any) => x.creditNoteNo), [ret.creditNote.creditNoteNo]);
    ok('no internal ids in the bill either', !UUID.test(r.text));

    r = await call('GET', `/sales/${encodeURIComponent('INV/1999-00/0001')}`, salesKey.key);
    eq('a bill that is not there: 404 by name', [r.status, r.json?.details?.code], [404, 'UNKNOWN_INVOICE']);
    r = await call('GET', '/sales', salesKey.key);
    ok('no dates: 400 saying which to send', r.status === 400 && /from=/.test(r.json?.message ?? ''));
    r = await call('GET', '/sales?from=2026-01-01&to=2026-06-30', salesKey.key);
    ok('more than three months: refused', r.status === 400 && /three months/.test(r.json?.message ?? ''));
    r = await call('GET', `/sales?from=${today}&to=${today}&after=garbage`, salesKey.key);
    ok('a made-up cursor: refused in words', r.status === 400 && /cursor/.test(r.json?.message ?? ''));
    r = await call('GET', `/sales?from=2026-02-30&to=2026-03-01`, salesKey.key);
    ok('a date that does not exist: refused', r.status === 400);

    // ==========================================================================================
    console.log('\ncustomers and the day  (POS-API-006, -007)');
    // ==========================================================================================
    r = await call('GET', `/customers?phone=${encodeURIComponent(customer.phone)}`, salesKey.key);
    eq('a customer by phone', [r.json?.data?.name, r.json?.data?.visits >= 1], [`API customer ${run}`, true]);
    r = await call('GET', '/customers?phone=9000000001', salesKey.key);
    eq('someone the shop has not met: null, not an error', [r.status, r.json?.data], [200, null]);
    r = await call('GET', `/day-close/${today}`, salesKey.key);
    ok('today, not closed yet: live figures', r.status === 200 && r.json.data.closed === false && r.json.data.figures.bills.count >= 3);

    const itemsKey = await apiKeys.create(owner, { name: `Shop site ${run}`, scopes: ['items:write'] });
    keyIds.push(itemsKey.apiKey.id);
    r = await call('GET', '/customers?phone=9000000001', itemsKey.key);
    eq('a key without customers:read cannot look people up', r.status, 403);

    // ==========================================================================================
    console.log('\npushing items  (POS-API-004, -005)');
    // ==========================================================================================
    const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
    ok('(the test shop is standalone)', !link?.connected);
    const code = (n: string) => { const c = `API-${run}-${n}`.toUpperCase(); itemCodes.push(c); return c; };
    const A = code('a'), B = code('b');
    const batch = { items: [
      { code: A, name: 'API saree', pricePaise: 150000, taxRate: 5, hsn: '5208', barcode: `89${String(Date.now()).slice(-11)}`, qty: 7, colour: 'Red' },
      { code: B, name: 'API blouse', pricePaise: 50000, taxRate: 5 }
    ] };
    const k1 = randomUUID();
    r = await call('POST', '/items', itemsKey.key, batch, { 'idempotency-key': k1 });
    eq('two items pushed', [r.status, r.json?.data?.added], [200, 2]);
    const again = await call('POST', '/items', itemsKey.key, batch, { 'idempotency-key': k1 });
    // Compared as data: the stored copy comes back with its keys in another order, which JSON does not mind.
    const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
    ok('sent again with the same Idempotency-Key: the first answer, marked replayed',
      JSON.stringify(canon(again.json)) === JSON.stringify(canon(r.json)) && again.status === r.status && again.headers.get('idempotent-replayed') === 'true');
    const other = await call('POST', '/items', itemsKey.key, { items: [batch.items[1]] }, { 'idempotency-key': k1 });
    eq('the same key with a different request: refused', [other.status, other.json?.details?.code], [409, 'KEY_REUSED']);
    const savedA = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: DEV_CLIENT_ID, code: A } } });
    eq('saved as sent: paise, rate, HSN, count', [savedA.pricePaise, savedA.taxRate, savedA.hsn, savedA.cachedQty, savedA.colour], [150000, 5, '5208', 7, 'Red']);

    r = await call('POST', '/items', itemsKey.key, { items: [{ code: B, name: 'API blouse', pricePaise: 52000, taxRate: 5 }] }, { 'idempotency-key': randomUUID() });
    eq('pushing an item again changes it', [r.json?.data?.updated, (await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: B } })).pricePaise], [1, 52000]);
    r = await call('POST', '/items', itemsKey.key, { items: [{ code: A, name: 'API saree', pricePaise: 155000, taxRate: 5 }] });
    const afterPartial = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, code: A } });
    ok('an item sent without its barcode, HSN or colour keeps them', afterPartial.pricePaise === 155000 && afterPartial.barcode === savedA.barcode && afterPartial.hsn === '5208' && afterPartial.colour === 'Red');

    const before = await prisma.item.count({ where: { clientId: DEV_CLIENT_ID } });
    r = await call('POST', '/items', itemsKey.key, { items: [
      { code: code('c'), name: 'Fine', pricePaise: 1000, taxRate: 5 },
      { code: code('d'), name: 'Bad price', pricePaise: 12.5, taxRate: 5 },
      { code: code('e'), name: 'Bad rate', pricePaise: 1000, taxRate: 7 },
      { code: code('c'), name: 'Twice', pricePaise: 1000, taxRate: 5 }
    ] }, { 'idempotency-key': randomUUID() });
    eq('any wrong item: nothing saved (400 ITEMS_INVALID)', [r.status, r.json?.details?.code, await prisma.item.count({ where: { clientId: DEV_CLIENT_ID } })], [400, 'ITEMS_INVALID', before]);
    const probs: string[] = r.json?.details?.problems ?? [];
    ok('each problem names the item and says what is wrong', probs.length === 3 && /items\[1\].*whole number of paise/.test(probs.join('|')) && /GST 7%/.test(probs.join('|')) && /also on items\[0\]/.test(probs.join('|')), JSON.stringify(probs));

    r = await call('PATCH', `/items/${encodeURIComponent(A)}`, itemsKey.key, { pricePaise: 149900, qty: 3 }, { 'idempotency-key': randomUUID() });
    eq('POS-API-005 a price and a count changed', [r.status, r.json?.data?.pricePaise, r.json?.data?.qty], [200, 149900, 3]);
    r = await call('PATCH', `/items/NOPE-${run}`, itemsKey.key, { pricePaise: 100 });
    eq('an item that is not there: 404', [r.status, r.json?.details?.code], [404, 'UNKNOWN_ITEM']);
    r = await call('PATCH', `/items/${encodeURIComponent(A)}`, itemsKey.key, { taxRate: 18 });
    ok('a field that cannot be patched is named', r.status === 400 && /taxRate/.test(r.json?.message ?? ''));

    // Five copies of one request at once, same key: the work is done once.
    const burstCode = code('burst');
    const kb = randomUUID();
    const burst = await Promise.all(Array.from({ length: 5 }, () => call('POST', '/items', itemsKey.key, { items: [{ code: burstCode, name: 'Burst', pricePaise: 1000, taxRate: 5 }] }, { 'idempotency-key': kb })));
    const statuses = burst.map(b => b.status).sort();
    ok('five copies at once: every answer is the first answer or "still working"', burst.every(b => b.status === 200 || (b.status === 409 && b.json?.details?.code === 'IN_PROGRESS')), JSON.stringify(statuses));
    eq('...and the item exists once', await prisma.item.count({ where: { clientId: DEV_CLIENT_ID, code: burstCode } }), 1);
    ok('...added once, not five times', burst.filter(b => b.status === 200 && b.json?.data?.added === 1).length >= 1
      && (await prisma.auditLog.count({ where: { clientId: DEV_CLIENT_ID, action: 'items.imported', createdAt: { gte: new Date(Date.now() - 60_000) }, detail: { path: ['added'], equals: 1 } } })) >= 1);

    // A shop connected to Inventory gets its items from Inventory.
    const linked = others[0];
    await prisma.inventoryLink.create({ data: { clientId: linked, connected: true, baseUrl: 'http://127.0.0.1:9', keyCipher: 'x.y.z', keyPrefix: 'x' } });
    const linkedKey = await apiKeys.create(ownerOf(linked), { name: 'Linked', scopes: ['items:write'] });
    r = await call('POST', '/items', linkedKey.key, { items: [{ code: 'X1', name: 'X', pricePaise: 100, taxRate: 5 }] });
    eq('a shop linked to Inventory cannot push items here', [r.status, r.json?.details?.code], [409, 'INVENTORY_OWNS_ITEMS']);

    await apiKeys.revoke(owner, salesKey.apiKey.id);
    r = await call('GET', `/sales?from=${today}&to=${today}`, salesKey.key);
    eq('a revoked key stops working at once', [r.status, r.json?.details?.code], [401, 'BAD_KEY']);

    // ==========================================================================================
    console.log('\nwebhooks  (POS-WEB-001..006)');
    // ==========================================================================================
    // 13 Oct audit: an IPv4 address written as IPv6 slipped past the private-network check.
    for (const ip of ['169.254.169.254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:ac10:1', '::ffff:7f00:1', '64:ff9b::a00:1', '172.20.0.5', '::1'])
      ok(`a webhook never goes to ${ip}`, webhooks.isPrivate(ip));
    for (const ip of ['8.8.8.8', '::ffff:808:808', '2606:4700::1111'])
      ok(`a public address (${ip}) is allowed`, !webhooks.isPrivate(ip));
    await refused('not a web address: refused in words', () => webhooks.create(owner, { name: 'Tally', url: 'tally bridge' }), /not a web address/);
    await refused('an event the POS does not send: named', () => webhooks.create(owner, { name: 'Tally', url: hookUrl, events: ['sale.deleted'] }), /sale\.deleted/);
    await refused('a cashier cannot add one', () => webhooks.create(cashier, { name: 'Tally', url: hookUrl }), /Only the owner/);
    const made = await webhooks.create(owner, { name: `Bridge ${run}`, url: hookUrl, events: ['sale.completed', 'day.closed'] });
    endpointIds.push(made.endpoint.id);
    ok('added: the signing secret is shown once', made.secret.startsWith('whsec_'));
    const ep = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: made.endpoint.id } });
    ok('and kept encrypted, never as shown', !ep.secretCipher.includes(made.secret) && ep.secretCipher.split('.').length === 3);

    // Test button.
    hook.got = [];
    const pinged = await webhooks.ping(owner, made.endpoint.id);
    ok('Test: sent and received, said plainly', pinged.received && /received the test/.test(pinged.message));
    const p = hook.got[0];
    ok('POS-WEB-005 signed over timestamp + body, and it checks out', !!p && webhooks.verify(made.secret, p.headers['x-scaleezy-timestamp'] as string, p.headers['x-scaleezy-signature'] as string, p.body));
    ok('the wrong secret does not verify', !!p && !webhooks.verify('whsec_wrong', p.headers['x-scaleezy-timestamp'] as string, p.headers['x-scaleezy-signature'] as string, p.body));
    ok('a changed body does not verify', !!p && !webhooks.verify(made.secret, p.headers['x-scaleezy-timestamp'] as string, p.headers['x-scaleezy-signature'] as string, p.body.replace('test', 'tost')));
    ok('an old captured request does not verify (replay)', !!p && !webhooks.verify(made.secret, p.headers['x-scaleezy-timestamp'] as string, p.headers['x-scaleezy-signature'] as string, p.body, Number(p.headers['x-scaleezy-timestamp']) + 600));
    hook.answers = [500];
    const pingBad = await webhooks.ping(owner, made.endpoint.id);
    ok('Test against a broken receiver: said, and not retried behind the owner\'s back', !pingBad.received && /error \(500\)/.test(pingBad.message)
      && (await prisma.webhookDelivery.count({ where: { endpointId: made.endpoint.id, status: 'PENDING' } })) === 0);

    // A sale queues a notice in its own transaction; a return (not subscribed) does not.
    const s4 = await completeSale(cashier, { onceKey: `api-${run}-s4`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
    const ev4 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: s4.sale.invoiceNo, eventType: 'sale.completed' } });
    eq('POS-WEB-001 a sale queues one notice for the connection, with the sale', await prisma.webhookDelivery.count({ where: { eventId: ev4.id, endpointId: made.endpoint.id } }), 1);
    const r2 = await createReturn(manager, s4.sale.id, { onceKey: `api-${run}-r2`, counterId, lines: [{ saleLineId: s4.sale.lines[0].id, qty: 1 }], reason: 'x', refund: { method: 'CASH' } });
    const evR = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: r2.creditNote.creditNoteNo } });
    eq('a return is not sent to a connection that did not ask for returns', await prisma.webhookDelivery.count({ where: { eventId: evR.id, endpointId: made.endpoint.id } }), 0);

    hook.got = [];
    await webhooks.runOnce();
    const got = hook.got.map(g => JSON.parse(g.body)).find(b => b.data?.invoiceNo === s4.sale.invoiceNo);
    ok('sent: type, version, sequence, and the bill by its number', !!got && got.type === 'sale.completed' && got.version === 1 && got.sequence === ev4.sequence.toString());
    ok('POS-WEB-002/003 the sequence and version are in the headers too', hook.got.some(g => g.headers['x-scaleezy-sequence'] === ev4.sequence.toString() && g.headers['x-scaleezy-event-version'] === '1'));
    ok('no internal ids in what the shop\'s software receives', hook.got.every(g => !UUID.test(g.body)));
    const d4 = await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev4.id } });
    eq('marked delivered', d4.status, 'DELIVERED');

    // Their software is broken: retried later, then lands. At least once, never lost.
    const s5 = await completeSale(cashier, { onceKey: `api-${run}-s5`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
    const ev5 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: s5.sale.invoiceNo } });
    hook.answers = [503];
    await webhooks.runOnce();
    let d5 = await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev5.id } });
    ok('their software answered 503: waiting to try again in about a minute', d5.status === 'PENDING' && d5.attempts === 1 && Math.abs(d5.nextAttemptAt!.getTime() - Date.now() - 60_000) < 10_000);
    const hist = await webhooks.deliveries(owner, made.endpoint.id);
    ok('POS-WEB-006 the history says what happened, in words', /answered with an error \(503\)/.test(hist.find(h => h.sequence === ev5.sequence.toString())?.outcome ?? ''));
    await webhooks.runOnce();
    eq('not before it is due', (await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev5.id } })).attempts, 1);
    await prisma.webhookDelivery.update({ where: { id: d5.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await webhooks.runOnce();
    d5 = await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev5.id } });
    eq('when due: sent again and received', [d5.status, d5.attempts], ['DELIVERED', 2]);

    // POS-WEB-004: a worker died mid-send. Its claim runs out and the notice goes.
    const s6 = await completeSale(cashier, { onceKey: `api-${run}-s6`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
    const ev6 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: s6.sale.invoiceNo } });
    const d6 = await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev6.id } });
    await prisma.webhookDelivery.update({ where: { id: d6.id }, data: { status: 'DELIVERING', lockedAt: new Date() } });
    await webhooks.runOnce();
    eq('a notice another worker is sending right now is left alone', (await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d6.id } })).status, 'DELIVERING');
    await prisma.webhookDelivery.update({ where: { id: d6.id }, data: { lockedAt: new Date(Date.now() - 3 * 60_000) } });
    await webhooks.runOnce();
    eq('one whose worker died (claim 3 minutes old) is taken back and sent', (await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d6.id } })).status, 'DELIVERED');

    // Two senders at once: every notice once.
    hook.got = [];
    const many: string[] = [];
    for (let i = 0; i < 6; i++) {
      const s = await completeSale(cashier, { onceKey: `api-${run}-m${i}`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
      many.push(s.sale.invoiceNo);
    }
    await Promise.all([webhooks.runOnce(), webhooks.runOnce(), webhooks.runOnce()]);
    const counts = many.map(n => hook.got.filter(g => JSON.parse(g.body).data?.invoiceNo === n).length);
    eq('three senders at once: each of six notices sent exactly once', counts, [1, 1, 1, 1, 1, 1]);

    // Fair: one shop's backlog cannot take every slot.
    const fairClient = others[0];
    const fairEp = await prisma.webhookEndpoint.create({ data: { clientId: fairClient, name: 'fair', url: hookUrl, secretCipher: ep.secretCipher, secretPrefix: 'x', events: [] } });
    endpointIds.push(fairEp.id);
    for (let i = 0; i < 25; i++) {
      const e = await prisma.webhookEvent.create({ data: { clientId: fairClient, eventType: 'sale.completed', eventVersion: 1, invoiceNo: `F/${i}`, payload: {} } });
      await prisma.webhookDelivery.create({ data: { eventId: e.id, endpointId: fairEp.id, clientId: fairClient, status: 'PENDING', nextAttemptAt: new Date(Date.now() - 1000) } });
    }
    const claimed = await webhooks.claim(100, 10);
    const mine = await prisma.webhookDelivery.count({ where: { id: { in: claimed }, clientId: fairClient } });
    eq('a shop with 25 waiting gets at most 10 of a pass', mine, 10);
    await prisma.webhookDelivery.updateMany({ where: { id: { in: claimed } }, data: { status: 'PENDING', lockedAt: null } });
    await prisma.webhookDelivery.deleteMany({ where: { endpointId: fairEp.id } });

    // Eight failures: kept as failed, the connection flagged; Send again once fixed.
    const s7 = await completeSale(cashier, { onceKey: `api-${run}-s7`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
    const ev7 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: s7.sale.invoiceNo } });
    for (let i = 0; i < webhooks.MAX_ATTEMPTS; i++) {
      hook.answers = [500];
      await prisma.webhookDelivery.updateMany({ where: { eventId: ev7.id, status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      await webhooks.runOnce();
    }
    hook.answers = [];
    const d7 = await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev7.id } });
    eq(`after ${webhooks.MAX_ATTEMPTS} failures: failed, kept`, [d7.status, d7.attempts], ['FAILED', webhooks.MAX_ATTEMPTS]);
    ok('the connection is flagged as failing', !!(await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: made.endpoint.id } })).failingSince);
    ok('the history says it gave up and what to do', /Gave up after 8 tries — send it again/.test((await webhooks.deliveries(owner, made.endpoint.id)).find(h => h.sequence === ev7.sequence.toString())?.outcome ?? ''));
    await webhooks.resend(owner, d7.id);
    await webhooks.runOnce();
    eq('Send again: delivered', (await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d7.id } })).status, 'DELIVERED');
    eq('and the flag clears', (await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: made.endpoint.id } })).failingSince, null);

    // Their software hangs: given up on after 10 seconds, not forever.
    const s8 = await completeSale(cashier, { onceKey: `api-${run}-s8`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
    const ev8 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: s8.sale.invoiceNo } });
    hook.hang = true;
    const t0 = Date.now();
    await webhooks.runOnce();
    hook.hang = false;
    const d8 = await prisma.webhookDelivery.findFirstOrThrow({ where: { eventId: ev8.id } });
    ok('a receiver that never answers: stopped at 10 s and retried later', d8.status === 'PENDING' && /10 seconds/.test(d8.responseBody ?? '') && Date.now() - t0 < 15_000, `${d8.status} ${d8.responseBody}`);
    await prisma.webhookDelivery.update({ where: { id: d8.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await webhooks.runOnce();

    // Switched off: nothing queued for it.
    await webhooks.update(owner, made.endpoint.id, { active: false });
    const s9 = await completeSale(cashier, { onceKey: `api-${run}-s9`, counterId, lines: [{ itemId: blouse.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 44900 }] });
    const ev9 = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, invoiceNo: s9.sale.invoiceNo } });
    eq('a switched-off connection is sent nothing', await prisma.webhookDelivery.count({ where: { eventId: ev9.id } }), 0);
    await webhooks.update(owner, made.endpoint.id, { active: true });

    // A day closed: the accountant's software is told, with the figures.
    const old = new Date(2004, 0, 1);
    old.setDate(old.getDate() + (parseInt(run, 16) % 6000));
    const oldDate = todayString(old);
    hook.got = [];
    await closeDay(manager, oldDate, { acceptOpenShifts: true, note: `api ${run}` });
    await webhooks.runOnce();
    const closedNote = hook.got.map(g => JSON.parse(g.body)).find(b => b.type === 'day.closed' && b.data?.date === oldDate);
    ok('POS-API-007 a closed day is sent as day.closed with its figures', !!closedNote && typeof closedNote.data.bills?.netPaise === 'number');
    const ik = await apiKeys.create(owner, { name: `Day ${run}`, scopes: ['day:read'] });
    keyIds.push(ik.apiKey.id);
    r = await call('GET', `/day-close/${oldDate}`, ik.key);
    eq('and read back through the API: closed, frozen', [r.json?.data?.closed, r.json?.data?.date], [true, oldDate]);

    // ==========================================================================================
    console.log('\nitems from a spreadsheet  (POS-EXP-001, POS-STAND-002)');
    // ==========================================================================================
    const shop = others[1];
    const shopOwner = ownerOf(shop);
    const csv = (s: string) => ({ name: 'items.csv', base64: Buffer.from(s, 'utf8').toString('base64') });
    const sheet1 = '﻿Item Code;Item Name;MRP;GST %;HSN;Barcode;Qty;Colour\r\n'
      + `S-1;"Silk saree; maroon";"₹12,999.00";5%;5007;8901234500101;4;Maroon\r\n`
      + 'S-2;Cotton saree;1299;5;5208;;10;\r\n'
      + 'S-3;Kurta;2800;12;6204;;2;Blue\r\n';
    const preview = await importSheet(shopOwner, csv(sheet1), false);
    eq('an Excel-saved CSV (semicolons, byte-order mark, ₹ and commas in prices) is read', [preview.rows, preview.added, preview.problems.length, preview.saved], [3, 3, 0, false]);
    eq('checking saves nothing', await prisma.item.count({ where: { clientId: shop } }), 0);
    ok('a 12% row is flagged for the accountant, not changed', preview.notes.some(n => /Row 4: GST 12%/.test(n)));
    const done = await importSheet(shopOwner, csv(sheet1), true);
    ok('imported', done.saved === true);
    const silk = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: shop, code: 'S-1' } } });
    eq('as the sheet says: name with a semicolon in it, paise, rate, HSN, barcode, count', [silk.name, silk.pricePaise, silk.taxRate, silk.hsn, silk.barcode, silk.cachedQty],
      ['Silk saree; maroon', 1299900, 5, '5007', '8901234500101', 4]);
    eq('the same sheet again: nothing changes', (await importSheet(shopOwner, csv(sheet1), false)).unchanged, 3);

    const priceOnly = 'code,name,price,gst\nS-1,Silk saree; maroon,11999,5\n';
    await importSheet(shopOwner, csv(priceOnly), true);
    const silk2 = await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: shop, code: 'S-1' } } });
    ok('a sheet of prices only changes prices -- barcode, HSN, colour, count stay', silk2.pricePaise === 1199900 && silk2.barcode === '8901234500101' && silk2.hsn === '5007' && silk2.colour === 'Maroon' && silk2.cachedQty === 4);

    const bad = 'code,name,price,gst,barcode,qty\n'
      + 'S-9,,500,5,,\n'            // row 2: no name
      + 'S-10,Thing,abc,5,,\n'      // row 3: not a price
      + 'S-11,Thing,500,7,,\n'      // row 4: 7%
      + 'S-12,Thing,500,5,8901234500101,\n' // row 5: barcode already on S-1
      + 'S-13,Thing,500,5,,-2\n'    // row 6: negative count
      + 'S-10,Again,500,5,,\n';     // row 7: code twice
    const badCheck = await importSheet(shopOwner, csv(bad), false);
    const lines = badCheck.problems.join(' | ');
    ok('every problem by row number, as Excel numbers them', /Row 2: the name is missing/.test(lines) && /Row 3: "abc" is not a price/.test(lines) && /Row 4: GST 7%/.test(lines)
      && /Row 5: barcode 8901234500101 is already on S-1/.test(lines) && /Row 6: quantity "-2"/.test(lines) && /Row 7: code S-10 is also on Row 3/.test(lines), lines);
    await refused('importing it anyway: nothing saved', () => importSheet(shopOwner, csv(bad), true), /Nothing was saved: 6 rows need fixing/, 'ROWS_NEED_FIXING');
    eq('...not even the good rows', await prisma.item.count({ where: { clientId: shop } }), 3);

    const book = new ExcelJS.Workbook();
    const ws = book.addWorksheet('Items');
    ws.addRow(['Code', 'Name', 'Price', 'GST', 'Qty']);
    ws.addRow(['X-1', 'Excel saree', 999, 5, 3]);
    ws.addRow(['X-2', 'Formula saree', { formula: '1000+500', result: 1500 }, 5, 1]);
    const xbuf = Buffer.from(await book.xlsx.writeBuffer());
    const xl = await importSheet(shopOwner, { name: 'Items.XLSX', base64: xbuf.toString('base64') }, true);
    eq('an .xlsx, numbers and a formula cell', [xl.added, (await prisma.item.findUniqueOrThrow({ where: { clientId_code: { clientId: shop, code: 'X-2' } } })).pricePaise], [2, 150000]);

    await refused('an old .xls: told to save as .xlsx or .csv', () => importSheet(shopOwner, { name: 'a.xls', base64: 'AAAA' }, false), /Save As \.xlsx or \.csv/);
    await refused('a sheet without a price column: named', () => importSheet(shopOwner, csv('code,name\nA,B\n'), false), /no price column/, 'MISSING_COLUMNS');
    await refused('an empty file', () => importSheet(shopOwner, csv(''), false), /empty/);
    await refused('a picture renamed .xlsx', () => importSheet(shopOwner, { name: 'x.xlsx', base64: Buffer.from('not a zip').toString('base64') }, false), /could not be opened as an Excel sheet/);
    const shopCashier: Actor = { ...shopOwner, roles: ['CASHIER'], permissions: [PERMISSIONS.SELL] };
    await refused('a cashier cannot import', () => importSheet(shopCashier, csv(sheet1), false), /Only the owner/);
    await refused('a shop linked to Inventory cannot import', () => importSheet(ownerOf(linked), csv(sheet1), false), /come from Inventory/, 'INVENTORY_OWNS_ITEMS');
    const tpl = await readSheet({ name: 'items-template.csv', base64: Buffer.from(templateCsv(), 'utf8').toString('base64') });
    ok('the template the screen offers reads back cleanly', tpl.rows.length === 1 && tpl.ignored.length === 0);

    // ==========================================================================================
    console.log('\nsales for the accountant  (POS-EXP-002)');
    // ==========================================================================================
    await prisma.customer.update({ where: { id: customer.id }, data: { name: `=HYPERLINK("http://x","${run}")` } });
    const out = await salesCsv(manager, today, today);
    ok('a CSV Excel reads correctly (byte-order mark, headings)', out.startsWith('﻿Date,Time,Type,Number,Against bill,Customer'));
    const rowsOut = out.trim().split('\r\n').slice(1);
    ok('every bill of the day is in it', ours.every(n => rowsOut.some(l => l.includes(n))));
    const cn = rowsOut.find(l => l.includes(ret.creditNote.creditNoteNo))!;
    ok('the credit note is in it, negative, against its bill', !!cn && cn.includes('Credit note') && cn.includes(s2.sale.invoiceNo) && /,-449\.00,/.test(cn), cn);
    ok('a name that looks like a formula is not run by Excel', out.includes(`"'=HYPERLINK(""http://x"",""${run}"")"`));
    const s2row = rowsOut.find(l => l.includes(s2.sale.invoiceNo) && l.includes(',Sale,'))!;
    ok('rupees with two decimals, as a spreadsheet adds them', s2row.includes(`,${(s2.sale.totalPaise / 100).toFixed(2)},`), s2row);

    const xb = await salesXlsx(manager, today, today);
    const back = new ExcelJS.Workbook();
    await back.xlsx.load(xb as any);
    eq('the Excel file has Bills, GST by rate, HSN summary, Items sold, Days and Gift vouchers', back.worksheets.map(w => w.name), ['Bills', 'GST by rate', 'HSN summary', 'Items sold', 'Days', 'Gift vouchers']);
    const billsWs = back.getWorksheet('Bills')!;
    eq('Bills: the same rows as the CSV, plus a total', billsWs.actualRowCount - 1, rowsOut.length + 1);
    const colSum = (w: ExcelJS.Worksheet, col: number, skipLast: boolean) => {
      let n = 0;
      w.eachRow((row, i) => { if (i > 1 && !(skipLast && i === w.actualRowCount)) n += Number(row.getCell(col).value) || 0; });
      return Math.round(n * 100);
    };
    eq('GST by rate adds up to the Bills sheet (taxable value, to the paisa)', colSum(back.getWorksheet('GST by rate')!, 4, false), colSum(billsWs, 9, true));
    await refused('a cashier cannot export', () => salesCsv(cashier, today, today), /manager or the owner/);
  } finally {
    rx.close();
    stop();
    await prisma.webhookDelivery.deleteMany({ where: { endpointId: { in: endpointIds } } });
    await prisma.webhookEndpoint.deleteMany({ where: { id: { in: endpointIds } } });
    await prisma.apiKey.deleteMany({ where: { OR: [{ id: { in: keyIds } }, { clientId: { in: others } }] } });
    await prisma.item.deleteMany({ where: { OR: [{ clientId: DEV_CLIENT_ID, code: { in: itemCodes } }, { clientId: { in: others } }] } });
    await prisma.webhookEvent.deleteMany({ where: { clientId: { in: others } } });
    await prisma.inventoryLink.deleteMany({ where: { clientId: { in: others } } });
    await prisma.auditLog.deleteMany({ where: { clientId: { in: others } } });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });
