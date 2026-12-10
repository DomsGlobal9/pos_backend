import { prisma } from '../../lib/prisma';
import { env, inventoryPosBase } from '../../config/env';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { badRequest, conflict, forbidden } from '../../utils/httpError';
import { seal } from '../../utils/credential';
import { record } from '../audit';
import { call } from './client';
import { STOCK_EVENTS } from './delivery.service';
import { crmStatus } from '../crm/crm.service';
import { crmLinkStatus } from '../crm/link.service';
import { boutiqueStatus } from '../module-service/links.service';

/**
 * Connecting a shop's till to Inventory, and the owner's view of how that link is doing.
 * POS-INV-009, POS-SYNC-006.
 *
 * Owner-only (`settings:manage`). A cashier never manages the integration (MASTER §2 rule 9); what
 * a cashier sees is one plain sentence on the till when stock cannot be checked, nothing more.
 *
 * CONNECTING DOES NOT REPLAY THE PAST. A shop that sold standalone for a month did not sell
 * Inventory's stock -- its items were its own. So the first connect starts delivery from the
 * events written AFTER it. A shop that disconnects and reconnects carries on from where it
 * stopped, because those sales were made against Inventory's items and their stock must move.
 */

const WHEN_DOWN = ['SELL', 'CHECK_SHELF'] as const;

function mustManage(actor: Actor) {
  if (!may(actor, PERMISSIONS.SETTINGS)) {
    throw forbidden('Only the owner can change how the till connects to Inventory.', { code: 'NOT_PERMITTED' });
  }
}

/** Ask Inventory whether this key works, in words the owner can act on. */
/** Which Inventory shop a key opens (25 Nov: the set-up checks it before making anything). */
export async function shopOfKey(baseUrl: string, key: string) { return tryKey(baseUrl, seal(key)); }
/** The same, for the key a link already holds. */
export async function shopOfLink(link: { baseUrl: string; keyCipher: string }) { return tryKey(link.baseUrl, link.keyCipher); }

async function tryKey(baseUrl: string, keyCipher: string) {
  const reply = await call({ baseUrl, keyCipher }, 'GET', '/catalogue?limit=1', undefined, 8_000);
  if (reply.kind === 'UNREACHABLE') {
    throw conflict(`Inventory could not be reached at ${baseUrl} (${reply.reason}). Check the address, then try again.`, { code: 'UNREACHABLE' });
  }
  // Since 30 Sep Inventory has till keys of their own; a website's key is refused on the till link.
  const said = String(reply.body?.message ?? '');
  if (reply.status === 403 && /website/i.test(said)) {
    throw badRequest('That is a website key, not a till key. In Inventory, open Settings → Money → POS (billing counter) and create a till key.', { code: 'WEBSITE_KEY' });
  }
  if (reply.status === 401 || reply.status === 403) {
    throw badRequest('Inventory did not accept that key. It may have been replaced or disconnected — make a new one in Inventory: Settings → Money → POS (billing counter).', { code: 'KEY_REFUSED' });
  }
  if (reply.status === 404) {
    throw conflict('That Inventory does not have the POS link yet. It needs the update that adds it.', { code: 'NO_POS_LINK' });
  }
  if (reply.status >= 400) {
    throw conflict(`Inventory answered with an error (${reply.status}). Try again in a few minutes.`, { code: 'INVENTORY_ERROR' });
  }
  // The shop the key belongs to, as the catalogue names it (Inventory, 12 Nov: data.shop.clientId).
  const shop = reply.body?.data?.shop ?? {};
  return {
    clientId: typeof shop.clientId === 'string' && /^[\w.-]{1,80}$/.test(shop.clientId) ? shop.clientId as string : null,
    name: typeof shop.name === 'string' && shop.name.trim() ? shop.name.trim().slice(0, 120) as string : null
  };
}

/**
 * Send again, from this bill on (12 Nov: two sphl documents went to Swathy's Inventory under a key
 * from the wrong shop). Everything from that bill's first event is sent again to the shop the till
 * is connected to now; Inventory answers ALREADY_APPLIED for anything it already has.
 */
