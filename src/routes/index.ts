import { Router } from 'express';
import healthRoutes from './health.routes';
import salesRoutes from './sales.routes';
import shopRoutes from './shop.routes';
import homeRoutes from './home.routes';
import billsRoutes from './bills.routes';
import itemsRoutes from './items.routes';
import paymentsRoutes from './payments.routes';
import customersRoutes from './customers.routes';
import adminRoutes from './admin.routes';
import ordersRoutes from './orders.routes';
import heldBillsRoutes from './held-bills.routes';
import returnsRoutes from './returns.routes';
import shiftsRoutes from './shifts.routes';
import dayCloseRoutes from './day-close.routes';
import inventoryLinkRoutes from './inventory-link.routes';
import reportsRoutes from './reports.routes';
import publicRoutes from './public.routes';
import devicesRoutes from './devices.routes';
import integrationRoutes from './integration.routes';
import connectionsRoutes from './connections.routes';
import authRoutes from './auth.routes';
import staffRoutes from './staff.routes';
import platformRoutes from './platform.routes';
import vouchersRoutes from './vouchers.routes';
import cardMachinesRoutes from './card-machines.routes';
import liveRoutes from './live.routes';
import inventoryInboundRoutes from './inventory-inbound.routes';
import crmWebhookRoutes from './crm-webhook.routes';
import serviceRoutes from './service.routes';
import fromInventoryRoutes from './from-inventory.routes';
import { notify, sendNow } from '../services/live';

/**
 * Everything mounts under /api/v1.
 *
 * The version is in the path from the first commit, before anyone outside has called anything. A
 * client's own software will integrate against these paths, and their integration must not break
 * when ours moves -- adding a version later means either breaking them or running an unversioned
 * path forever.
 */
const router = Router();

/** POSTs that change nothing another screen shows: no "something changed" signal for them. */
export const QUIET: RegExp[] = [
  /\/shop\/whatsapp\/link$/,
  /\/quote$/,                       // a bill's price (sales, the Boutique app) and a return's (returns/bill/:id/quote)
  /\/return-quote$/,
  /\/devices\/heartbeat$/,
  /\/receipt-link$/,
  /\/upi-qr(\/[^/]+\/close)?$/,
  /\/auth\//
];

/*
 * Every change a person makes -- a bill, a return, a customer, a count -- is told to the shop's open
 * screens and sent on to Inventory and CRM at once (12 Nov). After the answer, so it is committed.
 */
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      const clientId = (req as any).actor?.clientId as string | undefined;
      if (!clientId || res.statusCode >= 400) return;
      // A QR fetched again every 18 s while linking WhatsApp is not a change anyone else needs to redraw for (25 Nov).
      // Nor is a POST that only asks (3 Dec, live on sphl): the return screen's price check is a POST, and its
      // "shop" signal made every screen refetch -- that price check included -- every couple of seconds, so
      // "Record return" kept switching off under the cashier's finger and the amounts shook.
      if (QUIET.some(r => r.test(req.originalUrl.split('?')[0]))) return;
      notify(clientId, 'sales', 'customers', 'inventory-link', 'items', 'shop');
      sendNow(clientId);
    });
  }
  next();
});

router.use('/health', healthRoutes);
router.use('/live', liveRoutes);
// Inventory's pushes: signed, no person (12 Nov).
router.use('/inventory', inventoryInboundRoutes);
router.use('/webhooks/crm', crmWebhookRoutes);
// Other ScaleEzy modules billing through POS, each with its own signed pass (20 Nov): the Boutique app.
router.use('/service', serviceRoutes);
// Inventory setting POS up for a client, signed by Inventory's own key (25 Nov).
router.use('/from-inventory', fromInventoryRoutes);
router.use('/sales', salesRoutes);
router.use('/shop', shopRoutes);
router.use('/home', homeRoutes);
router.use('/bills', billsRoutes);
router.use('/items', itemsRoutes);
router.use('/payments', paymentsRoutes);
router.use('/customers', customersRoutes);
router.use('/admin', adminRoutes);
router.use('/orders', ordersRoutes);
router.use('/held-bills', heldBillsRoutes);
router.use('/returns', returnsRoutes);
router.use('/shifts', shiftsRoutes);
router.use('/day-close', dayCloseRoutes);
router.use('/inventory-link', inventoryLinkRoutes);
router.use('/reports', reportsRoutes);
router.use('/devices', devicesRoutes);
// The owner's Connections screen: API keys, webhooks, import, export. WF-INTEGRATIONS-01.
router.use('/connections', connectionsRoutes);
// A shop's own software, with an API key. POS-API-001..007.
router.use('/integration', integrationRoutes);
// Signing in at the till, the owner's staff list, and ScaleEzy's shop setup. Phase 13.
router.use('/auth', authRoutes);
router.use('/staff', staffRoutes);
router.use('/platform', platformRoutes);
// Gift vouchers, held in Inventory (16 Oct).
router.use('/vouchers', vouchersRoutes);
// Card machines the till sends the amount to: Pine Labs Cloud, Razorpay POS (24 Oct).
router.use('/card-machines', cardMachinesRoutes);
// No sign-in: the digital receipt, reached by its token. POS-RCPT-009.
router.use('/public', publicRoutes);

export default router;
