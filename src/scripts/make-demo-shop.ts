export {};   // a module, so its main() does not clash with the other scripts' (typecheck)
/** Local only: a demo shop whose owner signs in with demo-owner@example.test (for the screen walkthrough). */
async function main() {
  const { prisma } = await import('../lib/prisma');
  const { createShop } = await import('../services/shop-setup');
  const id = 'pos-e2e-demo-shop';
  if (!(await prisma.shopSettings.findUnique({ where: { clientId: id } }))) {
    await createShop({ clientId: id, shopName: 'Sri Lakshmi Silks', owner: { name: 'Lakshmi Reddy', email: 'demo-owner@example.test', password: 'demo-old-pass-1', pin: '4826' } } as any);
  }
  console.log('ok'); await prisma.$disconnect();
}
main();