export async function resendFrom(actor: Actor, document: string) {
  mustManage(actor);
  const doc = (document ?? '').trim();
  const first = await prisma.webhookEvent.findFirst({
    where: { clientId: actor.clientId, eventType: { in: STOCK_EVENTS }, OR: [{ invoiceNo: doc }, { payload: { path: ['creditNoteNo'], equals: doc } }] },
    orderBy: { sequence: 'asc' }, select: { sequence: true }
  });
  if (!first) throw badRequest(`No bill or credit note ${doc || '(empty)'} has been sent from this till.`, { code: 'NOT_FOUND' });
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: actor.clientId }, select: { connected: true, deliveredSequence: true, blockedCode: true } });
  if (!link?.connected) throw conflict('Connect this till to Inventory first.', { code: 'NOT_CONNECTED' });
  if (link.blockedCode === 'SHOP_CHANGED') throw conflict('This till has a key for another shop. Paste a key made in this shop first.', { code: 'SHOP_CHANGED' });
  if (first.sequence > link.deliveredSequence) return { ...(await status(actor)), resent: 0 };
  const again = await prisma.webhookEvent.count({ where: { clientId: actor.clientId, eventType: { in: STOCK_EVENTS }, sequence: { gte: first.sequence, lte: link.deliveredSequence } } });
  await prisma.$transaction([
    prisma.inventoryLink.update({ where: { clientId: actor.clientId }, data: { deliveredSequence: first.sequence - BigInt(1), blockedSequence: null, blockedCode: null, blockedMessage: null, attempts: 0, nextAttemptAt: null } }),
    // Their old receipts were another shop's; the new sends write their own.
    prisma.inventorySettlement.deleteMany({ where: { clientId: actor.clientId, sequence: { gte: first.sequence } } })
  ]);
  await record(actor, { action: 'inventory.resent', detail: { from: doc, events: again } });
  return { ...(await status(actor)), resent: again };
}

export async function connect(actor: Actor, input: { key: string; baseUrl?: string; whenDown?: string; moveTo?: string }) {
  mustManage(actor);
  const key = (input.key ?? '').trim();
  if (key.length < 16) throw badRequest('Paste the whole connection key from Inventory.');
  // Inventory serves the POS link under /api/v1/pos/v1 (contract §1). The deployment setting is
  // Inventory's root; a test may give the full address directly.
  const baseUrl = (input.baseUrl ?? inventoryPosBase()).trim();
  if (!/^https?:\/\/\S+$/.test(baseUrl)) {
    throw badRequest('This till has no Inventory address. Ask ScaleEzy support to set one.', { code: 'NO_ADDRESS' });
  }
  const whenDown = input.whenDown ?? 'SELL';
  if (!WHEN_DOWN.includes(whenDown as any)) throw badRequest('Choose what to do when Inventory cannot be reached.');

  const keyCipher = seal(key);
  const shopOfKey = await tryKey(baseUrl, keyCipher);

  const existing = await prisma.inventoryLink.findUnique({ where: { clientId: actor.clientId }, select: { clientId: true, platformClientId: true } });
  /*
   * WHICH SHOP THE KEY IS FOR (12 Nov: a key made in Swathy's Inventory went into sphl's till, and
   * sphl's bill landed in Swathy's books). A key for another shop than the one this till sends to is
   * refused, unless the owner says the till has really moved -- then the item list starts afresh.
   */
  const moving = Boolean(existing?.platformClientId && shopOfKey.clientId && shopOfKey.clientId !== existing.platformClientId);
  if (moving && input.moveTo !== shopOfKey.clientId) {
    throw conflict(
      `This key is for ${shopOfKey.name ? `"${shopOfKey.name}" (${shopOfKey.clientId})` : `"${shopOfKey.clientId}"`} in Inventory, but this till sends to "${existing!.platformClientId}". If that is a mistake, make the key while in "${existing!.platformClientId}" in Inventory.`,
      { code: 'SHOP_CHANGED', was: existing!.platformClientId, now: shopOfKey.clientId, nowName: shopOfKey.name }
    );
  }
  const latest = await prisma.webhookEvent.aggregate({ where: { clientId: actor.clientId }, _max: { sequence: true } });

  await prisma.inventoryLink.upsert({
    where: { clientId: actor.clientId },
    create: {
      clientId: actor.clientId, connected: true, baseUrl, keyCipher, keyPrefix: key.slice(0, 8), whenDown,
      // First connect: start after everything already written. See the header.
      deliveredSequence: latest._max.sequence ?? BigInt(0),
      connectedAt: new Date()
    },
    update: {
      connected: true, baseUrl, keyCipher, keyPrefix: key.slice(0, 8), whenDown,
      // A new key may be the fix for a key that stopped working -- clear that block.
      blockedSequence: null, blockedCode: null, blockedMessage: null,
      attempts: 0, nextAttemptAt: null, lastError: null, connectedAt: new Date(),
      // Moved to another shop: its items from the start, under its id.
      ...(moving ? { platformClientId: shopOfKey.clientId, catalogueCursor: null } : {})
    }
  });

  await record(actor, { action: 'inventory.connected', detail: { baseUrl, keyPrefix: key.slice(0, 8), firstTime: !existing, ...(moving ? { movedFrom: existing!.platformClientId, movedTo: shopOfKey.clientId } : {}) } });
  return status(actor);
}

