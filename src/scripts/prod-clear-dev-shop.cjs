/**
 * Removes the TEST shop (dev-shop) -- and any throwaway shop a test suite left behind -- from the POS
 * live database. Never sphl, never any other shop: only ids on the list below or with a test prefix.
 *
 *   (PowerShell, in D:\villy\pos\backend, with $env:DATABASE_URL set from .env.production)
 *   node src/scripts/prod-clear-dev-shop.cjs            # says what it would remove, removes nothing
 *   node src/scripts/prod-clear-dev-shop.cjs --yes      # removes it
 *
 * Every table is found from the database itself: those with a client_id column are cleared for that
 * shop; those without one (bill lines, role permissions, ...) are cleared through the table they
 * belong to. One transaction per shop: all of it goes, or none of it.
 */
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

const TEST_IDS = ['dev-shop'];
const TEST_PREFIXES = ['signin-ui-', 'setup-ui-', 'signin-', 'pilot-', 'pos-e2e-', 'qa-'];
const isTest = (id) => TEST_IDS.includes(id) || TEST_PREFIXES.some(x => id.startsWith(x));

(async () => {
  const go = process.argv.includes('--yes');
  const shops = (await p.$queryRawUnsafe(`select client_id id, shop_name name from shop_settings order by 1`));
  const targets = shops.filter(s => isTest(s.id));
  const kept = shops.filter(s => !isTest(s.id));
  console.log('Shops kept (never touched):', kept.map(s => `${s.id} (${s.name})`).join(', ') || 'none');
  console.log('Test shops to remove:', targets.map(s => s.id).join(', ') || 'none');
  if (!targets.length) return;

  const withClient = (await p.$queryRawUnsafe(`select table_name t from information_schema.columns where table_schema='public' and column_name='client_id'`)).map(r => r.t);
  // Tables without client_id, and the table (with one) they hang from.
  const fks = await p.$queryRawUnsafe(`
    select tc.table_name child, kcu.column_name col, ccu.table_name parent, ccu.column_name pcol
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name and kcu.table_schema = tc.table_schema
      join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name and ccu.table_schema = tc.table_schema
     where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = 'public'`);
  const children = fks.filter(f => !withClient.includes(f.child) && withClient.includes(f.parent));

  for (const shop of targets) {
    const counts = {};
    for (const t of withClient) {
      const [{ n }] = await p.$queryRawUnsafe(`select count(*)::int n from "${t}" where client_id = $1`, shop.id);
      if (n) counts[t] = n;
    }
    console.log(`\n${shop.id}:`, JSON.stringify(counts));
    if (!go) continue;

    await p.$transaction(async (tx) => {
      // Every delete this shop needs: the tables that hang from another table first, then the
      // tables with a client_id of their own.
      const todo = [
        ...children.map(c => ({ name: c.child, sql: `delete from "${c.child}" where "${c.col}" in (select "${c.pcol}" from "${c.parent}" where client_id = $1)` })),
        ...withClient.map(t => ({ name: t, sql: `delete from "${t}" where client_id = $1` }))
      ];
      // Which must go before which is not knowable in general, so go round until nothing is
      // refused: a table whose rows are still pointed at is simply tried again on the next pass.
      let left = todo;
      for (let pass = 0; pass < 15 && left.length; pass++) {
        const next = [];
        for (const step of left) {
          await tx.$executeRawUnsafe('savepoint s');
          try { await tx.$executeRawUnsafe(step.sql, shop.id); await tx.$executeRawUnsafe('release savepoint s'); }
          catch { await tx.$executeRawUnsafe('rollback to savepoint s'); next.push(step); }
        }
        if (next.length === left.length) break;
        left = next;
      }
      if (left.length) throw new Error(`could not clear: ${[...new Set(left.map(x => x.name))].join(', ')} -- nothing was removed for ${shop.id}`);
    }, { timeout: 120000, maxWait: 20000 });
    console.log(`removed ${shop.id}`);
  }

  if (!go) { console.log('\nNothing was removed. Run again with --yes to remove the test shops listed above.'); return; }
  const after = await p.$queryRawUnsafe(`select client_id id from shop_settings order by 1`);
  console.log('\nShops now:', after.map(s => s.id).join(', ') || 'none');
})()
  .catch(e => { console.error(e.message); process.exitCode = 1; })
  .finally(() => p.$disconnect());
