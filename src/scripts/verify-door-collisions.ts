/**
 * verify-door-collisions (10 Dec, owner: "test all the worst cases, with everything colliding") -- Inventory's switch,
 * its key doctor and the Console calling POS's door for ONE client at the same instant. The real door functions, with
 * passes signed by a key made here, against a stand-in Inventory, on the LOCAL test database.
 *
 * What must hold whatever the order: one POS shop per client, one owner, one Counter 1, the newest version wins, a
 * shop is never half on (switched off but still linked, or the other way round), and no raw error gets out.
 *     npm run verify:door-collisions
 */
import http from 'http';
import { AddressInfo } from 'net';
import { generateKeyPairSync, sign } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'pos-door-'));
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
writeFileSync(join(dir, 'pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
// Before anything reads the settings: this run's own key, never a real one; and no mail leaves.
process.env.INVENTORY_PUBLIC_KEY_PATH = join(dir, 'pub.pem');
process.env.INVENTORY_KID = 'collision-test';
process.env.DEV_MAIL_FILE = join(dir, 'mail.jsonl');

/* eslint-disable @typescript-eslint/no-require-imports */
const { prisma } = require('../lib/prisma') as typeof import('../lib/prisma');
const door = require('../services/module-service/inventory-door.service') as typeof import('../services/module-service/inventory-door.service');
/* eslint-enable @typescript-eslint/no-require-imports */

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail.slice(0, 400)}` : ''}`); }
};

const run = Date.now().toString(36);
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const pass = (clientId: string) => {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'RS256', kid: 'collision-test' })}.${b64({ iss: 'scaleezy-inventory', aud: 'scaleezy-pos', iat: now, exp: now + 120, clientId, scope: ['pos:setup'] })}`;
  return `Bearer ${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
};

// The stand-in Inventory: which shop each key opens. `slow` spreads the answers so calls really overlap.
const opens = new Map<string, string>();
const inventory = http.createServer((req, res) => {
  const shop = opens.get(String(req.headers['x-storefront-key'] ?? ''));
  setTimeout(() => {
    res.writeHead(shop ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(shop ? { success: true, data: { shop: { clientId: shop, name: shop }, products: [], nextCursor: null } } : { success: false, message: 'no' }));
  }, Math.random() * 25);
});

const made: string[] = [];
const client = (name: string) => { const id = `col-${name}-${run}`; made.push(id); return id; };
// Inventory's own name for a Boutique account's first shop; POS's shop for it has the same id, as Aditi's did.
const boutiqueOnly = (name: string) => { const id = `boutique-col-${name}-${run}`; made.push(id); return id; };
const keyFor = (clientId: string, n = 0) => { const k = `sk_collision_${clientId}_${n}_0123456789`; opens.set(k, clientId); return k; };
let baseUrl = '';
const body = (clientId: string, extra: Record<string, unknown> = {}) => ({
  shopName: `Shop ${clientId}`, tillKey: keyFor(clientId), baseUrl, owner: { name: 'Owner One', email: `${clientId}@example.test` }, ...extra
});
type Out = { ok: boolean; code: string; raw: boolean; value?: Record<string, unknown> };
const settle = async (p: Promise<unknown>): Promise<Out> => p.then(
  v => ({ ok: true, code: '', raw: false, value: v as Record<string, unknown> }),
  e => ({ ok: false, code: String(e?.details?.code ?? e?.code ?? e?.message), raw: e?.safe !== true }));
const enable = (clientId: string, extra: Record<string, unknown> = {}) => settle(door.enableFromInventory(pass(clientId), body(clientId, extra)));
const disable = (clientId: string, extra: Record<string, unknown> = {}) => settle(door.disableFromInventory(pass(clientId), extra));
const state = async (clientId: string) => {
  const links = await prisma.inventoryLink.findMany({ where: { platformClientId: clientId } });
  const ids = [...new Set([clientId, ...links.map(l => l.clientId)])];
  const shops = await prisma.shopSettings.findMany({ where: { OR: [{ clientId: { in: ids } }, { platformClientId: clientId }] } });
  const pos = shops[0]?.clientId ?? '';
  return {
    links, shops, pos,
    owners: await prisma.user.count({ where: { clientId: pos, roles: { some: { role: { name: 'OWNER' } } } } }),
    counters: await prisma.counter.count({ where: { clientId: pos } }),
    off: !!shops[0]?.switchedOffAt, linked: !!links[0]?.connected, version: shops[0]?.platformVersion ?? null, modules: shops[0]?.platformModules ?? []
  };
};
const raws = (r: Out[]) => r.filter(x => x.raw).map(x => x.code).join(' | ');

