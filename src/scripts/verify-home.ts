/**
 * verify-home -- the figures on Home (8 Dec): the average and biggest bill, payments still to check, and how each
 * recent bill was paid.
 *
 *     node src/scripts/local-db.mjs start       (in another terminal)
 *     npx ts-node src/scripts/verify-home.ts
 *
 * Read-only: every figure is worked out a second way straight from the tables and the two must agree. An owner
 * glances at these and believes them, so a wrong one is worse than none.
 */

import { prisma } from '../lib/prisma';
import { Actor, PERMISSIONS } from '../types/actor';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { summary } from '../services/home';

const actor: Actor = {
  kind: 'USER', clientId: DEV_CLIENT_ID, id: 'dev-owner', name: 'Dev owner',
  roles: ['OWNER'], permissions: Object.values(PERMISSIONS)
};

let passed = 0;
let failed = 0;
function ok(name: string, condition: boolean, detail = '') {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
}
const eq = (name: string, actual: unknown, expected: unknown) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

async function main() {
  const now = new Date();
  const home = await summary(actor, now);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);

  console.log('\nToday\'s bills, worked out again from every bill');
  const bills = await prisma.sale.findMany({
    where: { clientId: DEV_CLIENT_ID, createdAt: { gte: start, lt: end }, status: { in: ['COMPLETED', 'BALANCE_DUE', 'RETURNED'] } },
    select: { totalPaise: true }
  });
  const sum = bills.reduce((n, b) => n + b.totalPaise, 0);
  eq('bill count', home.today.billCount, bills.length);
  eq('sold today', home.today.salesPaise, sum);
  eq('average bill, to the rupee', home.today.averagePaise, bills.length ? Math.round(sum / bills.length / 100) * 100 : 0);
  ok('the average is whole rupees', home.today.averagePaise % 100 === 0, String(home.today.averagePaise));
  eq('biggest bill', home.today.biggestPaise, bills.reduce((m, b) => Math.max(m, b.totalPaise), 0));
  ok('the biggest is at least the average', home.today.biggestPaise >= home.today.averagePaise - 50);

  console.log('\nPayments still to check -- every day\'s, not only today\'s');
  const waiting = await prisma.payment.findMany({ where: { clientId: DEV_CLIENT_ID, status: 'NEEDS_CHECKING' }, select: { amountPaise: true } });
  eq('how many', home.paymentsToCheck.count, waiting.length);
  eq('how much', home.paymentsToCheck.paise, waiting.reduce((n, p) => n + p.amountPaise, 0));

  console.log('\nHow each recent bill was paid');
  const sales = home.activity.filter(a => a.kind === 'SALE');
  ok('there are recent bills to look at', sales.length > 0);
  for (const row of sales.slice(0, 5)) {
    const payments = await prisma.payment.findMany({ where: { saleId: row.id }, select: { method: true } });
    eq(`${row.invoiceNo}: each way once`, [...row.methods].sort(), [...new Set(payments.map(p => p.method))].sort());
  }
  ok('a return names no way of paying', home.activity.filter(a => a.kind === 'RETURN').every(r => r.methods.length === 0));
  const other = await summary({ ...actor, clientId: `nobody-${Date.now()}` }, now);
  eq('another shop sees none of this', [other.today.billCount, other.paymentsToCheck.count, other.activity.length], [0, 0, 0]);

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
