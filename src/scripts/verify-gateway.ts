/**
 * verify-gateway -- the sign-in token check (middleware/gateway.middleware.ts), in-process (engineering audit,
 * 7 Dec 2026: no suite loaded it). A throwaway RSA key stands in for the Gateway's: what is signed right gets in
 * as the right person with their shop's permissions; everything else gets the same "Please sign in again."
 *
 *     npx ts-node --transpile-only src/scripts/verify-gateway.ts      (local database running)
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The Gateway's public key, before the config is read.
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const keyFile = path.join(os.tmpdir(), `pos-gateway-test-${process.pid}.pem`);
fs.writeFileSync(keyFile, pubPem);
process.env.GATEWAY_PUBLIC_KEY_PATH = keyFile;

let passed = 0;
let failed = 0;
const ok = (name: string, condition: boolean, detail = '') => {
  if (condition) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

async function main() {
  const jwt = (await import('jsonwebtoken')).default;
  const { verifyGatewayAssertion } = await import('../middleware/gateway.middleware');
  const { prisma } = await import('../lib/prisma');
  const { seed } = await import('./seed-dev');
  const { DEV_CLIENT_ID } = await import('../middleware/dev-actor.middleware');
  await seed();
  console.log('\nverify-gateway\n');

  const claims = (extra: object = {}) => ({ sub: 'dev-owner', clientId: DEV_CLIENT_ID, principalType: 'USER', iss: 'scal_easy_gateway', aud: 'pos', iat: now(), exp: now() + 300, ...extra });
  const sign = (extra: object = {}, key: crypto.KeyObject = privateKey) => jwt.sign(claims(extra), key.export({ type: 'pkcs8', format: 'pem' }).toString(), { algorithm: 'RS256' });

  /** Runs the middleware as Express would; says whether it let the request through, and with whom. */
  async function attempt(header: string | undefined) {
    let status = 0; let body: any = null; let through = false;
    const req: any = { headers: header === undefined ? {} : { authorization: header } };
    const res: any = { status(s: number) { status = s; return this; }, json(b: any) { body = b; return this; } };
    const quiet = console.error; console.error = () => {};
    try { await verifyGatewayAssertion(req, res, () => { through = true; }); } finally { console.error = quiet; }
    return { through, status, message: body?.message, actor: req.actor };
  }
  const refused = async (name: string, header: string | undefined) => {
    const r = await attempt(header);
    ok(name, !r.through && r.status === 401 && r.message === 'Please sign in again.', JSON.stringify(r));
  };

  console.log('signed right');
  const owner = await attempt(`Bearer ${sign()}`);
  ok('the owner gets in as the owner of their shop', owner.through && owner.actor?.id === 'dev-owner' && owner.actor?.clientId === DEV_CLIENT_ID && owner.actor?.roles.includes('OWNER'));
  ok('...with their permissions read from this database, not the token', (owner.actor?.permissions.length ?? 0) > 5);
  const cashier = await attempt(`Bearer ${sign({ sub: 'dev-cashier' })}`);
  ok('a cashier gets only a cashier\'s permissions', cashier.through && !cashier.actor?.permissions.includes('sale:refund') && cashier.actor?.roles.join() === 'CASHIER', JSON.stringify(cashier.actor?.permissions));
  const admin = await attempt(`Bearer ${sign({ sub: 'platform-1', principalType: 'SUPER_ADMIN' })}`);
  ok('a platform admin gets in with no shop permissions at all', admin.through && admin.actor?.roles.join() === 'PLATFORM_ADMIN' && admin.actor?.permissions.length === 0);

  console.log('\nanything else: the same sentence, nothing about why');
  await refused('no token', undefined);
  await refused('not a Bearer token', `Basic ${Buffer.from('a:b').toString('base64')}`);
  await refused('rubbish', 'Bearer not.a.token');
  await refused('another key\'s signature', `Bearer ${sign({}, other.privateKey)}`);
  await refused('the wrong issuer', `Bearer ${sign({ iss: 'someone_else' })}`);
  await refused('meant for another module (audience inventory)', `Bearer ${sign({ aud: 'inventory' })}`);
  await refused('expired', `Bearer ${sign({ iat: now() - 7200, exp: now() - 3600 })}`);
  await refused('a person who does not exist', `Bearer ${sign({ sub: 'nobody-here' })}`);
  await refused('a real person, claimed for another shop', `Bearer ${sign({ clientId: 'some-other-shop' })}`);
  await refused('no person in the token', `Bearer ${sign({ sub: undefined })}`);

  // The two classic attacks on RS256: re-signing with HS256 using the PUBLIC key as the secret, and "alg: none".
  const body = b64(claims());
  const hsHead = b64({ alg: 'HS256', typ: 'JWT' });
  const hsSig = crypto.createHmac('sha256', pubPem).update(`${hsHead}.${body}`).digest('base64url');
  await refused('HS256 signed with the public key (algorithm confusion)', `Bearer ${hsHead}.${body}.${hsSig}`);
  await refused('"alg: none", no signature', `Bearer ${b64({ alg: 'none', typ: 'JWT' })}.${body}.`);

  console.log('\na person who leaves');
  await prisma.user.update({ where: { id: 'dev-senior' }, data: { status: 'SUSPENDED' } });
  try {
    await refused('a suspended person cannot use a token they still hold', `Bearer ${sign({ sub: 'dev-senior' })}`);
  } finally {
    await prisma.user.update({ where: { id: 'dev-senior' }, data: { status: 'ACTIVE' } });
  }

  fs.rmSync(keyFile, { force: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(error => { console.error(error); fs.rmSync(keyFile, { force: true }); process.exit(1); });
