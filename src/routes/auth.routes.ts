import { requestReset, resetInfo, resetSet } from '../services/auth/reset.service';
import { noPhones, phoneApp } from '../middleware/no-phones.middleware';
import { welcomeInfo, welcomeSet } from '../services/module-service/counter.service';
import { Router, Request } from 'express';
import rateLimit from 'express-rate-limit';
import { openTill, staffOnTill, switchTo, closeTill, closeAllTills, openingOf, actorFromStaffToken } from '../services/auth';
import { devActor } from '../middleware/dev-actor.middleware';
import { switchOn, switchOff } from '../services/phone-notices';
import { badRequest } from '../utils/httpError';

/**
 * Signing in at the till. POS-CORE-002.
 *
 *   POST /auth/open     { login, password, shopId?, deviceId? }   -> till + staff token
 *   GET  /auth/staff    x-till-token                               -> names for "Who's at the till?"
 *   POST /auth/switch   x-till-token, { userId, pin }              -> staff token
 *   GET  /auth/me       Authorization (or the dev user)            -> who is billing
 *   POST /auth/close    x-till-token                               -> the till on this device, closed
 *   PUT|DELETE /auth/notices  x-till-token, the app on a phone         -> notices on this phone, on or off
 *   POST /auth/close-all  (owner/manager)                          -> every till of the shop, closed
 */
const router = Router();

// Sign-in is where guessing happens. Tight per address; the per-login lockout is in the service.
router.use(['/open', '/switch'], rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { success: false, message: 'Too many tries from this device. Wait a minute and try again.' }
}));

// Asking for a password link (25 Nov): few per address; the per-email limit is in the service.
router.use(['/forgot', '/reset', '/reset/info', '/welcome', '/welcome/info'], rateLimit({
  windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { success: false, message: 'Too many tries from this device. Wait a few minutes and try again.' }
}));

const till = (req: Request) => req.headers['x-till-token'] as string | undefined;

// "Forgot your password?" by email (25 Nov): the same answer whether or not the email has a login.
router.post('/forgot', async (req, res, next) => {
  try { res.json({ success: true, data: await requestReset(req.body ?? {}) }); } catch (e) { next(e); }
});
router.post('/reset/info', async (req, res, next) => {
  try { res.json({ success: true, data: await resetInfo(req.body?.token) }); } catch (e) { next(e); }
});
router.post('/reset', async (req, res, next) => {
  try { res.json({ success: true, data: await resetSet(req.body?.token, req.body ?? {}) }); } catch (e) { next(e); }
});

router.post('/open', async (req, res, next) => {
  try { res.json({ success: true, data: await openTill(req.body ?? {}) }); } catch (e) { next(e); }
});
// A boutique owner's one-time welcome link (25 Nov): see who and what, then choose a password and PIN.
router.post('/welcome/info', async (req, res, next) => {
  try { res.json({ success: true, data: await welcomeInfo(req.body?.token) }); } catch (e) { next(e); }
});
router.post('/welcome', async (req, res, next) => {
  try { res.json({ success: true, data: await welcomeSet(req.body?.token, req.body ?? {}) }); } catch (e) { next(e); }
});
router.get('/staff', async (req, res, next) => {
  try { res.json({ success: true, data: await staffOnTill(till(req)) }); } catch (e) { next(e); }
});
router.post('/switch', noPhones, async (req, res, next) => {
  try { res.json({ success: true, data: await switchTo(till(req), req.body ?? {}) }); } catch (e) { next(e); }
});
router.get('/me', devActor, (req, res) => {
  const a = req.actor!;
  res.json({ success: true, data: { id: a.id, name: a.name, roles: a.roles, clientId: a.clientId } });
});
router.post('/close', async (req, res, next) => {
  /*
   * WHO CLOSED IT, where there is a who.
   *
   * This route cannot require a signed-in person the way /close-all does: the till has to close
   * when the staff turn has already expired, which is exactly when a device gets handed back at the
   * end of a shift. Requiring an actor would lock the device shut.
   *
   * So the person is resolved if their token is still good, and the close happens either way -- but
   * when it was somebody pressing the button, the log says who, and so does the next device to wake
   * up and find itself signed out. Passing a flat null here is why Activity showed six "Till
   * opened" in an afternoon and not one close (6 Oct), and why the audit line added for it could
   * never be written.
   */
  const raw = String(req.headers.authorization ?? '').replace(/^Bearer /, '').trim();
  const by = raw ? await actorFromStaffToken(raw).catch(() => null) : null;
  try { res.json({ success: true, data: await closeTill(till(req), by) }); } catch (e) { next(e); }
});
/*
 * Notices on this phone (29 Dec, services/phone-notices). With the till's key, not a person's turn: a turn lasts 12 hours
 * and needs a PIN, which a phone is refused, while the opening the notices hang on lasts until it is closed.
 */
router.put('/notices', async (req, res, next) => {
  try {
    const opening = await openingOf(till(req));
    const platform = phoneApp(req);
    if (!platform) throw badRequest('Notifications can be switched on only in the ScaleEzy app on a phone.', { code: 'NOT_A_PHONE' });
    res.json({ success: true, data: await switchOn(opening, platform, req.body ?? {}) });
  } catch (e) { next(e); }
});
router.delete('/notices', async (req, res, next) => {
  try { res.json({ success: true, data: await switchOff(await openingOf(till(req))) }); } catch (e) { next(e); }
});

router.post('/close-all', devActor, async (req, res, next) => {
  try { res.json({ success: true, data: await closeAllTills(req.actor!) }); } catch (e) { next(e); }
});

export default router;
