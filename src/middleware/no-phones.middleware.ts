import { NextFunction, Request, Response } from 'express';
import { forbidden } from '../utils/httpError';

/**
 * NO BILLING FROM A PHONE (17 Dec 2026, owner: a sale was completed on a phone). The till's screens already turn
 * phones away; this is the same answer from the server, for a tab left open from before or a screen that got through:
 * a browser that says it is a phone cannot take a till with a PIN or complete a sale. It may sign in with the shop's
 * email and password (later that day, owner: the sign-in page opens on a phone; nothing past the PIN). A bill made offline
 * before the rule is still accepted (it carries madeOfflineAt), so no money taken is ever stranded. iPads and Android
 * tablets do not say "Mobile", and Inventory and the Boutique app call as servers, so none of them are touched.
 *
 * THE SCALEEZY PHONE APP (29 Dec 2026) does not look like a browser at all, so it says what it is on every call:
 * `X-ScaleEzy-App: android | ios` and `X-ScaleEzy-Device: phone | tablet` (names agreed with Inventory). Anything but
 * `tablet`, a missing value included, counts as a phone. madeOfflineAt does not let a phone through here: the app never
 * had bills from before the rule. A tablet's offline bill is taken like any other. This is the shop's rule, not a
 * security wall: an app that lies about itself is still held by its sign-in.
 */
export const isPhoneBrowser = (userAgent: string) => /iPhone|iPod|Android.*Mobile|Windows Phone/i.test(userAgent);

const isPhone = (req: Request) =>
  req.header('x-scaleezy-app') !== undefined
    ? (req.header('x-scaleezy-device') ?? '').trim().toLowerCase() !== 'tablet'
    : isPhoneBrowser(req.header('user-agent') ?? '') && !req.body?.madeOfflineAt;

/** The ScaleEzy app on a phone: which kind, or null for anything else. Only it may ask for notices. */
export const phoneApp = (req: Request): 'android' | 'ios' | null => {
  const app = (req.header('x-scaleezy-app') ?? '').trim().toLowerCase();
  return (app === 'android' || app === 'ios') && isPhone(req) ? app : null;
};

export function noPhones(req: Request, _res: Response, next: NextFunction) {
  if (!isPhone(req)) return next();
  next(forbidden('This POS does not run on phones. Bill on the counter computer or tablet.', { code: 'PHONE_NOT_ALLOWED' }));
}