export async function disconnect(actor: Actor) {
  mustManage(actor);
  await prisma.inventoryLink.updateMany({ where: { clientId: actor.clientId }, data: { connected: false } });
  await record(actor, { action: 'inventory.disconnected' });
  return status(actor);
}

export async function setWhenDown(actor: Actor, whenDown: string) {
  mustManage(actor);
  if (!WHEN_DOWN.includes(whenDown as any)) throw badRequest('Choose what to do when Inventory cannot be reached.');
  await prisma.inventoryLink.updateMany({ where: { clientId: actor.clientId }, data: { whenDown } });
  return status(actor);
}

/** A person has fixed what stopped the queue. Clear it; the next delivery run tries again at once. */
export async function retry(actor: Actor) {
  mustManage(actor);
  // A key for another shop is not fixed by trying again: it would send this shop's bills there.
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: actor.clientId }, select: { blockedCode: true } });
  if (link?.blockedCode === 'SHOP_CHANGED') {
    throw conflict('This key is for another shop in Inventory. Paste a key made in this shop under Replace key.', { code: 'SHOP_CHANGED' });
  }
  await prisma.inventoryLink.updateMany({
    where: { clientId: actor.clientId },
    data: { blockedSequence: null, blockedCode: null, blockedMessage: null, attempts: 0, nextAttemptAt: null, lockedUntil: null }
  });
  await record(actor, { action: 'inventory.retried' });
  return status(actor);
}

/** Refusals that are about the link itself, not a bill: leaving a bill out would not help. */
const NOT_A_BILL_PROBLEM = ['KEY_REFUSED', 'SHOP_CHANGED'];
export const SKIP_REASON_MIN = 10;

/**
 * The owner leaves the bill the queue stopped at out of Inventory, so every bill behind it can go.
 *
 * For a bill Inventory can never take -- an item deleted there for good. "Fix it in Inventory,
 * then try again" is still the first answer, and the screen says so; this is the way out when there
 * is nothing left to fix. Owner only, a typed reason (the only thing that will make sense of it in
 * three months), in the activity log, and kept on the screen as "left out".
 *
 * The owner names the bill they read. If the queue has meanwhile stopped somewhere else, nothing is
 * left out: skipping a bill nobody looked at is exactly the silent gap this is meant to prevent.
 *
 * What Inventory then holds: the stock on that bill never left its books, and its day book is short
 * by that bill. Inventory IS told, by a `document.skipped` marker the delivery loop sends on its
 * next pass (`reportSkips`, live at Inventory since 5 Oct); `reportedAt` is stamped when it has
 * been, and the screen says so either way. The marker records the gap and moves nothing.
 */
