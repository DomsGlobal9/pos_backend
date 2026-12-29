import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Boot-time environment validation.
 *
 * The rule this file exists to enforce: a misconfigured deployment must fail HERE, loudly, with the
 * variable named -- never boot quietly and then throw on a cashier's first sale. Inventory learned
 * this the expensive way, with a service that passed its health check and then failed the moment
 * anyone onboarded a client.
 *
 * It matters more at a till than anywhere else. A web app that 500s sends someone away annoyed; a
 * till that 500s has a queue of people at the counter and a shop owner on the phone.
 *
 * Dev stays frictionless: the strict requirements apply only when NODE_ENV=production.
 */

/*
 * ONE ANSWER TO "IS THIS PRODUCTION?" (17 Nov, security audit pos-run-1). The sign-in fallback already
 * counted Render as production -- "a deploy that forgot NODE_ENV" -- but these boot checks and the
 * webhook address guard looked at NODE_ENV alone, so such a deploy would have started with a weak
 * signing secret allowed and webhooks free to reach private addresses. Everything uses this now.
 */
const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
export const isProduction = () => isProd;

// A variable left blank in a hosting dashboard arrives as "" rather than undefined, which fails a
// format check AND a required check, reporting one missing value twice under two reasons. Normalise
// blank to absent so the message is the single actionable one.
const optionalStr = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema.optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Render injects PORT at runtime; the default is for local only. 4007 because Inventory is on
  // 4006 and both run side by side during the cut-over.
  PORT: z.string().default('4007').transform(Number),

  /**
   * Turns off the webhook dispatcher and any scheduled work in THIS process.
   *
   * Needed to run a second copy against the same database -- local work against real data, or a
   * debugging instance. Without it two dispatchers claim the same deliveries. Serving requests is
   * safe to duplicate; running the clock is not.
   */
  DISABLE_BACKGROUND_JOBS: z.preprocess(
    (v) => v === 'true' || v === true,
    z.boolean().default(false)
  ),

  // The POS's OWN database. It never points at Inventory's.
  DATABASE_URL: z.string().url('DATABASE_URL must be a valid URL'),
  // Declared as directUrl in prisma/schema.prisma. Only migrations use it, so it is not needed to
  // boot -- but without it `prisma migrate deploy` fails on the deploy host, which is a confusing
  // place to find out.
  DIRECT_URL: optionalStr(z.string().url('DIRECT_URL must be a valid URL')),

  JWT_SECRET: z.string().min(1, 'JWT_SECRET is required'),

  // The CORS allow-list for the till. The localhost default is right for dev and actively wrong in
  // production, where it silently rejects the deployed till and shows up as inexplicable browser
  // CORS errors while curl works fine.
  FRONTEND_URL: z.string().default('http://localhost:5175'),

  AUTH_MODE: z.enum(['local', 'gateway']).default('local'),
  /**
   * Development only: refuse requests without a sign-in instead of acting as the seeded dev user.
   * Always on in production (there is no dev user there). Used to test the sign-in screens.
   */
  REQUIRE_SIGN_IN: z.preprocess((v) => v === 'true' || v === true, z.boolean().default(false)),
  /**
   * Lets ScaleEzy set up a new shop in the POS (POST /api/v1/platform/shops, header x-platform-key).
   * Absent: that endpoint does not exist. A long random value, kept by ScaleEzy, never by a shop.
   */
  PLATFORM_SETUP_KEY: optionalStr(z.string().min(24, 'PLATFORM_SETUP_KEY must be at least 24 characters')),
  GATEWAY_PUBLIC_KEY_PATH: z.string().optional(),
  POS_PRIVATE_KEY_PATH: z.string().optional(),

  /**
   * Where Inventory is reached for this deployment.
   *
   * Absent is a legitimate configuration, not an error: it means STANDALONE MODE. The POS uses its
   * own item and customer lists, takes no holds, and emits no events to Inventory. A client who has
   * bought both modules has this set.
   */
  INVENTORY_BASE_URL: optionalStr(z.string().url('INVENTORY_BASE_URL must be a valid URL')),

  /**
   * ScaleEzy CRM (28 Oct): where it is, and this till's secret for signing what it sends (CRM's
   * CRM_SOURCE_SECRETS["pos"]). Both or neither: absent, the till tells CRM nothing. Only customers made
   * or changed at the counter and consent ticked there go -- sales reach CRM through Inventory.
   */
  CRM_BASE_URL: optionalStr(z.string().url('CRM_BASE_URL must be a valid URL')),
  CRM_SOURCE_SECRET: optionalStr(z.string().min(16, 'CRM_SOURCE_SECRET must be at least 16 characters')),

  /**
   * CRM owns who a customer is (owner, 19 Nov): the till links each customer to CRM's own, and follows
   * CRM's changes (services/crm/link.service.ts, events.service.ts). The till signs its calls to CRM with its
   * OWN key, RS256: the private key is a FILE (a Render Secret File, e.g. /etc/secrets/pos-service-private.pem),
   * never the key in a variable; CRM holds only the public half, listed under this kid and iss. Absent: no
   * linking, and the till works exactly as before.
   */
  POS_SERVICE_PRIVATE_KEY_PATH: optionalStr(z.string().min(1)),
  POS_SERVICE_KID: optionalStr(z.string().min(1).max(100)),
  POS_SERVICE_ISS: z.string().trim().min(1).default('scaleezy-pos'),
  // The Boutique app (CRM-B) billing retail through POS (20 Nov): the public half of its key for passes to POS,
  // and that key's id. Unset: POS's /api/v1/service answers that it is not switched on.
  BOUTIQUE_PUBLIC_KEY_PATH: optionalStr(z.string().min(1)),
  BOUTIQUE_KID: optionalStr(z.string().min(1).max(100)),
  // Inventory setting POS up for a client (25 Nov): the public half of Inventory's own service key, and its id
  // (the same pair CRM trusts). Unset: POS's /from-inventory door answers that it is not switched on.
  INVENTORY_PUBLIC_KEY_PATH: optionalStr(z.string().min(1)),
  INVENTORY_KID: optionalStr(z.string().min(1).max(100)),
  // EMAIL (25 Nov): the owner's welcome and password-reset links go by email, so nobody at ScaleEzy has to be online
  // to hand them over. The same SMTP account and names as Inventory's mailer. Unset: no email; the links are still
  // answered to the super admin, and the sign-in screen says email is not set up.
  EMAIL_HOST: optionalStr(z.string().min(1)),
  EMAIL_PORT: z.preprocess(v => (v === undefined || v === '' ? 587 : parseInt(String(v), 10)), z.number().int().min(1).max(65535).default(587)),
  EMAIL_HOST_USER: optionalStr(z.string().min(1)),
  EMAIL_HOST_PASSWORD: optionalStr(z.string().min(1)),
  // 'Use TLS at all'; the port decides which kind (465 implicit, 587 STARTTLS).
  EMAIL_USE_TLS: z.preprocess(v => (v === undefined || v === '' ? true : String(v).toLowerCase() === 'true'), z.boolean().default(true)),
  EMAIL_FROM_NAME: z.string().default('ScaleEzy POS'),
  EMAIL_FROM_ADDRESS: optionalStr(z.string().email('EMAIL_FROM_ADDRESS must be a valid address')),
  /**
   * Notices on the owner's phone (29 Dec, services/phone-notices): ScaleEzy's push service and the key of POS's OWN
   * product in it ("ScaleEzy POS"; never Inventory's or CRM's). Either missing: no notices, and nothing is looked for.
   */
  PUSH_GATEWAY_URL: optionalStr(z.string().url('PUSH_GATEWAY_URL must be a valid URL')),
  PUSH_GATEWAY_SECRET_KEY: optionalStr(z.string().min(16, 'PUSH_GATEWAY_SECRET_KEY must be at least 16 characters')),
  /** The secret CRM signs its events to this till with (CRM's CRM_EVENT_SUBSCRIBERS entry). Absent: the door is shut (503). */
  CRM_WEBHOOK_SECRET: optionalStr(z.string().min(16, 'CRM_WEBHOOK_SECRET must be at least 16 characters')),

  /**
   * Inventory's pushes to the till (12 Nov, PLAN-live step 3): the secret Inventory signs them with,
   * the same value as POS_EVENTS_SECRET on Inventory's service. Absent: pushes are refused and the
   * till keeps finding out by asking (every 30 s for items, every 5 min for erasures).
   */
  POS_EVENTS_SECRET: optionalStr(z.string().min(16, 'POS_EVENTS_SECRET must be at least 16 characters')),

  /**
   * Encrypts each shop's Inventory connection key at rest (AES-256-GCM). 32 bytes, hex or base64.
   *
   * Required in production once Inventory is configured: without it a shop could not connect, and
   * finding that out on the day a client connects is the wrong day. MUST NOT CHANGE once keys are
   * stored -- every stored key would stop decrypting and every shop's link would stop at once.
   */
  CREDENTIAL_ENCRYPTION_KEY: optionalStr(z.string().min(32, 'CREDENTIAL_ENCRYPTION_KEY must be 32 bytes, hex or base64'))
}).superRefine((val, ctx) => {
  const require = (name: string, why: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: why });

  if (val.AUTH_MODE === 'gateway' && !val.GATEWAY_PUBLIC_KEY_PATH) {
    require('GATEWAY_PUBLIC_KEY_PATH',
      'required when AUTH_MODE=gateway -- without it every request is rejected as unauthorised');
  }

  if (isProd) {
    if (val.JWT_SECRET.length < 32) {
      require('JWT_SECRET', 'must be at least 32 random characters in production -- it signs every staff sign-in');
    }
    if (!val.DIRECT_URL) {
      require('DIRECT_URL',
        'required in production -- prisma/schema.prisma declares directUrl, and migrations fail without it');
    }
    if (val.INVENTORY_BASE_URL && !val.CREDENTIAL_ENCRYPTION_KEY) {
      require('CREDENTIAL_ENCRYPTION_KEY',
        'required in production when INVENTORY_BASE_URL is set -- shops could not store their Inventory key');
    }
    if (val.FRONTEND_URL.includes('localhost')) {
      require('FRONTEND_URL',
        'still points at localhost in production -- the deployed till would be blocked by CORS');
    }
  }
}).safeParse(process.env);

if (!envSchema.success) {
  console.error('\n❌ Invalid environment configuration -- refusing to start.\n');
  for (const issue of envSchema.error.issues) {
    console.error(`   • ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  console.error(
    '\n   These are checked at boot on purpose: a missing value here would otherwise surface\n' +
    '   as a failure at the counter, with a queue waiting.\n'
  );
  process.exit(1);
}

export const env = envSchema.data;

/** Whether this deployment has Inventory behind it, or is a standalone till. */
export const hasInventory = () => Boolean(env.INVENTORY_BASE_URL);

/**
 * Inventory's till door (/api/v1/pos/v1) from INVENTORY_BASE_URL, which is Inventory's ROOT address. Given
 * the whole door instead (3 Dec: pasted that way, every key was "refused" -- the path came out twice and
 * Inventory answered 401), it is taken as meant. '' when the deployment has no Inventory.
 */
export const inventoryPosBase = (): string => {
  if (!env.INVENTORY_BASE_URL) return '';
  const root = env.INVENTORY_BASE_URL.trim().replace(/\/+$/, '').replace(/\/api\/v1(\/pos\/v1)?$/, '');
  return `${root}/api/v1/pos/v1`;
};
