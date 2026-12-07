/**
 * verify-crm -- the till tells ScaleEzy CRM what only the counter knows (28 Oct): customers made or
 * changed there, and consent ticked there. Checked against CRM's OWN envelope schema
 * (D:\villy\crm\backend\src\services\inbox\events.ts) and its signature rule, so a shape CRM would refuse
 * fails here first.
 *
 *     CRM_BASE_URL=https://crm.test CRM_SOURCE_SECRET=test-secret-0123456789 npx ts-node src/scripts/verify-crm.ts
 */
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { Actor } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { findOrCreate, updateDetails } from '../services/customers';
import { sendCrm, crmStatus, customerChanged, useCrmTransport, crmConfigured } from '../services/crm';
import { seed } from './seed-dev';

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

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

async function main() {
  console.log('\nverify-crm\n');
  if (!crmConfigured()) throw new Error('Run with CRM_BASE_URL and CRM_SOURCE_SECRET set (see the header).');
  // CRM's own contract, read from its repo.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { envelope } = require('D:/villy/crm/backend/src/services/inbox/events.ts');
  await seed();
  const owner = await actorFor('dev-owner');
  const cashier = await actorFor('dev-cashier');
  const run = randomUUID().slice(0, 6);
  const phone = (n: number) => `9${String(Date.now()).slice(-7)}${n}${Math.floor(Math.random() * 9)}`.slice(0, 10);

  // A stand-in CRM that checks what CRM's route checks: the source, the signature, and every envelope.
  // CRM's own check (lib/signature.ts): HMAC over "timestamp.body", five minutes each way. `skewSeconds`
  // plays a CRM whose clock is that far from ours.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { verifyTimed } = require('D:/villy/crm/backend/src/lib/signature.ts');
  const crm = { batches: [] as any[][], answer: null as null | { status: number; body: any }, refuseIndexOf: null as null | string, skewSeconds: 0, offCrm: null as null | Set<string> };
  useCrmTransport(async (url, body, headers) => {
    if (!url.endsWith('/api/v1/inbox/events')) return { status: 404, body: null };
    const verdict = headers['X-CRM-Source'] === 'pos'
      ? verifyTimed(process.env.CRM_SOURCE_SECRET, headers['X-CRM-Timestamp'], headers['X-CRM-Signature'], Buffer.from(body), Date.now() + crm.skewSeconds * 1000)
      : 'bad';
    // CRM's own sentences for these two (routes/inbox.routes.ts).
    if (verdict === 'stale') return { status: 400, body: { success: false, reason: 'stale_timestamp', message: 'This request is too old, or the sender\'s clock is off by more than 5 minutes. Sign it again with the current time.' } };
    if (verdict !== 'ok') return { status: 401, body: { success: false, message: 'This sender is not known, or the signature does not match.' } };
    if (crm.answer) return crm.answer;
    const events = JSON.parse(body).events;
    // 11 Nov: a shop CRM has no account for is refused whole, nothing kept.
    const stranger = crm.offCrm && events.find((e: any) => crm.offCrm!.has(e.clientId));
    if (stranger) return { status: 409, body: { success: false, reason: 'shop_not_on_crm', clientId: stranger.clientId, message: 'This shop does not use ScaleEzy CRM.' } };
    for (let i = 0; i < events.length; i++) {
      const e = envelope.safeParse(events[i]);
      if (!e.success) return { status: 400, body: { success: false, message: `Event ${i + 1}: ${e.error.issues[0]?.message}`, index: i } };
      if (crm.refuseIndexOf && events[i].idempotencyKey === crm.refuseIndexOf) return { status: 400, body: { success: false, message: `Event ${i + 1}: refused by the test`, index: i } };
    }
    crm.batches.push(events);
    return { status: 202, body: { success: true } };
  });

  const link = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  const restore = async () => {
    if (link) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: link.connected, platformClientId: link.platformClientId } });
    else await prisma.inventoryLink.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
    await prisma.crmOutbox.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
  };
  await prisma.crmOutbox.deleteMany({ where: { clientId: DEV_CLIENT_ID } });

  try {
    // ==========================================================================================
    console.log('a shop not linked to Inventory tells CRM nothing');
    // ==========================================================================================
    if (link) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });
    const solo = await findOrCreate(cashier, { phone: phone(1), name: `Solo ${run}`, marketingConsent: true });
    eq('nothing queued, nothing sent', [await prisma.crmOutbox.count({ where: { clientId: DEV_CLIENT_ID } }), (await sendCrm(DEV_CLIENT_ID)).outcome], [0, 'NOT_LINKED']);

    await prisma.inventoryLink.upsert({
      where: { clientId: DEV_CLIENT_ID },
      update: { connected: true, platformClientId: 'crm-test-shop' },
      create: { clientId: DEV_CLIENT_ID, connected: true, platformClientId: 'crm-test-shop', baseUrl: 'http://127.0.0.1:1', keyCipher: 'x', keyPrefix: 'x' }
    });

    // ==========================================================================================
    console.log('\nthe first send: every customer the shop already has');
    // ==========================================================================================
    const have = await prisma.customer.count({ where: { clientId: DEV_CLIENT_ID, deletedAt: null } });
    let first = await sendCrm(DEV_CLIENT_ID);
    while (first.outcome === 'SENT' && (await prisma.crmOutbox.count({ where: { clientId: DEV_CLIENT_ID, sentAt: null, setAside: false } }))) first = await sendCrm(DEV_CLIENT_ID);
    const all = crm.batches.flat();
    const ups = all.filter(e => e.kind === 'customer.upserted');
    ok('every customer went, in batches of at most 100, each one CRM\'s schema accepts', ups.length === have && crm.batches.every(b => b.length <= 100), `${ups.length} of ${have}`);
    const soloUp = ups.find(e => e.payload.customerId === solo.customer.id);
    ok('including the one made before the link: its consent too, after it', !!soloUp && all.findIndex(e => e.kind === 'consent.changed' && e.payload.customerId === solo.customer.id) > all.indexOf(soloUp!));
    ok('the shop is named by Inventory\'s id for it, the sender is "pos"', all.every(e => e.clientId === 'crm-test-shop' && e.source === 'pos' && e.version === 1));
    ok('no balances: in a linked shop they are Inventory\'s', all.every(e => e.kind !== 'customer.upserted' || !('balances' in e.payload)));
    eq('the backfill happens once', (await sendCrm(DEV_CLIENT_ID)).outcome, 'NOTHING');

    // ==========================================================================================
    console.log('\nat the counter');
    // ==========================================================================================
    crm.batches = [];
    const p = phone(2);
    const priya = await findOrCreate(cashier, { phone: p, name: `Priya ${run}`, address: 'Abids, Hyderabad', marketingConsent: true });
    await sendCrm(DEV_CLIENT_ID);
    const sent = crm.batches.flat();
    const up = sent.find(e => e.kind === 'customer.upserted' && e.payload.customerId === priya.customer.id);
    const cons = sent.find(e => e.kind === 'consent.changed' && e.payload.customerId === priya.customer.id);
    ok('a new customer: upserted with phone, name and address', !!up && up.payload.name === `Priya ${run}` && up.payload.phone.startsWith('+91') && up.payload.addresses[0]?.line === 'Abids, Hyderabad', JSON.stringify(up?.payload));
    ok('and the consent ticked: granted, WhatsApp offers, at the counter, by the cashier, after the customer', !!cons && cons.payload.granted === true && cons.payload.channel === 'whatsapp' && cons.payload.how === 'counter' && cons.payload.byName === cashier.name && sent.indexOf(cons) > sent.indexOf(up!), JSON.stringify(cons?.payload));

    crm.batches = [];
    await findOrCreate(cashier, { phone: p, marketingConsent: true });
    await sendCrm(DEV_CLIENT_ID);
    eq('ticked again on the next visit: nothing new to say', crm.batches.flat().length, 0);

    crm.batches = [];
    await updateDetails(owner, priya.customer.id, { name: `Priya Rao ${run}` } as any);
    await sendCrm(DEV_CLIENT_ID);
    const again = crm.batches.flat();
    ok('a change of name: a new full picture, a new key, no second consent', again.length === 1 && again[0].payload.name === `Priya Rao ${run}` && again[0].idempotencyKey !== up!.idempotencyKey, JSON.stringify(again.map(e => e.kind)));

    crm.batches = [];
    const nameless = await findOrCreate(cashier, { phone: phone(3) });
    await sendCrm(DEV_CLIENT_ID);
    const nl = crm.batches.flat().find(e => e.payload.customerId === nameless.customer.id);
    ok('a customer known only by number goes with no name, for CRM to match on the phone (CRM 68c13ce)', !!nl && nl.payload.name === null, String(nl?.payload.name));

    // ==========================================================================================
    console.log('\nwhen CRM says no, or is not there');
    // ==========================================================================================
    crm.batches = [];
    const a = await findOrCreate(cashier, { phone: phone(4), name: `A ${run}` });
    const b = await findOrCreate(cashier, { phone: phone(5), name: `B ${run}` });
    const aKey = (await prisma.crmOutbox.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, sentAt: null, payload: { path: ['customerId'], equals: a.customer.id } } })).idempotencyKey;
    crm.refuseIndexOf = aKey;
    eq('one event CRM refuses: that one is set aside', (await sendCrm(DEV_CLIENT_ID)).outcome, 'SET_ASIDE');
    crm.refuseIndexOf = null;
    await sendCrm(DEV_CLIENT_ID);
    ok('and the rest go straight after', crm.batches.flat().some(e => e.payload.customerId === b.customer.id) && !crm.batches.flat().some(e => e.payload.customerId === a.customer.id));
    const st = await crmStatus(DEV_CLIENT_ID) as any;
    ok('the owner sees one set aside', st.configured && st.setAside === 1 && st.waiting === 0, JSON.stringify(st));

    crm.answer = { status: 503, body: { success: false, message: 'busy' } };
    const c = await findOrCreate(cashier, { phone: phone(6), name: `C ${run}` });
    eq('CRM busy: retried later, not lost', (await sendCrm(DEV_CLIENT_ID)).outcome, 'RETRY');
    const row = await prisma.crmOutbox.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, payload: { path: ['customerId'], equals: c.customer.id } } });
    ok('with a wait before the next try', !row.sentAt && row.attempts === 1 && !!row.nextAttemptAt && row.nextAttemptAt > new Date() && /503/.test(row.lastError ?? ''));
    crm.answer = null;
    eq('not resent before its time', (await sendCrm(DEV_CLIENT_ID)).outcome, 'NOTHING');
    await prisma.crmOutbox.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    eq('sent once it is due', (await sendCrm(DEV_CLIENT_ID)).outcome, 'SENT');

    // A clock more than five minutes off: CRM's 401 "too old" is a clock problem, tried again in a minute.
    crm.skewSeconds = 400;
    const e = await findOrCreate(cashier, { phone: phone(8), name: `E ${run}` });
    eq('this server\'s clock 400 s off: CRM says too old, the till names the clock', (await sendCrm(DEV_CLIENT_ID)).outcome, 'CLOCK');
    const late = await prisma.crmOutbox.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, payload: { path: ['customerId'], equals: e.customer.id } } });
    ok('tried again in about a minute, not the hour a wrong key waits', !!late.nextAttemptAt && late.nextAttemptAt.getTime() - Date.now() < 2 * 60_000 && /clock/.test(late.lastError ?? ''), `${late.nextAttemptAt?.toISOString()} ${late.lastError}`);
    crm.skewSeconds = 0;
    await prisma.crmOutbox.updateMany({ where: { clientId: DEV_CLIENT_ID, sentAt: null }, data: { nextAttemptAt: null } });
    eq('clock right again: it goes', (await sendCrm(DEV_CLIENT_ID)).outcome, 'SENT');

    // ==========================================================================================
    console.log('\na shop that does not use CRM (11 Nov: only CRM shops, as Inventory sends)');
    // ==========================================================================================
    crm.batches = [];
    crm.offCrm = new Set(['crm-test-shop']);
    const f = await findOrCreate(cashier, { phone: phone(9), name: `F ${run}`, marketingConsent: true });
    eq('CRM says the shop is not on CRM: the till stops for the shop', (await sendCrm(DEV_CLIENT_ID)).outcome, 'NOT_ON_CRM');
    const held = await prisma.crmOutbox.findMany({ where: { clientId: DEV_CLIENT_ID, payload: { path: ['customerId'], equals: f.customer.id } } });
    ok('kept here, not set aside, not counted as a failed try, asked again in a day', held.length === 2 && held.every(r => !r.sentAt && !r.setAside && r.attempts === 0 && !!r.nextAttemptAt && r.nextAttemptAt.getTime() - Date.now() > 23 * 60 * 60_000), JSON.stringify(held.map(r => [r.attempts, r.nextAttemptAt])));
    await findOrCreate(cashier, { phone: phone(0), name: `G ${run}` });
    eq('a customer made later that day waits with the rest: no request at all', [(await sendCrm(DEV_CLIENT_ID)).outcome, crm.batches.length], ['NOT_ON_CRM', 0]);
    const off = await crmStatus(DEV_CLIENT_ID) as any;
    ok('the owner is told the shop does not use CRM, and it is not shown as a problem', off.notOnCrm === true && off.problem === null && off.waiting === 3, JSON.stringify(off));
    crm.offCrm = null;
    await prisma.crmOutbox.updateMany({ where: { clientId: DEV_CLIENT_ID, sentAt: null }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    eq('the shop joins CRM: at the next daily ask everything held goes', [(await sendCrm(DEV_CLIENT_ID)).outcome, crm.batches.flat().length], ['SENT', 3]);
    eq('and the note is gone', ((await crmStatus(DEV_CLIENT_ID)) as any).notOnCrm, false);

    const realSecret = process.env.CRM_SOURCE_SECRET;
    process.env.CRM_SOURCE_SECRET = 'a-different-secret-on-crm-side';
    await findOrCreate(cashier, { phone: phone(7), name: `D ${run}` });
    eq('a key CRM does not know: stops, and says so', (await sendCrm(DEV_CLIENT_ID)).outcome, 'BAD_KEY');
    ok('the owner\'s page names the problem', /does not know this till's key/.test(((await crmStatus(DEV_CLIENT_ID)) as any).problem ?? ''));
    process.env.CRM_SOURCE_SECRET = realSecret;

    await customerChanged(prisma, DEV_CLIENT_ID, 'no-such-customer');
    ok('a customer that is not there is skipped quietly; the counter never stops for CRM', true);
  } finally {
    await restore();
    useCrmTransport(null);
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
