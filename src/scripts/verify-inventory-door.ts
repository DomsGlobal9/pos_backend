/**
 * verify-inventory-door -- Inventory sets POS up for a client (25 Nov): the same flow as the Boutique switch,
 * for Inventory's own retail clients. Against Inventory's real local server (4036) and its real till keys
 * (Inventory's key file; never printed): shop (b) "pos-e2e-no-boutique" (retail, no boutique) is made on POS;
 * shop (a) (the boutique's, already on POS by hand) is joined. A key pair made here stands in for Inventory's
 * own service key.
 *
 *   npx ts-node --transpile-only src/scripts/verify-inventory-door.ts
 */
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { generateKeyPairSync, sign, randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';

const KEYS = 'C:/Users/HP/AppData/Local/Temp/claude/dfd4850f2e59a5a2/5d24222c-282d-4b53-b59a-879e59097c98/scratchpad/pos-e2e/keys.json';
const dir = mkdtempSync(path.join(tmpdir(), 'pos-door-'));
const inv = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const boutique = generateKeyPairSync('rsa', { modulusLength: 2048 });
writeFileSync(path.join(dir, 'inv.pem'), inv.publicKey.export({ type: 'spki', format: 'pem' }));
writeFileSync(path.join(dir, 'btq.pem'), boutique.publicKey.export({ type: 'spki', format: 'pem' }));
process.env.INVENTORY_PUBLIC_KEY_PATH = path.join(dir, 'inv.pem');
process.env.INVENTORY_KID = 'inv-test-1';
process.env.BOUTIQUE_PUBLIC_KEY_PATH = path.join(dir, 'btq.pem');
process.env.BOUTIQUE_KID = 'btq-test-1';
// Inventory's address for POS's set-up (production has it): the real local server.
process.env.INVENTORY_BASE_URL = 'http://localhost:4036';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };
const eq = (name: string, actual: unknown, expected: unknown) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwtOf = (claims: Record<string, unknown>, o: { key?: any; kid?: string; alg?: string } = {}) => {
  const h = b64({ alg: o.alg ?? 'RS256', typ: 'JWT', kid: o.kid ?? 'inv-test-1' }); const b = b64(claims);
  const sig = o.alg && o.alg !== 'RS256' ? '' : sign('RSA-SHA256', Buffer.from(`${h}.${b}`), o.key ?? inv.privateKey).toString('base64url');
  return `${h}.${b}.${sig}`;
};