async function newClient() {
  console.log('\na new client: the switch pressed, retried and repaired at once');
  const id = client('new');
  const r = await Promise.all(Array.from({ length: 8 }, () => enable(id)));
  const s = await state(id);
  ok('eight switch-ons at once: one shop, one link', s.shops.length === 1 && s.links.length === 1, `${s.shops.length} shops, ${s.links.length} links`);
  ok('...one owner, one counter', s.owners === 1 && s.counters === 1, `${s.owners} owners, ${s.counters} counters`);
  ok('...every caller is answered, none with a raw database error', raws(r) === '' && r.every(x => x.ok), `${r.filter(x => x.ok).length}/8 ok; raw: ${raws(r)}`);
  ok('...exactly one of them made the shop', r.filter(x => x.value?.made === true).length === 1, `${r.filter(x => x.value?.made === true).length} said made`);
  const posOnly = client('posonly');
  const q = await Promise.all(Array.from({ length: 6 }, () => enable(posOnly, { modules: ['pos'], version: 1, tillKey: undefined })));
  const t = await state(posOnly);
  ok('POS-only, six at once: one shop, one owner, one counter', t.shops.length === 1 && t.owners === 1 && t.counters === 1, JSON.stringify([t.shops.length, t.owners, t.counters]));
  ok('...none answered with a raw database error', raws(q) === '', raws(q));
}

async function versions() {
  console.log('\nthe Console switching on and off faster than the calls arrive');
  const id = client('ver');
  await enable(id, { modules: ['pos', 'inventory'], version: 1 });
  let wrongOn = 0, wrongOff = 0, half = 0, went = 0;
  const raw: string[] = [];
  let v = 1;
  for (let i = 0; i < 12; i++) {
    const older = ++v, newer = ++v;
    const onWins = i % 2 === 0;
    const calls = onWins
      ? [() => disable(id, { modules: [], version: older }), () => enable(id, { modules: ['pos', 'inventory'], version: newer })]
      : [() => enable(id, { modules: ['pos', 'inventory'], version: older }), () => disable(id, { modules: [], version: newer })];
    if (Math.random() < 0.5) calls.reverse();
    const r = await Promise.all(calls.map(c => c()));
    if (raws(r)) raw.push(raws(r));
    const s = await state(id);
    if (onWins && (s.off || !s.linked)) wrongOn++;
    if (!onWins && !s.off) wrongOff++;
    if (s.off === s.linked) half++;
    if (s.version !== BigInt(newer)) went++;
  }
  ok('on is the newest: the shop ends on and linked, 6 times of 6', wrongOn === 0, `${wrongOn} of 6 ended wrong`);
  ok('off is the newest: the shop ends off, 6 times of 6', wrongOff === 0, `${wrongOff} of 6 ended wrong`);
  ok('never half: switched off but still linked to Inventory, or on and cut off', half === 0, `${half} of 12`);
  ok('the version remembered is always the newest', went === 0, `${went} of 12 went back`);
  ok('no raw error in any of it', raw.length === 0, raw.join(' | '));

  // Ten module pictures at once, versions shuffled.
  const top = v + 10;
  const list = Array.from({ length: 10 }, (_, i) => v + 1 + i).sort(() => Math.random() - 0.5);
  await Promise.all(list.map(n => enable(id, { modules: n === top ? ['pos', 'inventory', 'crm', 'newest'] : ['pos', 'inventory'], version: n })));
  const s = await state(id);
  ok('ten pictures of the modules at once, shuffled: the newest one stays', s.version === BigInt(top) && s.modules.includes('newest'), `version ${s.version}, want ${top}; ${s.modules}`);
}

async function doctor() {
  console.log('\nthe key doctor repairing while the Console switches off');
  const id = client('doc');
  await enable(id, { modules: ['pos', 'inventory'], version: 1 });
  let half = 0;
  for (let i = 0; i < 8; i++) {
    await enable(id, { modules: ['pos', 'inventory'], version: 10 + i * 2 });
    // The doctor sends no version (its switchOn), with a new key.
    await Promise.all([disable(id, { modules: [], version: 11 + i * 2 }), enable(id, { tillKey: keyFor(id, i + 1) })]);
    const s = await state(id);
    if (s.off === s.linked) half++;
  }
  ok('whichever is last, the shop is wholly on or wholly off', half === 0, `${half} of 8 left half on`);
}

