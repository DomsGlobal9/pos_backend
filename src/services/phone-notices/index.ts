/**
 * Notices on phones (29 Dec 2026, owner): what an owner or manager should know while away from the counter.
 *
 *   payments  Payments still to check, taken before today. Once a morning.
 *   drawers   A cash drawer opened yesterday and never closed. Once, the next morning.
 *   bills     Bills made without internet, still only on one device after three hours. Once a day while it lasts.
 *
 * Online orders and low stock are Inventory's to tell, never POS's. A notice shows on a locked phone: no customer, no
 * phone number, no amount.
 *
 * A notice is a row first and a push second, so a restart or a push service that is down loses nothing. Its words are
 * worked out as it leaves, so one that was dealt with meanwhile is not sent. Off until PUSH_GATEWAY_URL and
 * PUSH_GATEWAY_SECRET_KEY are set: then nothing is looked for or written.
 */
import { prisma } from '../../lib/prisma';
import { ask, isOn } from './gateway';
import { phonesFor, shopsWithPhones } from './phones';

export { isOn } from './gateway';
export { switchOn, switchOff, forgetClosedPhones } from './phones';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** The shop's hours (the process runs on the shop's clock, config/timezone): nothing rings at night. */
const FROM = 9, MORNING_ENDS = 12, TO = 21;
const STUCK_MS = 3 * HOUR;
/** A device not seen for a week is gone, not stuck. */
const GONE_MS = 7 * DAY;

type Kind = 'payments' | 'drawers' | 'bills';
type About = { day: string; deviceId?: string };
type Words = { title: string; body: string };
const SCREEN: Record<Kind, string> = { payments: 'payments', drawers: 'shift', bills: 'devices' };

const dayOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const startOf = (day: string, plus = 0) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d + plus); };
const at = (day: string, hour: number) => { const d = startOf(day); d.setHours(hour); return d; };