async function main() {
  console.log('\nverify-inventory-door\n');
  const keys = JSON.parse(readFileSync(KEYS, 'utf8'));
  const RETAIL = keys.none.clientId as string;          // Inventory shop (b): retail only
  const BOUTIQUE_SHOP = keys.linked.clientId as string;  // Inventory shop (a): the boutique's
  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const apiRoutes = (await import('../routes')).default;
  const { errorHandler, notFoundHandler } = await import('../middleware/error.middleware');
  const { openTill } = await import('../services/auth');
  const { env } = await import('../config/env');
  const { __forgetInventoryKey } = await import('../services/module-service/inventory-door.service');
  const { learnFor } = await import('../services/module-service/links.service');

  const now = () => Math.floor(Date.now() / 1000);
  const claims = (extra: Record<string, unknown> = {}) => ({ iss: 'scaleezy-inventory', aud: 'scaleezy-pos', iat: now(), exp: now() + 300, clientId: RETAIL, scope: ['pos:setup'], onBehalfOf: { userId: 'pa-1', name: 'Inventory platform admin' }, ...extra });
  const pass = (extra: Record<string, unknown> = {}) => jwtOf(claims(extra));

  const app = express(); app.use(express.json()); app.use('/api/v1', apiRoutes); app.use(notFoundHandler); app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const ROOT = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1`;
  const call = async (method: string, p: string, body?: unknown, token: string | null = pass()) => {
    const res = await fetch(`${ROOT}${p}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
  const code = (r: { body: any }) => r.body?.details?.code;

  const run = randomUUID().slice(0, 6);
  const ownerEmail = `retail-owner-${run}@example.test`;
  const enableBody = (extra: Record<string, unknown> = {}) => ({ shopName: 'POS e2e retail', tillKey: keys.none.tillKey, owner: { name: 'Ramesh Kumar', email: ownerEmail }, ...extra });

  // A fresh start for shop (b): whatever an earlier run made for it is taken out of the way (test shops only).
  const oldLinks = await prisma.inventoryLink.findMany({ where: { OR: [{ platformClientId: RETAIL }, { clientId: RETAIL }] }, select: { clientId: true } });
  for (const l of oldLinks) await purgeTestShop(prisma, l.clientId);
  if (await prisma.shopSettings.findUnique({ where: { clientId: RETAIL } })) await purgeTestShop(prisma, RETAIL);

  try {
    console.log('The door, switched off, and passes');
    (env as any).INVENTORY_PUBLIC_KEY_PATH = undefined; __forgetInventoryKey();
    ok('no Inventory key configured: the door says it is not switched on', code(await call('POST', '/from-inventory/pos/enable', enableBody())) === 'DOOR_OFF');
    (env as any).INVENTORY_PUBLIC_KEY_PATH = path.join(dir, 'inv.pem'); __forgetInventoryKey();
    const refused = async (name: string, token: string | null, want: string) => { const r = await call('POST', '/from-inventory/pos/enable', enableBody(), token); ok(name, code(r) === want, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`); };
    await refused('no pass', null, 'NO_PASS');
    await refused('nonsense', 'a.b.c', 'BAD_PASS');
    await refused('signed by another key', jwtOf(claims(), { key: stranger.privateKey }), 'BAD_PASS');
    await refused('an unknown key id', jwtOf(claims(), { kid: 'other' }), 'BAD_PASS');
    await refused('"alg: none"', jwtOf(claims(), { alg: 'none' }), 'BAD_PASS');
    await refused('Inventory\'s pass for CRM (aud scaleezy-crm)', pass({ aud: 'scaleezy-crm' }), 'WRONG_AUDIENCE');
    await refused('another issuer (the Boutique app)', pass({ iss: 'scaleezy-boutique' }), 'WRONG_AUDIENCE');
    await refused('run out', pass({ iat: now() - 900, exp: now() - 600 }), 'PASS_EXPIRED');
    await refused('made to last an hour', pass({ exp: now() + 3600 }), 'PASS_EXPIRED');
    await refused('without the pos:setup scope', pass({ scope: ['crm:customer:view'] }), 'SCOPE_MISSING');
    await refused('naming no shop', pass({ clientId: '' }), 'NO_SHOP');

    console.log('Switching POS on for a retail client');
    ok('no till key: refused, nothing made', code(await call('POST', '/from-inventory/pos/enable', enableBody({ tillKey: '' }))) === 'NO_TILL_KEY' && !(await prisma.shopSettings.findUnique({ where: { clientId: RETAIL } })));
    ok('a key for a different Inventory shop: refused, nothing made', code(await call('POST', '/from-inventory/pos/enable', enableBody({ tillKey: keys.linked.tillKey }))) === 'KEY_FOR_ANOTHER_SHOP' && !(await prisma.shopSettings.findUnique({ where: { clientId: RETAIL } })));
    ok('the first time without the owner: refused, nothing made', code(await call('POST', '/from-inventory/pos/enable', { shopName: 'x', tillKey: keys.none.tillKey })) === 'OWNER_NEEDED' && !(await prisma.shopSettings.findUnique({ where: { clientId: RETAIL } })));
    ok('a bad owner email: refused in words', code(await call('POST', '/from-inventory/pos/enable', enableBody({ owner: { name: 'Ramesh', email: 'not-an-email' } }))) === 'BAD_OWNER');
    const on = await call('POST', '/from-inventory/pos/enable', enableBody());
    ok('switched on: POS made the client\'s shop, under Inventory\'s own shop id', on.status === 201 && on.body.data?.made === true && on.body.data?.shop?.id === RETAIL && on.body.data?.posOn === true, JSON.stringify(on.body).slice(0, 300));
    const link = await prisma.inventoryLink.findUnique({ where: { clientId: RETAIL } });
    ok('...connected with Inventory\'s key, knowing which Inventory shop it is', !!link?.connected && link.platformClientId === RETAIL);
    ok('...with its first counter', (await prisma.counter.count({ where: { clientId: RETAIL } })) === 1);
    ok('...the owner made, no password yet, with a one-time welcome link', on.body.data?.owner?.passwordSet === false && /\/welcome#/.test(on.body.data?.ownerLink ?? ''));
    ok('...and no Boutique part (a retail client)', on.body.data?.boutique === null);
    const again = await call('POST', '/from-inventory/pos/enable', enableBody({ owner: { name: 'Somebody else', email: 'x@example.test' } }));
    ok('switched on again: the same shop, nothing made twice, the owner unchanged', again.status === 200 && again.body.data?.made === false && again.body.data?.owner?.signInWith === ownerEmail
      && (await prisma.user.count({ where: { clientId: RETAIL, deletedAt: null } })) === 1 && (await prisma.counter.count({ where: { clientId: RETAIL } })) === 1);

    console.log('The owner\'s welcome and sign-in');
    const token = (on.body.data.ownerLink as string).split('#')[1];
    ok('...the link shows the shop and the sign-in', (await call('POST', '/auth/welcome/info', { token }, null)).body.data?.signInWith === ownerEmail);
    ok('...the owner chooses a password and PIN', (await call('POST', '/auth/welcome', { token, password: 'retail-pass-77', pin: '5826' }, null)).status === 200);
    ok('...and opens the till at POS\'s address', !!((await openTill({ login: ownerEmail, password: 'retail-pass-77', shopId: RETAIL, deviceId: 'counter-1' })) as any).tillToken);

    console.log('Switched off and on');
    const off = await call('POST', '/from-inventory/pos/disable');
    ok('switched off: POS is off for the shop', off.body.data?.posOn === false);
    ok('...every till closed at once', (await prisma.tillSession.count({ where: { clientId: RETAIL, closedAt: null } })) === 0);
    const noOpen = await openTill({ login: ownerEmail, password: 'retail-pass-77', shopId: RETAIL }).then(() => null, (e: any) => e);
    ok('...no till opens, said plainly', noOpen?.details?.code === 'SWITCHED_OFF', noOpen?.message);
    ok('...switched off twice: no harm', (await call('POST', '/from-inventory/pos/disable')).body.data?.posOn === false);
    ok('...status says off', (await call('GET', '/from-inventory/pos/status')).body.data?.posOn === false);
    ok('...no welcome link handed out while off', (await call('GET', '/from-inventory/pos/status')).body.data?.ownerLink === null);
    const back = await call('POST', '/from-inventory/pos/enable', enableBody());
    ok('switched on again: as it was', back.body.data?.posOn === true && back.body.data?.made === false && back.body.data?.shop?.id === RETAIL);
    ok('...and the owner opens the till again', !!((await openTill({ login: ownerEmail, password: 'retail-pass-77', shopId: RETAIL })) as any).tillToken);

    console.log('A lost password');
    ok('a new link while a password is set needs { reset: true }', code(await call('POST', '/from-inventory/pos/owner-link', {})) === 'PASSWORD_SET');
    const reset = await call('POST', '/from-inventory/pos/owner-link', { reset: true });
    ok('reset: a link, and the old password stops working', /\/welcome#/.test(reset.body.data?.ownerLink ?? '') && (await openTill({ login: ownerEmail, password: 'retail-pass-77', shopId: RETAIL }).then(() => false, () => true)));
    const t2 = (reset.body.data.ownerLink as string).split('#')[1];
    ok('...the owner sets a new one and is back in', (await call('POST', '/auth/welcome', { token: t2, password: 'retail-pass-99', pin: '6159' }, null)).status === 200
      && !!((await openTill({ login: ownerEmail, password: 'retail-pass-99', shopId: RETAIL })) as any).tillToken);
    // 25 Nov (Inventory's key doctor): status says whether the owner disconnected the shop from Inventory in
    // POS, so an automatic key repair leaves that shop alone.
    ok('status says the link to Inventory is connected', (await call('GET', '/from-inventory/pos/status')).body.data?.inventoryLink?.connected === true);
    const { disconnect } = await import('../services/inventory-link/link.service');
    await disconnect({ kind: 'USER', clientId: RETAIL, id: null, name: 'Owner', roles: ['OWNER'], permissions: ['*'] } as any);
    ok('...and, after the owner presses Disconnect in POS, that it is not', (await call('GET', '/from-inventory/pos/status')).body.data?.inventoryLink?.connected === false);
    ok('...a shop never set up has no link to report', (await call('GET', '/from-inventory/pos/status', undefined, pass({ clientId: `nobody-${run}` }))).body.data?.inventoryLink === undefined);
    await call('POST', '/from-inventory/pos/enable', enableBody());
    ok('...ScaleEzy switching POS on again reconnects it, as before', (await prisma.inventoryLink.findUnique({ where: { clientId: RETAIL } }))?.connected === true);
    ok('status for a shop never set up: not on, nothing else',(await call('GET', '/from-inventory/pos/status', undefined, pass({ clientId: `nobody-${run}` }))).body.data?.posOn === false);
    ok('switching off a shop never set up: said so', code(await call('POST', '/from-inventory/pos/disable', undefined, pass({ clientId: `nobody-${run}` }))) === 'NOT_SET_UP');

    console.log('A client already on POS (connected by hand), with a boutique too');
    // That client's POS shop, connected by hand with the real key (as verify-boutique-real makes it).
    const RETAIL_POS = 'pos-boutique-e2e-till';
    if (!(await prisma.shopSettings.findFirst({ where: { clientId: RETAIL_POS } }))) {
      const { createShop } = await import('../services/shop-setup');
      await createShop({ clientId: RETAIL_POS, shopName: 'POS boutique e2e', owner: { name: 'Retail owner', email: `${RETAIL_POS}@example.test`, password: `pw-${randomUUID()}`, pin: '7391' } } as any);
    }
    const { seal } = await import('../utils/credential');
    await prisma.inventoryLink.updateMany({ where: { platformClientId: BOUTIQUE_SHOP, clientId: { not: RETAIL_POS } }, data: { connected: false } });
    await prisma.inventoryLink.upsert({ where: { clientId: RETAIL_POS },
      update: { connected: true, baseUrl: keys.baseUrl, keyCipher: seal(keys.linked.tillKey), keyPrefix: 'e2e', platformClientId: BOUTIQUE_SHOP },
      create: { clientId: RETAIL_POS, connected: true, baseUrl: keys.baseUrl, keyCipher: seal(keys.linked.tillKey), keyPrefix: 'e2e', platformClientId: BOUTIQUE_SHOP } });
    await prisma.shopSettings.update({ where: { clientId: RETAIL_POS }, data: { switchedOffAt: null, switchedOffBy: null } });
    const joinPass = () => pass({ clientId: BOUTIQUE_SHOP });
    const joined = await call('POST', '/from-inventory/pos/enable', { shopName: 'x', tillKey: keys.linked.tillKey }, joinPass());
    const joinedId = joined.body.data?.shop?.id;
    ok('switched on: Inventory\'s switch joins the POS shop already there (no second shop)', joined.status === 200 && joined.body.data?.made === false && !!joinedId && joinedId !== BOUTIQUE_SHOP, JSON.stringify(joined.body).slice(0, 300));
    ok('...its owner, who already signs in, gets no link', joined.body.data?.ownerLink === null);
    await learnFor(joinedId);
    await call('POST', '/from-inventory/pos/disable', undefined, joinPass());
    const btqPass = (() => { const h = b64({ alg: 'RS256', typ: 'JWT', kid: 'btq-test-1' }); const b = b64({ iss: 'scaleezy-boutique', aud: 'scaleezy-pos', iat: now(), exp: now() + 300, tenant: keys.linked.tenant, onBehalfOf: { userId: 'sa', name: 'Boutique super admin', can: ['pos:admin'] } }); return `${h}.${b}.${sign('RSA-SHA256', Buffer.from(`${h}.${b}`), boutique.privateKey).toString('base64url')}`; })();
    const btqOn = await call('POST', '/service/admin/enable', {}, btqPass);
    ok('Inventory switched the shop off: the Boutique switch cannot switch it back on', btqOn.body.data?.posOn === false, JSON.stringify(btqOn.body).slice(0, 300));
    ok('...Inventory\'s switch can', (await call('POST', '/from-inventory/pos/enable', { tillKey: keys.linked.tillKey }, joinPass())).body.data?.posOn === true);

    // =================================================================================================
    console.log('One-switch onboarding (26 Nov): the Console\'s modules, a version, POS-only');
    // =================================================================================================
    const { crmShopOf } = await import('../services/crm/link.service');
    const { applyCrmEvent } = await import('../services/crm/events.service');
    const CONSOLE = `pos-e2e-console-${run}`;
    const cPass = () => pass({ clientId: CONSOLE });
    const cBody = (version: number, modules: string[], extra: Record<string, unknown> = {}) => ({
      clientId: CONSOLE, version, at: new Date().toISOString(), shopName: 'Console Silks', modules,
      owner: { name: 'Anita Rao', email: `anita-${run}@example.test` }, changed: { on: modules, off: [] }, by: 'Console', source: 'console', ...extra
    });
    const on1 = await call('POST', '/from-inventory/pos/enable', cBody(1, ['pos', 'crm']), cPass());
    ok('POS-only (no "inventory" in modules): no till key needed, the shop is made under the client id', on1.status === 201 && on1.body.data?.shop?.id === CONSOLE && on1.body.data?.made === true, JSON.stringify(on1.body).slice(0, 240));
    ok('...with no Inventory link', !(await prisma.inventoryLink.findUnique({ where: { clientId: CONSOLE } })));
    ok('...the owner made with no password, and the welcome emailed or offered', on1.body.data?.owner?.passwordSet === false && /\/welcome#/.test(on1.body.data?.ownerLink ?? ''));
    const st1: any = await prisma.shopSettings.findUnique({ where: { clientId: CONSOLE } });
    ok('...the modules and version remembered', JSON.stringify(st1.platformModules) === JSON.stringify(['pos', 'crm']) && String(st1.platformVersion) === '1' && st1.platformClientId === CONSOLE);
    eq('CRM on: the CRM shop is the client\'s own id, without Inventory', await crmShopOf(CONSOLE), CONSOLE);
    // A customer in this shop, and a CRM event for the client: it reaches the POS-only shop.
    const cust = await prisma.customer.create({ data: { clientId: CONSOLE, phone: `+9197${String(Date.now()).slice(-8)}`, name: 'Console customer' } });
    await prisma.crmCustomerLink.create({ data: { customerId: cust.id, clientId: CONSOLE, crmCustomerId: `crm-${run}`, linkedAt: new Date() } });
    const ev = await applyCrmEvent({ id: `ev-console-${run}`, kind: 'customer.changed', clientId: CONSOLE, payload: { customer: { id: `crm-${run}`, name: 'Console customer renamed', phone: cust.phone } } });
    ok('a CRM change for the client reaches the POS-only shop', ev.applied && /changed/.test(ev.outcome) && (await prisma.customer.findUnique({ where: { id: cust.id } }))?.name === 'Console customer renamed', ev.outcome);
    // CRM (26 Nov): a shop without Inventory can delete a customer in CRM; POS gets customer.removed, erased, with every module's id.
    const gone = await prisma.customer.create({ data: { clientId: CONSOLE, phone: `+9196${String(Date.now()).slice(-8)}`, name: 'To be erased' } });
    await prisma.crmCustomerLink.create({ data: { customerId: gone.id, clientId: CONSOLE, crmCustomerId: `crm-gone-${run}`, linkedAt: new Date() } });
    const er = await applyCrmEvent({ id: `ev-erase-${run}`, kind: 'customer.removed', clientId: CONSOLE, occurredAt: new Date().toISOString(),
      payload: { customerId: `crm-gone-${run}`, erased: true, ids: [{ module: 'crm', id: `crm-gone-${run}` }, { module: 'pos', id: gone.id }] } });
    const goneNow = await prisma.customer.findUnique({ where: { id: gone.id } });
    ok('an erasure from CRM reaches the POS-only shop: the customer is erased here too', /ERASED/.test(er.outcome) && (!goneNow || !!goneNow.deletedAt || goneNow.phone !== gone.phone), er.outcome);

    const same = await call('POST', '/from-inventory/pos/enable', cBody(1, ['pos']), cPass());
    ok('the same version again: { ignored: true }, nothing changed', same.status === 200 && same.body.data?.ignored === true && JSON.stringify(((await prisma.shopSettings.findUnique({ where: { clientId: CONSOLE } })) as any).platformModules) === JSON.stringify(['pos', 'crm']));
    ok('an older version: ignored too', (await call('POST', '/from-inventory/pos/enable', cBody(0, []), cPass())).body.data?.ignored === true);
    const on2 = await call('POST', '/from-inventory/pos/enable', cBody(2, ['pos']), cPass());
    ok('a newer one (CRM taken away): applied', on2.status === 200 && !on2.body.data?.ignored);
    eq('...and nothing goes to CRM any more', await crmShopOf(CONSOLE), null);
    ok('a body naming another client than the pass: refused', code(await call('POST', '/from-inventory/pos/enable', { ...cBody(3, ['pos']), clientId: 'someone-else' }, cPass())) === 'CLIENT_MISMATCH');

    const { listen } = await import('../services/live/live.service');
    const heard: string[] = [];
    const stop = listen(CONSOLE, (topics: any) => heard.push(...(Array.isArray(topics) ? topics : [...(topics?.topics ?? topics ?? [])]).map(String)));
    const off3 = await call('POST', '/from-inventory/pos/disable', { ...cBody(3, ['crm']), changed: { on: [], off: ['pos'] } }, cPass());
    ok('switched off (version 3): POS off', off3.status === 200 && off3.body.data?.posOn === false);
    await new Promise(r => setTimeout(r, 1500));
    ok('...open screens are told at once (live "shop"), so a closed till shows it before its next bill', heard.includes('shop'), JSON.stringify(heard));
    if (typeof stop === 'function') stop();
    await call('POST', '/from-inventory/pos/enable', cBody(4, ['pos', 'crm']), cPass());
    const offStale = await call('POST', '/from-inventory/pos/disable', cBody(3, ['crm']), cPass());
    ok('a late "off" with an older version does not switch it off again', offStale.body.data?.ignored === true && (await prisma.shopSettings.findUnique({ where: { clientId: CONSOLE } }))?.switchedOffAt === null);
    await call('POST', '/from-inventory/pos/disable', cBody(5, ['crm']), cPass());
    eq('while off, no CRM shop (CRM linking stops)', await crmShopOf(CONSOLE), null);

    // Inventory as a module: the till key is needed, and switching off closes Inventory's link too.
    ok('modules with "inventory" but no till key: refused, said', code(await call('POST', '/from-inventory/pos/enable', enableBody({ tillKey: undefined, version: 1, modules: ['pos', 'inventory'] }))) === 'NO_TILL_KEY');
    const inv1 = await call('POST', '/from-inventory/pos/enable', enableBody({ version: 10, modules: ['pos', 'inventory', 'crm'] }));
    ok('with Inventory: linked as before, the modules remembered', inv1.status === 200 && (await prisma.inventoryLink.findUnique({ where: { clientId: RETAIL } }))?.connected === true
      && JSON.stringify(((await prisma.shopSettings.findUnique({ where: { clientId: RETAIL } })) as any).platformModules) === JSON.stringify(['pos', 'inventory', 'crm']));
    const conn = await call('GET', '/from-inventory/pos/connection');
    const keysOf = (r: any) => (r.body.data?.lines ?? []).map((l: any) => l.key);
    ok('the Console\'s status lines: on, owner, till, last bill, sales to Inventory, CRM both ways, WhatsApp', ['on', 'owner', 'till', 'lastBill', 'toInventory', 'toCrm', 'fromCrm', 'whatsapp'].every(k => keysOf(conn).includes(k)), JSON.stringify(keysOf(conn)));
    ok('...each with a state and words', (conn.body.data?.lines ?? []).every((l: any) => ['ok', 'warn', 'bad'].includes(l.state) && typeof l.says === 'string' && l.says.length > 3));
    ok('...the till line says it is linked', (conn.body.data?.lines ?? []).find((l: any) => l.key === 'till')?.state === 'ok');
    await call('POST', '/from-inventory/pos/disable', { version: 11, modules: ['inventory', 'crm'] });
    ok('switched off: the Inventory link is closed too (nothing sent, nothing pulled)', (await prisma.inventoryLink.findUnique({ where: { clientId: RETAIL } }))?.connected === false);
    const connOff = await call('GET', '/from-inventory/pos/connection');
    ok('...and the status says POS is off', (connOff.body.data?.lines ?? []).find((l: any) => l.key === 'on')?.state === 'bad');
    const onAgain = await call('POST', '/from-inventory/pos/enable', enableBody({ version: 12, modules: ['pos', 'inventory', 'crm'] }));
    ok('on again with the till key: linked again', onAgain.body.data?.posOn === true && (await prisma.inventoryLink.findUnique({ where: { clientId: RETAIL } }))?.connected === true);
    // CRM taken away while Inventory stays: CRM's changes stop reaching this till too, as its customers stop going to CRM.
    await call('POST', '/from-inventory/pos/enable', enableBody({ version: 13, modules: ['pos', 'inventory'] }));
    const crmOff = await applyCrmEvent({ id: `ev-crm-off-${run}`, kind: 'customer.changed', clientId: RETAIL, payload: { customer: { id: `nobody-${run}` } } });
    ok('Inventory on, CRM off: a CRM change for the client does not reach this till', !crmOff.outcome.includes(`${RETAIL}:`), crmOff.outcome);
    eq('...and nothing goes to CRM either', await crmShopOf(RETAIL), null);
    await call('POST', '/from-inventory/pos/enable', enableBody({ version: 14, modules: ['pos', 'inventory', 'crm'] }));
    const crmOn = await applyCrmEvent({ id: `ev-crm-on-${run}`, kind: 'customer.changed', clientId: RETAIL, payload: { customer: { id: `nobody-${run}` } } });
    ok('CRM on again: CRM\'s changes reach it again', crmOn.outcome.includes(`${RETAIL}:`), crmOn.outcome);
    const posOnly = await call('GET', '/from-inventory/pos/connection', undefined, cPass());
    ok('a POS-only client\'s till line: items are added in POS', /POS only/.test((posOnly.body.data?.lines ?? []).find((l: any) => l.key === 'till')?.says ?? ''));
    // The Boutique super admin's path (26 Nov): Inventory forwards the same body with 'boutique' in the modules.
    const BTQ = `pos-e2e-btqos-${run}`;
    const bq = await call('POST', '/from-inventory/pos/enable', { clientId: BTQ, version: 1, shopName: 'Boutique on one switch', modules: ['pos', 'boutique', 'crm'], owner: { name: 'Swathi', email: `btq-${run}@example.test` }, by: { userId: 'boutique-app', name: 'Asha (Boutique)' }, source: 'boutique-api' }, pass({ clientId: BTQ }));
    ok('a boutique from the Boutique super admin (no Inventory): made, no till key', bq.status === 201 && bq.body.data?.made === true, JSON.stringify(bq.body).slice(0, 200));
    const { forTill } = await import('../services/shop');
    const { ownerActor } = await import('../services/module-service/counter.service');
    ok('...its screens know it is boutique-run (they name the Boutique app, not Inventory)', (await forTill(ownerActor(BTQ, 'test'))).boutiqueRun === true);
    eq('...CRM by the client id', await crmShopOf(BTQ), BTQ);
    await purgeTestShop(prisma, BTQ).catch(() => {});
    await purgeTestShop(prisma, CONSOLE).catch(() => {});
  } finally {
    srv.close();
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

/** Test shops only: everything one shop has, removed, so the next run starts fresh. */
async function purgeTestShop(prisma: any, clientId: string) {
  if (!/^pos-e2e-|^btq-|^pos-no-/.test(clientId)) throw new Error(`Refusing to remove ${clientId}: not a test shop.`);
  const del = async (model: string, where: any) => { try { await prisma[model].deleteMany({ where }); } catch { /* not every shop has every table */ } };
  await del('tillSession', { clientId });
  await del('auditLog', { clientId });
  await del('webhookEvent', { clientId });
  await del('moduleLink', { clientId });
  await del('crmCustomerLink', { clientId });
  await del('customer', { clientId });
  await del('user', { clientId });
  await del('item', { clientId });
  await del('counter', { clientId });
  await del('inventoryLink', { clientId });
  await del('invoiceSeries', { clientId });
  await del('rolePermission', { role: { clientId } });
  await del('role', { clientId });
  await del('shopSettings', { clientId });
}

main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