async function moves() {
  console.log('\nInventory merging a boutique into its real client');
  const was = boutiqueOnly('old'), now = client('real');
  await enable(was);
  const k = keyFor(was); opens.set(k, now);                         // absorbed: the same key now opens the new id
  const r = await Promise.all(Array.from({ length: 6 }, () => settle(door.enableFromInventory(pass(now), { ...body(now), tillKey: k, formerClientId: was }))));
  const s = await state(now);
  ok('the move sent six times at once: one shop, moved', s.links.length === 1 && s.links[0].clientId === was && (await state(was)).links.length === 0, JSON.stringify(s.links.map(l => l.clientId)));
  ok('...no second, empty shop under the new id', (await prisma.shopSettings.findUnique({ where: { clientId: now } })) === null);
  ok('...every caller answered', r.every(x => x.ok), r.filter(x => !x.ok).map(x => x.code).join(' | '));
  ok('...written once in the shop\'s Activity', await prisma.auditLog.count({ where: { clientId: was, action: 'inventory.shop_moved' } }) === 1, String(await prisma.auditLog.count({ where: { clientId: was, action: 'inventory.shop_moved' } })));

  // The move, and at the same instant the doctor's ordinary repair for the new id, which does not know the old one.
  let split = 0; const said: string[] = [];
  for (let i = 0; i < 6; i++) {
    const a = boutiqueOnly(`old${i}`), b = client(`real${i}`);
    await enable(a);
    const key = keyFor(a); opens.set(key, b);
    const two = [() => settle(door.enableFromInventory(pass(b), { ...body(b), tillKey: key, formerClientId: a })), () => enable(b, { tillKey: keyFor(b, 9) })];
    if (i % 2) two.reverse();
    const x = await Promise.all(two.map(f => f()));
    said.push(...x.filter(y => !y.ok).map(y => y.code));
    if ((await prisma.shopSettings.findUnique({ where: { clientId: b } })) && (await prisma.shopSettings.findUnique({ where: { clientId: a } }))) split++;
  }
  ok('the move and the doctor\'s own repair at once: never two POS shops for one client', split === 0, `${split} of 6 split; ${said.join(',')}`);
  ok('...a repair that came first is told which old id to send, not left to guess', said.every(c => c === 'ALREADY_ON_POS_AS'), said.join(','));

  // The switch-on for the real client comes first and alone (Inventory had POS on for both): then the move.
  const a = boutiqueOnly('first'), b = client('firstreal');
  await enable(a);
  const key = keyFor(a); opens.set(key, b);
  const early = await enable(b, { tillKey: keyFor(b, 3) });
  ok('a switch-on for the new id before POS is told of the move: refused, no empty shop made', early.code === 'ALREADY_ON_POS_AS' && !(await prisma.shopSettings.findUnique({ where: { clientId: b } })), early.code);
  const then = await settle(door.enableFromInventory(pass(b), { ...body(b), tillKey: keyFor(b, 3), formerClientId: a }));
  const after = await state(b);
  ok('...and the move after it goes through, onto the new key', then.ok && after.links.length === 1 && after.links[0].clientId === a && after.linked, then.code);
  const later = await enable(b, { tillKey: keyFor(b, 4) });
  ok('...and ordinary switch-ons for the new id work from then on', later.ok && (await state(b)).links.length === 1, later.code);

  // 12 Nov again: another shop's key was pasted into this till. That shop is now switched on for the first time.
  const till = client('sphl'), owner = client('swathy');
  await enable(till);
  const foreign = keyFor(owner, 7);
  const { seal } = await import('../utils/credential');
  await prisma.inventoryLink.update({ where: { clientId: till }, data: { keyCipher: seal(foreign), blockedCode: 'SHOP_CHANGED', blockedSequence: BigInt(1), blockedMessage: 'x' } });
  const first = await enable(owner);
  const kept = await prisma.inventoryLink.findUnique({ where: { clientId: till } });
  ok('a till holding another shop\'s key is never handed to that shop: nothing moves by itself', !first.ok && first.code === 'ALREADY_ON_POS_AS' && kept!.platformClientId === till && kept!.blockedCode === 'SHOP_CHANGED', first.code);
}

