import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';

/**
 * A CUSTOMER JOINED INTO ANOTHER BY A CRM MERGE (19 Nov) is that other customer from then on: a number,
 * an old bill's link or a sale queued offline for the dropped one all land on the kept one. Followed a few
 * steps at most (a merge of a merge), never in a loop.
 */
export async function currentCustomerId(db: Pick<Prisma.TransactionClient, 'customer'>, clientId: string, id: string): Promise<string> {
  let at = id;
  for (let i = 0; i < 5; i++) {
    const c = await db.customer.findFirst({ where: { id: at, clientId }, select: { mergedIntoId: true } });
    if (!c?.mergedIntoId) return at;
    at = c.mergedIntoId;
  }
  return at;
}

/**
 * THE CUSTOMER BEING SERVED, HELD UNTIL THIS IS SAVED (10 Dec). CRM joins two customers, and Inventory erases one,
 * while tills are billing them. A till that had read "not joined" and then saved put the bill, or the store credit, on
 * the record that had just been joined into another -- where no screen shows it and the customer cannot spend it.
 *
 * Every till write that names a customer calls this FIRST in its transaction: it answers who they are now, and a join
 * or an erase waits until the transaction ends. Tills do not wait for each other. `alone`: this one does hold the row
 * to itself (a credit sale, which counts what they owe already) -- asked for at once, never as a second step, or two
 * credit sales for one person would each wait for the other.
 */
export async function holdCustomer(tx: Prisma.TransactionClient, clientId: string, id: string, alone = false): Promise<string> {
  let at = id;
  for (let i = 0; i < 5; i++) {
    const rows = alone
      ? await tx.$queryRaw<{ joined: string | null }[]>`SELECT merged_into_id AS joined FROM customers WHERE id = ${at} AND client_id = ${clientId} FOR UPDATE`
      : await tx.$queryRaw<{ joined: string | null }[]>`SELECT merged_into_id AS joined FROM customers WHERE id = ${at} AND client_id = ${clientId} FOR KEY SHARE`;
    if (!rows[0]?.joined) return at;
    at = rows[0].joined;
  }
  return at;
}

const BUSY = /55P03|40P01|lock timeout|deadlock/i;
/**
 * The other side: work from CRM or Inventory that changes whole customers. It takes them to itself, and if a till is
 * in the middle of serving one it lets go within a third of a second and tries again -- before the database would pick
 * one of the two to fail, so it is never the cashier who sees an error. After ten tries it gives up with nothing
 * changed, and the sender's own retry brings it back.
 */
export async function whenTillsAreDone<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
        return work(tx);
      }, { timeout: 30_000, maxWait: 15_000 });
    } catch (error) {
      const e = error as { code?: string; message?: string; meta?: { code?: string } };
      if (attempt >= 10 || !BUSY.test(`${e.code ?? ''} ${e.meta?.code ?? ''} ${e.message ?? ''}`)) throw error;
      await new Promise(r => setTimeout(r, 50 * attempt + Math.random() * 100));
    }
  }
}
/** Take these customers to itself until the transaction ends: in one order, so two such jobs never block each other. */
export async function takeCustomers(tx: Prisma.TransactionClient, clientId: string, ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length) await tx.$queryRaw`SELECT id FROM customers WHERE client_id = ${clientId} AND id IN (${Prisma.join(sorted)}) ORDER BY id FOR UPDATE`;
}

/**
 * A customer erased at their own asking is nobody on the bills they leave behind (10 Dec): the number kept for them is
 * only "erased:<id>", and it was going out as their phone -- on the bill, the exports, the bills API, and to Inventory
 * as the customer of a later return. Every place that shows or sends a bill's customer reads them through this.
 */
export const known = <C extends { phone: string }>(c: C | null | undefined): C | null => (c && !c.phone.startsWith('erased:') ? c : null);