/** A name the shop gave a counter or device, fit for a locked phone: short, and with no phone number in it. */
const label = (name: string) => name.replace(/\+?\d[\d\s-]{7,}\d/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'One till';
const listed = (names: string[]) => names.length > 3 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(', ').replace(/, ([^,]*)$/, ' and $1');

const toCheck = (clientId: string, day: string) =>
  prisma.payment.count({ where: { clientId, status: 'NEEDS_CHECKING', createdAt: { lt: startOf(day) } } });
const leftOpen = (clientId: string, day: string) =>
  prisma.shift.findMany({ where: { clientId, closedAt: null, openedAt: { gte: startOf(day, -1), lt: startOf(day) } }, select: { counter: { select: { name: true } } }, orderBy: { openedAt: 'asc' } });
const stuck = (clientId: string, now: Date, deviceId?: string) =>
  prisma.device.findMany({
    where: { clientId, ...(deviceId ? { id: deviceId } : {}), pendingCount: { gt: 0 }, pendingOldestAt: { lt: new Date(now.getTime() - STUCK_MS) }, lastSeenAt: { gt: new Date(now.getTime() - GONE_MS) } },
    select: { id: true, name: true, pendingCount: true, counter: { select: { name: true } } }
  });

/** What to say now, or null when there is nothing left to say. */
async function wordsFor(clientId: string, kind: string, about: About, now: Date): Promise<Words | null> {
  if (kind === 'payments') {
    const n = await toCheck(clientId, about.day);
    return n ? { title: 'Payments to check', body: n === 1 ? '1 payment taken before today still needs checking.' : `${n} payments taken before today still need checking.` } : null;
  }
  if (kind === 'drawers') {
    const names = [...new Set((await leftOpen(clientId, about.day)).map(s => label(s.counter.name)))];
    return names.length ? { title: names.length === 1 ? 'Cash drawer still open' : 'Cash drawers still open', body: `${listed(names)} ${names.length === 1 ? 'was' : 'were'} not closed yesterday. Count the cash and close at the counter.` } : null;
  }
  if (kind === 'bills' && about.deviceId) {
    const [d] = await stuck(clientId, now, about.deviceId);
    if (!d) return null;
    const one = d.pendingCount === 1;
    return { title: 'Bills not sent yet', body: `${label(d.counter?.name ?? d.name)} has ${d.pendingCount} bill${one ? '' : 's'} made without internet. ${one ? 'It is' : 'They are'} only on that device until it is online.` };
  }
  return null;
}

/** Keeps a notice to be sent before this evening. The same key again is the same notice. */
async function keep(clientId: string, kind: Kind, key: string, about: About, now: Date): Promise<number> {
  const { count } = await prisma.phoneNotice.createMany({
    data: [{ clientId, key, kind, about, sendAfter: now, expiresAt: at(about.day, TO) }], skipDuplicates: true
  });
  return count;
}

/** Finds what there is to tell, only for shops that have a phone to tell. */
export async function look(now = new Date(), onlyClient?: string): Promise<number> {
  const hour = now.getHours();
  if (!isOn() || hour < FROM || hour >= TO) return 0;
  const day = dayOf(now);
  let made = 0;
  for (const clientId of await shopsWithPhones(onlyClient)) {
    try {
      if (hour < MORNING_ENDS) {
        if (await toCheck(clientId, day)) made += await keep(clientId, 'payments', `payments:${day}`, { day }, now);
        if ((await leftOpen(clientId, day)).length) made += await keep(clientId, 'drawers', `drawers:${day}`, { day }, now);
      }
      for (const d of await stuck(clientId, now)) made += await keep(clientId, 'bills', `bills:${d.id}:${day}`, { day, deviceId: d.id }, now);
    } catch (e) {
      // One shop's trouble never keeps the others from being told.
      console.error(`[phone-notices] could not look at ${clientId}:`, (e as Error)?.message);
    }
  }
  return made;
}

const done = (id: string, status: string, more: { phones?: number; lastError?: string } = {}) =>
  prisma.phoneNotice.update({ where: { id }, data: { status, doneAt: new Date(), ...more } });

/** Sends what is due. Claimed before it is sent, so two passes never send one twice; the push service knows its id too. */
export async function sendDue(now = new Date(), onlyClient?: string): Promise<number> {
  if (!isOn()) return 0;
  const rows = await prisma.phoneNotice.findMany({ where: { status: 'WAITING', sendAfter: { lte: now }, ...(onlyClient ? { clientId: onlyClient } : {}) }, orderBy: { sendAfter: 'asc' }, take: 100 });
  let sent = 0;
  for (const n of rows) {
    const attempts = n.attempts + 1;
    const { count } = await prisma.phoneNotice.updateMany({ where: { id: n.id, status: 'WAITING', sendAfter: n.sendAfter }, data: { sendAfter: new Date(now.getTime() + MIN), attempts } });
    if (!count) continue;
    if (n.expiresAt <= now) { await done(n.id, 'LATE'); continue; }
    const words = await wordsFor(n.clientId, n.kind, n.about as About, now);
    if (!words) { await done(n.id, 'SETTLED'); continue; }
    const phones = await phonesFor(n.clientId);
    if (!phones.length) { await done(n.id, 'NOBODY', { phones: 0 }); continue; }

    const r = await ask('POST', '/v1/notifications', {
      target: { installation_ids: phones },
      message: {
        ...words, data: { app: 'pos', kind: n.kind, screen: SCREEN[n.kind as Kind], shop: n.clientId, notice: n.id },
        android_channel_id: 'till', priority: 'high', ttl_seconds: Math.max(60, Math.round((n.expiresAt.getTime() - now.getTime()) / 1000))
      }
    }, n.id);
    if (r.status >= 200 && r.status < 300) { await done(n.id, 'SENT', { phones: phones.length }); sent++; continue; }
    const why = `${r.status || 'no answer'}: ${JSON.stringify(r.body)?.slice(0, 300)}`;
    // Our words were refused: the same again would be too. A bad key, a busy or a silent service: tried again until evening.
    if ([400, 413, 422].includes(r.status)) { console.error(`[phone-notices] ${n.kind} refused by the push service (${why})`); await done(n.id, 'REFUSED', { lastError: why }); continue; }
    await prisma.phoneNotice.update({ where: { id: n.id }, data: { lastError: why, sendAfter: new Date(now.getTime() + Math.min(30, 2 ** (attempts - 1)) * MIN) } });
    if (attempts === 1 || attempts % 10 === 0) console.error(`[phone-notices] the push service did not take a notice (${why}); trying again`);
  }
  return sent;
}

/** Notices from more than two weeks ago are of no use to anyone. */
export const forgetOldNotices = async (now = new Date()) =>
  (await prisma.phoneNotice.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - 14 * DAY) } } })).count;

let timer: NodeJS.Timeout | null = null;
let running = false;
let tidied = '';

/** Started by the server unless DISABLE_BACKGROUND_JOBS. A pass never overlaps the one before. */
export function startPhoneNotices(everyMs = MIN) {
  if (timer || !isOn()) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      await look(now);
      await sendDue(now);
      if (tidied !== dayOf(now)) { await forgetOldNotices(now); tidied = dayOf(now); }
    } catch (e) {
      console.error('[phone-notices] pass failed:', (e as Error)?.message);
    } finally { running = false; }
  }, everyMs);
  timer.unref?.();
}
