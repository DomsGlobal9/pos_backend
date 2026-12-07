/**
 * verify-password-email -- "Forgot your password?" by email, and welcome links by email (25 Nov). The worst cases:
 * who gets a link and who never does, the limits, links that ran out / were used / were replaced, two shops on one
 * email, and that only the one password changes (staff, PINs and open tills untouched). Mail is captured, not sent.
 *
 *   npx ts-node --transpile-only src/scripts/verify-password-email.ts
 */
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };

async function main() {
  console.log('\nverify-password-email\n');
  const { prisma } = await import('../lib/prisma');
  const { env } = await import('../config/env');
  const { useMailCapture } = await import('../lib/mailer');
  const { requestReset, resetInfo, resetSet, RESET_ANSWER, __resetLimits } = await import('../services/auth/reset.service');
  const { openTill } = await import('../services/auth');
  const { welcomeInfo } = await import('../services/module-service/counter.service');
  const { createShop } = await import('../services/shop-setup');
  const { freshOwnerLink, emailWelcome } = await import('../services/module-service/counter.service');

  const run = randomUUID().slice(0, 6);
  const A = `pos-e2e-mail-a-${run}`, B = `pos-e2e-mail-b-${run}`;
  const ownerEmail = `owner-${run}@example.test`;
  const mail: any[] = [];
  const err = (p: Promise<any>) => p.then(() => null, (e: any) => e);
  const tokenOf = (m: any) => String(m.text.match(/\/(?:reset|welcome)#([\w.-]+)/)?.[1] ?? '');

  // Two shops with the same owner email (one person, two shops), a manager, a cashier (PIN only), a boutique person.
  await createShop({ clientId: A, shopName: 'Mail test shop A', owner: { name: 'Asha Owner', email: ownerEmail, password: 'first-pass-11', pin: '4826' },
    staff: [{ name: 'Mani Manager', role: 'MANAGER', pin: '5937', email: `manager-${run}@example.test`, password: 'manager-pass-1' }, { name: 'Kavi Cashier', role: 'CASHIER', pin: '6159', email: `cashier-${run}@example.test` }] } as any);
  await createShop({ clientId: B, shopName: 'Mail test shop B', owner: { name: 'Asha Owner', email: ownerEmail, password: 'first-pass-22', pin: '4826' } } as any);
  const roleIds = (await prisma.role.findMany({ where: { clientId: A }, select: { id: true, name: true } })).reduce((m: any, r) => ({ ...m, [r.name]: r.id }), {});
  await prisma.user.create({ data: { clientId: A, name: 'Boutique person', email: `btq-${run}@example.test`, externalRef: `boutique:${run}`, roles: { create: { roleId: roleIds.OWNER } } } });

  try {
    console.log('Email not set up');
    (env as any).EMAIL_HOST = undefined; useMailCapture(null);
    ok('no email on this POS: said plainly, with the other ways', (await err(requestReset({ email: ownerEmail })))?.details?.code === 'MAIL_OFF');
    useMailCapture(m => mail.push(m));

    console.log('Who gets a link, and who never does');
    ok('not an email: refused', (await err(requestReset({ email: 'not-an-email' })))?.details?.code === 'BAD_EMAIL');
    ok('an email with an extra line in it (header injection): refused', (await err(requestReset({ email: `${ownerEmail}\r\nBcc: x@evil.test` })))?.details?.code === 'BAD_EMAIL');
    const before = mail.length;
    ok('an email nobody signs in with: the same answer, and no mail', (await requestReset({ email: `nobody-${run}@example.test` })).message === RESET_ANSWER && mail.length === before);
    ok('a cashier (PIN only, no password): the same answer, no mail', (await requestReset({ email: `cashier-${run}@example.test` })).message === RESET_ANSWER && mail.length === before);
    ok('someone billing through the Boutique app: no mail (their app is their sign-in)', (await requestReset({ email: `btq-${run}@example.test` })).message === RESET_ANSWER && mail.length === before);

    const r1 = await requestReset({ email: ownerEmail.toUpperCase() });
    const m1 = mail.at(-1);
    ok('the owner (typed in capitals): the same answer, and one email', r1.message === RESET_ANSWER && mail.length === before + 1 && m1?.to === ownerEmail && m1?.kind === 'reset', JSON.stringify(m1?.to));
    ok('...one email listing BOTH shops, each with its own link', /Mail test shop A/.test(m1.text) && /Mail test shop B/.test(m1.text) && (m1.text.match(/\/reset#/g) ?? []).length === 2);
    ok('...saying it works once, for 30 minutes, and what to do if it was not them', /30 minutes/.test(m1.text) && /ignore this email/.test(m1.text));

    console.log('Limits');
    const n = mail.length;
    ok('asked again within a minute: the same answer, no second email', (await requestReset({ email: ownerEmail })).message === RESET_ANSWER && mail.length === n);
    const realNow = Date.now;
    let t = realNow();
    Date.now = () => t;
    for (let i = 0; i < 2; i++) { t += 61_000; await requestReset({ email: ownerEmail }); }
    const afterThree = mail.length;
    t += 61_000;
    ok('a 4th ask within the hour: the same answer, no email', (await requestReset({ email: ownerEmail })).message === RESET_ANSWER && mail.length === afterThree && afterThree === n + 2, `${n} ${afterThree}`);
    t += 3_600_000;
    await requestReset({ email: ownerEmail });
    ok('an hour later: a link again', mail.length === afterThree + 1);
    Date.now = realNow;
    __resetLimits();

    console.log('The links');
    const linksNow = mail.at(-1);
    const tokA = tokenOf(linksNow);
    ok('older links end when a newer one is sent', (await err(resetInfo(tokenOf(m1))))?.details?.code === 'LINK_REPLACED');
    const info = await resetInfo(tokA);
    ok('the newest link shows whose shop and what they sign in with', !!info.shop?.name && info.signInWith === ownerEmail, JSON.stringify(info));
    const owner = await prisma.user.findFirstOrThrow({ where: { clientId: info.shop.id, email: ownerEmail } });
    const otherShop = info.shop.id === A ? B : A;
    const otherOwner = await prisma.user.findFirstOrThrow({ where: { clientId: otherShop, email: ownerEmail } });
    // An open till and the staff, before the reset.
    const till: any = await openTill({ login: ownerEmail, password: info.shop.id === A ? 'first-pass-11' : 'first-pass-22', shopId: info.shop.id, deviceId: 'counter' });
    const staffBefore = await prisma.user.findMany({ where: { clientId: A }, select: { id: true, approvalPinHash: true, passwordHash: true }, orderBy: { id: 'asc' } });
    ok('a weak password: refused', (await err(resetSet(tokA, { password: 'short' })))?.details?.code === 'WEAK_PASSWORD');
    const done = await resetSet(tokA, { password: 'brand-new-pass-1' });
    ok('a new password chosen', done.shopId === info.shop.id && done.signInWith === ownerEmail);
    ok('...a "your password was changed" email goes to them', mail.at(-1)?.kind === 'password-changed' && mail.at(-1)?.to === ownerEmail);
    ok('...the old password no longer opens the till; the new one does', !!(await err(openTill({ login: ownerEmail, password: info.shop.id === A ? 'first-pass-11' : 'first-pass-22', shopId: info.shop.id })))
      && !!((await openTill({ login: ownerEmail, password: 'brand-new-pass-1', shopId: info.shop.id })) as any).tillToken);
    ok('...the same link again: used', (await err(resetSet(tokA, { password: 'another-pass-9' })))?.details?.code === 'LINK_REPLACED');
    ok('...the other shop\'s password (same email) is untouched', !!(await prisma.user.findUnique({ where: { id: otherOwner.id } }))?.passwordHash && (await prisma.user.findUnique({ where: { id: otherOwner.id } }))!.passwordHash === otherOwner.passwordHash);
    ok('...the open till stays open (staff keep selling)', !(await prisma.tillSession.findUnique({ where: { id: (jwt.decode(till.tillToken) as any).tid } }))?.closedAt);
    const staffAfter = await prisma.user.findMany({ where: { clientId: A }, select: { id: true, approvalPinHash: true, passwordHash: true }, orderBy: { id: 'asc' } });
    ok('...every PIN, and every other person\'s password, as it was', staffBefore.every(b => { const a = staffAfter.find(x => x.id === b.id)!; return a.approvalPinHash === b.approvalPinHash && (b.id === owner.id || a.passwordHash === b.passwordHash); }));
    const expired = jwt.sign({ typ: 'reset', cid: A, sub: owner.id, rv: 1 }, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: -10, issuer: 'scaleezy-pos' } as any);
    ok('a link past its 30 minutes: said so', (await err(resetInfo(expired)))?.details?.code === 'LINK_EXPIRED');
    ok('a welcome link is not a reset link', (await err(resetInfo(jwt.sign({ typ: 'welcome', cid: A, sub: owner.id, rv: 1 }, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h', issuer: 'scaleezy-pos' } as any))))?.details?.code === 'NO_LINK');
    ok('a made-up or damaged link: told it is not complete (not "run out")', (await err(resetInfo('abc.def.ghi')))?.details?.code === 'BAD_LINK');
    ok('a damaged welcome link: told it is not complete too', (await err(welcomeInfo('abc.def.ghi')))?.details?.code === 'BAD_LINK');

    console.log('A manager, and a switched-off shop');
    await requestReset({ email: `manager-${run}@example.test` });
    ok('a manager gets a link too', mail.at(-1)?.kind === 'reset' && mail.at(-1)?.to === `manager-${run}@example.test`);
    await prisma.shopSettings.update({ where: { clientId: A }, data: { switchedOffAt: new Date(), switchedOffBy: 'test' } });
    __resetLimits();
    const k = mail.length;
    await requestReset({ email: `manager-${run}@example.test` });
    ok('a shop ScaleEzy switched off: no link (the same answer)', mail.length === k);
    ok('...and an earlier link for it stops working', (await err(resetInfo(tokenOf(mail.at(-1)))))?.details?.code !== undefined);
    await prisma.shopSettings.update({ where: { clientId: A }, data: { switchedOffAt: null, switchedOffBy: null } });

    console.log('Welcome links by email');
    const w = mail.length;
    const fresh = await freshOwnerLink(B, true, 'Test super admin');
    ok('a super admin\'s new owner link (reset) is emailed to the owner', fresh.emailed === true && mail.length === w + 1 && mail.at(-1)?.kind === 'welcome' && mail.at(-1)?.to === ownerEmail);
    ok('...the emailed link is the one handed back', tokenOf(mail.at(-1)) === fresh.link.split('#')[1]);
    ok('...no till closed by it', (await prisma.tillSession.count({ where: { clientId: B, closedAt: { not: null } } })) === 0);
    await prisma.user.updateMany({ where: { clientId: B, email: ownerEmail }, data: { email: null, phone: '+919000011111' } });
    ok('an owner with no email: not emailed (the link is still handed back)', (await emailWelcome(B)) === false);
  } finally {
    useMailCapture(null);
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