export async function leaveOut(actor: Actor, input: { document: string; reason: string }) {
  mustManage(actor);
  const reason = (input.reason ?? '').trim();
  if (reason.length < SKIP_REASON_MIN) {
    throw badRequest('Write why this bill is being left out of Inventory, in a sentence. You will want it when the stock is counted.', { code: 'REASON_REQUIRED' });
  }
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: actor.clientId } });
  if (!link?.blockedSequence) throw conflict('Sending to Inventory is not stopped — there is nothing to leave out.', { code: 'NOT_BLOCKED' });
  if (NOT_A_BILL_PROBLEM.includes(link.blockedCode ?? '')) {
    throw conflict('This stop is about the connection key, not a bill. Connect again with a new key from Inventory.', { code: 'NOT_A_BILL' });
  }
  const event = await prisma.webhookEvent.findFirst({
    where: { clientId: actor.clientId, sequence: link.blockedSequence },
    select: { sequence: true, invoiceNo: true, eventType: true }
  });
  if (!event || (event.invoiceNo ?? '') !== (input.document ?? '').trim()) {
    throw conflict('The stop has changed since this screen was opened. Look at it again before leaving anything out.', { code: 'STOP_CHANGED' });
  }

  const sequence = event.sequence;
  await prisma.$transaction(async (tx) => {
    // Guarded: only if the queue is still stopped at this very bill.
    const moved = await tx.$executeRaw`
      UPDATE inventory_links
         SET delivered_sequence = GREATEST(delivered_sequence, ${sequence}),
             blocked_sequence = NULL, blocked_code = NULL, blocked_message = NULL,
             attempts = 0, next_attempt_at = NULL, last_error = NULL, locked_until = NULL
       WHERE client_id = ${actor.clientId} AND blocked_sequence = ${sequence}`;
    if (moved !== 1) throw conflict('The stop has changed since this screen was opened. Look at it again before leaving anything out.', { code: 'STOP_CHANGED' });
    /*
     * Left out before and refused again (20 Nov): "Send again from" a bill earlier than it sends it once more, by
     * design (Inventory may take it now). Leaving it out a second time records the new refusal and reason on the
     * same row -- it crashed on the row already there, and the queue stayed stopped with no way past.
     */
    const skip = {
      document: event.invoiceNo ?? '', eventType: event.eventType,
      refusedCode: link.blockedCode, refusedText: link.blockedMessage, reason,
      skippedById: actor.id, skippedBy: actor.name ?? null
    };
    await tx.inventorySkip.upsert({
      where: { clientId_sequence: { clientId: actor.clientId, sequence } },
      create: { clientId: actor.clientId, sequence, ...skip },
      update: { ...skip, skippedAt: new Date() }
    });
    // Its ending is known now: left out. Nothing more to ask Inventory about it.
    await tx.inventorySettlement.updateMany({ where: { clientId: actor.clientId, sequence, settledAt: null }, data: { settledAt: new Date(), status: 'REJECTED' } });
  });

  await record(actor, {
    action: 'inventory.skipped',
    subject: event.invoiceNo,
    detail: { eventType: event.eventType, refusedCode: link.blockedCode, refused: link.blockedMessage, reason }
  });
  return status(actor);
}

