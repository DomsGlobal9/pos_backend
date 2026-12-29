import { Router } from 'express';
import { z } from 'zod';
import { findByPhone, findOrCreate, search, detail, updateDetails } from '../services/customers';
import { badRequest } from '../utils/httpError';
import { normalisePhone, PhoneError } from '../utils/phone';
import { inventoryLookup } from '../services/inventory-link/holds.service';
import { devActor } from '../middleware/dev-actor.middleware';
import { payOutCredit } from '../services/store-credit';

const router = Router();
router.use(devActor);

/** GET /api/v1/customers?q= -- POS-CUST-007. One box for a name or a number. */
router.get('/', async (req, res, next) => {
  try {
    res.json({ success: true, data: await search(req.actor!, req.query.q) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/customers/by-phone/:phone -- POS-CUST-002.
 *
 * 200 with null when nobody matches. "We have not met this person" is an ordinary answer at a
 * counter, and a 404 would make the till treat it as a failure.
 */
router.get('/by-phone/:phone', async (req, res, next) => {
  try {
    const actor = req.actor!;
    const found = await findByPhone(actor, req.params.phone);
    // Not met here, but maybe in Inventory (12 Nov): its name, for the cashier to start from, and (21 Dec) whether they
    // agreed to offers there. Somebody the till knows is answered at once: their offers are asked for apart, below.
    const known = !found ? await inventoryLookup(actor.clientId, normalisePhone(req.params.phone).e164).catch(() => null) : null;
    const inventoryName = found ? null : known?.name ?? null;
    const inventoryOffers = known?.offers ?? null;
    res.json({ success: true, data: found, ...(inventoryName ? { inventoryName } : {}), ...(inventoryOffers ? { inventoryOffers } : {}) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/customers/by-phone/:phone/offers -- 21 Dec. What Inventory says of a number's offers consent,
 * { agreed, stopped }, or null when it does not know or does not answer. Apart from the lookup above, so a slow
 * Inventory never keeps a known customer waiting at the counter.
 */
router.get('/by-phone/:phone/offers', async (req, res, next) => {
  try {
    const phone = normalisePhone(req.params.phone).e164;
    const known = await inventoryLookup(req.actor!.clientId, phone).catch(() => null);
    res.json({ success: true, data: known?.offers ?? null });
  } catch (error) {
    next(error instanceof PhoneError ? badRequest(error.message) : error);
  }
});

const quickCreate = z.object({
  phone: z.string().min(1, 'Enter a phone number'),
  name: z.string().trim().max(120).optional(),
  gstin: z.string().trim().max(20).optional(),
  note: z.string().trim().max(280).optional(),
  /** Only ever true from here. A screen without the tick is not the customer saying no. */
  marketingConsent: z.boolean().optional(),
  address: z.string().max(300).optional()
});

/** POST /api/v1/customers -- POS-CUST-004. Find or create, so a race ends with one customer. */
router.post('/', async (req, res, next) => {
  try {
    const parsed = quickCreate.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0].message);
    const result = await findOrCreate(req.actor!, parsed.data);
    res.status(result.created ? 201 : 200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

/** GET /api/v1/customers/:id -- POS-CUST-008, -009, -010. */
/** POST /api/v1/customers/:id/credit/payout -- a manager pays store credit out in money (3 Dec). */
router.post('/:id/credit/payout', async (req, res, next) => {
  try {
    const body = z.object({
      amountPaise: z.number().int().positive().max(10_000_000),
      method: z.enum(['CASH', 'UPI']),
      reference: z.string().trim().max(40).optional().nullable(),
      onceKey: z.string().min(8).max(64),
      counterId: z.string().min(1).optional().nullable()
    }).safeParse(req.body);
    if (!body.success) throw badRequest('Say how much to pay out, and how.');
    res.json({ success: true, data: await payOutCredit(req.actor!, req.params.id, body.data) });
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    res.json({ success: true, data: await detail(req.actor!, req.params.id) });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/v1/customers/:id -- name, GSTIN and address, for B2B tax invoices. */
router.patch('/:id', async (req, res, next) => {
  try {
    const body = z.object({
      name: z.string().max(120).nullable().optional(),
      gstin: z.string().max(20).nullable().optional(),
      address: z.string().max(300).nullable().optional(),
      // Credit allowed, in paise (15 Oct). null: none, a manager every time.
      creditLimitPaise: z.number().int().min(0).max(2_000_000_000).nullable().optional()
    }).safeParse(req.body);
    if (!body.success) throw badRequest(body.error.issues[0].message);
    res.json({ success: true, data: await updateDetails(req.actor!, req.params.id, body.data) });
  } catch (error) {
    next(error);
  }
});

export default router;
