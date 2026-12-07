/**
 * verify-maker-stamp -- an offline sale carries its maker's STAMP, not their sign-in (17 Nov, audit #4).
 *
 *   - a stamp made at the till is accepted, and the sale is completed as the maker
 *   - anything changed after stamping is refused: the body, the once-key, the name on it
 *   - one person's key cannot stamp as another; a cashier cannot make a manager's stamp
 *   - what is left on the device cannot sign in
 *   - an expired sign-in still vouches for a sale made while it was good, and for none made after
 *   - the sender must be an open till of the same shop; the maker must still work there
 *
 * Run: npx ts-node --transpile-only src/scripts/verify-maker-stamp.ts   (local database)
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { openTill, switchTo, closeTill, actorFromStaffToken, actorForStampedSale, offlineKeyFor, __resetAuthLocks } from '../services/auth';
import { completeSale, completeSaleSchema } from '../services/sale';
import { seed } from './seed-dev';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };
const outcome = async <T>(p: Promise<T>) => p.then(value => ({ ok: true as const, value }), (e: any) => ({ ok: false as const, code: e?.details?.code as string | undefined, why: e?.details?.why as string | undefined, status: e?.statusCode as number | undefined }));

/** What the till does when it queues a sale: the exact text, and a proof over it under the offline key. */
function stamp(staffToken: string, offlineKey: string, body: Record<string, unknown>) {
  const rawBody = Buffer.from(JSON.stringify(body));
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const proof = crypto.createHmac('sha256', offlineKey).update(`${body.onceKey}\n${bodyHash}`).digest('hex');
  return { claims: staffToken.split('.').slice(0, 2).join('.'), proof, rawBody, onceKey: body.onceKey, madeOfflineAt: body.madeOfflineAt };
}

