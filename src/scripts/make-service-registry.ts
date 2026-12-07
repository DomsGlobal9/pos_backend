/**
 * make-service-registry -- POS's Boutique counter API, every call made for real and recorded (20 Nov).
 *
 * For the Boutique app (CRM-B) developers, beside Inventory's ScaleEzy-Boutique-API-Registry. The real routes,
 * in this process, on the POS test shop linked to Inventory's real local server (4036): real prices, GST, offers
 * and stock. Writes D:\villy\pos\handouts\ScaleEzy-POS-Boutique-Counter-API.md and pos-boutique-counter-api.json.
 *
 *   npx ts-node --transpile-only src/scripts/make-service-registry.ts
 */
import { generateKeyPairSync, sign, randomUUID } from 'crypto';
import { writeFileSync, mkdirSync, mkdtempSync } from 'fs';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';

const SHOP = 'pos-boutique-e2e-till';
const TENANT = 'pos-boutique-e2e';
const OUT = 'D:/villy/pos/handouts';
const dir = mkdtempSync(path.join(tmpdir(), 'pos-reg-'));
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
writeFileSync(path.join(dir, 'pub.pem'), pair.publicKey.export({ type: 'spki', format: 'pem' }));
process.env.BOUTIQUE_PUBLIC_KEY_PATH = path.join(dir, 'pub.pem');
process.env.BOUTIQUE_KID = 'boutique-registry';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function pass(claims: Record<string, unknown> = {}, who: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const c = { iss: 'scaleezy-boutique', aud: 'scaleezy-pos', iat: now, exp: now + 300, tenant: TENANT, onBehalfOf: { userId: '42', name: 'Lakshmi Reddy', can: ['pos:sell'], ...who }, ...claims };
  const h = b64({ alg: 'RS256', typ: 'JWT', kid: 'boutique-registry' }); const b = b64(c);
  return `${h}.${b}.${sign('RSA-SHA256', Buffer.from(`${h}.${b}`), pair.privateKey).toString('base64url')}`;
}
const manager = () => pass({}, { userId: '7', name: 'Swathy Reddy', can: ['pos:sell', 'pos:manager'] });

/** Long lists cut to their first two, as Inventory's registry does; ids kept (the next call needs them). */
function trim(v: any, depth = 0): any {
  if (Array.isArray(v)) return v.length > 2 ? [...v.slice(0, 2).map(x => trim(x, depth + 1)), `… ${v.length - 2} more`] : v.map(x => trim(x, depth + 1));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x, depth + 1)]));
  if (typeof v === 'string' && v.length > 300) return v.slice(0, 120) + '…';
  return v;
}

interface Entry { section: string; title: string; method: string; path: string; scope: string | null; as: string; key?: string; body?: unknown; status: number; answer: unknown; note?: string }
const entries: Entry[] = [];

