/**
 * verify-phone-notices (29 Dec 2026) -- notices on the owner's or manager's phone.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npm run verify:phone-notices
 *
 * LOCAL ONLY. A stand-in plays the push service on 18320, so no real phone hears anything, and it can be made to fail.
 * With REAL_PUSH_URL and REAL_PUSH_KEY it passes every call on to the real push service's code running on this computer
 * (Google and Apple replaced by a recorder there), so what we believe of that service is checked too.
 * REAL_PUSH_SENT names its recorder's file: then what reached the phone itself is checked as well.
 * Phones sign in and out over real HTTP on a server of this suite's own (4013); the clock is turned by hand.
 */
process.env.PUSH_GATEWAY_URL = 'http://127.0.0.1:18320';
process.env.PUSH_GATEWAY_SECRET_KEY = 'pretend-push-key-for-tests';
import '../config/timezone';
import http from 'http';
import fs from 'fs';
import { spawn, execSync } from 'child_process';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { ensureRoles } from '../services/shop-setup';
import { setShopSwitch } from '../services/module-service/counter.service';
import { look, sendDue, forgetOldNotices } from '../services/phone-notices';

if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) { console.error('Refusing: DATABASE_URL is not on this computer.'); process.exit(2); }

const REAL = process.env.REAL_PUSH_URL;
if (REAL && !/^http:\/\/127\.0\.0\.1:/.test(REAL)) { console.error('Refusing: REAL_PUSH_URL is not on this computer.'); process.exit(2); }

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail: unknown = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}\n          ${JSON.stringify(detail)?.slice(0, 500)}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), { expected, actual });
/** How often this notice reached a phone with this push token; null when no recorder is there to ask. */
const reached = (notice: string, token: string) => process.env.REAL_PUSH_SENT
  ? fs.readFileSync(process.env.REAL_PUSH_SENT, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.message.data.notice === notice && x.token === token).length : null;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (fn: () => unknown, ms = 4000) => { for (let i = 0; i < ms / 50; i++) { if (await fn()) return true; await wait(50); } return false; };

// ---- the stand-in push service
type Push = { ids: string[]; message: any; once?: string };
let pushes: Push[] = [], failWith = 0;
const known = new Map<string, any>();
const stand = http.createServer(async (q, s) => {
  const parts: Buffer[] = []; for await (const c of q) parts.push(c as Buffer);
  const raw = Buffer.concat(parts).toString(), body = raw ? JSON.parse(raw) : undefined;
  const say = (status: number, b: unknown = { ok: true }) => { s.statusCode = status; s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(b)); };
  if (failWith) return say(failWith, { error: 'pretend trouble' });
  if (q.headers['x-api-key'] !== 'pretend-push-key-for-tests') return say(401, { error: 'bad key' });
  if (REAL) {
    const once = q.headers['idempotency-key'] as string | undefined;
    const a = await fetch(REAL + q.url, { method: q.method, body: raw || undefined, headers: { 'X-API-Key': process.env.REAL_PUSH_KEY!, 'Content-Type': 'application/json', ...(once ? { 'Idempotency-Key': once } : {}) } });
    const j = await a.json().catch(() => ({}));
    if (a.status >= 400) { if (q.method === 'DELETE') console.log(`      (the real service answered ${a.status} to ${q.method})`); return say(a.status, j); }
    if (q.method === 'POST' && q.url === '/v1/devices') known.set(body.installation_id, body);
    else if (q.method === 'DELETE') known.delete(q.url!.split('/').pop()!);
    else pushes.push({ ids: body.target.installation_ids, message: body.message, once });
    return say(a.status, j);
  }
  if (q.method === 'POST' && q.url === '/v1/devices') { if (body.bundle_id !== 'com.scaleezy.app') return say(404, { error: 'App is not registered' }); known.set(body.installation_id, body); return say(200); }
  if (q.method === 'DELETE') { known.delete(/^\/v1\/users\/([^/?]+)$/.exec(q.url!)?.[1] ?? ''); return say(200); }
  if (q.url === '/v1/notifications') { pushes.push({ ids: body.target.installation_ids, message: body.message, once: q.headers['idempotency-key'] as string }); return say(202); }
  say(404);
}).listen(18320, '127.0.0.1');

