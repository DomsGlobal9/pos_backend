/**
 * A second shop for the security probe (frontend/scripts/check-security.mjs): something to try to
 * reach shop A's data FROM. Local only; the values are test values made here. Safe to run again.
 */
import { prisma } from '../lib/prisma';
import { createShop } from '../services/shop-setup';

const B = { clientId: 'sec-probe-b', email: 'owner-b@example.test', password: 'owner-b-pass-7913', pin: '7913' };

(async () => {
  const have = await prisma.shopSettings.findFirst({ where: { clientId: B.clientId } });
  if (!have) {
    await createShop({
      clientId: B.clientId, shopName: 'Security probe B',
      owner: { name: 'Owner B', email: B.email, password: B.password, pin: B.pin }
    });
  }
  process.stdout.write(JSON.stringify(B));
  await prisma.$disconnect();
})().catch(async e => { console.error(e); process.exit(1); });
