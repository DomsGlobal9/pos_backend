export {};   // a module, so its main() does not clash with the other scripts' (typecheck)
/** Local only: removes one TEST shop (pos-e2e-*, btq-*, pos-no-*) so a set-up test can start fresh. */
async function main() {
  const { prisma } = await import('../lib/prisma');
  const clientId = process.argv[2];
  if (!/^pos-e2e-|^btq-|^pos-no-/.test(clientId)) throw new Error(`Refusing: ${clientId} is not a test shop.`);
  for (const [model, where] of [['tillSession', { clientId }], ['auditLog', { clientId }], ['webhookEvent', { clientId }], ['inventorySettlement', { clientId }], ['moduleLink', { clientId }], ['user', { clientId }], ['item', { clientId }], ['counter', { clientId }], ['inventoryLink', { clientId }], ['invoiceSeries', { clientId }], ['rolePermission', { role: { clientId } }], ['role', { clientId }], ['shopSettings', { clientId }]] as const) {
    try { await (prisma as any)[model].deleteMany({ where }); } catch (e) { console.log(model, (e as Error).message.split('\n').pop()); }
  }
  console.log('purged', clientId, 'left:', await prisma.shopSettings.count({ where: { clientId } }));
  await prisma.$disconnect();
}
main();
