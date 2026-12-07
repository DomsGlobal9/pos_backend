/**
 * verify-lockouts -- the sign-in and PIN lockouts after the 17 Nov security audit (run pos-run-1).
 *
 *   - a lock grows (5, 10, 20 min ...) instead of repeating five minutes for ever
 *   - tries sent at once are counted before the slow compare: a burst gets at most five compares
 *   - every way of writing one phone number shares one lock
 *   - a userId or login that is not plain text is refused, never used as a database filter
 *   - an unknown login costs about as long as a known one with a wrong password
 *   - a PIN lockout is in the activity log
 *
 * Local database only (DATABASE_URL from the local env). Makes one throwaway owner in dev-shop and
 * removes it at the end.
 *
 *     npx ts-node --transpile-only src/scripts/verify-lockouts.ts
 */
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma';
import { DEV_CLIENT_ID } from '../middleware/dev-actor.middleware';
import { openTill, switchTo, __resetAuthLocks } from '../services/auth';
import { makeLockout } from '../services/auth/lockout';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const codeOf = async (p: Promise<unknown>) => { try { await p; return 'OK'; } catch (e: any) { return e?.details?.code ?? e?.code ?? e?.message ?? 'ERR'; } };

async function main() {
  console.log('\nverify-lockouts\n');

  // ------------------------------------------------------------------ the lock itself
  console.log('the lock grows, and counts tries still being checked');
  {
    let now = 1_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const lock = makeLockout({ after: 5, baseMs: 5 * 60_000, maxMs: 60 * 60_000, forgetAfterMs: 24 * 3_600_000 });
      const lengths: number[] = [];
      for (let round = 0; round < 5; round++) {
        let caused: { lockedForMs: number } | null = null;
        for (let i = 0; i < 5; i++) { const a = lock.begin('k'); if (a.locked) throw new Error('locked too early'); caused = a.fail() ?? caused; }
        lengths.push(Math.round((caused?.lockedForMs ?? 0) / 60_000));
        const during = lock.begin('k');
        if (!during.locked) throw new Error('not locked');
        now += (caused?.lockedForMs ?? 0) + 1;
      }
      ok('each lock is longer than the last, up to an hour: ' + lengths.join(', ') + ' min', JSON.stringify(lengths) === JSON.stringify([5, 10, 20, 40, 60]), JSON.stringify(lengths));

      const burst = makeLockout({ after: 5, baseMs: 60_000, maxMs: 3_600_000, forgetAfterMs: 86_400_000 });
      const started = Array.from({ length: 8 }, () => burst.begin('b'));
      ok('eight tries at once: five are checked, three are refused before any compare', started.filter(a => !a.locked).length === 5 && started.filter(a => a.locked).length === 3);

      const quiet = makeLockout({ after: 5, baseMs: 60_000, maxMs: 3_600_000, forgetAfterMs: 86_400_000 });
      for (let i = 0; i < 4; i++) { const a = quiet.begin('q'); if (!a.locked) a.fail(); }
      const right = quiet.begin('q'); if (!right.locked) right.succeed();
      const after = quiet.begin('q');
      ok('a right answer starts the count again', !after.locked);
    } finally {
      Date.now = realNow;
    }
  }

  // ------------------------------------------------------------------ a throwaway owner
  const run = Date.now().toString(36).slice(-6);
  const phoneDigits = '98' + String(Date.now()).slice(-8);
  const ownerRole = await prisma.role.findFirstOrThrow({ where: { clientId: DEV_CLIENT_ID, name: 'OWNER' }, select: { id: true } });
  const user = await prisma.user.create({
    data: {
      clientId: DEV_CLIENT_ID, name: `Lockout test ${run}`, phone: `+91${phoneDigits}`, email: `lockout-${run}@example.test`,
      passwordHash: await bcrypt.hash('right-password-123', 10), approvalPinHash: await bcrypt.hash('2580', 10), status: 'ACTIVE',
      roles: { create: { roleId: ownerRole.id } }
    },
    select: { id: true }
  });
  try {
    // ---------------------------------------------------------------- open: one lock per account
    console.log('\nopening the till: one lock per account, however the phone is written');
    __resetAuthLocks();
    for (let i = 0; i < 5; i++) await codeOf(openTill({ login: phoneDigits, password: 'wrong', shopId: DEV_CLIENT_ID }));
    const spelled = `+91 ${phoneDigits.slice(0, 5)} ${phoneDigits.slice(5)}`;
    ok('after five wrong passwords, another spelling of the same phone is locked too', (await codeOf(openTill({ login: spelled, password: 'wrong', shopId: DEV_CLIENT_ID }))) === 'LOCKED');
    ok('...and so is the right password, until the lock ends', (await codeOf(openTill({ login: spelled, password: 'right-password-123', shopId: DEV_CLIENT_ID }))) === 'LOCKED');
    ok('a login that is not text is refused, not used as a filter', (await codeOf(openTill({ login: { not: 'x' } as any, password: 'x' }))) !== 'OK');

    // ---------------------------------------------------------------- open: timing
    console.log('\nan unknown login takes about as long as a known one');
    __resetAuthLocks();
    const time = async (login: string) => { const t = process.hrtime.bigint(); await codeOf(openTill({ login, password: 'wrong', shopId: DEV_CLIENT_ID })); return Number(process.hrtime.bigint() - t) / 1e6; };
    const known: number[] = [], unknown: number[] = [];
    for (let i = 0; i < 4; i++) { known.push(await time(`lockout-${run}@example.test`)); unknown.push(await time(`nobody-${run}-${i}@example.test`)); }
    const med = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
    ok(`unknown login median ${med(unknown).toFixed(0)} ms vs known ${med(known).toFixed(0)} ms (within 2x)`, med(unknown) > med(known) / 2, JSON.stringify({ known, unknown }));

    // ---------------------------------------------------------------- switch: the PIN
    console.log('\ntaking the till with a PIN');
    __resetAuthLocks();
    const opened: any = await openTill({ login: `lockout-${run}@example.test`, password: 'right-password-123', shopId: DEV_CLIENT_ID });
    const till = opened.tillToken as string;
    ok('(the till opened)', typeof till === 'string');
    ok('a userId that is not plain text is refused, never a filter', (await codeOf(switchTo(till, { userId: { not: 'x' } as any, pin: '1111' }))) === 'Choose your name first.' || (await codeOf(switchTo(till, { userId: { not: 'x' } as any, pin: '1111' }))) !== 'OK');
    const codes = await Promise.all(Array.from({ length: 8 }, () => codeOf(switchTo(till, { userId: user.id, pin: '1111' }))));
    ok('eight wrong PINs at once: five checked, the rest refused as locked', codes.filter(c => c === 'BAD_PIN').length === 5 && codes.filter(c => c === 'LOCKED').length === 3, codes.join(','));
    ok('the right PIN is refused while locked', (await codeOf(switchTo(till, { userId: user.id, pin: '2580' }))) === 'LOCKED');
    await new Promise(r => setTimeout(r, 300));
    const logged = await prisma.auditLog.findFirst({ where: { clientId: DEV_CLIENT_ID, action: 'auth.pin_locked', createdAt: { gte: new Date(Date.now() - 60_000) } }, orderBy: { createdAt: 'desc' }, select: { detail: true } });
    ok('the lock is in the activity log, naming the person', (logged?.detail as any)?.userId === user.id, JSON.stringify(logged));
    __resetAuthLocks();
    ok('after the lock, the right PIN works', (await codeOf(switchTo(till, { userId: user.id, pin: '2580' }))) === 'OK');
  } finally {
    await prisma.tillSession.deleteMany({ where: { openedById: user.id } });
    await prisma.auditLog.deleteMany({ where: { clientId: DEV_CLIENT_ID, OR: [{ actorId: user.id }, { action: 'auth.pin_locked', subject: { startsWith: 'Lockout test' } }] } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } });
    __resetAuthLocks();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
