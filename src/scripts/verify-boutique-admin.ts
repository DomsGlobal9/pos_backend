/**
 * verify-boutique-admin -- the Boutique super admin switches POS on and off for a boutique client (25 Nov).
 *
 * Against Inventory's real local server (4036), with the boutique test shop "pos-boutique-e2e" and its real
 * till key (from Inventory's key file; never printed) standing in for the answer of Inventory's coming
 * POST /pos/v1/boutique-till-key. Two kinds of client:
 *   A. a boutique only: POS makes its shop, connects it, the owner's welcome link, sign-in at POS's address;
 *   B. the same Inventory shop already on POS (retail too): the Boutique counter joins that shop.
 *
 *   npx ts-node --transpile-only src/scripts/verify-boutique-admin.ts
 */
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { generateKeyPairSync, sign, randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';

const KEYS = 'C:/Users/HP/AppData/Local/Temp/claude/dfd4850f2e59a5a2/5d24222c-282d-4b53-b59a-879e59097c98/scratchpad/pos-e2e/keys.json';
const RETAIL_POS = 'pos-boutique-e2e-till';   // client B's existing POS shop on that Inventory shop

const dir = mkdtempSync(path.join(tmpdir(), 'pos-admin-'));
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
writeFileSync(path.join(dir, 'pub.pem'), pair.publicKey.export({ type: 'spki', format: 'pem' }));
process.env.BOUTIQUE_PUBLIC_KEY_PATH = path.join(dir, 'pub.pem');
process.env.BOUTIQUE_KID = 'boutique-admin-test';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function main() {
  console.log('\nverify-boutique-admin\n');
  const keys = JSON.parse(readFileSync(KEYS, 'utf8'));
  const TENANT = keys.linked.tenant as string;
  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const apiRoutes = (await import('../routes')).default;
  const { errorHandler, notFoundHandler } = await import('../middleware/error.middleware');
  const { useAskInventory } = await import('../services/module-service/counter.service');
  const { learnFor } = await import('../services/module-service/links.service');
  const { openTill } = await import('../services/auth');
  const { seal } = await import('../utils/credential');
  const { badRequest } = await import('../utils/httpError');
  const { createShop } = await import('../services/shop-setup');

  const passFor = (who: Record<string, unknown>, claims: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const h = b64({ alg: 'RS256', typ: 'JWT', kid: 'boutique-admin-test' });
    const b = b64({ iss: 'scaleezy-boutique', aud: 'scaleezy-pos', iat: now, exp: now + 300, tenant: TENANT, onBehalfOf: { userId: 'sa-1', name: 'Boutique super admin', can: ['pos:admin'], ...who }, ...claims });
    return `${h}.${b}.${sign('RSA-SHA256', Buffer.from(`${h}.${b}`), pair.privateKey).toString('base64url')}`;
  };
  const adminPass = () => passFor({});

  const app = express(); app.use(express.json()); app.use('/api/v1', apiRoutes); app.use(notFoundHandler); app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const ROOT = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1`;
  const call = async (method: string, p: string, body?: unknown, pass: string | null = adminPass()) => {
    const res = await fetch(`${ROOT}${p}`, { method, headers: { 'content-type': 'application/json', ...(pass ? { authorization: `Bearer ${pass}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };

  // Inventory's coming answer, standing in: its real key for the boutique's shop.
  let inventorySays: 'KEY' | 'NOT_LINKED' = 'KEY';
  useAskInventory(async () => {
    if (inventorySays === 'NOT_LINKED') throw badRequest('This boutique is not linked to a ScaleEzy shop yet. Link it to ScaleEzy first, then switch POS on.', { code: 'BOUTIQUE_NOT_LINKED' });
    return { clientId: keys.linked.clientId, shopName: 'POS E2E Boutique', tillKey: keys.linked.tillKey, baseUrl: keys.baseUrl };
  });

  const run = randomUUID().slice(0, 6);
  const ownerEmail = `boutique-owner-${run}@example.test`;
  const btqShop = `btq-${keys.linked.clientId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
  // A boutique only (A): the retail POS shop on that Inventory shop steps aside for now; anything an earlier run made goes.

  // ...and it no longer counts as this Inventory shop's (a POS shop that was, even disconnected, would be joined: right in life, not for case A).
  await prisma.inventoryLink.updateMany({ where: { platformClientId: keys.linked.clientId }, data: { connected: false, platformClientId: null } });
  await prisma.moduleLink.deleteMany({ where: { tenant: TENANT } });
  // The shop an earlier run made for the boutique is removed (a test shop only), so case A makes it afresh.
  for (const [model, where] of [['tillSession', { clientId: btqShop }], ['auditLog', { clientId: btqShop }], ['webhookEvent', { clientId: btqShop }], ['moduleLink', { clientId: btqShop }], ['user', { clientId: btqShop }], ['item', { clientId: btqShop }], ['counter', { clientId: btqShop }], ['inventoryLink', { clientId: btqShop }], ['invoiceSeries', { clientId: btqShop }], ['rolePermission', { role: { clientId: btqShop } }], ['role', { clientId: btqShop }], ['shopSettings', { clientId: btqShop }]] as const) {
    try { await (prisma as any)[model].deleteMany({ where }); } catch { /* not every shop has every table */ }
  }

  try {
    console.log('Who may switch it');
    ok('a boutique manager cannot switch POS on (super admin only)', (await call('POST', '/service/admin/enable', { owner: { name: 'X', email: ownerEmail } }, passFor({ can: ['pos:sell', 'pos:manager'] }))).body.details?.code === 'ADMIN_ONLY');
    ok('no pass: refused', (await call('POST', '/service/admin/enable', {}, null)).status === 401);
    ok('status before: not on', (await call('GET', '/service/admin/status')).body.data?.enabled === false);

    console.log('A. A boutique only: POS made for it');
    inventorySays = 'NOT_LINKED';
    const notLinked = await call('POST', '/service/admin/enable', { owner: { name: 'Swathy Reddy', email: ownerEmail } });
    ok('a boutique not linked to ScaleEzy yet: refused in words, nothing made', notLinked.body.details?.code === 'BOUTIQUE_NOT_LINKED' && !(await prisma.moduleLink.findFirst({ where: { tenant: TENANT } })), JSON.stringify(notLinked.body));
    inventorySays = 'KEY';
    const noOwner = await call('POST', '/service/admin/enable', {});
    ok('the first time, the owner is needed (name and email or phone)', noOwner.body.details?.code === 'OWNER_NEEDED', JSON.stringify(noOwner.body));
    const on = await call('POST', '/service/admin/enable', { owner: { name: 'Swathy Reddy', email: ownerEmail, phone: '9000000077' } });
    ok('switched on: POS made the boutique\'s shop', on.status === 201 && on.body.data?.enabled === true && on.body.data?.shop?.id === btqShop && on.body.data?.boutique?.madeForBoutique === true, JSON.stringify(on.body).slice(0, 400));
    ok('...connected to the boutique\'s Inventory shop with the real key', !!(await prisma.inventoryLink.findFirst({ where: { clientId: btqShop, connected: true } })));
    ok('...with its Boutique counter', on.body.data?.boutique?.counter === 'Boutique counter');
    ok('...the owner, with no password yet, and a one-time welcome link', on.body.data?.owner?.passwordSet === false && /\/welcome#/.test(on.body.data?.ownerLink ?? ''));
    ok('...and POS\'s own address to sign in at', typeof on.body.data?.posAddress === 'string' && on.body.data.posAddress.startsWith('http'));
    const items = await prisma.item.count({ where: { clientId: btqShop, active: true } });
    ok('...the boutique\'s items reach the new shop from Inventory', items >= 3, String(items));

    const again = await call('POST', '/service/admin/enable', { owner: { name: 'Someone else', email: 'other@example.test' } });
    ok('switched on again: the same shop, nothing made twice', again.status === 200 && again.body.data?.shop?.id === btqShop && again.body.data?.made === false
      && (await prisma.user.count({ where: { clientId: btqShop, deletedAt: null } })) === 1);

    console.log('The owner\'s welcome');
    const token = (on.body.data.ownerLink as string).split('#')[1];
    const info = await call('POST', '/auth/welcome/info', { token }, null);
    ok('the link shows whose shop and what they sign in with', info.body.data?.shop?.name && info.body.data?.signInWith === ownerEmail, JSON.stringify(info.body));
    ok('a weak password is refused', (await call('POST', '/auth/welcome', { token, password: 'short', pin: '4826' }, null)).body.details?.code === 'WEAK_PASSWORD');
    ok('a PIN like 1234 is refused', (await call('POST', '/auth/welcome', { token, password: 'boutique-pass-77', pin: '1234' }, null)).status === 400);
    const set = await call('POST', '/auth/welcome', { token, password: 'boutique-pass-77', pin: '4826' }, null);
    ok('the owner chooses a password and PIN', set.status === 200 && set.body.data?.shopId === btqShop, JSON.stringify(set.body));
    ok('the link cannot be used twice', (await call('POST', '/auth/welcome', { token, password: 'another-pass-88', pin: '5937' }, null)).body.details?.code === 'LINK_USED');
    const opened: any = await openTill({ login: ownerEmail, password: 'boutique-pass-77', shopId: btqShop, deviceId: 'counter-1' });
    ok('the owner signs in at POS\'s address and opens the till', !!opened.tillToken);
    ok('the next switch-on gives no link (the password is set)', (await call('POST', '/service/admin/enable', {})).body.data?.ownerLink === null);

    console.log('Switched off, and on again');
    const off = await call('POST', '/service/admin/disable');
    ok('switched off', off.status === 200 && off.body.data?.enabled === false && off.body.data?.posOn === false);
    ok('...every till of the boutique closes at once', (await prisma.tillSession.count({ where: { clientId: btqShop, closedAt: null } })) === 0);
    const refused = await openTill({ login: ownerEmail, password: 'boutique-pass-77', shopId: btqShop }).then(() => null, (e: any) => e);
    ok('...and no till opens there, said plainly', refused?.details?.code === 'SWITCHED_OFF', refused?.message);
    await learnFor(btqShop);
    ok('...Inventory\'s refresh does not undo it', (await call('GET', '/service/admin/status')).body.data?.enabled === false);
    ok('...the bills and people are all kept', (await prisma.user.count({ where: { clientId: btqShop, deletedAt: null } })) === 1 && (await prisma.shopSettings.count({ where: { clientId: btqShop } })) === 1);
    const back = await call('POST', '/service/admin/enable', {});
    ok('switched on again: as it was', back.body.data?.enabled === true && back.body.data?.shop?.id === btqShop && back.body.data?.made === false);
    ok('...and the owner opens the till again', !!((await openTill({ login: ownerEmail, password: 'boutique-pass-77', shopId: btqShop })) as any).tillToken);

    console.log('A lost password');
    ok('a new owner link while the password is set needs { reset: true }', (await call('POST', '/service/admin/owner-link', {})).body.details?.code === 'PASSWORD_SET');
    const reset = await call('POST', '/service/admin/owner-link', { reset: true });
    ok('reset: a new welcome link, the old password stops working', /\/welcome#/.test(reset.body.data?.ownerLink ?? '')
      && (await openTill({ login: ownerEmail, password: 'boutique-pass-77', shopId: btqShop }).then(() => false, () => true)));
    const fresh = await call('POST', '/service/admin/owner-link', {});
    const oldToken = (reset.body.data.ownerLink as string).split('#')[1];
    ok('a newer link ends the older one', (await call('POST', '/auth/welcome/info', { token: oldToken }, null)).body.details?.code === 'LINK_REPLACED');
    const newToken = (fresh.body.data.ownerLink as string).split('#')[1];
    ok('...the newest works', (await call('POST', '/auth/welcome', { token: newToken, password: 'boutique-pass-99', pin: '6159' }, null)).status === 200
      && !!((await openTill({ login: ownerEmail, password: 'boutique-pass-99', shopId: btqShop })) as any).tillToken);

    console.log('B. The same Inventory shop already on POS (retail too)');
    await prisma.inventoryLink.updateMany({ where: { clientId: btqShop }, data: { connected: false } });
    await prisma.moduleLink.deleteMany({ where: { tenant: TENANT } });
    // The retail POS shop on the same Inventory shop, connected with the real key (as verify-boutique-real makes it).
    if (!(await prisma.shopSettings.findFirst({ where: { clientId: RETAIL_POS } }))) {
      await createShop({ clientId: RETAIL_POS, shopName: 'POS boutique e2e', owner: { name: 'Retail owner', email: `${RETAIL_POS}@example.test`, password: `pw-${randomUUID()}`, pin: '7391' } } as any);
    }
    await prisma.inventoryLink.upsert({
      where: { clientId: RETAIL_POS },
      update: { connected: true, baseUrl: keys.baseUrl, keyCipher: seal(keys.linked.tillKey), keyPrefix: 'e2e', platformClientId: keys.linked.clientId },
      create: { clientId: RETAIL_POS, connected: true, baseUrl: keys.baseUrl, keyCipher: seal(keys.linked.tillKey), keyPrefix: 'e2e', platformClientId: keys.linked.clientId }
    });
    const joined = await call('POST', '/service/admin/enable', {});
    ok('switched on: the Boutique counter joins the existing POS shop (one shop, one invoice series)', joined.body.data?.shop?.id === RETAIL_POS && joined.body.data?.made === false && joined.body.data?.boutique?.madeForBoutique === false, JSON.stringify(joined.body).slice(0, 300));
    ok('...no owner link: that shop\'s owner signs in as before', joined.body.data?.ownerLink === null);
    ok('...no owner link can be forced on it either', (await call('POST', '/service/admin/owner-link', { reset: true })).body.details?.code === 'NOT_MADE_HERE');
    const retailOwner = await prisma.user.findFirstOrThrow({ where: { clientId: RETAIL_POS, deletedAt: null }, select: { id: true } });
    const retailTill = await prisma.tillSession.create({ data: { clientId: RETAIL_POS, deviceId: 'retail-counter', openedById: retailOwner.id } });
    await call('POST', '/service/admin/disable');
    ok('switched off: the retail till stays open (only the Boutique counter stops)', !(await prisma.tillSession.findUnique({ where: { id: retailTill.id } }))?.closedAt);
  } finally {
    srv.close();
    useAskInventory(null);
    // As before the run: the retail test shop linked to the boutique, the made shop disconnected.
    await prisma.inventoryLink.updateMany({ where: { clientId: btqShop }, data: { connected: false } });
    await prisma.moduleLink.deleteMany({ where: { tenant: TENANT } });
    await prisma.inventoryLink.updateMany({ where: { clientId: RETAIL_POS }, data: { connected: true } });
    await learnFor(RETAIL_POS).catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