async function main() {
  const express = (await import('express')).default;
  const { prisma } = await import('../lib/prisma');
  const apiRoutes = (await import('../routes')).default;
  const { errorHandler, notFoundHandler } = await import('../middleware/error.middleware');
  const { learnFor } = await import('../services/module-service/links.service');
  const { syncCatalogue } = await import('../services/inventory-link');
  const { PERMISSIONS } = await import('../types/actor');

  if ((await learnFor(SHOP)) === 'NO_ANSWER') throw new Error('Inventory 4036 did not answer: start it, and run verify-boutique-real once.');
  await syncCatalogue({ kind: 'USER', clientId: SHOP, id: null, name: 'registry', roles: ['OWNER'], permissions: Object.values(PERMISSIONS) } as any, { full: true });
  // A clean drawer for the examples.
  const link = await prisma.moduleLink.findFirstOrThrow({ where: { clientId: SHOP, module: 'boutique' } });
  await prisma.shift.updateMany({ where: { clientId: SHOP, counterId: link.counterId, closedAt: null }, data: { closedAt: new Date() } });
  await prisma.moduleLink.update({ where: { id: link.id }, data: { paused: false, scopes: ['pos:customer', 'pos:bill:create', 'pos:bill:read', 'pos:payment', 'pos:return', 'pos:day'] } });

  const app = express(); app.use(express.json()); app.use('/api/v1', apiRoutes); app.use(notFoundHandler); app.use(errorHandler);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const API = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/service`;
  const run = randomUUID().slice(0, 6);

  const call = async (section: string, title: string, method: string, p: string, opts: { body?: unknown; key?: boolean | string; as?: 'cashier' | 'manager' | 'none' | string; token?: string | null; scope?: string | null; note?: string; raw?: boolean } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const token = opts.token !== undefined ? opts.token : opts.as === 'manager' ? manager() : opts.as === 'none' ? null : pass();
    if (token) headers.authorization = `Bearer ${token}`;
    const key = opts.key === true ? `${title.toLowerCase().replace(/[^a-z]+/g, '-').slice(0, 30)}-${run}` : typeof opts.key === 'string' ? opts.key : undefined;
    if (key) headers['idempotency-key'] = key;
    const res = await fetch(`${API}${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const type = res.headers.get('content-type') ?? '';
    const answer = type.includes('json') ? await res.json() : `(${type}, ${(await res.arrayBuffer()).byteLength} bytes)`;
    const as = opts.as === 'manager' ? 'a manager (can: pos:sell, pos:manager)' : token === null ? 'no pass' : opts.as && !['cashier', 'manager', 'none'].includes(opts.as) ? opts.as : 'a cashier (can: pos:sell)';
    const shownPath = p.replace(run, '…');
    entries.push({ section, title, method, path: shownPath, scope: opts.scope ?? null, as, key, body: opts.body, status: res.status, answer: trim(answer), note: opts.note });
    return { status: res.status, answer: answer as any };
  };

  try {
    // 1. Connecting
    await call('1. Connecting', 'The calls, and the scope each needs', 'GET', '/menu', { as: 'none' });
    await call('1. Connecting', 'Who and where am I', 'GET', '/me', { note: 'The shop, its Boutique counter, what this boutique may do here, and the person on the pass. The person is made at the shop on their first call.' });

    // 2. Items and customers
    await call('2. Items and customers', 'Find items by name, code or barcode', 'GET', '/items?q=blouse', { scope: 'pos:bill:create' });
    const phone = `+9198${String(Date.now()).slice(-8)}`;
    const cust = await call('2. Items and customers', 'Find or add a customer', 'POST', '/customers', { scope: 'pos:customer', body: { phone, name: 'Priya Sharma' }, note: '201 when added, 200 when the number was already a customer. Linked to ScaleEzy CRM by POS; send nothing for that.' });
    const customerId = cust.answer.data?.customer?.id;
    await call('2. Items and customers', 'Find a customer by number', 'GET', `/customers/by-phone/${encodeURIComponent(phone)}`, { scope: 'pos:customer', note: '`data` is null when nobody has that number.' });
    await call('2. Items and customers', 'One customer', 'GET', `/customers/${customerId}`, { scope: 'pos:customer' });

    // 3. Pricing and payments
    await call('3. Pricing', 'Price a basket with the shop\'s offers', 'POST', '/quote', { scope: 'pos:bill:create', body: { lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 1 }, { code: 'PRD-E2E01-RED-M', qty: 1 }], customerId }, note: 'Always 200. `ok: false` with a `reason` means no offers could be checked: bill at the tag price. Send the `quoteId` with the bill to keep these offers.' });
    await call('3. Pricing', 'Points and store credit the customer may spend', 'GET', `/wallet?customerId=${customerId}&billPaise=149900`, { scope: 'pos:payment' });
    await call('3. Pricing', 'A UPI QR for exactly this amount', 'POST', '/upi-qr', { scope: 'pos:payment', key: true, body: { amountPaise: 149900, invoiceRef: 'blouse' }, note: 'Always 200. `ok: false` (as here, on a shop without its own Razorpay) means: show the shop\'s printed QR and take the UTR as a UPI reference. A shop with its own Razorpay gets `{ ok: true, qrId, imageUrl, amountPaise, expiresAt }`: show the image, then ask its status every few seconds.' });
    await call('3. Pricing', 'Has the customer paid the QR?', 'GET', '/upi-qr/qr_NotOneOfOurs', { scope: 'pos:payment', note: 'Always 200. `status` is WAITING until the customer pays; then PAID `{ paymentId, utr, paidPaise, paidAt }` (send the bill with this UPI payment and the qrId, and POS checks it with Razorpay itself); PAID_WRONG_AMOUNT `{ paidPaise }` when a different amount came in (deal with it at the counter, never as a normal PAID); CLOSED after a close; UNKNOWN with a reason (as here, for a QR this shop never made, or when Razorpay could not be reached).' });
    await call('3. Pricing', 'Close a QR the customer did not use', 'POST', '/upi-qr/qr_NotOneOfOurs/close', { scope: 'pos:payment', note: 'When the customer pays another way: status CLOSED. If it was paid meanwhile the answer is PAID (or PAID_WRONG_AMOUNT): take that money. Money that still arrives after closing is recorded, never lost.' });

    // 4. Bills
    const blouse = await call('4. Bills', 'Make a bill (paid in cash), by the Boutique item code', 'POST', '/bills', { scope: 'pos:bill:create', key: true, body: { customerId, lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 149900 }] }, note: 'Lines name items by `code` (Inventory\'s code), `boutiqueCode` (your own item code; Inventory lists it as BV-<code>) or `barcode`. The total is worked out by POS; the payments must add up to it (rounded to the rupee).' });
    const saleId = blouse.answer.data?.sale?.id;
    await call('4. Bills', 'The same Idempotency-Key again (a retry)', 'POST', '/bills', { scope: 'pos:bill:create', key: entries.at(-1)!.key, body: { customerId, lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 149900 }] }, note: '200 with the first bill and `replayed: true` (header `Idempotent-Replayed: true`). Never a second bill.' });
    const silk = await call('4. Bills', 'Fabric by the metre, by scanned barcode, paid by UPI', 'POST', '/bills', { scope: 'pos:bill:create', key: true, body: { customerId, lines: [{ barcode: 'SVM-9ZE5RNVK', qty: 225 }], payments: [{ method: 'UPI', amountPaise: 101300, reference: String(Date.now()).slice(-12) }] }, note: 'Cloth quantities are in CENTIMETRES (225 = 2.25 m; grams for weight). Rs 450 a metre x 2.25 m = Rs 1,012.50, billed Rs 1,013 (rounded). A UPI reference is the 12-digit UTR.' });
    const kept = await call('4. Bills', 'Keep a piece for the customer, with an advance', 'POST', '/bills', { scope: 'pos:bill:create', key: true, body: { customerId, kind: 'KEPT', lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 50000 }] } });
    await call('4. Bills', 'Take the rest of what is owed', 'POST', `/bills/${kept.answer.data?.sale?.id}/collect`, { scope: 'pos:payment', key: true, body: { payments: [{ method: 'CARD', amountPaise: 150000, reference: `4242/${run.toUpperCase()}` }] }, note: 'A card payment\'s reference is the last 4 digits and the approval code off the machine\'s slip.' });
    await call('4. Bills', 'Bills, newest first', 'GET', '/bills', { scope: 'pos:bill:read' });
    await call('4. Bills', 'One bill', 'GET', `/bills/${saleId}`, { scope: 'pos:bill:read' });
    await call('4. Bills', 'The GST invoice as a PDF', 'GET', `/bills/${saleId}/receipt.pdf`, { scope: 'pos:bill:read' });
    await call('4. Bills', 'A link to the receipt for the customer', 'POST', `/bills/${saleId}/receipt-link`, { scope: 'pos:bill:read' });
    await call('4. Bills', 'Send the receipt on WhatsApp', 'POST', `/bills/${saleId}/send`, { scope: 'pos:bill:read', key: true, note: 'Goes to the bill\'s own customer, from the shop\'s WhatsApp. A shop without WhatsApp set up answers as here.' });

    // 5. Parked bills
    const parked = await call('5. Parked bills', 'Park a bill', 'POST', '/held-bills', { scope: 'pos:bill:create', body: { label: 'Saree for Mrs Priya', payload: { lines: [{ id: 'BV-E2E-BLOUSE', qty: 1 }], customer: { id: customerId } } }, note: '`payload` is yours to keep what the screen needs; POS keeps it as given. Always at the Boutique counter.' });
    await call('5. Parked bills', 'Bills parked at this counter', 'GET', '/held-bills', { scope: 'pos:bill:create' });
    await call('5. Parked bills', 'Take a parked bill back', 'POST', `/held-bills/${parked.answer.data?.id}/recall`, { scope: 'pos:bill:create' });
    const parked2 = await call('5. Parked bills', 'Park another', 'POST', '/held-bills', { scope: 'pos:bill:create', body: { label: 'Not wanted', payload: { lines: [{ id: 'PRD-E2E01-RED-M', qty: 1 }] } } });
    await call('5. Parked bills', 'Throw a parked bill away', 'DELETE', `/held-bills/${parked2.answer.data?.id}`, { scope: 'pos:bill:create' });

    // 6. Returns and exchanges
    await call('6. Returns and exchanges', 'What on this bill can come back', 'GET', `/bills/${saleId}/returnable`, { scope: 'pos:return' });
    const line = await prisma.saleLine.findFirstOrThrow({ where: { saleId }, select: { id: true } });
    await call('6. Returns and exchanges', 'What a return would give back', 'POST', `/bills/${saleId}/return-quote`, { scope: 'pos:return', body: { lines: [{ saleLineId: line.id, qty: 1 }] } });
    await call('6. Returns and exchanges', 'A return by a cashier: needs a manager', 'POST', `/bills/${saleId}/returns`, { scope: 'pos:return', key: true, body: { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'Size did not fit', refund: { method: 'STORE_CREDIT' } }, note: 'Refused when the shop says returns need a manager. A manager makes the same call under their own pass; no PIN is ever sent.' });
    const ret = await call('6. Returns and exchanges', 'Take goods back (a manager), to store credit', 'POST', `/bills/${saleId}/returns`, { scope: 'pos:return', as: 'manager', key: true, body: { lines: [{ saleLineId: line.id, qty: 1 }], reason: 'Size did not fit', refund: { method: 'STORE_CREDIT' } }, note: 'refund.method: CASH, UPI or CARD (with a reference), STORE_CREDIT (needs a customer), or VOUCHER (back onto the gift voucher that paid).' });
    const retId = (await prisma.return.findFirst({ where: { clientId: SHOP, originalSaleId: saleId }, orderBy: { createdAt: 'desc' }, select: { id: true } }))?.id;
    if (retId) await call('6. Returns and exchanges', 'One return (credit note)', 'GET', `/returns/${retId}`, { scope: 'pos:return' });
    const silkLine = await prisma.saleLine.findFirstOrThrow({ where: { saleId: silk.answer.data?.sale?.id }, select: { id: true } });
    await call('6. Returns and exchanges', 'Cut cloth the shop does not take back', 'POST', `/bills/${silk.answer.data?.sale?.id}/returns`, { scope: 'pos:return', as: 'manager', key: true, body: { lines: [{ saleLineId: silkLine.id, qty: 225 }], reason: 'Changed her mind', refund: { method: 'CASH' } }, note: 'Whether cut cloth may come back is the product\'s own setting in Inventory ("Cut cloth can be returned").' });
    const forSwap = await call('6. Returns and exchanges', '(a bill to exchange from)', 'POST', '/bills', { scope: 'pos:bill:create', key: true, body: { customerId, lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 149900 }] } });
    entries.pop();
    const swapLine = await prisma.saleLine.findFirstOrThrow({ where: { saleId: forSwap.answer.data?.sale?.id }, select: { id: true } });
    await call('6. Returns and exchanges', 'An exchange: goods back, other goods out', 'POST', `/bills/${forSwap.answer.data?.sale?.id}/exchanges`, { scope: 'pos:return', as: 'manager', key: true, body: { lines: [{ saleLineId: swapLine.id, qty: 1 }], reason: 'Wanted the kurta instead', newSale: { lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 50100 }] } }, note: 'The customer pays the difference through newSale.payments; when what came back is worth more, send `refund` instead.' });

    // 7. The drawer and the day
    await call('7. The drawer and the day', 'Open the Boutique counter\'s drawer', 'POST', '/drawer/open', { scope: 'pos:day', body: { openingCashPaise: 200000 } });
    await call('7. The drawer and the day', 'Cash in or out', 'POST', '/drawer/cash', { scope: 'pos:day', key: true, body: { direction: 'OUT', amountPaise: 20000, reason: 'Tea and snacks' }, note: 'A cashier taking cash OUT may need a manager, as at the till.' });
    await call('7. The drawer and the day', 'Cash out (a manager)', 'POST', '/drawer/cash', { scope: 'pos:day', as: 'manager', key: true, body: { direction: 'OUT', amountPaise: 20000, reason: 'Tea and snacks' } });
    await call('7. The drawer and the day', 'The drawer now', 'GET', '/drawer', { scope: 'pos:day' });
    await call('7. The drawer and the day', 'Count and close the drawer', 'POST', '/drawer/close', { scope: 'pos:day', as: 'manager', body: { countedCashPaise: 180000, note: 'Counted by Swathy' }, note: 'A count that does not match what POS expects is refused unless a note says what happened.' });
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    await call('7. The drawer and the day', 'The shop\'s day', 'GET', `/day/${today}`, { scope: 'pos:day', as: 'manager' });
    await call('7. The drawer and the day', 'Close the shop\'s day (a manager)', 'POST', `/day/${today}/close`, { scope: 'pos:day', as: 'manager', body: { note: 'Closed from the Boutique app' }, note: 'The whole shop\'s day, every counter. A drawer still open is named and the close refused, unless `acceptOpenShifts: true`. A cashier is refused. Already closed today: refused with ALREADY_CLOSED (as on a second run of these examples), and the next call takes the later bills in.' });
    await call('7. The drawer and the day', 'Close the day again, after more bills', 'POST', `/day/${today}/close`, { scope: 'pos:day', as: 'manager', body: { again: true, note: 'Two more bills after closing' }, note: 'Takes in what was billed after the first close, as "Close again" at the till.' });

    // 8. What goes wrong
    const W = '8. What goes wrong';
    await call(W, 'No pass', 'GET', '/me', { as: 'none', token: null });
    await call(W, 'A pass made for Inventory (aud "inventory")', 'GET', '/me', { token: pass({ aud: 'inventory' }), as: 'a pass for Inventory' });
    await call(W, 'A pass that has run out', 'GET', '/me', { token: pass({ iat: Math.floor(Date.now() / 1000) - 900, exp: Math.floor(Date.now() / 1000) - 600 }), as: 'an old pass' });
    await call(W, 'A pass naming nobody (the system)', 'GET', '/me', { token: pass({}, { userId: 'system', name: 'CRM-B' }), as: 'the system' });
    await call(W, 'A person the Boutique app does not let bill', 'GET', '/me', { token: pass({}, { userId: '99', name: 'Trainee', can: [] }), as: 'someone with can: []' });
    await call(W, 'A boutique not linked to any POS shop', 'GET', '/me', { token: pass({ tenant: 'no-such-boutique' }), as: 'another boutique' });
    await call(W, 'A write with no Idempotency-Key', 'POST', '/bills', { body: { lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], payments: [] } });
    await call(W, 'An item code the shop does not sell', 'POST', '/bills', { key: true, body: { lines: [{ code: 'NOT-A-CODE', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 100 }] } });
    await call(W, 'A material (not for sale)', 'POST', '/bills', { key: true, body: { lines: [{ boutiqueCode: 'E2E-THREAD', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 1000 }] } });
    await call(W, 'Payments that do not add up', 'POST', '/bills', { key: true, body: { lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], payments: [{ method: 'CASH', amountPaise: 150000 }] } });
    await call(W, 'A cut not in the cloth\'s steps', 'POST', '/bills', { key: true, body: { lines: [{ barcode: 'SVM-9ZE5RNVK', qty: 230 }], payments: [{ method: 'CASH', amountPaise: 103500 }] } });
    // The limit is the shop's own setting in Inventory; this test shop has none, so 10% is set for the example.
    await prisma.shopSettings.updateMany({ where: { clientId: SHOP }, data: { manualDiscountMaxPercent: 10 } });
    await call(W, 'A discount over the shop\'s limit, by a cashier', 'POST', '/bills', { key: true, body: { lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], billDiscountPaise: 100000, payments: [{ method: 'CASH', amountPaise: 100000 }] } });
    await call(W, 'One card slip on two bills', 'POST', '/bills', { key: true, body: { lines: [{ code: 'PRD-E2E01-RED-M', qty: 1 }], payments: [{ method: 'CARD', amountPaise: 200000, reference: `4242/${run.toUpperCase()}` }] }, note: 'The same card or UPI reference already paid another bill. Ask the customer for the right one; a manager can allow it under their own pass.' });
    await call(W, 'The same Idempotency-Key for a different basket', 'POST', '/bills', { key: entries.find(e => e.title.startsWith('Make a bill'))!.key, body: { customerId, lines: [{ boutiqueCode: 'E2E-BLOUSE', qty: 2 }], payments: [{ method: 'CASH', amountPaise: 299800 }] } });
    await prisma.moduleLink.update({ where: { id: link.id }, data: { scopes: { set: link.scopes.filter(s => s !== 'pos:return') } } });
    await call(W, 'Something the shop owner has not allowed', 'POST', `/bills/${saleId}/return-quote`, { body: { lines: [{ saleLineId: line.id, qty: 1 }] } });
    await prisma.moduleLink.update({ where: { id: link.id }, data: { scopes: ['pos:customer', 'pos:bill:create', 'pos:bill:read', 'pos:payment', 'pos:return', 'pos:day'], paused: true } });
    await call(W, 'The shop owner has paused the Boutique app', 'GET', '/me');
    await prisma.moduleLink.update({ where: { id: link.id }, data: { paused: false } });
  } finally { srv.close(); }

  writeOut();
  console.log(`${entries.length} calls recorded in ${OUT}`);
  await prisma.$disconnect();
}

