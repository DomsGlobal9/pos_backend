/**
 * verify-signin -- opening the till, taking turns with a PIN, the owner's staff list, and setting up
 * a new shop. Phase 13, POS-CORE-002.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:signin
 *
 * Real HTTP against a server this suite starts on 4010 with REQUIRE_SIGN_IN=true (no dev user to
 * fall back on -- as in production) and a platform setup key. Everything is done as a shop would do
 * it: set up the shop, open the till, add staff, bill, switch, remove, close.
 */

import { spawn, execSync } from 'child_process';
import { randomUUID, randomBytes } from 'crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

const PORT = 4010;
// POS_TEST_BASE: run against an already-running server (e.g. the production build on 4012) instead
// of starting one -- with that server's platform key in POS_PLATFORM_KEY.
const EXTERNAL = process.env.POS_TEST_BASE ?? null;
const BASE = EXTERNAL ?? `http://127.0.0.1:${PORT}/api/v1`;
const PLATFORM_KEY = EXTERNAL ? process.env.POS_PLATFORM_KEY! : randomBytes(24).toString('hex');

async function call(method: string, path: string, opts: { staff?: string; till?: string; platform?: string; body?: unknown; ip?: string } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.staff ? { authorization: `Bearer ${opts.staff}` } : {}),
      ...(opts.till ? { 'x-till-token': opts.till } : {}),
      ...(opts.platform ? { 'x-platform-key': opts.platform } : {})
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json, code: json?.details?.code as string | undefined, data: json?.data };
}