async function main() {
  await seed();
  __resetAuthLocks();
  const run = Date.now().toString(36);
  console.log('\nverify-maker-stamp\n');

  const till: any = await openTill({ login: 'owner@example.test', password: 'owner-pass-1357', shopId: DEV_CLIENT_ID, deviceId: `stamp-${run}` } as any);
  const cashier = await switchTo(till.tillToken, { userId: 'dev-cashier', pin: '8642' } as any) as any;
  const manager = await switchTo(till.tillToken, { userId: 'dev-manager', pin: '2468' } as any) as any;
  ok('Open and Switch give an offline key with the sign-in', typeof (till as any).offlineKey === 'string' && typeof cashier.offlineKey === 'string' && cashier.offlineKey.length > 30);
  ok('...a different one for each sign-in, and not the sign-in itself', cashier.offlineKey !== manager.offlineKey && cashier.offlineKey !== (till as any).offlineKey && !cashier.staffToken.includes(cashier.offlineKey));
  ok('...which the server can make again from the sign-in alone (nothing is stored)', offlineKeyFor(cashier.staffToken) === cashier.offlineKey);

  const counter = (await prisma.counter.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, active: true }, select: { id: true } })).id;
  const item = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, active: true, pricePaise: { gt: 1000 } }, select: { id: true, pricePaise: true } });
  const sale = (n: string, extra: Record<string, unknown> = {}) => ({
    onceKey: `stamp-${n}-${run}`, counterId: counter, lines: [{ itemId: item.id, qty: 1 }],
    payments: [{ method: 'CASH', amountPaise: item.pricePaise }], madeOfflineAt: new Date().toISOString(), ...extra
  });
  const present = (s: ReturnType<typeof stamp>, tillToken: string | undefined = till.tillToken) => outcome(actorForStampedSale({ ...s, tillToken }));

  // ---- the honest case ---------------------------------------------------------------------------
  const body = sale('a');
  const good = stamp(cashier.staffToken, cashier.offlineKey, body);
  const a = await present(good);
  ok('a sale stamped by the cashier is accepted as the cashier', a.ok && a.value.id === 'dev-cashier' && a.value.clientId === DEV_CLIENT_ID, JSON.stringify(a));
  if (a.ok) {
    const done = await completeSale(a.value, completeSaleSchema.parse(body));
    const row = await prisma.sale.findUniqueOrThrow({ where: { id: done.sale.id }, select: { cashierId: true, madeOfflineAt: true } });
    ok('...and the bill is theirs, marked as made offline', row.cashierId === 'dev-cashier' && row.madeOfflineAt !== null, JSON.stringify(row));
    const again = await completeSale((await present(good) as any).value, completeSaleSchema.parse(body));
    ok('the same stamped sale sent twice is one bill', again.replayed === true && again.sale.id === done.sale.id);
  }
  ok('nobody needs to be signed in: the stamp and an open till are enough', a.ok);

  // ---- changed after stamping ----------------------------------------------------------------------
  const refusedFor = (r: Awaited<ReturnType<typeof present>>) => !r.ok && r.status === 401 && r.code === 'MAKER_STAMP_REFUSED';
  const cheaper = { ...body, payments: [{ method: 'CASH', amountPaise: 100 }] };
  ok('the body changed after stamping (a smaller payment) is refused', refusedFor(await present({ ...good, rawBody: Buffer.from(JSON.stringify(cheaper)) })));
  ok('one byte of the body changed is refused', refusedFor(await present({ ...good, rawBody: Buffer.concat([good.rawBody, Buffer.from(' ')]) })));
  ok('the stamp moved to another sale\'s once-key is refused', refusedFor(await present({ ...good, onceKey: `stamp-other-${run}` })));
  const other = sale('b');
  ok('the stamp moved onto another sale is refused', refusedFor(await present({ ...good, rawBody: Buffer.from(JSON.stringify(other)), onceKey: other.onceKey, madeOfflineAt: other.madeOfflineAt })));

  // ---- one person as another -----------------------------------------------------------------------
  const asManager = stamp(manager.staffToken, cashier.offlineKey, sale('c'));
  ok('a cashier\'s key cannot stamp a sale as the manager', refusedFor(await present(asManager)));
  const mine = stamp(cashier.staffToken, cashier.offlineKey, sale('d'));
  ok('a good stamp with the name swapped to the manager is refused', refusedFor(await present({ ...mine, claims: asManager.claims })));
  const forgedClaims = Buffer.from(JSON.stringify({ typ: 'staff', cid: DEV_CLIENT_ID, tid: 'x', sub: 'dev-owner', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, iss: 'scaleezy-pos' })).toString('base64url');
  ok('a made-up name (the owner) with any proof is refused', refusedFor(await present({ ...mine, claims: `${mine.claims.split('.')[0]}.${forgedClaims}` })));
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  ok('a stamp claiming "alg: none" is refused', refusedFor(await present({ ...mine, claims: `${none}.${mine.claims.split('.')[1]}` })));
  ok('rubbish for a stamp is refused, not an error', refusedFor(await present({ ...mine, claims: 'x.y', proof: 'zz' })) && refusedFor(await present({ ...mine, proof: 'a'.repeat(64) })));

  // ---- what is left on the device cannot sign in ------------------------------------------------------
  const left = [mine.claims, `${mine.claims}.`, `${mine.claims}.${mine.proof}`, `${mine.claims}.${Buffer.from(mine.proof, 'hex').toString('base64url')}`];
  const tries = await Promise.all(left.map(t => outcome(actorFromStaffToken(t))));
  ok('the two parts kept on the device, with or without the proof, are not a sign-in', tries.every(t => !t.ok && t.status === 401), JSON.stringify(tries));
  ok('the proof says nothing of the key it was made with (another sale needs another proof)', mine.proof !== good.proof && !cashier.offlineKey.includes(mine.proof));

  // ---- when the sale was made -----------------------------------------------------------------------
  const now = Math.floor(Date.now() / 1000);
  const session = (jwt.decode(cashier.staffToken) as any).tid;
  const expired = jwt.sign({ typ: 'staff', cid: DEV_CLIENT_ID, tid: session, sub: 'dev-cashier', iat: now - 20 * 3600, exp: now - 8 * 3600 }, env.JWT_SECRET, { algorithm: 'HS256', issuer: 'scaleezy-pos' });
  const during = stamp(expired, offlineKeyFor(expired), sale('e', { madeOfflineAt: new Date((now - 10 * 3600) * 1000).toISOString() }));
  const afterwards = stamp(expired, offlineKeyFor(expired), sale('f', { madeOfflineAt: new Date((now - 2 * 3600) * 1000).toISOString() }));
  ok('a sign-in that has since run out still vouches for a sale made while it was good', (await present(during)).ok);
  ok('...but not for one made after it ran out', refusedFor(await present(afterwards)));
  ok('...nor for one made before it began', refusedFor(await present(stamp(expired, offlineKeyFor(expired), sale('g', { madeOfflineAt: new Date((now - 30 * 3600) * 1000).toISOString() })))));
  const notOffline = sale('h'); delete (notOffline as any).madeOfflineAt;
  ok('a sale not marked as made offline cannot be stamped', refusedFor(await present(stamp(cashier.staffToken, cashier.offlineKey, notOffline))));

  // ---- who is sending, and who the maker is now ------------------------------------------------------
  const fresh = stamp(cashier.staffToken, cashier.offlineKey, sale('i'));
  ok('no till key: refused', refusedFor(await present(fresh, '')) && refusedFor(await present(fresh, 'not-a-token')));
  ok('a person\'s sign-in is not a till key', refusedFor(await present(fresh, manager.staffToken)));
  const otherShop = jwt.sign({ typ: 'till', cid: 'some-other-shop', tid: 'x' }, env.JWT_SECRET, { algorithm: 'HS256', issuer: 'scaleezy-pos', expiresIn: '1h' });
  ok('another shop\'s till cannot send this shop\'s stamped sale', refusedFor(await present(fresh, otherShop)));
  await prisma.user.update({ where: { id: 'dev-cashier' }, data: { status: 'SUSPENDED' } });
  try { ok('a maker who no longer works at the shop: refused (the till then sends it as whoever is there)', refusedFor(await present(fresh))); }
  finally { await prisma.user.update({ where: { id: 'dev-cashier' }, data: { status: 'ACTIVE' } }); }
  ok('...and accepted again once they are back', (await present(fresh)).ok);
  await closeTill(till.tillToken, null);
  ok('a till that has been closed cannot send stamped sales', refusedFor(await present(fresh)));

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });
