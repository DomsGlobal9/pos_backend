/**
 * dev-card-standin -- the REAL local POS server, with Pine Labs and Razorpay POS answered by a stand-in
 * built from their public documents, so the whole card-machine flow can be driven from a browser.
 *
 *     node src/scripts/local-db.mjs start
 *     npx ts-node --transpile-only src/scripts/dev-card-standin.ts      (instead of npm run dev)
 *
 * The "customer at the machine" is played over http://127.0.0.1:4095:
 *     GET  /state                 every amount the till sent, newest last
 *     POST /tap?ref=&paid=        approve (ref defaults to the newest; paid in paise to approve a wrong amount)
 *     POST /decline?ref=          the card is declined
 *     POST /down?on=1|0           the provider stops / starts answering
 *
 * Never on a deployed server: it refuses to start on Render.
 */
import http from 'http';
import { useTransport } from '../services/card-machines';

if (process.env.RENDER || process.env.NODE_ENV === 'production') {
  console.error('dev-card-standin is for a local test only.');
  process.exit(1);
}

type Txn = { ref: string; provider: 'PINE' | 'EZETAP'; amountPaise: number; state: 'WAITING' | 'APPROVED' | 'DECLINED' | 'CANCELLED'; paidPaise?: number; body: any };
const txns: Txn[] = [];
let down = false;
let n = 20_000_000 + Math.floor(Math.random() * 70_000_000);

useTransport(async (url, body: any) => {
  if (down) return null;
  const path = url.split('/').pop();
  if (url.includes('plutuscloudservice')) {
    if (path === 'UploadBilledTransaction') {
      const ref = String(++n);
      txns.push({ ref, provider: 'PINE', amountPaise: Number(body.Amount), state: 'WAITING', body });
      return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'APPROVED', PlutusTransactionReferenceID: Number(ref), AdditionalInfo: null } };
    }
    const t = txns.find(x => x.ref === String(body.PlutusTransactionReferenceID));
    if (!t) return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'INVALID PLUTUS TXN REF ID' } };
    if (path === 'CancelTransaction') {
      if (t.state === 'APPROVED') return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'TXN ALREADY APPROVED' } };
      t.state = 'CANCELLED';
      return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'APPROVED' } };
    }
    if (t.state === 'WAITING') return { status: 200, body: { ResponseCode: 1001, ResponseMessage: 'TXN UPLOADED', PlutusTransactionReferenceID: Number(t.ref) } };
    if (t.state === 'CANCELLED') return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'TRANSACTION CANCELLED BY USER' } };
    if (t.state === 'DECLINED') return { status: 200, body: { ResponseCode: 1, ResponseMessage: 'TXN DECLINED' } };
    const paid = t.paidPaise ?? t.amountPaise;
    return { status: 200, body: { ResponseCode: 0, ResponseMessage: 'TXN APPROVED', PlutusTransactionReferenceID: Number(t.ref), TransactionData: [
      { Tag: 'TID', Value: 'f7874878' }, { Tag: 'PaymentMode', Value: 'CARD' }, { Tag: 'RRN', Value: `0007${t.ref}` },
      { Tag: 'ApprovalCode', Value: t.ref.slice(-6) }, { Tag: 'Card Number', Value: '************5664' }, { Tag: 'AmountInPaisa', Value: String(paid) }
    ] } };
  }
  if (url.includes('ezetap.com')) {
    if (path === 'pay') {
      const ref = `p2p${++n}`;
      txns.push({ ref, provider: 'EZETAP', amountPaise: Math.round(Number(body.amount) * 100), state: 'WAITING', body });
      return { status: 200, body: { success: true, p2pRequestId: ref } };
    }
    const t = txns.find(x => x.ref === body.origP2pRequestId);
    if (!t) return { status: 200, body: { success: false, message: 'Unknown request' } };
    if (path === 'cancel') {
      if (t.state === 'APPROVED') return { status: 200, body: { success: false, message: 'Already done' } };
      t.state = 'CANCELLED';
      return { status: 200, body: { success: true } };
    }
    if (t.state === 'APPROVED') return { status: 200, body: { success: true, status: 'AUTHORIZED', messageCode: 'P2P_DEVICE_TXN_DONE', amount: (t.paidPaise ?? t.amountPaise) / 100, authCode: `R${t.ref.slice(-5)}`, cardLastFourDigit: '1111', rrNumber: `41${t.ref.slice(-10)}` } };
    if (t.state === 'CANCELLED') return { status: 200, body: { success: true, status: 'FAILED', messageCode: 'P2P_DEVICE_CANCELED' } };
    if (t.state === 'DECLINED') return { status: 200, body: { success: true, status: 'FAILED', messageCode: 'P2P_DEVICE_TXN_FAILED', message: 'Card declined' } };
    return { status: 200, body: { success: true, status: 'PENDING', messageCode: 'P2P_STATUS_QUEUED' } };
  }
  return { status: 404, body: null };
});

http.createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://x');
  const pick = () => (u.searchParams.get('ref') ? txns.find(t => t.ref === u.searchParams.get('ref')) : txns.at(-1));
  let out: unknown = null;
  if (u.pathname === '/state') out = txns;
  else if (u.pathname === '/tap') { const t = pick(); if (t) { t.state = 'APPROVED'; if (u.searchParams.get('paid')) t.paidPaise = Number(u.searchParams.get('paid')); } out = t ?? null; }
  else if (u.pathname === '/decline') { const t = pick(); if (t) t.state = 'DECLINED'; out = t ?? null; }
  else if (u.pathname === '/down') { down = u.searchParams.get('on') === '1'; out = { down }; }
  else { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
}).listen(4095, '127.0.0.1', () => console.log('card stand-in on http://127.0.0.1:4095'));

// Local only (25 Nov): with DEV_MAIL_FILE set, the welcome and password emails are written there instead of sent.
if (process.env.DEV_MAIL_FILE) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('../lib/mailer').useMailCapture((m: any) => require('fs').appendFileSync(process.env.DEV_MAIL_FILE!, JSON.stringify({ at: new Date().toISOString(), ...m }) + String.fromCharCode(10)));
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../server');