async function boutiqueOn() {
  // 22 Dec (Inventory, owner): Inventory switched OFF for a Boutique client, Boutique still on. The Boutique app's
  // back end is Inventory, so nothing may stop: the till link, its items and the Console's line all stay.
  console.log('\nInventory switched off, Boutique still on');
  const id = client('jyoti');
  await enable(id, { modules: ['pos', 'inventory', 'boutique'], version: 1 });
  const a = await enable(id, { modules: ['pos', 'boutique'], version: 2 });
  let s = await state(id);
  ok('Inventory off, Boutique on, with the till key: the shop stays linked', a.ok && s.linked && !s.off && s.modules.join() === 'pos,boutique', `${a.code} linked=${s.linked} ${s.modules}`);
  const b = await enable(id, { modules: ['pos', 'boutique'], version: 3, tillKey: undefined });
  s = await state(id);
  ok('...the same switch with no till key: the link it has is kept, not refused', b.ok && s.linked && s.version === BigInt(3), `${b.code} linked=${s.linked} v=${s.version}`);
  const lines = await door.connectionFromInventory(pass(id)) as { lines: { key: string; says: string }[] };
  const till = lines.lines.find(l => l.key === 'till')?.says ?? '';
  ok('...the Console does not call it a POS-only shop, and names the Boutique app', !/POS only/.test(till) && /Boutique app/.test(till), till);
  const c = await enable(id, { modules: ['pos'], version: 4, tillKey: undefined });
  s = await state(id);
  ok('...and Boutique off too: POS-only, the Inventory link closed (as before)', c.ok && !s.linked, `${c.code} linked=${s.linked}`);
  const d = await enable(id, { modules: ['pos', 'boutique'], version: 5, tillKey: undefined });
  ok('...Boutique back on without a key: refused with NO_TILL_KEY (no working link to keep)', d.code === 'NO_TILL_KEY', d.code);
  const fresh = client('jyotinew');
  const e = await enable(fresh, { modules: ['pos', 'boutique'], version: 1, tillKey: undefined });
  ok('a new Boutique client with no till key: refused, no shop made', e.code === 'NO_TILL_KEY' && (await prisma.shopSettings.findUnique({ where: { clientId: fresh } })) === null, e.code);
  const f = await enable(fresh, { modules: ['pos', 'boutique'], version: 2 });
  s = await state(fresh);
  ok('...with its key: linked to Inventory, not made POS-only', f.ok && s.linked && s.links.length === 1, `${f.code} linked=${s.linked}`);
}

async function setup() {
  console.log('\nScaleEzy setting a shop up by hand, pressed twice');
  const { createShop } = await import('../services/shop-setup');
  const id = client('setup');
  const byHand = (clientId: string) => settle(createShop({ clientId, shopName: 'Twice Pressed', owner: { name: 'Owner One', email: `${clientId}@example.test` } }));
  const r = await Promise.all(Array.from({ length: 5 }, () => byHand(id)));
  ok('five presses at once: one shop made, the others told it is already set up', r.filter(x => x.ok).length === 1 && r.filter(x => x.code === 'SHOP_EXISTS').length === 4, r.map(x => x.code || 'ok').join(','));
  const two = client('mixed');
  const m = await Promise.all([byHand(two), enable(two)]);
  const s = await state(two);
  ok('setup by hand and Inventory\'s switch at once: one shop, one owner', s.shops.length === 1 && s.owners === 1 && s.counters === 1 && raws(m) === '', JSON.stringify([s.shops.length, s.owners, s.counters, raws(m)]));
}

async function clean() {
  const links = await prisma.inventoryLink.findMany({ where: { clientId: { in: made } }, select: { clientId: true } });
  const ids = [...new Set([...made, ...links.map(l => l.clientId)])];
  const where = { clientId: { in: ids } };
  await prisma.auditLog.deleteMany({ where });
  await prisma.inventoryLink.deleteMany({ where });
  await prisma.userRole.deleteMany({ where: { user: where } });
  await prisma.user.deleteMany({ where });
  await prisma.rolePermission.deleteMany({ where: { role: where } });
  await prisma.role.deleteMany({ where });
  await prisma.counter.deleteMany({ where });
  await prisma.tillSession.deleteMany({ where });
  await prisma.item.deleteMany({ where });
  await prisma.shopSettings.deleteMany({ where });
}

(async () => {
  await new Promise<void>(r => inventory.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(inventory.address() as AddressInfo).port}`;
  console.log('\nverify-door-collisions');
  try { await newClient(); await versions(); await doctor(); await moves(); await boutiqueOn(); await setup(); }
  catch (e) { failed++; console.error(e); }
  finally {
    await new Promise(r => setTimeout(r, 500));
    await clean().catch(e => console.error('cleanup:', (e as Error).message));
    inventory.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
})();
