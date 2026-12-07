import { prisma } from '../lib/prisma';
(async () => {
  const ret = await prisma.sale.findFirst({ where: { receiptToken: { not: null }, returns: { some: {} } }, orderBy: { createdAt: 'desc' }, select: { receiptToken: true, invoiceNo: true } });
  const kept = await prisma.sale.findFirst({ where: { receiptToken: { not: null }, kind: 'KEPT' }, orderBy: { createdAt: 'desc' }, select: { receiptToken: true, invoiceNo: true } });
  console.log(JSON.stringify({ ret, kept }));
  await prisma.$disconnect();
})();
