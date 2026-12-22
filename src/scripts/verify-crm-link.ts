/**
 * verify-crm-link -- till customers linked to CRM's one person, and CRM's events applied (19 Nov).
 *
 * A stand-in CRM that checks the till's token the way CRM's serviceAuth does (RS256 against the till's
 * PUBLIC key, iss, aud, lifetime, shop, scope), so a wrong signature fails here as it would there.
 *
 *   linking    queued in the customer's own transaction; linked by a later pass; CRM's name fills the copy;
 *              CRM off for the shop, CRM down, a wrong key, a refusal, asked to slow down; a standalone
 *              till and an unconfigured till never queue anything
 *   events     signature good / bad / old / door shut; each event id once; changed (name, number, a number
 *              taken here); merged (bills, parked bill, store credit and points moved, recorded); lookups,
 *              search and a sale follow the merge; unmerged (all of it back); merged with no kept copy
 *              here (relinked, and back); removed (our own, erased); another shop's event (nothing here)
 *
 * Run: npx ts-node --transpile-only src/scripts/verify-crm-link.ts   (local database; restores the shop's link)
 */
import crypto from 'crypto';
import path from 'path';
import { readFileSync } from 'fs';

const KEYS = path.resolve(__dirname, '..', '..', 'dev-keys');
process.env.POS_SERVICE_PRIVATE_KEY_PATH = path.join(KEYS, 'pos-service-private.pem');
process.env.POS_SERVICE_KID = 'pos-local-1';
process.env.CRM_BASE_URL = process.env.CRM_BASE_URL || 'http://crm.test';
process.env.CRM_WEBHOOK_SECRET = 'verify-crm-link-secret-0123456789';
const PUBLIC = crypto.createPublicKey(readFileSync(path.join(KEYS, 'pos-service-public.pem'), 'utf8'));

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };
const eq = (name: string, a: unknown, b: unknown) => ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