const PORT = 4013, BASE = `http://127.0.0.1:${PORT}/api/v1`;
const portFree = !/:4013 .*LISTENING/.test(execSync('netstat -ano', { encoding: 'utf8' }));
const server = spawn('npx', ['ts-node', '-T', 'src/server.ts'], {
  cwd: process.cwd(), shell: true, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DISABLE_BACKGROUND_JOBS: 'true', REQUIRE_SIGN_IN: 'true' }
});
const stop = () => { try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ } };
process.on('exit', stop);

const PHONE = { 'x-scaleezy-app': 'android', 'x-scaleezy-device': 'phone' };
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j: any = await r.json().catch(() => null);
  return { status: r.status, data: j?.data, message: String(j?.message ?? ''), code: j?.details?.code as string | undefined };
}

async function main() {
  console.log('\nverify-phone-notices\n');
  const run = randomUUID().slice(0, 8), A = `notice-a-${run}`, B = `notice-b-${run}`;
  // Opened again and again on purpose, but under the 20 sign-ins a minute.
  // 10 in the morning, today, by the shop's clock.
  const TEN = new Date(); TEN.setHours(10, 0, 0, 0);
  const plus = (ms: number) => new Date(TEN.getTime() + ms), H = 3_600_000, D = 24 * H;
  const person = async (clientId: string, name: string, role: string) => {
    const roleId = (await ensureRoles(clientId))[role];
    return prisma.user.create({ data: { clientId, name, email: `${name}-${run}-${clientId.slice(7, 8)}@sphl.test`.toLowerCase(), passwordHash: await bcrypt.hash('notice-pass-1', 4), status: 'ACTIVE', roles: { create: { roleId } } } });
  };
  try {
    // A server left over from a stopped run would be tested in place of this code.
    if (!portFree) throw new Error(`Port ${PORT} is already in use: stop that program first.`);
    for (const [clientId, shopName] of [[A, 'Notice A'], [B, 'Notice B']]) await prisma.shopSettings.create({ data: { clientId, shopName } });
    const owner = await person(A, 'Owner', 'OWNER'), manager = await person(A, 'Manager', 'MANAGER'), cashier = await person(A, 'Cashier', 'CASHIER'), otherOwner = await person(B, 'Owner', 'OWNER');
    for (let i = 0; i < 90; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* starting */ } await wait(500); }

    const signIn = async (u: { email: string | null; clientId: string }, deviceId = `phone-${randomUUID()}`) => {
      const r = await call('POST', '/auth/open', { login: u.email, password: 'notice-pass-1', shopId: u.clientId, deviceId }, PHONE);
      if (!r.data) throw new Error(`could not sign in: ${r.message}`);
      return { id: (jwt.decode(r.data.tillToken) as any).tid as string, till: r.data.tillToken as string, staff: r.data.staffToken as string, deviceId };
    };
    type Phone = Awaited<ReturnType<typeof signIn>>;
    const reg = (p: Phone, over: object = {}, headers: Record<string, string> = PHONE) =>
      call('PUT', '/auth/notices', { token: `push-token-${p.id}`, bundleId: 'com.scaleezy.app', ...over }, { 'x-till-token': p.till, ...headers });
    const go = async (now = TEN, shop = A) => { pushes = []; await look(now, shop); await sendDue(now, shop); return pushes; };
    const to = (p: Push | undefined, ...who: Phone[]) => !!p && JSON.stringify([...p.ids].sort()) === JSON.stringify(who.map(w => w.id).sort());
    const row = (key: string, clientId = A) => prisma.phoneNotice.findUnique({ where: { clientId_key: { clientId, key } } });
    const clear = () => prisma.phoneNotice.deleteMany({ where: { clientId: { in: [A, B] } } });

    console.log('switching on');
    const phone = await signIn(owner);
    ok('a phone that never asked: nothing is even looked for', (await go()).length === 0);
    let r = await reg(phone);
    eq('the owner switches notices on', [r.status, r.data], [200, { on: true }]);
    const there = known.get(phone.id);
    ok('registered under the till opening; the push service learns no shop, person or email', there?.user_external_id === phone.id && ![A, owner.id, owner.email!].some(x => JSON.stringify(there).includes(x)), there);
    eq('again at the next start: the same, no error', (await reg(phone)).data, { on: true });
    for (const [name, over, headers, code] of [
      ['a tablet at the counter', {}, { ...PHONE, 'x-scaleezy-device': 'tablet' }, 'NOT_A_PHONE'], ['a browser', {}, {}, 'NOT_A_PHONE'],
      ['no push token', { token: undefined }, PHONE, 'BAD_PUSH_TOKEN'], ['a push token that is not text', { token: { $gt: '' } }, PHONE, 'BAD_PUSH_TOKEN'],
      ['a huge token', { token: 'x'.repeat(5000) }, PHONE, 'BAD_PUSH_TOKEN'], ['a strange app name', { bundleId: '../x' }, PHONE, 'BAD_PUSH_TOKEN']
    ] as [string, object, Record<string, string>, string][]) {
      r = await reg(phone, over, headers);
      ok(`${name}: refused in words`, r.status === 400 && r.code === code && /^[A-Z].*\.$/.test(r.message), r);
    }
    r = await reg(phone, { bundleId: 'com.somebody.else' });
    eq('an app the push service does not know', [r.status, r.code], [409, 'APP_NOT_SET_UP']);
    failWith = 503; r = await reg(phone); failWith = 0;
    ok('the push service is down: try again later, in words', r.status === 503 && r.code === 'TRY_AGAIN' && /try again/i.test(r.message), r);
    eq('no till key: 401', (await call('PUT', '/auth/notices', {}, PHONE)).status, 401);
    eq("a person's sign-in is not a till key: 401", (await call('PUT', '/auth/notices', {}, { ...PHONE, 'x-till-token': phone.staff })).status, 401);

    console.log('\npayments still to check');
    const counter = await prisma.counter.create({ data: { clientId: A, name: 'Counter 1' } });
    const payment = async (createdAt: Date) => {
      const sale = await prisma.sale.create({ data: { clientId: A, counterId: counter.id, invoiceNo: `N-${randomUUID().slice(0, 8)}`, financialYear: '26-27', kind: 'COMPLETE', onceKey: randomUUID(), subtotalPaise: 98765, totalPaise: 98765 } });
      return prisma.payment.create({ data: { clientId: A, saleId: sale.id, method: 'UPI', amountPaise: 98765, status: 'NEEDS_CHECKING', onceKey: randomUUID(), createdAt } });
    };
    await payment(plus(-H));
    eq('taken this morning: not yet a thing to nag about', (await go()).length, 0);
    const old = await payment(plus(-D));
    let p = await go();
    ok('one from yesterday: told', p.length === 1 && to(p[0], phone) && p[0].message.title === 'Payments to check' && p[0].message.body === '1 payment taken before today still needs checking.', p);
    ok('...with no amount, bill number or person in it', !/98765|987|N-|Owner/.test(JSON.stringify({ t: p[0]?.message.title, b: p[0]?.message.body })), p);
    eq('...and what the app needs to know', [p[0]?.message.data.app, p[0]?.message.data.kind, p[0]?.message.data.shop, p[0]?.message.android_channel_id], ['pos', 'payments', A, 'till']);
    eq('the rest of the morning: once', (await go(plus(H))).length, 0);
    await payment(plus(-2 * D));
    p = await go(plus(D)); eq('the next morning, three waiting', p.map(x => x.message.body), ['3 payments taken before today still need checking.']);
    await clear();
    await look(TEN, A); await prisma.payment.updateMany({ where: { clientId: A }, data: { status: 'COLLECTED' } }); pushes = []; await sendDue(TEN, A);
    ok('checked before it left: not sent', pushes.length === 0 && (await prisma.phoneNotice.findFirst({ where: { clientId: A } }))?.status === 'SETTLED');
    await prisma.payment.update({ where: { id: old.id }, data: { status: 'NEEDS_CHECKING' } }); await clear();
    const clock = async (h: number, m = 0) => { const t = new Date(TEN); t.setHours(h, m); await clear(); return (await go(t)).length; };
    eq('at 8:59, 9:00, 11:59 and 12:00', [await clock(8, 59), await clock(9), await clock(11, 59), await clock(12)], [0, 1, 1, 0]);
    await prisma.payment.updateMany({ where: { clientId: A }, data: { status: 'COLLECTED' } }); await clear();

    console.log('\na cash drawer left open');
    const shift = (openedAt: Date, counterId = counter.id) => prisma.shift.create({ data: { clientId: A, counterId, openedAt, openingCashPaise: 50000 } });
    const today = await shift(plus(-H));
    eq("today's own shift: nothing", (await go()).length, 0);
    await prisma.shift.update({ where: { id: today.id }, data: { closedAt: TEN } });   // one open drawer to a counter
    await shift(plus(-15 * H));
    p = await go();
    eq('opened yesterday, never closed: told', p.map(x => [x.message.title, x.message.body]), [['Cash drawer still open', 'Counter 1 was not closed yesterday. Count the cash and close at the counter.']]);
    eq('the rest of the morning, and the morning after: not again', [(await go(plus(H))).length, (await go(plus(D))).length], [0, 0]);
    await clear();
    const names = ['Counter 2', 'Ravi +91 98480 12345', 'Counter 4'];
    for (const [i, name] of names.entries()) await shift(plus(-14 * H + i), (await prisma.counter.create({ data: { clientId: A, name } })).id);
    p = await go();
    ok('four drawers: one notice, a short list', p.length === 1 && p[0].message.body.startsWith('Counter 1, Counter 2 and 2 more were not closed yesterday.'), p);
    await prisma.shift.updateMany({ where: { clientId: A, counter: { name: { in: ['Counter 1', 'Counter 4'] } } }, data: { closedAt: TEN } }); await clear();
    p = await go();
    ok('a phone number in a counter name is left out', p[0]?.message.body.startsWith('Counter 2 and Ravi were'), p);
    await prisma.shift.updateMany({ where: { clientId: A }, data: { closedAt: TEN } }); await clear();

    console.log('\nbills stuck on one device');
    const till = await prisma.device.create({ data: { id: `till-${randomUUID()}`, clientId: A, name: 'Chrome on Windows', counterId: counter.id, pendingCount: 4, pendingOldestAt: plus(-2 * H), lastSeenAt: plus(-H) } });
    eq('two hours: not yet, it may be a short cut', (await go()).length, 0);
    p = await go(plus(2 * H));
    eq('after three: told, naming the counter', p.map(x => x.message.body), ['Counter 1 has 4 bills made without internet. They are only on that device until it is online.']);
    eq('later that day: once', (await go(plus(6 * H))).length, 0);
    eq('at ten at night: no phone rings', (await go(plus(D + 12 * H))).length, 0);
    eq('still there the next day: told again', (await go(plus(D))).length, 1);
    eq('not seen for a week: gone, not stuck', (await go(plus(8 * D))).length, 0);
    await clear(); await look(plus(3 * H), A); await prisma.device.update({ where: { id: till.id }, data: { pendingCount: 0 } }); pushes = []; await sendDue(plus(3 * H), A);
    eq('sent just before: not told', pushes.length, 0);
    await prisma.device.update({ where: { id: till.id }, data: { pendingCount: 1, counterId: null, name: 'Front tablet', pendingOldestAt: plus(-9 * H) } }); await clear();
    eq('one bill, no counter', (await go()).map(x => x.message.body), ['Front tablet has 1 bill made without internet. It is only on that device until it is online.']);

    console.log('\nwho is told');
    const again = async () => { await clear(); return (await go())[0]; };
    const managerPhone = await signIn(manager); await reg(managerPhone);
    ok('a manager with the app too', to(await again(), phone, managerPhone));
    const foreign = await signIn(otherOwner); await reg(foreign);
    ok("never another shop's owner", to(await again(), phone, managerPhone) && (await go(TEN, B)).length === 0);
    eq('a cashier cannot sign in on a phone at all', (await call('POST', '/auth/open', { login: cashier.email, password: 'notice-pass-1', shopId: A }, PHONE)).code, 'CANNOT_OPEN');
    const cashierRole = await prisma.role.findFirstOrThrow({ where: { clientId: A, name: 'CASHIER' } });
    const was = await prisma.userRole.findFirstOrThrow({ where: { userId: manager.id } });
    await prisma.userRole.updateMany({ where: { userId: manager.id }, data: { roleId: cashierRole.id } });
    ok('a manager made a cashier: no longer told', to(await again(), phone));
    await prisma.userRole.updateMany({ where: { userId: manager.id }, data: { roleId: was.roleId } });
    await prisma.user.update({ where: { id: manager.id }, data: { status: 'SUSPENDED' } });
    ok('a manager who left: not told', to(await again(), phone));
    await prisma.user.update({ where: { id: manager.id }, data: { status: 'ACTIVE' } });
    eq('switched off on that phone', (await call('DELETE', '/auth/notices', undefined, { ...PHONE, 'x-till-token': managerPhone.till })).data, { on: false });
    ok('...not told, and the push service forgot it', to(await again(), phone) && !known.has(managerPhone.id));
    // A phone keeps its push token when somebody signs in on it again.
    const token = `push-token-${phone.id}`;
    const second = await signIn(owner, phone.deviceId); await reg(second, { token });
    const told = await again();
    ok('signed in again on the same phone: told once, not twice', to(told, second) && !known.has(phone.id));
    if (process.env.REAL_PUSH_SENT) ok('...and it reached that phone, once', await until(() => reached(told.once!, token) === 1, 8000), reached(told.once!, token));
    const swapped = await signIn(manager, phone.deviceId); await reg(swapped, { token });
    const now = await again();
    ok('the manager signs in on that phone instead: only they are told there', to(now, swapped));
    if (process.env.REAL_PUSH_SENT) ok('...and it reached that phone, once', await until(() => reached(now.once!, token) === 1, 8000), reached(now.once!, token));
    await reg(second, { token }); await call('POST', '/auth/close', {}, { 'x-till-token': swapped.till });
    await until(() => !known.has(swapped.id));
    const back = await again();
    ok('and back again: the owner is told', to(back, second));
    if (process.env.REAL_PUSH_SENT) ok('...and it reached that phone, once', await until(() => reached(back.once!, token) === 1, 8000), reached(back.once!, token));
    await prisma.tillSession.update({ where: { id: second.id }, data: { openedAt: new Date(Date.now() - 31 * D) } });
    ok('an opening past its 30 days: not told', (await again()) === undefined);
    await prisma.tillSession.update({ where: { id: second.id }, data: { openedAt: new Date() } });

    console.log('\na lost phone');
    await reg(managerPhone);
    await call('POST', '/devices/heartbeat', { deviceId: phone.deviceId, name: 'Owner phone' }, { authorization: `Bearer ${second.staff}`, ...PHONE });
    failWith = 503;
    r = await call('POST', `/devices/${phone.deviceId}/close`, {}, { authorization: `Bearer ${managerPhone.staff}` });
    await wait(300); failWith = 0;
    ok('"Close this till" while the push service is down: closed, and never told again', r.data?.closed >= 1 && to(await again(), managerPhone), r);
    eq('its key cannot switch notices back on', (await reg(second)).code, 'TILL_CLOSED');
    await call('POST', '/auth/close', {}, { 'x-till-token': managerPhone.till });
    ok('signing out on the phone: the push service forgets it', await until(() => !known.has(managerPhone.id)) && (await again()) === undefined);
    const third = await signIn(owner); await reg(third); await setShopSwitch(A, true, 'verify');
    ok('POS switched off for the shop: nobody is told', await until(() => !known.has(third.id)) && (await again()) === undefined);
    await setShopSwitch(A, false, 'verify');

    console.log('\nwhen the push service has trouble');
    const live = await signIn(owner); await reg(live); await clear();
    const day = `${TEN.getFullYear()}-${String(TEN.getMonth() + 1).padStart(2, '0')}-${String(TEN.getDate()).padStart(2, '0')}`, key = `bills:${till.id}:${day}`;
    failWith = 503; await go(); failWith = 0;
    let n = await row(key);
    ok('down: kept, and tried again a minute later', n?.status === 'WAITING' && n.attempts === 1 && +n.sendAfter === +plus(60_000) && /503/.test(n.lastError ?? ''), n);
    pushes = []; await sendDue(plus(60_000), A); n = await row(key);
    ok('...sent when it is back, under its own id', n?.status === 'SENT' && n.phones === 1 && pushes.length === 1 && pushes[0].once === n.id, n);
    await clear(); failWith = 401; await go(); failWith = 0;
    eq('our key is refused: kept as well', (await row(key))?.status, 'WAITING');
    await clear(); failWith = 400; await go(); failWith = 0;
    eq('our words are refused: not tried for ever', (await row(key))?.status, 'REFUSED');
    await clear(); await look(TEN, A); pushes = []; await sendDue(plus(11 * H), A);
    ok('never got through by nine in the evening: dropped, no late ring', pushes.length === 0 && (await row(key))?.status === 'LATE');
    await clear(); pushes = []; await Promise.all([1, 2, 3].map(() => look(TEN, A))); await Promise.all([1, 2, 3].map(() => sendDue(TEN, A)));
    eq('three passes at one moment: one notice', pushes.length, 1);

    console.log('\nswitched off, and tidy');
    const { PUSH_GATEWAY_SECRET_KEY } = env; await clear();
    (env as any).PUSH_GATEWAY_SECRET_KEY = undefined;
    eq('without the settings: nothing looked for, written or sent', [await look(TEN, A), await sendDue(TEN, A), await prisma.phoneNotice.count({ where: { clientId: A } })], [0, 0, 0]);
    (env as any).PUSH_GATEWAY_SECRET_KEY = PUSH_GATEWAY_SECRET_KEY;
    await go(); await prisma.phoneNotice.updateMany({ where: { clientId: A }, data: { createdAt: new Date(Date.now() - 15 * D) } }); await forgetOldNotices();
    eq('two weeks later they are gone', await prisma.phoneNotice.count({ where: { clientId: A } }), 0);
  } finally {
    stop(); stand.close();
    const w = { clientId: { in: [A, B] } };
    await prisma.phoneNotice.deleteMany({ where: w }); await prisma.payment.deleteMany({ where: w }); await prisma.sale.deleteMany({ where: w });
    await prisma.shift.deleteMany({ where: w }); await prisma.tillSession.deleteMany({ where: w }); await prisma.device.deleteMany({ where: w }); await prisma.counter.deleteMany({ where: w });
    await prisma.auditLog.deleteMany({ where: w }); await prisma.userRole.deleteMany({ where: { user: w } }); await prisma.user.deleteMany({ where: w });
    await prisma.rolePermission.deleteMany({ where: { role: w } }); await prisma.role.deleteMany({ where: w }); await prisma.shopSettings.deleteMany({ where: w });
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(async e => { console.error(e); stop(); await prisma.$disconnect(); process.exit(1); });
