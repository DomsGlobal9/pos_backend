/**
 * Empties the POS production database of the test shop (dev-shop) left by the production-build test runs.
 * Keeps the migration record and the 11 built-in permissions. Refuses to touch anything if any shop
 * other than dev-shop is present -- so once a real shop (sphl) is set up, this can never run.
 *
 *   (PowerShell, in D:\villy\pos\backend, with $env:DATABASE_URL set from .env.production)
 *   node src/scripts/prod-clear-test-shop.cjs
 */
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

(async () => {
  const keep = ['_prisma_migrations', 'permissions'];
  const tables = (await p.$queryRawUnsafe(`select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE'`))
    .map(t => t.table_name).filter(t => !keep.includes(t));

  const shops = new Set();
  for (const c of await p.$queryRawUnsafe(`select table_name, column_name from information_schema.columns where table_schema='public' and column_name in ('client_id','clientId')`)) {
    for (const r of await p.$queryRawUnsafe(`select distinct "${c.column_name}"::text id from "${c.table_name}"`)) shops.add(r.id);
  }
  const others = [...shops].filter(s => s !== 'dev-shop');
  if (others.length) throw new Error(`Stopped: another shop is in this database (${others.join(', ')}). Nothing was deleted.`);
  if (!shops.size) { console.log('Already empty. Nothing to do.'); return; }

  await p.$executeRawUnsafe(`truncate ${tables.map(t => `"${t}"`).join(', ')} restart identity`);
  console.log(`Emptied ${tables.length} tables. Kept: ${keep.join(', ')}.`);

  const left = {};
  for (const t of [...tables, ...keep]) {
    const [{ n }] = await p.$queryRawUnsafe(`select count(*)::int n from "${t}"`);
    if (n) left[t] = n;
  }
  console.log('Rows left:', JSON.stringify(left));
})()
  .catch(e => { console.error(e.message); process.exitCode = 1; })
  .finally(() => p.$disconnect());