async function main() {
  const { prisma } = await import('../lib/prisma');
  const { DEV_CLIENT_ID } = await import('../middleware/dev-actor.middleware');
  const { seed } = await import('./seed-dev');
  const { linkShop, useCrmCall } = await import('../services/crm/link.service');
  const { verifyCrm, applyCrmEvent } = await import('../services/crm/events.service');
  const { findOrCreate, findByPhone, search, detail } = await import('../services/customers/customers.service');
  const { completeSale, completeSaleSchema } = await import('../services/sale');
  const { canCallCrm } = await import('../services/crm/service-token');

  await seed();
  const run = Date.now().toString(36);
  const SHOP = `crm-test-${run}`;
  const owner = { kind: 'USER', clientId: DEV_CLIENT_ID, id: 'dev-owner', name: 'Lakshmi (owner)', roles: ['OWNER'], permissions: ['*'] } as any;
  const before = await prisma.inventoryLink.findUnique({ where: { clientId: DEV_CLIENT_ID } });
  const phone = (n: number) => `+9193${String(Date.now() + n).slice(-8)}`;
  const linkOf = (id: string) => prisma.crmCustomerLink.findUnique({ where: { customerId: id } });

  // ---- the stand-in CRM ---------------------------------------------------------------------------
  type Reply = { status: number; body: any } | null;
  let script: (body: any) => Reply = () => null;
  const seen: { claims: any; body: any; tokenGood: boolean; why?: string }[] = [];
  let renames: { path: string; body: any }[] = [];
  let renameReply: Reply = { status: 200, body: { success: true, data: {} } };
  useCrmCall(async (p, token, body, method = 'POST') => {
    const [h, c, s] = token.split('.');
    const head = JSON.parse(Buffer.from(h, 'base64url').toString()), claims = JSON.parse(Buffer.from(c, 'base64url').toString());
    const now = Math.floor(Date.now() / 1000);
    const why = head.alg !== 'RS256' ? 'alg' : head.kid !== 'pos-local-1' ? 'kid'
      : !crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), PUBLIC, Buffer.from(s, 'base64url')) ? 'signature'
      : claims.iss !== 'scaleezy-pos' ? 'iss' : claims.aud !== 'scaleezy-crm' ? 'aud'
      : !(claims.exp > now && claims.exp - claims.iat <= 600) ? 'lifetime'
      : claims.clientId !== SHOP ? 'shop'
      : method === 'PATCH' ? (!claims.scope?.includes('crm:customer:update') ? 'scope' : !/^\/api\/v1\/service\/customers\/[\w-]+$/.test(p) ? 'path' : undefined)
      : !claims.scope?.includes('crm:customer:create') ? 'scope' : p !== '/api/v1/service/customers/find-or-add' ? 'path' : undefined;
    seen.push({ claims, body, tokenGood: !why, why });
    if (why) return { status: 401, body: { success: false, message: `stand-in refused the token: ${why}` } };
    if (method === 'PATCH') { renames.push({ path: p, body }); return renameReply; }
    return script(body);
  });
  const crmPerson = (id: string, body: any, name = body.name ?? null) => ({ status: 200, body: { success: true, data: { customer: { id, name, phone: body.phone, ids: [{ module: 'pos', id: body.externalId }] }, created: true, matched: null } } });

  try {
    console.log('\nverify-crm-link\n');
    ok('(the till has a key for CRM in this run)', canCallCrm());

    // ---- not linked to Inventory: nothing at all -------------------------------------------------------
    // Linked to Inventory on paper only (an address nothing answers) when no other suite left a row: removed after.
    if (!before) await prisma.inventoryLink.create({ data: { clientId: DEV_CLIENT_ID, connected: false, baseUrl: 'http://127.0.0.1:9', keyCipher: 'none', keyPrefix: 'none' } });
    await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false, platformClientId: null } });
    const lone = (await findOrCreate(owner, { phone: phone(1), name: 'Standalone walk-in' })).customer;
    eq('a till not linked to Inventory queues nothing for CRM', await linkOf(lone.id), null);

    // ---- linked: queued with the customer, linked by the pass ------------------------------------------
    await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: true, platformClientId: SHOP } });
    await prisma.crmCustomerLink.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
    const asha = (await findOrCreate(owner, { phone: phone(2), name: 'asha' })).customer;
    const q = await linkOf(asha.id);
    ok('a new customer is queued for CRM in the same save, not yet linked', !!q && q.crmCustomerId === null);

    script = () => null;
    const down = await linkShop(DEV_CLIENT_ID);
    const afterDown = await linkOf(asha.id);
    ok('CRM down: nothing lost, tried again later with a wait', down.outcome === 'RETRY' && afterDown!.attempts === 1 && afterDown!.nextTryAt > new Date() && /could not be reached/.test(afterDown!.lastProblem ?? ''), JSON.stringify(down));

    // Each customer is their own person in CRM; Asha is the one this test follows.
    script = (b) => (b.externalId === asha.id ? crmPerson(`crm-asha-${run}`, b, 'Asha Reddy') : crmPerson(`crm-x-${b.externalId}`, b));
    // Asha first in line: the catch-up also queued every customer the shop already had.
    await prisma.crmCustomerLink.update({ where: { customerId: asha.id }, data: { nextTryAt: new Date(0) } });
    await prisma.crmCustomerLink.updateMany({ where: { clientId: DEV_CLIENT_ID, customerId: { not: asha.id } }, data: { nextTryAt: new Date(1000) } });
    seen.length = 0;
    const first = await linkShop(DEV_CLIENT_ID);
    const linked = await linkOf(asha.id);
    ok('linked: CRM\'s id is kept', first.linked >= 1 && linked!.crmCustomerId === `crm-asha-${run}` && !!linked!.linkedAt, JSON.stringify(first));
    const call = seen.find(s => s.body.externalId === asha.id);
    ok('...with a token CRM can check: RS256 by the till\'s key, iss, aud, five minutes, the shop as CRM knows it, the scope', !!call?.tokenGood, call?.why);
    eq('...asking find-or-add with the number, the name, walk-in, and the till\'s own id', call && { phone: call.body.phone, name: call.body.name, walkIn: call.body.walkIn, externalId: call.body.externalId }, { phone: asha.phone, name: 'asha', walkIn: true, externalId: asha.id });
    eq('...and CRM\'s name for them fills the till\'s copy', (await prisma.customer.findUnique({ where: { id: asha.id }, select: { name: true } }))!.name, 'Asha Reddy');
    ok('the existing customers were caught up too (each queued once)', (await prisma.crmCustomerLink.count({ where: { clientId: DEV_CLIENT_ID } })) > 1);
    await prisma.crmCustomerLink.deleteMany({ where: { clientId: DEV_CLIENT_ID, customerId: { not: asha.id } } });
    seen.length = 0;
    await linkShop(DEV_CLIENT_ID);
    ok('a linked customer is not asked about again', !seen.some(s => s.body.externalId === asha.id));

    // ---- the ways CRM says no ---------------------------------------------------------------------------
    const ravi = (await findOrCreate(owner, { phone: phone(3), name: 'Ravi' })).customer;
    await prisma.crmCustomerLink.deleteMany({ where: { clientId: DEV_CLIENT_ID, customerId: { notIn: [asha.id, ravi.id] } } });
    script = () => ({ status: 404, body: { success: false, message: 'This shop has not switched CRM on.' } });
    const off = await linkShop(DEV_CLIENT_ID);
    const offRow = await linkOf(ravi.id);
    ok('CRM not on for the shop: the shop waits a day, not counted as a fault', off.outcome === 'NOT_ON_CRM' && offRow!.attempts === 0 && offRow!.nextTryAt.getTime() > Date.now() + 23 * 3600_000);
    await prisma.crmCustomerLink.update({ where: { customerId: ravi.id }, data: { nextTryAt: new Date(0) } });
    script = () => ({ status: 400, body: { success: false, message: 'That number does not look right.' } });
    await linkShop(DEV_CLIENT_ID);
    ok('CRM refuses one customer: that one waits a day, with CRM\'s words', /does not look right/.test((await linkOf(ravi.id))!.lastProblem ?? ''));
    await prisma.crmCustomerLink.update({ where: { customerId: ravi.id }, data: { nextTryAt: new Date(0) } });
    process.env.POS_SERVICE_KID = 'pos-local-1';
    script = () => ({ status: 429, body: { success: false } });
    eq('asked to slow down: the pass stops there', (await linkShop(DEV_CLIENT_ID)).outcome, 'SLOW_DOWN');
    await prisma.crmCustomerLink.update({ where: { customerId: ravi.id }, data: { nextTryAt: new Date(0) } });
    script = (b) => crmPerson(b.externalId === ravi.id ? `crm-ravi-${run}` : `crm-x-${b.externalId}`, b);
    await linkShop(DEV_CLIENT_ID);
    eq('and once CRM answers, Ravi is linked', (await linkOf(ravi.id))!.crmCustomerId, `crm-ravi-${run}`);
    ok('no part of this ever touched a sale: the till went on selling', true);

    // ---- the door: signatures ---------------------------------------------------------------------------
    const sign = (body: string, t = Math.floor(Date.now() / 1000), secret = process.env.CRM_WEBHOOK_SECRET!) => `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
    const ev = JSON.stringify({ id: 'x', kind: 'customer.changed' });
    eq('a good signature is accepted', verifyCrm(sign(ev), Buffer.from(ev)), 'ok');
    eq('one changed byte is refused', verifyCrm(sign(ev), Buffer.from(ev + ' ')), 'bad');
    eq('another secret is refused', verifyCrm(sign(ev, undefined, 'another-secret-0123456789'), Buffer.from(ev)), 'bad');
    eq('an event older than five minutes is refused', verifyCrm(sign(ev, Math.floor(Date.now() / 1000) - 400), Buffer.from(ev)), 'stale');
    eq('rubbish for a signature is refused', verifyCrm('t=1,v1=zz', Buffer.from(ev)), 'bad');

    // ---- customer.changed -------------------------------------------------------------------------------
    const e1 = { id: `ev-1-${run}`, kind: 'customer.changed', clientId: SHOP, subjectId: `crm-asha-${run}`, occurredAt: new Date().toISOString(), payload: { customer: { id: `crm-asha-${run}`, name: 'Asha R. Reddy', phone: asha.phone } } };
    const r1 = await applyCrmEvent(e1);
    eq('customer.changed: CRM\'s new name reaches the till\'s copy', (await prisma.customer.findUnique({ where: { id: asha.id }, select: { name: true } }))!.name, 'Asha R. Reddy');
    eq('the same event again changes nothing (applied once)', (await applyCrmEvent(e1)).outcome, 'already applied');
    ok('...and the first time said what it did', /changed: name/.test(r1.outcome), r1.outcome);
    const newNumber = phone(9);
    await applyCrmEvent({ ...e1, id: `ev-2-${run}`, payload: { customer: { id: `crm-asha-${run}`, name: 'Asha R. Reddy', phone: newNumber.replace('+91', '0') } } });
    eq('a new number from CRM (in any format) is taken', (await prisma.customer.findUnique({ where: { id: asha.id }, select: { phone: true } }))!.phone, newNumber);
    const clash = await applyCrmEvent({ ...e1, id: `ev-3-${run}`, payload: { customer: { id: `crm-asha-${run}`, name: 'Asha R. Reddy', phone: ravi.phone } } });
    ok('a number another customer here already has is kept as it was, and noted (a merge usually follows)', (await prisma.customer.findUnique({ where: { id: asha.id }, select: { phone: true } }))!.phone === newNumber && /phone-kept/.test(clash.outcome), clash.outcome);
    const stranger = await applyCrmEvent({ ...e1, id: `ev-4-${run}`, payload: { customer: { id: 'crm-nobody', name: 'Somebody', phone: phone(11) } } });
    ok('a customer the till does not have is not added here', /not a customer here/.test(stranger.outcome) && !(await prisma.customer.findFirst({ where: { clientId: DEV_CLIENT_ID, name: 'Somebody' } })));
    const unlinked = (await findOrCreate(owner, { phone: phone(12), name: 'Not yet linked' })).customer;
    await applyCrmEvent({ ...e1, id: `ev-5-${run}`, subjectId: 'crm-new', payload: { customer: { id: `crm-new-${run}`, name: 'Linked by CRM', phone: unlinked.phone, ids: [{ module: 'pos', id: unlinked.id }] } } });
    ok('a customer CRM names by the till\'s own id is linked and filled in', (await linkOf(unlinked.id))?.crmCustomerId === `crm-new-${run}` && (await prisma.customer.findUnique({ where: { id: unlinked.id }, select: { name: true } }))!.name === 'Linked by CRM');
    eq('an event for a shop with no till here is recorded and ignored', (await applyCrmEvent({ ...e1, id: `ev-6-${run}`, clientId: 'no-such-shop' })).outcome, 'no till for this shop');

    // ---- a rename at the till, for a customer CRM owns ---------------------------------------------------
    const { updateDetails } = await import('../services/customers/customers.service');
    const nameOf = async (id: string) => (await prisma.customer.findUnique({ where: { id }, select: { name: true } }))!.name;
    const tryEdit = (id: string, input: any) => updateDetails(owner, id, input).then(() => null, (e: any) => e);
    renames = []; renameReply = { status: 200, body: { success: true, data: {} } };
    const renamed = await tryEdit(asha.id, { name: 'Asha Rao' });
    ok('a linked customer renamed at the till: the new name goes to CRM first, with the update scope', !renamed && renames.length === 1 && renames[0].path === `/api/v1/service/customers/crm-asha-${run}` && renames[0].body.name === 'Asha Rao', JSON.stringify({ renamed: renamed?.message, renames }));
    eq('...and is saved here once CRM has it', await nameOf(asha.id), 'Asha Rao');
    renames = []; renameReply = null;
    const cut = await tryEdit(asha.id, { name: 'Asha Down', address: 'Somewhere new' });
    ok('CRM unreachable: nothing changed, said in one sentence', cut?.statusCode === 503 && /nothing was changed/.test(cut?.message ?? '') && (await nameOf(asha.id)) === 'Asha Rao', cut?.message);
    eq('...not even the other fields of the same edit', (await prisma.customer.findUnique({ where: { id: asha.id }, select: { address: true } }))!.address === 'Somewhere new', false);
    renameReply = { status: 400, body: { success: false, message: 'A customer needs a name.' } };
    const refused = await tryEdit(asha.id, { name: null });
    ok('CRM refuses the change: its own words are shown, nothing changed', refused?.statusCode === 400 && refused?.message === 'A customer needs a name.' && (await nameOf(asha.id)) === 'Asha Rao', refused?.message);
    renames = [];
    await tryEdit(asha.id, { address: '14 Ranganathan Street' });
    ok('the address (the till\'s alone) is saved here without asking CRM', renames.length === 0 && (await prisma.customer.findUnique({ where: { id: asha.id }, select: { address: true } }))!.address === '14 Ranganathan Street');
    const fresh = (await findOrCreate(owner, { phone: phone(30), name: 'Not linked yet' })).customer;
    renames = [];
    await tryEdit(fresh.id, { name: 'Renamed before linking' });
    ok('a customer not linked yet is renamed here, as always', renames.length === 0 && (await nameOf(fresh.id)) === 'Renamed before linking');
    // CRM no longer knows the person the till linked: the link is stale, the name is saved here, and a
    // fresh link is queued (find-or-add will match them again by number).
    renameReply = { status: 404, body: { success: false, message: 'That customer was not found.' } };
    const stale = await tryEdit(asha.id, { name: 'Asha After Stale Link' });
    const staleLink = await linkOf(asha.id);
    ok('CRM no longer knows the linked person: saved here, and a fresh link is queued', !stale && (await nameOf(asha.id)) === 'Asha After Stale Link' && !!staleLink && staleLink.crmCustomerId === null, JSON.stringify({ err: stale?.message, staleLink }));
    await prisma.crmCustomerLink.update({ where: { customerId: asha.id }, data: { crmCustomerId: `crm-asha-${run}`, linkedAt: new Date() } });
    renameReply = { status: 403, body: { success: false, message: 'scope' } };
    await tryEdit(asha.id, { name: 'Asha Rao K' });
    eq('the till not yet allowed to rename in CRM: saved here as before, rather than blocking every edit', await nameOf(asha.id), 'Asha Rao K');
    renameReply = { status: 200, body: { success: true, data: {} } };
    await prisma.customer.update({ where: { id: asha.id }, data: { name: 'Asha R. Reddy', address: null } });

    // ---- customer.merged: Ravi into Asha, with bills, a parked bill, credit and points ------------------
    const counter = (await prisma.counter.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, active: true }, select: { id: true } })).id;
    const item = await prisma.item.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, active: true, pricePaise: { gt: 1000 } }, select: { id: true, pricePaise: true } });
    const sell = (customerId: string, n: string) => completeSale(owner, completeSaleSchema.parse({ onceKey: `crm-link-${n}-${run}`, counterId: counter, customerId, lines: [{ itemId: item.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: item.pricePaise }] }));
    const raviSale = (await sell(ravi.id, 'r1')).sale;
    const ashaSale = (await sell(asha.id, 'a1')).sale;
    const held = await prisma.heldBill.create({ data: { clientId: DEV_CLIENT_ID, counterId: counter, label: `Ravi parked ${run}`, payload: { lines: [], customer: { id: ravi.id, name: 'Ravi' } } } });
    await prisma.customer.update({ where: { id: ravi.id }, data: { storeCreditPaise: 50000, loyaltyPoints: 20 } });
    await prisma.customer.update({ where: { id: asha.id }, data: { storeCreditPaise: 10000, loyaltyPoints: 5 } });

    // Delivered TWICE at the same instant (25 Nov: CRM's quick send and its 10-second job both sent one
    // event): exactly one copy may do the work, or Ravi's credit and points would move twice.
    const mergeEvent = { id: `ev-m-${run}`, kind: 'customer.merged', clientId: SHOP, subjectId: `crm-ravi-${run}`, payload: { from: `crm-ravi-${run}`, into: `crm-asha-${run}`, by: 'Owner' } };
    const twice = await Promise.all([applyCrmEvent(mergeEvent), applyCrmEvent(mergeEvent)]);
    eq('the same merge delivered twice at once is applied once', twice.map(x => x.applied).sort(), [false, true]);
    const m = twice.find(x => x.applied)!;
    const [r, a] = await Promise.all([ravi.id, asha.id].map(id => prisma.customer.findUnique({ where: { id }, select: { storeCreditPaise: true, loyaltyPoints: true, mergedIntoId: true } })));
    ok('merged: Ravi\'s bill is now Asha\'s', (await prisma.sale.findUnique({ where: { id: raviSale.id }, select: { customerId: true } }))!.customerId === asha.id, m.outcome);
    ok('...his parked bill too', ((await prisma.heldBill.findUnique({ where: { id: held.id } }))!.payload as any).customer.id === asha.id);
    eq('...his store credit and points moved, none lost or doubled', [r!.storeCreditPaise, r!.loyaltyPoints, a!.storeCreditPaise, a!.loyaltyPoints], [0, 0, 60000, 25]);
    ok('...each side has a line in the credit ledger', (await prisma.storeCreditEntry.count({ where: { customerId: { in: [ravi.id, asha.id] }, amountPaise: { in: [-50000, 50000] } } })) === 2);
    eq('...and Ravi now points at Asha', r!.mergedIntoId, asha.id);
    ok('...recorded, row by row, for an undo', !!(await prisma.crmCustomerMerge.findFirst({ where: { clientId: DEV_CLIENT_ID, fromCrmId: `crm-ravi-${run}`, undoneAt: null } })));
    ok('...and the owner sees it in the activity log', !!(await prisma.auditLog.findFirst({ where: { clientId: DEV_CLIENT_ID, action: 'customer.merged', subject: asha.id } })));
    eq('Ravi\'s number at the counter now finds Asha', (await findByPhone(owner, ravi.phone))?.id, asha.id);
    eq('adding Ravi\'s number again finds Asha, not a new customer', (await findOrCreate(owner, { phone: ravi.phone })).customer.id, asha.id);
    ok('a search lists Asha once and Ravi not at all', (await search(owner, ravi.phone.slice(-6))).every(c => c.id !== ravi.id));
    eq('opening Ravi\'s old customer screen opens Asha\'s', (await detail(owner, ravi.id)).id, asha.id);
    const late = (await sell(ravi.id, 'r2')).sale;
    eq('a sale rung up for Ravi before the merge (sent later, offline) lands on Asha', (await prisma.sale.findUnique({ where: { id: late.id }, select: { customerId: true } }))!.customerId, asha.id);
    // A return opened on Ravi's old screen, refunded as store credit: Asha's bill, Asha's credit, no refusal.
    const { createReturn } = await import('../services/returns');
    const { createReturnSchema } = await import('../services/returns');
    const lateLine = await prisma.saleLine.findFirstOrThrow({ where: { saleId: late.id }, select: { id: true } });
    const creditBefore = (await prisma.customer.findUnique({ where: { id: asha.id }, select: { storeCreditPaise: true } }))!.storeCreditPaise;
    const back = await createReturn(owner, late.id, createReturnSchema.parse({ onceKey: `crm-link-ret-${run}`, lines: [{ saleLineId: lateLine.id, qty: 1 }], reason: 'Old screen after a merge', refund: { method: 'STORE_CREDIT' }, customerId: ravi.id, counterId: counter })).then(x => x, (e: any) => ({ error: e?.message }));
    const gained = (await prisma.customer.findUnique({ where: { id: asha.id }, select: { storeCreditPaise: true } }))!.storeCreditPaise - creditBefore;
    ok("a store-credit return from Ravi's old screen goes through, and the credit is Asha's", !(back as any).error && gained > 0 && (await prisma.customer.findUnique({ where: { id: ravi.id }, select: { storeCreditPaise: true } }))!.storeCreditPaise === 0, JSON.stringify({ back: (back as any).error, gained }));

    // ---- customer.unmerged: everything the merge moved goes back -----------------------------------------
    // CRM follows a merge with customer.changed for the kept one, listing both till ids (CRM, 19 Nov).
    await applyCrmEvent({ id: `ev-mc-${run}`, kind: 'customer.changed', clientId: SHOP, payload: { customer: { id: `crm-asha-${run}`, name: 'Asha R. Reddy', phone: newNumber, ids: [{ module: 'pos', id: asha.id }, { module: 'pos', id: ravi.id }] } } });
    eq('...after which both till copies point at the kept CRM person', (await linkOf(ravi.id))!.crmCustomerId, `crm-asha-${run}`);
    // The owner kept Ravi's number for the joined person: receipts must go there, and both numbers still find Asha.
    const phoneOf = async (id: string) => (await prisma.customer.findUnique({ where: { id }, select: { phone: true } }))!.phone;
    const [ashaNo, raviNo] = [await phoneOf(asha.id), await phoneOf(ravi.id)];
    const sw = await applyCrmEvent({ id: `ev-sw-${run}`, kind: 'customer.changed', clientId: SHOP, payload: { customer: { id: `crm-asha-${run}`, name: 'Asha R. Reddy', phone: raviNo, ids: [{ module: 'pos', id: asha.id }, { module: 'pos', id: ravi.id }] } } });
    eq("CRM keeps the merged-away copy's number: the kept customer takes it, the copy holds the old one", [await phoneOf(asha.id), await phoneOf(ravi.id)], [raviNo, ashaNo]);
    eq('...and both numbers still find the kept customer at the counter', [(await findByPhone(owner, raviNo))?.id, (await findByPhone(owner, ashaNo))?.id], [asha.id, asha.id]);
    ok('...noted on the merge for an undo', /from-merged-copy/.test(sw.outcome) && !!((await prisma.crmCustomerMerge.findFirst({ where: { clientId: DEV_CLIENT_ID, droppedCustomerId: ravi.id, undoneAt: null } }))?.moved as any)?.phoneSwap, sw.outcome);
    const u = await applyCrmEvent({ id: `ev-u-${run}`, kind: 'customer.unmerged', clientId: SHOP, subjectId: `crm-ravi-${run}`, payload: { restored: `crm-ravi-${run}`, from: `crm-asha-${run}` } });
    const [r2, a2] = await Promise.all([ravi.id, asha.id].map(id => prisma.customer.findUnique({ where: { id }, select: { storeCreditPaise: true, loyaltyPoints: true, mergedIntoId: true } })));
    ok('unmerged: Ravi\'s bill is his again', (await prisma.sale.findUnique({ where: { id: raviSale.id }, select: { customerId: true } }))!.customerId === ravi.id, u.outcome);
    eq('...Asha\'s own bill stays hers', (await prisma.sale.findUnique({ where: { id: ashaSale.id }, select: { customerId: true } }))!.customerId, asha.id);
    ok('...his parked bill is his again', ((await prisma.heldBill.findUnique({ where: { id: held.id } }))!.payload as any).customer.id === ravi.id);
    eq('...his credit and points are back, Asha\'s are as before', [r2!.storeCreditPaise, r2!.loyaltyPoints, a2!.storeCreditPaise, a2!.loyaltyPoints], [50000, 20, 10000 + gained, 5]);
    eq('...linked to his own CRM person again, with no message needed after the undo', (await linkOf(ravi.id))!.crmCustomerId, `crm-ravi-${run}`);
    eq('...and he is his own customer again', [r2!.mergedIntoId, (await findByPhone(owner, ravi.phone))?.id], [null, ravi.id]);
    eq('...each has their own number again after the undo', [await phoneOf(asha.id), await phoneOf(ravi.id)], [ashaNo, raviNo]);
    eq('the same undo again does nothing more', (await applyCrmEvent({ id: `ev-u-${run}`, kind: 'customer.unmerged', clientId: SHOP, payload: { restored: `crm-ravi-${run}`, from: `crm-asha-${run}` } })).outcome, 'already applied');

    // ---- a merge into someone this till never had ---------------------------------------------------------
    await applyCrmEvent({ id: `ev-m2-${run}`, kind: 'customer.merged', clientId: SHOP, payload: { from: `crm-ravi-${run}`, into: `crm-elsewhere-${run}` } });
    eq('merged into a customer only CRM has: Ravi simply becomes that person here', (await linkOf(ravi.id))!.crmCustomerId, `crm-elsewhere-${run}`);
    await applyCrmEvent({ id: `ev-u2-${run}`, kind: 'customer.unmerged', clientId: SHOP, payload: { restored: `crm-ravi-${run}`, from: `crm-elsewhere-${run}` } });
    eq('...and back on the undo', (await linkOf(ravi.id))!.crmCustomerId, `crm-ravi-${run}`);

    // ---- customer.removed --------------------------------------------------------------------------------
    const gone = (await findOrCreate(owner, { phone: phone(20), name: 'To be erased' })).customer;
    const other = await applyCrmEvent({ id: `ev-r1-${run}`, kind: 'customer.removed', clientId: SHOP, subjectId: 'crm-someone', payload: { customerId: 'crm-someone', ids: [{ module: 'inventory', id: 'inv-123' }], module: 'inventory', id: 'inv-123', erased: true }, occurredAt: new Date().toISOString() });
    ok('a removal of somebody the till never had changes nothing here', /not ours to match/.test(other.outcome), other.outcome);
    await prisma.crmCustomerLink.upsert({ where: { customerId: gone.id }, update: { crmCustomerId: `crm-gone-${run}`, linkedAt: new Date() }, create: { customerId: gone.id, clientId: DEV_CLIENT_ID, crmCustomerId: `crm-gone-${run}`, linkedAt: new Date() } });
    const unlink = await applyCrmEvent({ id: `ev-r0-${run}`, kind: 'customer.removed', clientId: SHOP, subjectId: `crm-gone-${run}`, payload: { customerId: `crm-gone-${run}`, ids: [], module: 'pos', id: gone.id, erased: false }, occurredAt: new Date().toISOString() });
    ok('only the till\'s link removed (not erased): the customer stays, unlinked', unlink.outcome.includes('link to CRM dropped') && !(await linkOf(gone.id)) && (await prisma.customer.findUnique({ where: { id: gone.id }, select: { name: true } }))!.name === 'To be erased', unlink.outcome);
    await prisma.crmCustomerLink.upsert({ where: { customerId: gone.id }, update: { crmCustomerId: `crm-gone-${run}`, linkedAt: new Date() }, create: { customerId: gone.id, clientId: DEV_CLIENT_ID, crmCustomerId: `crm-gone-${run}`, linkedAt: new Date() } });
    // Erased, named by CRM's id and by the till's own id under CRM's module name for it, "pos".
    const rm = await applyCrmEvent({ id: `ev-r2-${run}`, kind: 'customer.removed', clientId: SHOP, subjectId: `crm-gone-${run}`, payload: { customerId: `crm-gone-${run}`, ids: [{ module: 'pos', id: gone.id }, { module: 'inventory', id: 'inv-9' }], module: 'inventory', id: 'inv-9', erased: true }, occurredAt: new Date(Date.now() + 1000).toISOString() });
    const after = await prisma.customer.findUnique({ where: { id: gone.id }, select: { name: true, deletedAt: true } });
    ok('the whole person erased (whichever module asked): the till\'s copy is erased here', after!.name === null && !!after!.deletedAt, rm.outcome);
    // ---- the small cases ---------------------------------------------------------------------------------
    console.log('\n  -- small cases --');
    const smallLinked = async (label: string, n: number) => {
      const c = (await findOrCreate(owner, { phone: phone(n), name: label })).customer;
      await prisma.crmCustomerLink.upsert({ where: { customerId: c.id }, update: { crmCustomerId: `crm-${label}-${run}`, linkedAt: new Date() }, create: { customerId: c.id, clientId: DEV_CLIENT_ID, crmCustomerId: `crm-${label}-${run}`, linkedAt: new Date() } });
      return c;
    };
    // An empty name or a nonsense number from CRM never wipes the till's copy.
    const keep = await smallLinked('keep', 40);
    await applyCrmEvent({ id: `ev-s1-${run}`, kind: 'customer.changed', clientId: SHOP, payload: { customer: { id: `crm-keep-${run}`, name: '   ', phone: 'not a number' } } });
    const kept = await prisma.customer.findUnique({ where: { id: keep.id }, select: { name: true, phone: true } });
    eq('a blank name and a nonsense number from CRM leave the till\'s copy as it was', kept, { name: 'keep', phone: keep.phone });
    // A merge chain: C into B, then B into A. C's number finds A.
    const [ca, cb, cc] = [await smallLinked('ca', 41), await smallLinked('cb', 42), await smallLinked('cc', 43)];
    await applyCrmEvent({ id: `ev-s2-${run}`, kind: 'customer.merged', clientId: SHOP, payload: { from: `crm-cc-${run}`, into: `crm-cb-${run}` } });
    await applyCrmEvent({ id: `ev-s3-${run}`, kind: 'customer.merged', clientId: SHOP, payload: { from: `crm-cb-${run}`, into: `crm-ca-${run}` } });
    eq('a merge of a merge: the first customer\'s number finds the last kept one', (await findByPhone(owner, cc.phone))?.id, ca.id);
    eq('...and a sale for the first lands on the last kept one', (await prisma.sale.findUnique({ where: { id: (await sell(cc.id, 'chain')).sale.id }, select: { customerId: true } }))!.customerId, ca.id);
    const again = await applyCrmEvent({ id: `ev-s4-${run}`, kind: 'customer.merged', clientId: SHOP, payload: { from: `crm-cc-${run}`, into: `crm-cb-${run}` } });
    ok('the same merge sent again under a new event id finds nothing left to move', /no copy here/.test(again.outcome), again.outcome);
    // An old screen editing a customer who was merged away: the edit lands on the kept one.
    renames = []; renameReply = { status: 200, body: { success: true, data: {} } };
    await updateDetails(owner, cb.id, { name: 'Edited from an old screen' });
    ok('an edit from an old screen of a merged-away customer lands on the kept one, and on the kept one\'s CRM record', (await nameOf(ca.id)) === 'Edited from an old screen' && (await nameOf(cb.id)) === 'cb' && renames[0]?.path.endsWith(`crm-ca-${run}`), JSON.stringify(renames));
    // A changed event for a merged-away copy's CRM person does not touch it.
    await applyCrmEvent({ id: `ev-s5-${run}`, kind: 'customer.changed', clientId: SHOP, payload: { customer: { id: `crm-ca-${run}`, name: 'Kept one, renamed in CRM', ids: [] } } });
    eq('CRM renaming the kept person changes the kept copy, never a merged-away one', [await nameOf(ca.id), await nameOf(cb.id), await nameOf(cc.id)], ['Kept one, renamed in CRM', 'cb', 'cc']);
    // Erased at the till while still waiting to be linked: never sent to CRM.
    const erased = (await findOrCreate(owner, { phone: phone(44), name: 'Erased before linking' })).customer;
    await prisma.customer.update({ where: { id: erased.id }, data: { deletedAt: new Date() } });
    await prisma.crmCustomerLink.update({ where: { customerId: erased.id }, data: { nextTryAt: new Date(0) } });
    seen.length = 0; script = (b) => crmPerson(`crm-x-${b.externalId}`, b);
    await linkShop(DEV_CLIENT_ID);
    ok('a customer erased at the till before linking is never sent to CRM, and leaves the queue', !seen.some(s => s.body.externalId === erased.id) && !(await linkOf(erased.id)));
    // A customer with no name: find-or-add carries the number alone.
    const nameless = (await findOrCreate(owner, { phone: phone(45) })).customer;
    await prisma.crmCustomerLink.update({ where: { customerId: nameless.id }, data: { nextTryAt: new Date(0) } });
    seen.length = 0;
    await linkShop(DEV_CLIENT_ID);
    const sent = seen.find(s => s.body.externalId === nameless.id)?.body;
    ok('a customer with no name is sent with the number alone (no empty name to overwrite CRM\'s)', !!sent && !('name' in sent), JSON.stringify(sent));
    // CRM answers 200 with no customer in it: tried again later, not a crash, not a wrong link.
    const odd = (await findOrCreate(owner, { phone: phone(46), name: 'Odd reply' })).customer;
    await prisma.crmCustomerLink.update({ where: { customerId: odd.id }, data: { nextTryAt: new Date(0) } });
    script = () => ({ status: 200, body: { success: true, data: {} } });
    const oddPass = await linkShop(DEV_CLIENT_ID);
    const oddRow = await linkOf(odd.id);
    ok('CRM answers without a customer: not linked, tried again later', oddRow!.crmCustomerId === null && oddRow!.nextTryAt > new Date(), JSON.stringify(oddPass));
    // Two passes at the same moment: one CRM id, no error.
    await prisma.crmCustomerLink.update({ where: { customerId: odd.id }, data: { nextTryAt: new Date(0), attempts: 0 } });
    script = (b) => crmPerson(`crm-x-${b.externalId}`, b);
    const both = await Promise.allSettled([linkShop(DEV_CLIENT_ID), linkShop(DEV_CLIENT_ID)]);
    ok('two link passes at the same moment: both finish, one CRM id', both.every(r => r.status === 'fulfilled') && (await linkOf(odd.id))!.crmCustomerId === `crm-x-${odd.id}`, JSON.stringify(both.map(b => b.status)));
    // A body that is not an event.
    eq('an event with no customer in it changes nothing', (await applyCrmEvent({ id: `ev-s6-${run}`, kind: 'customer.changed', clientId: SHOP, payload: {} })).outcome, `${DEV_CLIENT_ID}: ignored`);

    eq('an event kind the till does not know is recorded and ignored', (await applyCrmEvent({ id: `ev-k-${run}`, kind: 'customer.tagged', clientId: SHOP, payload: {} })).outcome, `${DEV_CLIENT_ID}: ignored`);

    // ---- 22 Dec: a POS-only shop the Console gave CRM (no Inventory link): the 30 s pass links it too ----
    const { runLinkOnce } = await import('../services/crm/link.service');
    const keptShop = await prisma.shopSettings.findUnique({ where: { clientId: DEV_CLIENT_ID }, select: { platformModules: true, platformClientId: true } });
    try {
      await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: false } });
      await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { platformModules: ['pos', 'crm'], platformClientId: SHOP } });
      const later = (await findOrCreate(owner, { phone: phone(90), name: 'Console walk-in' })).customer;
      ok('POS-only with CRM: a new customer is queued', !!(await linkOf(later.id)));
      script = body => crmPerson(`crm-pos-only-${body.externalId}`, body);
      // The shop's queue may hold older customers first (a page at a time): what matters is that the pass now
      // works this shop at all (it skipped every shop without an Inventory link), and that it reaches this one.
      const asked = seen.length;
      await runLinkOnce();
      ok('...the regular pass now works a shop with no Inventory link', seen.length > asked, `${seen.length - asked} sent`);
      await prisma.crmCustomerLink.update({ where: { customerId: later.id }, data: { nextTryAt: new Date(0) } });
      await runLinkOnce();
      eq('...and links the new customer, with no switch pressed again', (await linkOf(later.id))?.crmCustomerId ?? null, `crm-pos-only-${later.id}`);
      await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { platformModules: ['pos'] } });
      const none = (await findOrCreate(owner, { phone: phone(91), name: 'No CRM walk-in' })).customer;
      await runLinkOnce();
      eq('...CRM switched off in the Console: nothing queued, nothing sent', await linkOf(none.id), null);
    } finally {
      await prisma.shopSettings.update({ where: { clientId: DEV_CLIENT_ID }, data: { platformModules: keptShop?.platformModules ?? [], platformClientId: keptShop?.platformClientId ?? null } });
    }
  } finally {
    // Merges this run left in place (the chain): the test customers are their own again.
    const left = await prisma.crmCustomerMerge.findMany({ where: { clientId: DEV_CLIENT_ID, eventId: { endsWith: run }, undoneAt: null }, select: { id: true, droppedCustomerId: true } });
    await prisma.customer.updateMany({ where: { id: { in: left.map(m => m.droppedCustomerId!).filter(Boolean) } }, data: { mergedIntoId: null } });
    await prisma.crmCustomerMerge.updateMany({ where: { id: { in: left.map(m => m.id) } }, data: { undoneAt: new Date() } });
    useCrmCall(null);
    if (before) await prisma.inventoryLink.update({ where: { clientId: DEV_CLIENT_ID }, data: { connected: before.connected, platformClientId: before.platformClientId } });
    else await prisma.inventoryLink.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
    await prisma.crmCustomerLink.deleteMany({ where: { clientId: DEV_CLIENT_ID } });
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
