export {};   // a module, so its main() does not clash with the other scripts' (typecheck)
/**
 * Local only: Inventory's INVOICE_REUSED (25 Nov) reaching POS's stop screen. A new bill's outgoing message is
 * given a number Inventory already holds for a DIFFERENT bill (as a shop made again with a restarted series would);
 * POS must stop at it with Inventory's words, and the owner can leave it out.
 */
async function main() {
  const { prisma } = await import('../lib/prisma');
  const { completeSale } = await import('../services/sale');
  const { drain, leaveOut, status } = await import('../services/inventory-link');
  const { PERMISSIONS } = await import('../types/actor');
  const C = 'pos-boutique-e2e-till';
  const owner = { kind: 'USER', clientId: C, id: null, name: 'check', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) } as any;
  const was = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: C }, select: { blockedSequence: true } });
  if (was.blockedSequence !== null) throw new Error('The queue is stopped already; clear it first.');
  // A bill Inventory already applied: a blouse sale this shop sent before.
  const old = await prisma.sale.findFirstOrThrow({ where: { clientId: C, lines: { some: { item: { code: 'BV-E2E-BLOUSE' } } } }, orderBy: { createdAt: 'desc' }, select: { invoiceNo: true } });
  const kurta = await prisma.item.findFirstOrThrow({ where: { clientId: C, code: 'PRD-E2E01-RED-M' } });
  const counter = await prisma.counter.findFirstOrThrow({ where: { clientId: C } });
  const made = await completeSale(owner, { onceKey: `reuse-${Date.now()}`, counterId: counter.id, lines: [{ itemId: kurta.id, qty: 1 }], payments: [{ method: 'CASH', amountPaise: kurta.pricePaise }] } as any);
  const ev = await prisma.webhookEvent.findFirstOrThrow({ where: { clientId: C, invoiceNo: made.sale.invoiceNo }, orderBy: { sequence: 'desc' } });
  const payload: any = ev.payload; payload.invoiceNo = old.invoiceNo;
  await prisma.webhookEvent.update({ where: { id: ev.id }, data: { invoiceNo: old.invoiceNo, payload } });
  let d: any; for (let i = 0; i < 30; i++) { d = await drain(C); if (d.stoppedBecause !== 'BUSY' && d.stoppedBecause !== 'RETRY_LATER') break; await new Promise(r => setTimeout(r, 1500)); }
  const st: any = await status(owner);
  console.log(JSON.stringify({ reusedNumber: old.invoiceNo, newBill: made.sale.invoiceNo, drain: d, stoppedAt: st.blocked?.document, code: st.blocked?.code, words: st.blocked?.message }));
  const ok = st.blocked?.code === 'INVOICE_REUSED' && /already used for a different bill/.test(st.blocked?.message ?? '');
  console.log(ok ? 'PASS: POS stops at it, in Inventory\'s words' : 'FAIL');
  if (st.blocked?.document) await leaveOut(owner, { document: st.blocked.document, reason: 'Test: a reused invoice number, refused by Inventory as INVOICE_REUSED.' });
  console.log('left out; queue stopped now:', (await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: C }, select: { blockedSequence: true } })).blockedSequence !== null);
  await prisma.$disconnect(); process.exit(ok ? 0 : 1);
}
main().catch(e => { console.error(e.message); process.exit(1); });
