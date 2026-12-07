export {};   // a module, so its main() does not clash with the other scripts' (typecheck)
/** Local only: one POS shop's state after a switch step (no secrets printed). Usage: check-switch-state.ts <clientId|platformClientId> */
async function main() {
  const { prisma } = await import('../lib/prisma');
  const id = process.argv[2];
  const link = await prisma.inventoryLink.findFirst({ where: { OR: [{ clientId: id }, { platformClientId: id }] }, orderBy: { connected: 'desc' } });
  const clientId = link?.clientId ?? id;
  const [shop, items, owner, tills, mod, staff] = await Promise.all([
    prisma.shopSettings.findUnique({ where: { clientId }, select: { shopName: true, switchedOffAt: true, switchedOffBy: true } }),
    prisma.item.count({ where: { clientId, active: true } }),
    prisma.user.findFirst({ where: { clientId, deletedAt: null, roles: { some: { role: { name: 'OWNER' } } } }, select: { name: true, email: true, phone: true, passwordHash: true } }),
    prisma.tillSession.count({ where: { clientId, closedAt: null } }),
    prisma.moduleLink.findFirst({ where: { clientId }, select: { tenant: true, active: true, paused: true, disabledAt: true, createdBy: true } }),
    prisma.user.count({ where: { clientId, deletedAt: null } })
  ]);
  console.log(JSON.stringify({
    posShop: clientId, exists: !!shop, name: shop?.shopName, posOn: shop ? !shop.switchedOffAt : null, offBy: shop?.switchedOffBy ?? null,
    inventory: link ? { connected: link.connected, platformClientId: link.platformClientId, keyPrefix: link.keyPrefix, blocked: link.blockedCode } : null,
    items, people: staff, owner: owner ? { name: owner.name, signIn: owner.email ?? owner.phone, passwordSet: !!owner.passwordHash } : null,
    openTills: tills, boutique: mod
  }));
  await prisma.$disconnect();
}
main();
