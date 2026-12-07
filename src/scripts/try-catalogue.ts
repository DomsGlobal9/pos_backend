export {};   // a module, so its main() does not clash with the other scripts' (typecheck)
/** Local only: pull a shop's catalogue with the key POS holds now (proves the key works). */
async function main() {
  const { syncCatalogue } = await import('../services/inventory-link');
  const { PERMISSIONS } = await import('../types/actor');
  const clientId = process.argv[2];
  const r: any = await syncCatalogue({ kind: 'USER', clientId, id: null, name: 'check', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) } as any, { full: true });
  console.log(JSON.stringify({ added: r.added, updated: r.updated, switchedOff: r.switchedOff, problems: (r.problems ?? []).length }));
  process.exit(0);
}
main().catch(e => { console.log('ERROR', e.message); process.exit(1); });
