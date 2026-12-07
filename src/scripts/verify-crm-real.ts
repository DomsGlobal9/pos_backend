/**
 * verify-crm-real -- the till against CRM's REAL local server (19 Nov). Local only, in two steps:
 *
 *   npx ts-node --transpile-only src/scripts/verify-crm-real.ts link
 *       A till shop of its own ("pos-crm-e2e", so no other customer is sent), linked as CRM's test shop
 *       "crm-identity-test". Two walk-ins, linked through CRM's real find-or-add: each gets CRM's id, the
 *       same id when asked again, and a refusal never stops the till. Prints the CRM ids, for the CRM chat
 *       to rename one, merge the other into it, and undo, in CRM's app.
 *
 *   npx ts-node --transpile-only src/scripts/verify-crm-real.ts check <stage>     stage: renamed | merged | undone
 *       Reads what CRM's real signed events did to the till's copies (the server at 4007 receives them).
 *
 *   npx ts-node --transpile-only src/scripts/verify-crm-real.ts cleanup
 *       Unlinks the test shop from CRM (its customers stay, local only).
 *
 * Needs: CRM on http://localhost:4008 trusting kid pos-local-1, and the till's server on 4007 started with
 * CRM's local webhook secret.
 */
import path from 'path';

const KEYS = path.resolve(__dirname, '..', '..', 'dev-keys');
process.env.POS_SERVICE_PRIVATE_KEY_PATH = path.join(KEYS, 'pos-service-private.pem');
process.env.POS_SERVICE_KID = 'pos-local-1';
process.env.CRM_BASE_URL = 'http://localhost:4008';

const SHOP = 'pos-crm-e2e';
const CRM_SHOP = 'crm-identity-test';
let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };

async function main() {
  const step = process.argv[2];
  const { prisma } = await import('../lib/prisma');
  const { createShop } = await import('../services/shop-setup');
  const { findOrCreate, findByPhone } = await import('../services/customers/customers.service');
  const { linkShop } = await import('../services/crm/link.service');
  const owner = { kind: 'USER', clientId: SHOP, id: 'x', name: 'CRM e2e owner', roles: ['OWNER'], permissions: ['*'] } as any;
  // The pair the LATEST "link" made (3 Dec: oldest-first read an earlier run's pair, so a check could pass
  // or fail on the wrong customers). Newest two, then A before B.
  const tests = async () => (await prisma.customer.findMany({ where: { clientId: SHOP, name: { startsWith: 'CRM link test' } }, include: { crmLink: true }, orderBy: { createdAt: 'desc' }, take: 2 }))
    .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.phone.localeCompare(y.phone));

  if (step === 'link') {
    console.log('\nverify-crm-real: link\n');
    if (!(await prisma.shopSettings.findFirst({ where: { clientId: SHOP } }))) {
      await createShop({ clientId: SHOP, shopName: 'POS CRM end-to-end', owner: { name: 'CRM e2e owner', email: 'crm-e2e@example.test', password: 'crm-e2e-pass-7391', pin: '7391' } });
    }
    // Linked to Inventory only on paper: an address nothing answers, so the other loops leave it alone.
    await prisma.inventoryLink.upsert({
      where: { clientId: SHOP },
      update: { connected: true, platformClientId: CRM_SHOP },
      create: { clientId: SHOP, connected: true, platformClientId: CRM_SHOP, baseUrl: 'http://127.0.0.1:9', keyCipher: 'none', keyPrefix: 'none' }
    });
    const n = Date.now() % 10_000_000;
    const a = (await findOrCreate(owner, { phone: `+91931${String(n).padStart(7, '0')}`, name: 'CRM link test A' })).customer;
    const b = (await findOrCreate(owner, { phone: `+91931${String(n + 1).padStart(7, '0')}`, name: 'CRM link test B' })).customer;
    ok('two walk-ins saved on the till, queued for CRM in the same save', !!(await prisma.crmCustomerLink.findUnique({ where: { customerId: a.id } })) && !!(await prisma.crmCustomerLink.findUnique({ where: { customerId: b.id } })));
    const r = await linkShop(SHOP);
    const [la, lb] = await Promise.all([a.id, b.id].map(id => prisma.crmCustomerLink.findUnique({ where: { customerId: id } })));
    ok('linked through CRM\'s real find-or-add: each has CRM\'s id', !!la?.crmCustomerId && !!lb?.crmCustomerId && la.crmCustomerId !== lb.crmCustomerId, `${JSON.stringify(r)} ${la?.lastProblem ?? ''} ${lb?.lastProblem ?? ''}`);
    // Asked again: the same person, never a second one.
    const first = la?.crmCustomerId;
    await prisma.crmCustomerLink.update({ where: { customerId: a.id }, data: { crmCustomerId: null, linkedAt: null, nextTryAt: new Date(0) } });
    await linkShop(SHOP);
    ok('asked again, CRM gives the same person (no second record)', (await prisma.crmCustomerLink.findUnique({ where: { customerId: a.id } }))?.crmCustomerId === first);
    console.log(`\n  For the CRM chat (shop ${CRM_SHOP}):\n    A = ${first}  (${a.phone}, "CRM link test A")\n    B = ${lb?.crmCustomerId}  (${b.phone}, "CRM link test B")`);
    console.log(`  Please: rename A to "CRM link test A renamed"; then merge B into A; then undo that merge.\n`);
  } else if (step === 'check') {
    const stage = process.argv[3];
    console.log(`\nverify-crm-real: check ${stage}\n`);
    const [a, b] = await tests();
    if (!a || !b) throw new Error('Run the "link" step first.');
    const events = await prisma.crmInboundEvent.findMany({ where: { clientId: CRM_SHOP }, orderBy: { receivedAt: 'desc' }, take: 6, select: { kind: true, outcome: true, receivedAt: true } });
    console.log('  events received from CRM, newest first:\n' + events.map(e => `    ${e.receivedAt.toISOString()} ${e.kind}: ${e.outcome}`).join('\n'));
    if (stage === 'renamed') ok('CRM\'s rename reached the till\'s copy', a.name === 'CRM link test A renamed', `name is "${a.name}"`);
    if (stage === 'merged') {
      ok('the merge reached the till: B now points at A', b.mergedIntoId === a.id, JSON.stringify({ b: b.mergedIntoId }));
      ok('...and B\'s number at the counter finds A', (await findByPhone({ ...owner, clientId: SHOP }, b.phone))?.id === a.id);
      ok('...recorded for an undo', !!(await prisma.crmCustomerMerge.findFirst({ where: { clientId: SHOP, droppedCustomerId: b.id, undoneAt: null } })));
    }
    if (stage === 'undone') {
      ok('the undo reached the till: B is its own customer again', b.mergedIntoId === null);
      ok('...and B\'s number finds B', (await findByPhone({ ...owner, clientId: SHOP }, b.phone))?.id === b.id);
      ok('...and the merge record is marked undone', !(await prisma.crmCustomerMerge.findFirst({ where: { clientId: SHOP, droppedCustomerId: b.id, undoneAt: null } })));
    }
  } else if (step === 'rename') {
    console.log('\nverify-crm-real: rename\n');
    const { updateDetails } = await import('../services/customers/customers.service');
    await prisma.inventoryLink.update({ where: { clientId: SHOP }, data: { connected: true, platformClientId: CRM_SHOP } });
    const n = Date.now() % 10_000_000;
    const c = (await findOrCreate(owner, { phone: `+91931${String(n + 5).padStart(7, '0')}`, name: 'CRM link test C' })).customer;
    await linkShop(SHOP);
    const crmId = (await prisma.crmCustomerLink.findUnique({ where: { customerId: c.id } }))?.crmCustomerId;
    ok('a walk-in linked through CRM', !!crmId);
    const since = new Date();
    await updateDetails(owner, c.id, { name: 'CRM link test C renamed at the till' });
    const now = (await prisma.customer.findUnique({ where: { id: c.id }, select: { name: true } }))!.name;
    ok('renamed at the till: saved here (CRM accepted it first)', now === 'CRM link test C renamed at the till', `name is "${now}"`);
    await new Promise(r => setTimeout(r, 4000));
    const back = await prisma.crmInboundEvent.count({ where: { clientId: CRM_SHOP, receivedAt: { gte: since } } });
    ok('...and CRM did not echo the change back to the till', back === 0, `${back} events came back`);
    console.log(`\n  For the CRM chat: ${crmId} should now be "CRM link test C renamed at the till".\n`);
  } else if (step === 'cleanup') {
    await prisma.inventoryLink.updateMany({ where: { clientId: SHOP }, data: { connected: false } });
    console.log('  the test shop is no longer linked to CRM (its customers stay, local only).');
  } else {
    throw new Error('Say link, check <renamed|merged|undone>, rename, or cleanup.');
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
