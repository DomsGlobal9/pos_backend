/**
 * verify-whatsapp-link -- linking the shop's own WhatsApp from POS (25 Nov). Local only.
 *
 *   npx ts-node --transpile-only src/scripts/verify-whatsapp-link.ts [real-key-file]
 *
 * Part 1, a stand-in for the WhatsApp service (so a CODE is never asked of WhatsApp for a made-up number,
 * which would notify a real phone): who may link, QR and code answers, a bad phone, the limits, the service
 * refusing or down, nothing stored, no-store, and screens told when the number connects.
 * Part 2, when a key file is given: the REAL local service on 18081 and its engine, QR only, with a throwaway
 * shop id (pos-wa-*), then unlinked. Tell the sales session the id so it can clear it.
 */
import { createServer, type IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { createHmac, randomUUID } from 'crypto';
import { readFileSync } from 'fs';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };
const bodyOf = (req: IncomingMessage) => new Promise<string>(r => { let s = ''; req.on('data', c => (s += c)); req.on('end', () => r(s)); });

const STAND_KEY = 'standin-module-key-0123456789abcdef';
const QR = `data:image/png;base64,${'Q'.repeat(40)}${randomUUID().replace(/-/g, '')}`;
const CODE = 'ABCD-EFGH';

async function main() {
  console.log('\nverify-whatsapp-link\n');
  const run = randomUUID().slice(0, 6);
  const SHOP = `pos-wa-${run}`;
  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const apiRoutes = (await import('../routes')).default;
  const { errorHandler, notFoundHandler } = await import('../middleware/error.middleware');
  const { __resetWhatsAppLimits, phoneForLink } = await import('../services/receipt-send/whatsapp-link.service');
  const { forgetAccounts } = await import('../services/receipt-send/receipt-send.service');
  const { handleWhatsAppEvent } = await import('../services/receipt-send');
  const { listen } = await import('../services/live');

  // ---- the stand-in service ----
  const seen: { method: string; path: string; body: string }[] = [];
  let mode: 'ok' | 'forbidden' | 'broken' = 'ok';
  let accountStatus = 'NOT_LINKED';
  const stand = createServer(async (req, res) => {
    const body = await bodyOf(req);
    seen.push({ method: req.method!, path: req.url!, body });
    const send = (status: number, o: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers['x-module-key'] !== STAND_KEY) return send(401, { message: 'bad key' });
    if (mode === 'forbidden') return send(403, { message: 'This module may not manage this shop’s WhatsApp.' });
    if (mode === 'broken') return send(500, { message: 'engine exploded: stack trace here' });
    if (req.method === 'GET') return send(200, { status: accountStatus, phone: accountStatus === 'CONNECTED' ? '••••4321' : null, linkedAt: null, lastSeenAt: null });
    if (req.url!.endsWith('/link')) {
      const b = JSON.parse(body || '{}');
      accountStatus = 'LINKING';
      return send(200, b.method === 'code' ? { status: 'LINKING', pairingCode: CODE } : { status: 'LINKING', qr: QR });
    }
    if (req.url!.endsWith('/disconnect')) { accountStatus = 'LOGGED_OUT'; return send(200, { status: 'LOGGED_OUT', phone: null }); }
    send(404, {});
  });
  stand.listen(0, '127.0.0.1'); await new Promise(r => stand.once('listening', r));
  const STAND_URL = `http://127.0.0.1:${(stand.address() as AddressInfo).port}`;

  // ---- POS's routes, in process, with the person set by a test header ----
  const people: Record<string, any> = {
    owner: { kind: 'USER', clientId: SHOP, id: null, name: 'Owner', roles: ['OWNER'], permissions: [] },
    manager: { kind: 'USER', clientId: SHOP, id: null, name: 'Manager', roles: ['MANAGER'], permissions: ['sale:create', 'day:close'] },
    cashier: { kind: 'USER', clientId: SHOP, id: null, name: 'Cashier', roles: ['CASHIER'], permissions: ['sale:create'] }
  };
  const { PERMISSIONS } = await import('../types/actor');
  people.manager.permissions = [PERMISSIONS.SELL, PERMISSIONS.CLOSE_DAY];
  people.cashier.permissions = [PERMISSIONS.SELL];
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { const who = req.headers['x-test-person']; if (typeof who === 'string') (req as any).actor = people[who]; next(); });
  app.use('/api/v1', apiRoutes); app.use(notFoundHandler); app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const ROOT = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1`;
  const call = async (who: string, method: string, p: string, body?: unknown) => {
    const res = await fetch(`${ROOT}${p}`, { method, headers: { 'content-type': 'application/json', 'x-test-person': who }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any, cache: res.headers.get('cache-control') };
  };
  const code = (r: { body: any }) => r.body?.details?.code;
  const plain = (r: { body: any }) => typeof r.body?.message === 'string' && !/stack|exploded|ECONN|fetch failed|undefined/i.test(r.body.message);
  const useService = (url: string | null, key = STAND_KEY) => {
    if (url) { process.env.WHATSAPP_SERVICE_URL = url; process.env.WHATSAPP_SERVICE_KEY = key; } else { delete process.env.WHATSAPP_SERVICE_URL; delete process.env.WHATSAPP_SERVICE_KEY; }
    delete process.env.WHATSAPP_MODULE_KEY;
    forgetAccounts(); __resetWhatsAppLimits();
  };

  try {
    console.log('Part 1: against a stand-in service');
    useService(STAND_URL);

    console.log('Who may link');
    // The owner's word (25 Nov): every person at the till may link, cashiers too.
    const cs = await call('cashier', 'GET', '/shop/whatsapp');
    ok('a cashier sees the state, and may link', cs.status === 200 && cs.body.data?.configured === true && cs.body.data?.mayLink === true && cs.body.data?.account?.status === 'NOT_LINKED');
    const cl = await call('cashier', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('a cashier gets the QR', cl.status === 200 && cl.body.data?.qr === QR, JSON.stringify(cl.body).slice(0, 120));
    ok('...and it is in the activity log with the cashier\'s name', !!(await prisma.auditLog.findFirst({ where: { clientId: SHOP, action: 'whatsapp.link_started', actorName: 'Cashier' } })));
    people.system = { kind: 'SYSTEM', clientId: SHOP, id: null, name: 'Background', roles: [], permissions: [] };
    const before = seen.length;
    const sy = await call('system', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('no person (a background job or a pass): 403, and the service never asked', sy.status === 403 && code(sy) === 'NOT_PERMITTED' && seen.length === before);
    __resetWhatsAppLimits();

    console.log('A QR');
    const shopNews: string[][] = [];
    const stop = listen(SHOP, topics => shopNews.push(topics));
    const q = await call('manager', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('a manager gets the QR as an image, and when to fetch a fresh one (18 s)', q.status === 200 && q.body.data?.qr === QR && q.body.data?.refreshInSeconds === 18 && q.body.data?.status === 'LINKING', JSON.stringify(q.body).slice(0, 160));
    ok('...asked as { method: "qr" }, with POS\'s module key', JSON.parse(seen[seen.length - 1].body).method === 'qr');
    ok('...the answer is marked no-store', q.cache === 'no-store');
    await new Promise(r => setTimeout(r, 400));
    ok('...and fetching a QR does not make every open screen redraw', shopNews.length === 0, JSON.stringify(shopNews));
    const audit = await prisma.auditLog.findMany({ where: { clientId: SHOP, action: 'whatsapp.link_started' } });
    ok('the activity log says linking started, by QR', audit.some(a => (a.detail as any)?.method === 'qr'));
    ok('...and holds neither the QR nor any code', !JSON.stringify(audit).includes(QR.slice(30, 60)) && !JSON.stringify(audit).includes(CODE));

    console.log('A code');
    for (const bad of ['12345', '+1 415 555 0100', 'call me', '55555 55555']) {
      const n = seen.length;
      const r = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'code', phone: bad });
      ok(`"${bad}": refused in one sentence, the service never asked`, r.status === 400 && code(r) === 'BAD_PHONE' && plain(r) && seen.length === n);
    }
    ok('a code with no number at all: refused', code(await call('owner', 'POST', '/shop/whatsapp/link', { method: 'code' })) === 'BAD_PHONE');
    ok('numbers written the usual ways are understood', ['98765 43210', '+91 98765-43210', '098765 43210', '919876543210', '+91 098765 43210'].every(p => phoneForLink(p) === '919876543210'));
    __resetWhatsAppLimits();
    const c = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'code', phone: '098765 43210' });
    ok('a good number: the 8-letter code comes back, no QR', c.status === 200 && c.body.data?.pairingCode === CODE && c.body.data?.qr === null && c.body.data?.refreshInSeconds === null);
    ok('...the service was asked with 91 and ten digits', JSON.parse(seen[seen.length - 1].body).phone === '919876543210');
    ok('...no-store here too', c.cache === 'no-store');
    ok('an unknown method is refused', code(await call('owner', 'POST', '/shop/whatsapp/link', { method: 'sms' })) === 'BAD_METHOD');

    console.log('The limits');
    __resetWhatsAppLimits();
    const qrs = [];
    for (let i = 0; i < 7; i++) qrs.push(await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' }));
    ok('six link requests a minute go through (a QR every 18 s needs about four)', qrs.slice(0, 6).every(r => r.status === 200));
    ok('...the seventh is refused, plainly', qrs[6].status === 409 && code(qrs[6]) === 'TOO_MANY' && plain(qrs[6]));
    __resetWhatsAppLimits();
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await call('owner', 'POST', '/shop/whatsapp/link', { method: 'code', phone: '9876543210' }));
    ok('three codes in ten minutes, then "use the QR instead"', codes.slice(0, 3).every(r => r.status === 200) && code(codes[3]) === 'TOO_MANY' && /QR/.test(codes[3].body.message));

    console.log('Status while linking');
    accountStatus = 'CONNECTED';
    const cached = await call('owner', 'GET', '/shop/whatsapp');
    const fresh = await call('owner', 'GET', '/shop/whatsapp?fresh=1');
    ok('the screen polling with fresh=1 sees Connected at once', fresh.body.data?.account?.status === 'CONNECTED' && fresh.body.data?.account?.phone === '••••4321', JSON.stringify(cached.body.data?.account));
    ok('...only the last four digits ever come back', !/\d{5,}/.test(JSON.stringify(fresh.body.data?.account)));


    console.log('The number connects: every open screen hears it');
    process.env.WHATSAPP_WEBHOOK_SECRET = 'test-webhook-secret-0123456789';
    const ev = Buffer.from(JSON.stringify({ id: `ev-${run}`, type: 'account.connected', data: { clientId: SHOP, status: 'CONNECTED' } }));
    shopNews.length = 0;
    const st = await handleWhatsAppEvent(ev, `sha256=${createHmac('sha256', process.env.WHATSAPP_WEBHOOK_SECRET).update(ev).digest('hex')}`);
    await new Promise(r => setTimeout(r, 400));
    ok('the service\'s "connected" event makes the shop\'s screens look again', st === 204 && shopNews.some(t => t.includes('shop')), JSON.stringify(shopNews));
    stop();

    console.log('Unlink');
    const n2 = seen.length;
    const u = await call('owner', 'POST', '/shop/whatsapp/unlink');
    ok('unlinking: the service is told, the new state comes back', u.status === 200 && seen.slice(n2).some(x => x.path.endsWith('/disconnect')) && u.body.data?.account?.status === 'LOGGED_OUT');
    ok('...in the activity log', (await prisma.auditLog.count({ where: { clientId: SHOP, action: 'whatsapp.unlinked' } })) === 1);

    console.log('When the service says no, or is not there');
    mode = 'forbidden'; __resetWhatsAppLimits();
    const f = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('the service refuses POS: one plain sentence, not its own words', code(f) === 'NOT_ALLOWED_BY_SERVICE' && plain(f) && !/module may not/.test(f.body.message));
    mode = 'broken';
    const b = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('the service breaks: 503, "could not be reached", no stack trace', b.status === 503 && code(b) === 'WHATSAPP_DOWN' && plain(b), JSON.stringify(b.body));
    mode = 'ok';
    useService('http://127.0.0.1:9');
    const d = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('the service is down: the same plain sentence', d.status === 503 && code(d) === 'WHATSAPP_DOWN' && plain(d));
    ok('...and the status says "could not be checked" rather than failing', (await call('owner', 'GET', '/shop/whatsapp')).body.data?.account === null);
    useService(null);
    const off = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
    ok('WhatsApp not switched on for this POS: said so', off.status === 409 && code(off) === 'WHATSAPP_OFF' && plain(off));
    ok('...and the screen is told it is not configured', (await call('owner', 'GET', '/shop/whatsapp')).body.data?.configured === false);

    // ---- Part 2: the real local service ----
    const keyFile = process.argv[2];
    if (keyFile) {
      console.log(`\nPart 2: the REAL local WhatsApp service (shop id ${SHOP}, QR only)`);
      const realKey = readFileSync(keyFile, 'utf8').trim();
      useService('http://localhost:18081', realKey);
      const s0 = await call('owner', 'GET', '/shop/whatsapp?fresh=1');
      ok('status of a new shop: not linked', s0.body.data?.account?.status === 'NOT_LINKED', JSON.stringify(s0.body.data?.account));
      const t0 = Date.now();
      const rq = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
      ok('a real QR from the real engine', rq.status === 200 && rq.body.data?.status === 'LINKING' && /^data:image\/png;base64,/.test(rq.body.data?.qr ?? ''), `${rq.status} ${JSON.stringify(rq.body).slice(0, 160)}`);
      console.log(`      (took ${Date.now() - t0} ms)`);
      const rq2 = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
      ok('asked again while linking: a fresh QR, still linking', rq2.status === 200 && rq2.body.data?.status === 'LINKING' && /^data:image\/png/.test(rq2.body.data?.qr ?? ''));
      ok('status, fresh: linking', (await call('owner', 'GET', '/shop/whatsapp?fresh=1')).body.data?.account?.status === 'LINKING');
      const ru = await call('owner', 'POST', '/shop/whatsapp/unlink');
      ok('unlinked: the real service says logged out (or not linked)', ru.status === 200 && ['LOGGED_OUT', 'NOT_LINKED'].includes(ru.body.data?.account?.status), JSON.stringify(ru.body.data?.account));
      useService('http://localhost:18081', 'wrong-key-0123456789-0123456789-xx');
      const rw = await call('owner', 'POST', '/shop/whatsapp/link', { method: 'qr' });
      ok('a wrong key against the real service: one plain sentence', code(rw) === 'NOT_ALLOWED_BY_SERVICE' && plain(rw), JSON.stringify(rw.body));
    } else console.log('\n(Part 2 skipped: no key file given)');
  } catch (e) {
    ok('the run finished', false, (e as Error).stack);
  } finally {
    await prisma.auditLog.deleteMany({ where: { clientId: SHOP } });
    srv.close(); stand.close();
    await prisma.$disconnect();
    console.log(`\n${passed} passed, ${failed} failed  (throwaway shop id: ${SHOP})`);
    process.exit(failed ? 1 : 0);
  }
}
main();
