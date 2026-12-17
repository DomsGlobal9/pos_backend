import { NextFunction, Request, Response } from 'express';
import { forbidden } from '../utils/httpError';

/**
 * NO BILLING FROM A PHONE (17 Dec 2026, owner: a sale was completed on a phone). The till's screens already turn
 * phones away; this is the same answer from the server, for a tab left open from before or a screen that got through:
 * a browser that says it is a phone cannot take a till with a PIN or complete a sale. It may sign in with the shop's
 * email and password (later that day, owner: the sign-in page opens on a phone; nothing past the PIN). A bill made offline
 * before the rule is still accepted (it carries madeOfflineAt), so no money taken is ever stranded. iPads and Android
 * tablets do not say "Mobile", and Inventory and the Boutique app call as servers, so none of them are touched.
 */
export const isPhoneBrowser = (userAgent: string) => /iPhone|iPod|Android.*Mobile|Windows Phone/i.test(userAgent);

export function noPhones(req: Request, _res: Response, next: NextFunction) {
  if (!isPhoneBrowser(req.header('user-agent') ?? '') || req.body?.madeOfflineAt) return next();
  next(forbidden('This POS does not run on phones. Bill on the counter computer or tablet.', { code: 'PHONE_NOT_ALLOWED' }));
}
