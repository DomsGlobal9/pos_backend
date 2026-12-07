/** Local only: a fresh welcome link for the boutique test shop's owner (password taken away first). */
import jwt from 'jsonwebtoken';
async function main() {
  const { prisma } = await import('../lib/prisma');
  const { env } = await import('../config/env');
  const shop = process.argv[2] ?? 'btq-boutique-pos-boutique-e2e';
  const owner = await prisma.user.findFirstOrThrow({ where: { clientId: shop, deletedAt: null, roles: { some: { role: { name: 'OWNER' } } } }, orderBy: { createdAt: 'desc' } });
  const u = await prisma.user.update({ where: { id: owner.id }, data: { passwordHash: null, approvalPinHash: null } });
  const token = jwt.sign({ typ: 'welcome', cid: shop, sub: u.id, rv: u.updatedAt.getTime() }, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1d', issuer: 'scaleezy-pos' } as jwt.SignOptions);
  console.log(JSON.stringify({ token, login: u.email ?? u.phone }));
  await prisma.$disconnect();
}
main().catch(e => { console.error(e.message); process.exit(1); });