async function main() {
  console.log('\nverify-signin\n');
  const run = randomUUID().slice(0, 8);
  const shopA = `signin-a-${run}`;
  const shopB = `signin-b-${run}`;
  const shopC = `signin-c-${run}`;
  const ownerEmail = `owner-${run}@sphl.test`;

  const server = EXTERNAL ? null : spawn('npx', ['ts-node', '-T', 'src/server.ts'], {
    cwd: process.cwd(), shell: true, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), DISABLE_BACKGROUND_JOBS: 'true', REQUIRE_SIGN_IN: 'true', PLATFORM_SETUP_KEY: PLATFORM_KEY }
  });
  const stop = () => { if (!server) return; try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ } };
  process.on('exit', stop);
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* starting */ }
    await wait(1000);
  }

  try {
    // ==========================================================================================
    console.log('no sign-in, no till');
    // ==========================================================================================
    let r = await call('GET', '/auth/me');
    eq('nobody signed in: 401, "please sign in" -- no dev user to fall back on', [r.status, r.code], [401, 'NO_STAFF']);
    r = await call('GET', '/shop');
    eq('and no till screen answers either', r.status, 401);

    // ==========================================================================================
    console.log('\nsetting up a shop  (ScaleEzy, with the platform key)');
    // ==========================================================================================
    const newShop = {
      clientId: shopA, shopName: 'SPHL test', gstin: '33AABCS1234M1ZP',
      owner: { name: 'Priya (owner)', email: ownerEmail, phone: `98${run.replace(/\D/g, '').padEnd(8, '7').slice(0, 8)}`, password: 'counter-open-1', pin: '2580' }
    };
    r = await call('POST', '/platform/shops', { body: newShop });
    eq('without the platform key: refused', r.status, 401);
    r = await call('POST', '/platform/shops', { platform: PLATFORM_KEY + 'x', body: newShop });
    eq('with a wrong key: refused', r.status, 401);
    r = await call('POST', '/platform/shops', { platform: PLATFORM_KEY, body: { ...newShop, owner: { ...newShop.owner, password: 'short' } } });
    ok('a short owner password: refused in words', r.status === 400 && /8 characters/.test(r.json?.message ?? ''));
    r = await call('POST', '/platform/shops', { platform: PLATFORM_KEY, body: newShop });
    eq('set up: shop, counter, owner', [r.status, r.data?.counter, r.data?.owner], [201, 'Counter 1', 'Priya (owner)']);
    r = await call('POST', '/platform/shops', { platform: PLATFORM_KEY, body: newShop });
    eq('the same shop again: refused', [r.status, r.code], [409, 'SHOP_EXISTS']);
    eq('the shop has its three roles', (await prisma.role.findMany({ where: { clientId: shopA }, orderBy: { name: 'asc' } })).map(x => x.name), ['CASHIER', 'MANAGER', 'OWNER']);
    await call('POST', '/platform/shops', { platform: PLATFORM_KEY, body: { ...newShop, clientId: shopB, shopName: 'Other shop', owner: { ...newShop.owner, name: 'Other owner', password: 'other-shop-pass', phone: null } } });

    // ==========================================================================================
    console.log('\nopening the till');
    // ==========================================================================================
    r = await call('POST', '/auth/open', { body: { login: ownerEmail, password: 'wrong-password' } });
    eq('a wrong password: refused', [r.status, r.code], [401, 'BAD_LOGIN']);
    const wrongMsg = r.json?.message;
    r = await call('POST', '/auth/open', { body: { login: `nobody-${run}@x.test`, password: 'whatever-1' } });
    eq('an unknown email gets the SAME answer (which emails exist is not given away)', r.json?.message, wrongMsg);

    r = await call('POST', '/auth/open', { body: { login: ownerEmail.toUpperCase(), password: 'counter-open-1' } });
    ok('the same email in another shop with another password: straight to the one it opens', r.data?.shop?.name === 'SPHL test');
    await call('POST', '/platform/shops', { platform: PLATFORM_KEY, body: { ...newShop, clientId: shopC, shopName: 'Third shop', owner: { ...newShop.owner, phone: null } } });
    r = await call('POST', '/auth/open', { body: { login: ownerEmail, password: 'counter-open-1' } });
    ok('the same email AND password in two shops: asked which shop', Array.isArray(r.data?.chooseShop) && r.data.chooseShop.map((x: any) => x.name).sort().join() === 'SPHL test,Third shop', JSON.stringify(r.data));
    // ...but a password only unlocks the shop it belongs to.
    r = await call('POST', '/auth/open', { body: { login: ownerEmail, password: 'other-shop-pass' } });
    ok('...and a password only finds the shop it belongs to', !!r.data?.tillToken && r.data?.shop?.name === 'Other shop');

    r = await call('POST', '/auth/open', { body: { login: ownerEmail, password: 'counter-open-1', shopId: shopA, deviceId: `dev-${run}` } });
    const till = r.data?.tillToken;
    const ownerStaff = r.data?.staffToken;
    ok('the owner opens the till: a till and their own turn at it', !!till && !!ownerStaff && r.data?.shop?.name === 'SPHL test');
    r = await call('POST', '/auth/open', { body: { login: newShop.owner.phone, password: 'counter-open-1' } });
    ok('by phone number too', !!r.data?.tillToken || !!r.data?.chooseShop);
    r = await call('GET', '/auth/me', { staff: ownerStaff });
    eq('signed in as the owner', [r.data?.name, r.data?.clientId], ['Priya (owner)', shopA]);
    ok('recorded: who opened the till', (await prisma.auditLog.count({ where: { clientId: shopA, action: 'till.opened' } })) >= 1);

    // ==========================================================================================
    console.log('\nthe owner adds staff');
    // ==========================================================================================
    r = await call('POST', '/staff', { staff: ownerStaff, body: { name: 'Ravi', role: 'CASHIER', pin: '1111' } });
    ok('a PIN that is easy to guess: refused', r.status === 400 && /harder to guess/.test(r.json?.message ?? ''));
    r = await call('POST', '/staff', { staff: ownerStaff, body: { name: 'Ravi', role: 'CASHIER', pin: '4826' } });
    const ravi = r.data;
    eq('a cashier with a PIN', [r.status, ravi?.roleLabel, ravi?.hasPin, ravi?.hasPassword], [201, 'Cashier', true, false]);
    r = await call('POST', '/staff', { staff: ownerStaff, body: { name: 'Suresh', role: 'MANAGER', pin: '7319', email: `suresh-${run}@sphl.test`, password: 'manager-pass-1' } });
    const suresh = r.data;
    eq('a manager who can open the till', [suresh?.roleLabel, suresh?.hasPassword], ['Manager', true]);
    r = await call('POST', '/staff', { staff: ownerStaff, body: { name: 'Copy', role: 'CASHIER', pin: '5827', email: `suresh-${run}@sphl.test` } });
    eq('the same email twice in a shop: refused', r.status, 409);
    r = await call('POST', '/staff', { staff: ownerStaff, body: { name: 'Meena', role: 'CASHIER', pin: '6042', email: `meena-${run}@sphl.test`, password: 'cashier-pass-1' } });
    const meena = r.data;

    // ==========================================================================================
    console.log('\nwho\'s at the till');
    // ==========================================================================================
    r = await call('GET', '/auth/staff', { till });
    eq('the names on the till', r.data?.staff?.map((p: any) => p.name).sort(), ['Meena', 'Priya (owner)', 'Ravi', 'Suresh']);
    r = await call('GET', '/auth/staff');
    eq('not without the till being open', [r.status, r.code], [401, 'TILL_CLOSED']);
    r = await call('POST', '/auth/switch', { till, body: { userId: ravi.id, pin: '0000' } });
    eq('a wrong PIN: refused', [r.status, r.code], [401, 'BAD_PIN']);
    r = await call('POST', '/auth/switch', { till, body: { userId: ravi.id, pin: '4826' } });
    const raviStaff = r.data?.staffToken;
    ok('Ravi takes the till with his PIN', !!raviStaff && r.data?.person?.name === 'Ravi');

    const shop = await call('GET', '/shop', { staff: raviStaff });
    const item = await prisma.item.create({ data: { clientId: shopA, code: `S-${run}`, name: 'Signin saree', pricePaise: 100000, taxRate: 5 } });
    r = await call('POST', '/sales', { staff: raviStaff, body: {
      onceKey: `signin-${run}-1`, counterId: shop.data.counters[0].id, lines: [{ itemId: item.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: 100000 }]
    } });
    eq('a sale made by Ravi carries Ravi', [r.status, r.data?.sale?.cashier?.name], [201, 'Ravi']);
    r = await call('GET', '/staff', { staff: raviStaff });
    eq('a cashier cannot see or change the staff list', r.status, 403);
    r = await call('POST', '/auth/open', { body: { login: `meena-${run}@sphl.test`, password: 'cashier-pass-1' } });
    eq('a cashier cannot open the till, even with a password', [r.status, r.code], [403, 'CANNOT_OPEN']);
    ok('...and is told who can', /owner or manager opens the till/.test(r.json?.message ?? ''));

    // Five wrong PINs: that person is locked for a while, others are not.
    for (let i = 0; i < 5; i++) await call('POST', '/auth/switch', { till, body: { userId: suresh.id, pin: '0001' } });
    r = await call('POST', '/auth/switch', { till, body: { userId: suresh.id, pin: '7319' } });
    eq('five wrong PINs: locked, even with the right one now', [r.status, r.code], [401, 'LOCKED']);
    ok('...saying how long', /Wait \d+ minute/.test(r.json?.message ?? ''));
    r = await call('POST', '/auth/switch', { till, body: { userId: meena.id, pin: '6042' } });
    ok('another person is not locked out by it', !!r.data?.staffToken);

    // ==========================================================================================
    console.log('\nremoving someone, and the rules that keep a shop running');
    // ==========================================================================================
    r = await call('PATCH', `/staff/${ravi.id}`, { staff: ownerStaff, body: { active: false } });
    eq('the owner removes Ravi', r.data?.active, false);
    r = await call('GET', '/auth/me', { staff: raviStaff });
    eq('Ravi\'s turn ends at once', [r.status, r.code], [401, 'NO_STAFF']);
    r = await call('GET', '/auth/staff', { till });
    ok('and his name leaves the till', !r.data?.staff?.some((p: any) => p.name === 'Ravi'));
    ok('his name stays on the bill he made', (await prisma.sale.findFirst({ where: { clientId: shopA, onceKey: `signin-${run}-1` }, select: { cashier: { select: { name: true } } } }))?.cashier?.name === 'Ravi');
    const me = (await call('GET', '/staff', { staff: ownerStaff })).data.find((p: any) => p.isYou);
    r = await call('PATCH', `/staff/${me.id}`, { staff: ownerStaff, body: { active: false } });
    ok('the owner cannot remove themselves', r.status === 400 && /cannot remove yourself/.test(r.json?.message ?? ''));
    r = await call('PATCH', `/staff/${me.id}`, { staff: ownerStaff, body: { role: 'MANAGER' } });
    ok('...nor leave the shop with no owner', r.status === 400 && /at least one owner/.test(r.json?.message ?? ''));
    r = await call('PATCH', `/staff/${suresh.id}`, { staff: ownerStaff, body: { pin: '8264' } });
    ok('a PIN can be changed', r.status === 200);

    // ==========================================================================================
    console.log('\ntokens that must not work');
    // ==========================================================================================
    const forged = jwt.sign({ typ: 'staff', cid: shopA, tid: 'x', sub: me.id }, 'not-the-secret', { issuer: 'scaleezy-pos' });
    eq('a token signed with another secret', (await call('GET', '/auth/me', { staff: forged })).status, 401);
    eq('the till token used as a person', (await call('GET', '/auth/me', { staff: till })).status, 401);
    const old = jwt.sign({ typ: 'staff', cid: shopA, tid: (jwt.decode(till) as any).tid, sub: me.id, exp: Math.floor(Date.now() / 1000) - 60 }, env.JWT_SECRET, { issuer: 'scaleezy-pos' });
    eq('an expired turn: choose your name again', (await call('GET', '/auth/me', { staff: old })).code, 'NO_STAFF');
    const otherShop = jwt.sign({ typ: 'staff', cid: shopB, tid: (jwt.decode(till) as any).tid, sub: me.id }, env.JWT_SECRET, { issuer: 'scaleezy-pos', expiresIn: '1h' });
    eq('a person of shop A presented as shop B: refused', (await call('GET', '/auth/me', { staff: otherShop })).status, 401);

    // ==========================================================================================
    console.log('\nclosing the till');
    // ==========================================================================================
    r = await call('POST', '/auth/close', { till, staff: ownerStaff });
    ok('closed', r.data?.closed === true);
    r = await call('GET', '/auth/me', { staff: ownerStaff });
    eq('everyone on that device is out at once', [r.status, r.code], [401, 'TILL_CLOSED']);
    eq('and the names are gone', (await call('GET', '/auth/staff', { till })).code, 'TILL_CLOSED');
    ok('and the screen says who closed it, so nobody has to guess', /balu|closed this till/i.test(String(r.json?.message ?? '')), JSON.stringify(r));
    ok('recorded: who closed the till, which is the whole reason the route resolves them',
      (await prisma.auditLog.count({ where: { clientId: shopA, action: 'till.closed' } })) >= 1);

    /*
     * A token naming a till session this database has no row for. It used to answer TILL_CLOSED,
     * which sent the owner to open the till again -- a thing that cannot fix a token signed against
     * other data. Six sign-outs on the test shop said only "closed" and told us nothing.
     */
    const ghost = jwt.sign({ typ: 'staff', cid: shopA, tid: randomUUID(), sub: 'nobody' },
      env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h', issuer: 'scaleezy-pos' });
    r = await call('GET', '/auth/me', { staff: ghost });
    eq('a till session this database never had is told apart from a closed one', [r.status, r.code], [401, 'TILL_UNKNOWN']);

    const t1 = (await call('POST', '/auth/open', { body: { login: ownerEmail, password: 'counter-open-1', shopId: shopA } })).data;
    const t2 = (await call('POST', '/auth/open', { body: { login: `suresh-${run}@sphl.test`, password: 'manager-pass-1' } })).data;
    ok('a manager opens a second till', !!t2?.tillToken);

    // ---- one lost tablet, while the other counters carry on (29 Dec) ----
    const lostId = `lost-tablet-${randomUUID()}`, counterId = `counter-pc-${randomUUID()}`;
    // Opened as /auth/open opens it, without spending this minute's 20 sign-ins.
    const openOn = async (deviceId: string) => {
      const session = await prisma.tillSession.create({ data: { clientId: shopA, openedById: me.id, deviceId } });
      const sign = (claims: object) => jwt.sign({ cid: shopA, tid: session.id, ...claims }, env.JWT_SECRET, { issuer: 'scaleezy-pos', expiresIn: '1h' });
      return { tillToken: sign({ typ: 'till' }), staffToken: sign({ typ: 'staff', sub: me.id }) };
    };
    const lost = await openOn(lostId), counter = await openOn(counterId), lostAgain = await openOn(lostId);
    for (const [t, id] of [[lost, lostId], [counter, counterId]] as const) await call('POST', '/devices/heartbeat', { staff: t.staffToken, body: { deviceId: id, name: 'Test device' } });
    const openNow = async () => Object.fromEntries((await call('GET', '/devices', { staff: counter.staffToken })).data.devices.map((d: any) => [d.id, d.tillOpen]));
    eq('the list says both tills are open', [(await openNow())[lostId], (await openNow())[counterId]], [true, true]);

    const plain = await prisma.user.findFirst({ where: { clientId: shopA, status: 'ACTIVE', deletedAt: null, roles: { none: { role: { permissions: { some: { permission: { key: { in: ['settings:manage', 'day:close'] } } } } } } } }, select: { id: true } });
    if (plain) {
      const theirs = jwt.sign({ typ: 'staff', cid: shopA, tid: (jwt.decode(counter.tillToken) as any).tid, sub: plain.id }, env.JWT_SECRET, { issuer: 'scaleezy-pos', expiresIn: '1h' });
      const no = await call('POST', `/devices/${lostId}/close`, { staff: theirs });
      eq('a cashier cannot close another device', [no.status, no.code], [403, 'NOT_PERMITTED']);
    } else ok('a cashier to test with', false, 'none found in the shop');
    eq('without a sign-in: refused', (await call('POST', `/devices/${lostId}/close`)).status, 401);
    eq('a device nobody knows: not found', (await call('POST', `/devices/${randomUUID()}/close`, { staff: counter.staffToken })).status, 404);
    // A device of another shop, with a till open on it. It must not be found, and must stay open.
    const theirDevice = `other-shop-${randomUUID()}`;
    await prisma.device.create({ data: { id: theirDevice, clientId: shopB, name: 'Next door' } });
    await prisma.tillSession.create({ data: { clientId: shopB, openedById: 'x', deviceId: theirDevice } });
    eq("another shop's device: not found", (await call('POST', `/devices/${theirDevice}/close`, { staff: counter.staffToken })).status, 404);
    eq('and its till is still open', await prisma.tillSession.count({ where: { deviceId: theirDevice, closedAt: null } }), 1);
    ok('none of those refusals closed the tablet', (await call('GET', '/auth/me', { staff: lost.staffToken })).status === 200);

    r = await call('POST', `/devices/${lostId}/close`, { staff: counter.staffToken });
    eq('the owner closes the lost tablet: both times it was opened there', r.data, { closed: 2 });
    for (const [name, t] of [['first', lost], ['second', lostAgain]] as const) {
      eq(`its ${name} sign-in stops at once`, (await call('GET', '/auth/me', { staff: t.staffToken })).code, 'TILL_CLOSED');
      eq(`the names are gone with its ${name} till key`, (await call('GET', '/auth/staff', { till: t.tillToken })).code, 'TILL_CLOSED');
    }
    eq('the counter carries on', (await call('GET', '/auth/me', { staff: counter.staffToken })).status, 200);
    eq('and so does the other till', (await call('GET', '/auth/me', { staff: t2.staffToken })).status, 200);
    eq('the list says only the counter is open', [(await openNow())[lostId], (await openNow())[counterId]], [false, true]);
    eq('pressed twice: nothing left to close, and no error', (await call('POST', `/devices/${lostId}/close`, { staff: counter.staffToken })).data, { closed: 0 });
    const logged = await prisma.auditLog.findMany({ where: { clientId: shopA, action: 'till.closed', subject: 'Test device' } });
    eq('Activity names the device, once', logged.map(l => [l.actorId, (l.detail as any).tills]), [[me.id, 2]]);
    const back = await openOn(lostId);
    eq('found again: opened there afresh, it works', (await call('GET', '/auth/me', { staff: back.staffToken })).status, 200);

    r = await call('POST', '/auth/close-all', { staff: t1.staffToken });
    ok('a lost tablet: close every till of the shop from here', r.data?.closed >= 2);
    eq('the other device is out too', (await call('GET', '/auth/me', { staff: t2.staffToken })).code, 'TILL_CLOSED');
  } finally {
    stop();
    for (const cid of [shopA, shopB, shopC]) {
      await prisma.payment.deleteMany({ where: { clientId: cid } });
      await prisma.saleLine.deleteMany({ where: { sale: { clientId: cid } } });
      await prisma.webhookEvent.deleteMany({ where: { clientId: cid } });
      await prisma.sale.deleteMany({ where: { clientId: cid } });
      await prisma.invoiceSeries.deleteMany({ where: { clientId: cid } });
      await prisma.item.deleteMany({ where: { clientId: cid } });
      await prisma.tillSession.deleteMany({ where: { clientId: cid } });
      await prisma.auditLog.deleteMany({ where: { clientId: cid } });
      await prisma.userRole.deleteMany({ where: { user: { clientId: cid } } });
      await prisma.user.deleteMany({ where: { clientId: cid } });
      await prisma.rolePermission.deleteMany({ where: { role: { clientId: cid } } });
      await prisma.role.deleteMany({ where: { clientId: cid } });
      await prisma.device.deleteMany({ where: { clientId: cid } });
      await prisma.counter.deleteMany({ where: { clientId: cid } });
      await prisma.shopSettings.deleteMany({ where: { clientId: cid } });
    }
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });
