import type { Actor } from './actor';
import type { ServiceCall } from '../services/module-service/pass';

/**
 * What the middleware puts on a request (engineering audit, 7 Dec 2026: 108 `(req as any)` casts did this before).
 *   actor    -- who is asking: set by sign-in (local or Gateway) or a module's service key
 *   service  -- a module calling with its service key (routes/service.routes.ts)
 *   rawBody  -- the exact bytes, kept for signature checks (Inventory, CRM, offline bills)
 */
declare global {
  namespace Express {
    interface Request {
      actor?: Actor;
      service?: ServiceCall;
      rawBody?: Buffer;
    }
  }
}

export {};
