import { prisma } from '../../lib/prisma';
import { record } from '../audit';
import { systemActor } from '../../types/actor';

/**
 * A MESSAGE WHATSAPP TOOK, AND THEN COULD NOT DELIVER (22 Dec): the number is not on WhatsApp, the phone was never
 * reached in time. Activity said "Bill sent to the customer" and nothing more, so the owner reading it believed the
 * customer had it. Now a second line says it did not arrive, with WhatsApp's reason. Written by "WhatsApp", once per
 * send: the caller has just moved the row to FAILED or EXPIRED, which happens once.
 */
const DOCUMENT = (onceKey: string) =>
  onceKey.startsWith('cn-') ? 'CREDIT_NOTE' : onceKey.startsWith('msg-voucher-') ? 'GIFT_VOUCHER' : onceKey.startsWith('msg-order-') ? 'ORDER_READY' : null;

export async function noteLateFailure(row: { clientId: string; saleId: string; onceKey: string; toLast4: string }, status: string, reason: string | null) {
  try {
    const document = DOCUMENT(row.onceKey);
    const subject = document === 'CREDIT_NOTE'
      ? (await prisma.return.findFirst({ where: { id: row.saleId, clientId: row.clientId }, select: { creditNoteNo: true } }))?.creditNoteNo
      : document === 'GIFT_VOUCHER'
        ? (await prisma.voucherSale.findFirst({ where: { id: row.saleId, clientId: row.clientId }, select: { code: true } }))?.code
        : (await prisma.sale.findFirst({ where: { id: row.saleId, clientId: row.clientId }, select: { invoiceNo: true } }))?.invoiceNo;
    await record({ ...systemActor(row.clientId), name: 'WhatsApp' }, {
      action: 'receipt.failed',
      subject: subject ?? null,
      detail: { channel: 'WHATSAPP', ...(document ? { document } : {}), status, toLast4: row.toLast4, ...(reason ? { reason } : {}) }
    });
  } catch { /* Activity is a record, never a reason for the tick to fail */ }
}
