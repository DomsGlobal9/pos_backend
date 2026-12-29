/**
 * Which phones may be sent notices (29 Dec 2026).
 *
 * The ScaleEzy app opens the till on a phone with the owner's or manager's password (it never bills there). That opening
 * is what a notice is sent to: the app hands over its push token with the till's key and POS registers it, under the
 * opening's own id. So the app holds no push key, the push service learns no shop or person, and a phone goes quiet the
 * moment its till is closed ("Close this till", close everywhere, POS switched off) or its person is no longer a manager.
 */
import { prisma } from '../../lib/prisma';
import { TILL_DAYS } from '../../config/till';
import { PERMISSIONS } from '../../types/actor';
import { badRequest, conflict, unavailable } from '../../utils/httpError';
import { ask, isOn } from './gateway';

export type Opening = { id: string; clientId: string; userId: string; deviceId: string | null };
export type PhoneInput = { token?: unknown; bundleId?: unknown; apnsEnvironment?: unknown; appVersion?: unknown; locale?: unknown };

const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v.trim() : '');
const live = () => ({ closedAt: null, openedAt: { gt: new Date(Date.now() - TILL_DAYS * 86_400_000) } });

/** The opening is also the "user" registered there, so "delete this user" is exactly this phone. */
const forgetThere = (id: string) => ask('DELETE', `/v1/users/${encodeURIComponent(id)}`);

/** The app says where this phone can be reached: at every start, and when Google or Apple changes the token. */
export async function switchOn(opening: Opening, platform: 'android' | 'ios', v: PhoneInput): Promise<{ on: boolean }> {
  const token = text(v.token, 4096), app = text(v.bundleId, 255);
  if (token.length < 10 || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,254}$/.test(app)) {
    throw badRequest('This phone could not switch notifications on. Update the app and try again.', { code: 'BAD_PUSH_TOKEN' });
  }
  // Not set up on this server: the app carries on without notices.
  if (!isOn()) return { on: false };
  const r = await ask('POST', '/v1/devices', {
    installation_id: opening.id, platform, bundle_id: app, token,
    apns_environment: v.apnsEnvironment === 'sandbox' ? 'sandbox' : 'production',
    user_external_id: opening.id, app_version: text(v.appVersion, 40), locale: text(v.locale, 35)
  });
  if (r.status === 404) throw conflict('Notifications are not set up for this app yet. Please tell ScaleEzy support.', { code: 'APP_NOT_SET_UP' });
  if (r.status === 400) throw badRequest('This phone could not switch notifications on. Update the app and try again.', { code: 'BAD_PUSH_TOKEN' });
  if (r.status < 200 || r.status > 299) {
    console.error(`[phone-notices] the push service did not take a phone (${r.status}): ${JSON.stringify(r.body)?.slice(0, 200)}`);
    throw unavailable('Notifications could not be switched on just now. Please try again in a few minutes.', { code: 'TRY_AGAIN' });
  }
  const { count } = await prisma.tillSession.updateMany({ where: { id: opening.id, ...live() }, data: { pushApp: app } });
  // Closed while we were asking: it must not be left registered.
  if (!count) { await forgetThere(opening.id); return { on: false }; }
  // Signed in again on the same phone: only the newest opening is told, or the phone would hear everything twice.
  if (opening.deviceId) {
    const older = await prisma.tillSession.findMany({ where: { clientId: opening.clientId, deviceId: opening.deviceId, id: { not: opening.id }, pushApp: { not: null } }, select: { id: true } });
    await switchOffAll(older.map(o => o.id));
  }
  return { on: true };
}

async function switchOffAll(ids: string[]) {
  if (!ids.length) return;
  await prisma.tillSession.updateMany({ where: { id: { in: ids } }, data: { pushApp: null } });
  if (isOn()) for (const id of ids) await forgetThere(id);
}

export async function switchOff(opening: Opening): Promise<{ on: boolean }> {
  const row = await prisma.tillSession.findFirst({ where: { id: opening.id, pushApp: { not: null } }, select: { id: true } });
  if (row) await switchOffAll([row.id]);
  return { on: false };
}

/**
 * Tills were closed: the push service forgets those phones. A side job, never waited for: a closed till is sent nothing
 * whether or not the push service heard.
 */
export function forgetClosedPhones(clientId: string): void {
  if (!isOn()) return;
  prisma.tillSession.findMany({ where: { clientId, closedAt: { not: null }, pushApp: { not: null } }, select: { id: true } })
    .then(rows => switchOffAll(rows.map(r => r.id)))
    .catch(e => console.error('[phone-notices] could not forget a phone:', (e as Error)?.message));
}

/** Shops with a phone to tell. Usually none: then the clock has nothing else to ask the database. */
export async function shopsWithPhones(onlyClient?: string): Promise<string[]> {
  const rows = await prisma.tillSession.findMany({ where: { ...live(), pushApp: { not: null }, ...(onlyClient ? { clientId: onlyClient } : {}) }, select: { clientId: true }, distinct: ['clientId'] });
  return rows.map(r => r.clientId);
}

/** The phones to send to, decided as a notice leaves: owners and managers whose till is still open on that phone. */
export async function phonesFor(clientId: string): Promise<string[]> {
  const rows = await prisma.tillSession.findMany({ where: { clientId, ...live(), pushApp: { not: null } }, select: { id: true, openedById: true } });
  if (!rows.length) return [];
  const may = await prisma.user.findMany({
    where: {
      clientId, id: { in: [...new Set(rows.map(r => r.openedById))] }, status: 'ACTIVE', deletedAt: null,
      roles: { some: { role: { OR: [
        { name: { in: ['OWNER', 'PLATFORM_ADMIN'] } },
        { permissions: { some: { permission: { key: { in: [PERMISSIONS.CLOSE_DAY, PERMISSIONS.SETTINGS] } } } } }
      ] } } }
    },
    select: { id: true }
  });
  const ids = new Set(may.map(u => u.id));
  return rows.filter(r => ids.has(r.openedById)).map(r => r.id);
}