/** The owner's view. Never includes the key. */
export async function status(actor: Actor) {
  const link = await prisma.inventoryLink.findUnique({ where: { clientId: actor.clientId } });
  const deploymentHasInventory = Boolean(env.INVENTORY_BASE_URL);
  if (!link) {
    return { mode: 'STANDALONE' as const, deploymentHasInventory, mayManage: may(actor, PERMISSIONS.SETTINGS) };
  }

  const waiting = await prisma.webhookEvent.count({
    where: { clientId: actor.clientId, eventType: { in: STOCK_EVENTS }, sequence: { gt: link.deliveredSequence } }
  });
  // Taken in by Inventory, not applied yet. Usually a few seconds; longer when Inventory is busy.
  const settling = await prisma.inventorySettlement.count({ where: { clientId: actor.clientId, settledAt: null } });
  const blockedEvent = link.blockedSequence
    ? await prisma.webhookEvent.findFirst({
        where: { clientId: actor.clientId, sequence: link.blockedSequence },
        select: { invoiceNo: true, eventType: true, createdAt: true, payload: true }
      })
    : null;
  const leftOut = await prisma.inventorySkip.findMany({
    where: { clientId: actor.clientId },
    orderBy: { skippedAt: 'desc' },
    take: 50,
    select: { document: true, eventType: true, refusedText: true, reason: true, skippedBy: true, skippedAt: true, reportedAt: true }
  });
  // A return or exchange against a bill that was itself left out: Inventory has never heard of the
  // original, and will not. Say that, rather than the bare "no record of the original bill".
  const blockedPayload = blockedEvent?.payload as { originalInvoiceNo?: string; invoiceNo?: string } | null;
  const against = blockedPayload?.originalInvoiceNo ?? (blockedEvent?.eventType === 'payment.updated' ? blockedPayload?.invoiceNo ?? null : null);
  const originalLeftOut = against
    ? Boolean(await prisma.inventorySkip.findFirst({ where: { clientId: actor.clientId, document: against }, select: { id: true } }))
    : false;

  return {
    mode: link.connected ? ('CONNECTED' as const) : ('DISCONNECTED' as const),
    deploymentHasInventory,
    mayManage: may(actor, PERMISSIONS.SETTINGS),
    baseUrl: link.baseUrl,
    keyPrefix: link.keyPrefix,
    // Which shop in Inventory this till sends to (12 Nov): a key from another shop shows at once.
    inventoryShop: link.platformClientId,
    // Customers erased in Inventory, forgotten here (12 Nov): when the list was last read, and how many.
    erasures: { checkedAt: link.erasuresCheckedAt, forgotten: link.erasedCount },
    // Inventory telling the till at once (12 Nov): set up on this server, and the last one that came.
    pushes: {
      on: Boolean(env.POS_EVENTS_SECRET),
      lastAt: link.platformClientId
        ? (await prisma.inventoryInbound.findFirst({ where: { inventoryShop: link.platformClientId }, orderBy: { receivedAt: 'desc' }, select: { receivedAt: true } }))?.receivedAt ?? null
        : null
    },
    whenDown: link.whenDown,
    // Is the counter's news (customers, consent) reaching ScaleEzy CRM? 28 Oct.
    crm: await crmStatus(actor.clientId),
    // Customers linked to CRM's one person (19 Nov).
    crmLink: await crmLinkStatus(actor.clientId),
    // The Boutique app at this shop (20 Nov): whether Inventory links one, and when POS last asked.
    boutique: await boutiqueStatus(actor.clientId),
    waiting,
    settling,
    lastDeliveredAt: link.lastDeliveredAt,
    nextAttemptAt: link.nextAttemptAt,
    lastError: link.lastError,
    blocked: link.blockedSequence
      ? {
          code: link.blockedCode,
          message: originalLeftOut
            ? `This is against ${against}, which was left out of Inventory, so Inventory has no record of it.`
            : link.blockedMessage,
          document: blockedEvent?.invoiceNo ?? null,
          at: blockedEvent?.createdAt ?? null,
          /** Whether "leave this bill out" applies: a bill problem, not the key. */
          mayLeaveOut: !NOT_A_BILL_PROBLEM.includes(link.blockedCode ?? '')
        }
      : null,
    /** Bills the owner left out of Inventory, newest first. */
    leftOut,
    catalogueSyncedAt: link.catalogueSyncedAt,
    catalogueProblems: (link.catalogueProblems as string[] | null) ?? [],
    /** Notes on bills Inventory accepted. Newest first. */
    warnings: (link.recentWarnings as { at: string; document: string | null; text: string }[] | null) ?? []
  };
}