// Receipt links are shown with the live site's address, not the local test site's.
const live = (t: string) => t.split('http://localhost:5175').join('https://pos-frontend-gamma-amber.vercel.app');
function writeOut() {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, 'pos-boutique-counter-api.json'), live(JSON.stringify({ generated: new Date().toISOString(), base: 'https://pos-backend-a6hv.onrender.com/api/v1/service', calls: entries }, null, 2)));
  const md: string[] = [];
  md.push('# ScaleEzy POS: the Boutique counter API, with real requests and answers', '');
  md.push('For the Boutique app (CRM-B) developers, beside Inventory\'s **ScaleEzy-Boutique-API-Registry.md**. Inventory serves products, stock, prices and GST; **POS bills them** at the Boutique counter: the GST invoice, payments (cash, UPI, card, points, store credit, vouchers), returns, exchanges, parked bills, the drawer and the day. POS hands every sale on to Inventory itself; the Boutique app never sends a sale to Inventory.', '');
  md.push(`Generated ${new Date().toISOString().slice(0, 10)} by calling every endpoint for real on ScaleEzy's local test servers (POS, linked to a real Inventory, in a test shop). **Every example below is a real answer** (long lists cut to their first two, marked "… N more"). Receipt links are shown with the live site's address. A machine-readable copy is **pos-boutique-counter-api.json**.`, '');
  md.push('| What | How |', '|---|---|');
  md.push('| Base URL | `https://pos-backend-a6hv.onrender.com/api/v1/service` (switched on once POS holds your public key) |');
  md.push('| Every call | `Authorization: Bearer <pass>`: the same pass you make for Inventory, with `aud: "scaleezy-pos"` (see below) |');
  md.push('| Every change | `Idempotency-Key: <a new id per change>` (8 to 96 characters); the same key again gives the first answer, never a second bill |');
  md.push('| Answers | `{ "success": true, "apiVersion": 1, "data": … }` or `{ "success": false, "message": "…", "details": { "code": "…" } }` (the invoice is a PDF) |');
  md.push('| **Money** | **paise**, as whole numbers: `149900` is Rs 1,499 (Inventory\'s boutique API uses rupees) |');
  md.push('| **Quantities** | pieces, or for cloth **centimetres** (`225` is 2.25 m; grams for weight). Inventory\'s boutique API takes `2.25` |');
  md.push('| Items | by `code` (Inventory\'s code), `boutiqueCode` (your item code; Inventory lists it as `BV-<code>`) or `barcode` |');
  md.push('| Which shop | POS learns it from Inventory (your `/link` there). Nothing to set up at POS |', '');
  md.push('## The pass', '');
  md.push('Your `make_pass` for Inventory, with the audience changed. POS refuses a pass made for Inventory, and one for POS is useless at Inventory.', '');
  md.push('```python', "jwt.encode(", "    {", "        'iss': 'scaleezy-boutique', 'aud': 'scaleezy-pos',", "        'iat': now, 'exp': now + 300,               # at most 5 minutes", "        'tenant': tenant_name(schema),              # exactly as sent to Inventory's /link", "        'onBehalfOf': {'userId': str(user.pk), 'name': full_name[:80],", "                       'can': ['pos:sell'] or ['pos:sell', 'pos:manager']},", "    },", "    settings.SCALEEZY_PRIVATE_KEY, algorithm='RS256',", "    headers={'kid': settings.SCALEEZY_KEY_ID},", ")", '```', '');
  md.push('- **The person** is named on every bill, return and report at the shop. `pos:manager` makes them one of the shop\'s managers; anyone else billing is a cashier. A pass with no signed-in person (`system`) bills nothing.');
  md.push('- **Approvals:** what needs a manager at the till (a big discount, a late or any return if the shop says so, pay later, cash out) is refused for a cashier with `APPROVAL_REQUIRED`. The manager does it under their own pass. **No PIN is ever sent.**');
  md.push('- **Scopes** the shop owner may narrow: `pos:customer`, `pos:bill:create`, `pos:bill:read`, `pos:payment`, `pos:return`, `pos:day`. The owner can also pause the Boutique app.', '');
  md.push('## Whose bill', '', '- **POS (this API):** any piece off the shelf that Inventory stocks: ready-made, sarees, fabric sold as it is, accessories.', '- **The Boutique app\'s own invoice:** stitching, maggam, alterations, made-to-measure. Shop fabric used inside a stitching order stays in that order (through Inventory\'s holds).', '- **One visit with both:** two bills. Same customer phone; ScaleEzy CRM keeps them one person.', '');
  md.push('## Contents', '');
  const sections = [...new Set(entries.map(e => e.section))];
  let n = 0;
  for (const s of sections) {
    md.push(`- **${s}**`);
    for (const e of entries.filter(x => x.section === s)) md.push(`  - [\`${e.method} ${e.path.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '{id}')}\`](#c${entries.indexOf(e)}) ${e.title}`);
  }
  md.push('');
  for (const s of sections) {
    md.push(`## ${s}`, '');
    for (const e of entries.filter(x => x.section === s)) {
      n = entries.indexOf(e);
      md.push(`<a id="c${n}"></a>`, `### ${e.title}`, '');
      md.push(`\`${e.method} ${e.path}\`${e.scope ? `  ·  scope \`${e.scope}\`` : ''}  ·  as ${e.as}${e.key ? `  ·  Idempotency-Key \`${e.key}\`` : ''}`, '');
      if (e.note) md.push(e.note, '');
      if (e.body !== undefined) md.push('Request:', '```json', JSON.stringify(e.body, null, 2), '```');
      md.push(`Answer (${e.status}):`, '```json', typeof e.answer === 'string' ? e.answer : JSON.stringify(e.answer, null, 2), '```', '');
    }
  }
  writeFileSync(path.join(OUT, 'ScaleEzy-POS-Boutique-Counter-API.md'), live(md.join('\n')));
}

main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
