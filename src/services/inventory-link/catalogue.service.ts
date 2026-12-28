import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { documentKindFor } from '../shop/gst-document';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { conflict, forbidden } from '../../utils/httpError';
import { record } from '../audit';
import { call } from './client';
import { notify } from '../live/live.service';

/**
 * Filling the till's item list from Inventory. POS-INV-001, -002. Contract §2.
 *
 * The till never searches Inventory live: the sell screen reads its own `Item` table, so a slow
 * Inventory can never slow a scan (POS-INV-009). This copies Inventory's catalogue into that table
 * -- the whole of it the first time, then only what changed, from a cursor.
 *
 * Mapping, and the rules that come with it:
 *
 *   variantCode        -> Item.code        (the public identity; events send it back to Inventory)
 *   productCode        -> Item.variantGroup (so the sell screen offers colour and size together)
 *   pricePaise         -> Item.pricePaise   (integer paise, never a rupee float)
 *   taxRateBps         -> Item.taxRate      THE RATE AS THE SHOP TYPED IT, used as given. The POS
 *                                           stores whole percent today, so a fractional rate is not
 *                                           guessed at -- the item is skipped and named.
 *   priceIsExclusive   -> not sold          The POS prices inclusive; selling an exclusive price as
 *                                           if it were inclusive under-charges tax on every piece.
 *   taxSlabbed + over Rs 2,500 at 5%        WARNED, not corrected (contract §2).
 *   eligible:false     -> switched off      so the till stops selling what Inventory archived
 *   stock.available    -> Item.cachedQty    advisory, with the time it was read
 *
 * Every problem is kept, in words, for the owner's settings screen. None of it ever reaches a
 * cashier.
 */

const PAGE = 100;
const MAX_PAGES = 200;

export async function syncCatalogue(actor: Actor, opts: { full?: boolean } = {}) {
  if (!may(actor, PERMISSIONS.SETTINGS) && !may(actor, PERMISSIONS.CLOSE_DAY)) {
    throw forbidden('Only a manager or the owner can refresh the item list from Inventory.', { code: 'NOT_PERMITTED' });
  }
  return syncFor(actor.clientId, opts, actor);
}

/**
 * The sync itself, without the permission check, so the timer below can run it too.
 *
 * `actor` is only there to put a name against the audit line. The background pass has no person
 * behind it and records nothing -- an owner opening Activity should see the refreshes someone
 * chose to do, not one line every few minutes.
 */
async function syncFor(clientId: string, opts: { full?: boolean } = {}, actor?: Actor) {
  const link = await prisma.inventoryLink.findUnique({ where: { clientId } });
  if (!link || !link.connected) throw conflict('This till is not connected to Inventory.', { code: 'NOT_CONNECTED' });

  let cursor = opts.full ? null : link.catalogueCursor;
  const problems: string[] = [];
  const counts = { added: 0, updated: 0, switchedOff: 0, skipped: 0 };
  const seen = new Set<string>();
  let complete = false;

  /*
   * WHETHER THIS SHOP CHARGES GST AT ALL, which decides whether a missing rate is a data gap.
   *
   * Only a REGULAR registration charges GST and issues tax invoices. A COMPOSITION shop issues a
   * Bill of Supply and an UNREGISTERED one a plain receipt -- neither charges tax on anything, so
   * "no rate set in Inventory" is not something the owner has to go and fix, and holding the item
   * back would stop them selling for no reason (Inventory session, 6 Oct).
   *
   * Absent or null (never chosen): the till's own registration and GSTIN decide, by the same rule
   * as the bill (documentKindFor) -- and no GSTIN means no GST, whatever the registration says.
   */
  const own = await prisma.shopSettings.findUnique({ where: { clientId }, select: { gstRegistration: true, gstin: true } });
  const said = shopSaidNothing(documentKindFor(own?.gstRegistration, own?.gstin) === 'TAX_INVOICE');

  for (let page = 0; page < MAX_PAGES; page++) {
    // The cursor means "everything changed after this point" -- the same mechanism for the next page
    // of a first sync and for the next refresh days later (contract §2, the storefront's semantics).
    const q = `/catalogue?limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const data = await cataloguePage(link, q);
    takeShopSettings(data, said, own?.gstin ?? null);
    /*
     * A KEY FROM ANOTHER SHOP (12 Nov: a key made in Swathy's Inventory was pasted into sphl's till;
     * the till took Swathy's items, name and bills). The shop this till sends to is fixed once known:
     * an answer for a different shop changes nothing here and stops the queue until the owner
     * connects a key for the right shop, or says on Replace key that the till has moved.
     */
    if (page === 0 && link.platformClientId && said.platformClientId && said.platformClientId !== link.platformClientId) {
      const message = `This key is for the Inventory shop "${said.platformClientId}", but this till sends to "${link.platformClientId}". Nothing was taken from it and nothing is sent. Make a key while in "${link.platformClientId}" in Inventory and paste it under Replace key.`;
      await prisma.inventoryLink.update({ where: { clientId }, data: { blockedSequence: link.deliveredSequence + BigInt(1), blockedCode: 'SHOP_CHANGED', blockedMessage: message } });
      throw conflict(message, { code: 'SHOP_CHANGED' });
    }
    const products: CatalogueProduct[] = Array.isArray(data.products) ? data.products : [];
    for (const product of products) {
      for (const v of product.variants ?? []) if (v?.variantCode) seen.add(String(v.variantCode).trim());
      await applyProduct(clientId, product, counts, problems, said.gstCharged, said.shopMinCut);
    }
    cursor = data.nextCursor ?? cursor;
    if (!data.hasMore) { complete = true; break; }
  }
  /*
   * A FULL REFRESH ALSO TAKES AWAY what Inventory no longer lists for this shop -- only Inventory's
   * own items (they carry its variant id), never one the shop made on the till. And only when every
   * page came: a list cut short must not switch off the rest.
   */
  if (opts.full && complete) {
    const off = await prisma.item.updateMany({
      where: { clientId, active: true, inventoryVariantId: { not: null }, code: { notIn: [...seen] } },
      data: { active: false }
    });
    counts.switchedOff += off.count;
  }

  /*
   * THE PROBLEM LIST IS ONLY WRITTEN BY A PERSON'S REFRESH.
   *
   * These are the items an owner has to go and fix in Inventory -- priced before GST, a rate that
   * needs the accountant -- and they are the whole reason the list exists. The background pass is
   * INCREMENTAL: it asks only for what changed, so on a quiet shop it sees nothing and finds no
   * problems. Writing that empty list back wiped the owner's list three minutes after it appeared,
   * before anyone could read it (seen on sphl, 6 Oct, within 38 seconds of connecting).
   *
   * So a timed pass moves the cursor and the time, and leaves the list as the last deliberate look
   * found it -- which is what the screen says it is.
   *
   * ponytail: a problem that appears on an item changed between refreshes therefore waits for the
   * next manual refresh to be listed. Fixing that properly means tracking problems per item code
   * rather than as sentences; worth it only if owners start missing things.
   */
  await applyShopSettings(clientId, said, problems);
  await prisma.inventoryLink.update({
    where: { clientId },
    data: {
      catalogueCursor: cursor,
      catalogueSyncedAt: new Date(),
      ...(actor ? { catalogueProblems: problems } : {})
    }
  });
  if (actor) await record(actor, { action: 'inventory.catalogue_synced', detail: { ...counts, problems: problems.length } });
  return { ...counts, problems };
}

/*
 * THE STEPS OF syncFor (engineering audit, 7 Dec 2026: it was one 230-line function, complexity 99). Same order,
 * same writes, same words.
 */

/*
 * INVENTORY'S CATALOGUE AS SENT (contract §2). These are the shapes Inventory means; any field may still be
 * missing or of the wrong kind (an older Inventory, a proxy's page) and is checked where it is read -- the types
 * say what is expected, the checks keep a bad page from becoming a bad item (engineering audit, 7 Dec 2026: was any).
 */
/** A variant's unit block, sent only to a till that understands units (16 Nov). */
interface CatalogueUnit { soldBy?: unknown; factor?: unknown; minCut?: unknown; returnable?: unknown }
interface CatalogueVariant {
  variantCode?: unknown; colour?: string | null; size?: string | null; hsn?: string | null; eligible?: boolean;
  taxRateBps?: number | string | null; pricePaise?: number; priceIsExclusive?: boolean; taxSlabbed?: boolean;
  /** A readymade garment's rule (16 Dec): low rate up to the threshold per piece before GST, high above. */
  taxRule?: { perPiece?: unknown; lowRateBps?: unknown; highRateBps?: unknown; thresholdPaise?: unknown; onValueBeforeGst?: unknown } | null;
  barcode?: string | number | null; stock?: { available?: number | null } | null; unit?: CatalogueUnit | null;
  /** The shop's own SKU (28 Dec): what the stickers from its old software encode. Absent from an older Inventory. */
  sku?: string | number | null;
}
/** A product: its variants are the till's items. */
export interface CatalogueProduct {
  productCode: string; title?: string | null; eligible?: boolean;
  images?: { url?: string; isPrimary?: boolean; variantCode?: string | null }[]; variants?: CatalogueVariant[];
  /** What the fabric is (16 Dec), in the shop's own words, in Inventory's order. Absent from an older Inventory. */
  moreDetails?: { label?: unknown; value?: unknown }[] | null;
  kindType?: { key?: unknown; label?: unknown } | null;
}
/** One page of Inventory's catalogue: products, the cursor, and the shop's settings riding along. */
interface CataloguePage {
  products?: CatalogueProduct[]; nextCursor?: string | null; hasMore?: boolean;
  gst?: { registration?: string | null } | null;
  shop?: { gstin?: unknown; logoUrl?: unknown; clientId?: unknown; name?: unknown; address?: unknown; phone?: unknown; receiptFooter?: unknown } | null;
  manualDiscount?: { maxPercent?: number; unlimited?: boolean } | null;
  returns?: { windowDays?: unknown; staffMaxPaise?: unknown } | null;
  upiQr?: { enabled?: unknown } | null;
  giftVouchers?: { enabled?: unknown; minPaise?: unknown; maxPaise?: unknown } | null;
  lengths?: { minCutCm?: unknown } | null;
}

/** One page, or the refusal in words. Nothing is changed by a page that does not come. */
async function cataloguePage(link: Parameters<typeof call>[0], q: string): Promise<CataloguePage> {
  const reply = await call(link, 'GET', q, undefined, 60_000);
  if (reply.kind === 'UNREACHABLE') {
    throw conflict(`Inventory could not be reached (${reply.reason}). The item list is unchanged; try again shortly.`, { code: 'UNREACHABLE' });
  }
  if (reply.status === 401 || reply.status === 403) {
    // 8 Dec, as the Inventory session confirmed: its key doctor sends a new switch key through /enable within minutes.
    throw conflict('Inventory no longer accepts this till\'s key. Inventory sends a new one by itself, usually within minutes, and the item list carries on. If this is still here in an hour, ask ScaleEzy support to check this shop\'s link to Inventory.', { code: 'KEY_REFUSED' });
  }
  if (reply.status >= 400) {
    throw conflict(`Inventory answered with an error (${reply.status}). The item list is unchanged.`, { code: 'INVENTORY_ERROR' });
  }
  return reply.body?.data ?? {};
}

/**
 * What Inventory said about the shop itself, gathered over the pages. `undefined` on a setting means Inventory did
 * not say, and the till's own stays: an older Inventory's silence must never wipe what the shop has.
 */
interface ShopFromInventory {
  gstCharged: boolean;
  // The shop's GST registration, owned by Inventory's Settings while connected (it decides what a bill is).
  registration: string | null;
  /*
   * THE SHOP'S DISCOUNT LIMIT, from Inventory, as an explicit shape -- never a bare null. Inventory's
   * null means NO limit; our manualDiscountMaxPercent of 0 means nothing may be discounted without a
   * manager. They are opposites, and a null read into our Int column would silently invert the
   * owner's choice (contract §9). { unlimited: true } becomes 100; { maxPercent } is taken as is.
   */
  manualDiscount: { maxPercent?: number; unlimited?: boolean } | null;
  platformClientId: string | null;
  // Inventory's return rule (9 Oct): whole days, or null for no limit. Absent: the till's own stays.
  returnWindow: number | null | undefined;
  staffMax: number | null | undefined;
  // The shop's logo as Inventory keeps it (Settings -> Name, logo and bill details), an https address.
  inventoryLogo: string | null;
  // Whether Inventory said anything about the logo at all: an older Inventory sends no `shop` block,
  // and its silence must not wipe the logo the shop already has.
  logoSaid: boolean;
  // Self-confirming UPI, the owner's switch in Inventory. undefined: Inventory did not say -- left alone.
  upiQrEnabled: boolean | undefined;
  giftVouchers: { enabled: boolean; minPaise: number | null; maxPaise: number | null } | undefined;
  // The bill's shop details as Inventory keeps them (Settings -> Name, logo and bill details; address
  // and phone are this till's STORE's own when set). Only the keys Inventory actually sent.
  details: { name?: unknown; address?: unknown; phone?: unknown; gstin?: unknown; receiptFooter?: unknown };
  // The shop's smallest cut for cloth, in cm (16 Nov): a product's own minCut wins.
  shopMinCut: number | null;
}

function shopSaidNothing(gstCharged: boolean): ShopFromInventory {
  return {
    gstCharged, registration: null, manualDiscount: null, platformClientId: null, returnWindow: undefined, staffMax: undefined,
    inventoryLogo: null, logoSaid: false, upiQrEnabled: undefined, giftVouchers: undefined, details: {}, shopMinCut: null
  };
}

/** The shop's settings riding on a catalogue page, taken into `said`. Later pages win, as before. */
function takeShopSettings(data: CataloguePage, said: ShopFromInventory, ownGstin: string | null) {
  if (data.gst?.registration) {
    const gstinNow = typeof data.shop?.gstin === 'string' && data.shop.gstin.trim() ? data.shop.gstin : ownGstin;
    said.gstCharged = documentKindFor(data.gst.registration, gstinNow) === 'TAX_INVOICE';
  }
  const registration = data.gst?.registration;
  if (registration === 'REGULAR' || registration === 'COMPOSITION' || registration === 'UNREGISTERED') said.registration = registration;
  if (data.manualDiscount && typeof data.manualDiscount === 'object') said.manualDiscount = data.manualDiscount;
  takeReturnRules(data, said);
  if (data.shop && typeof data.shop === 'object' && 'logoUrl' in data.shop) {
    said.logoSaid = true;
    said.inventoryLogo = typeof data.shop.logoUrl === 'string' && /^https:\/\//.test(data.shop.logoUrl) ? data.shop.logoUrl : null;
  }
  if (data.upiQr && typeof data.upiQr === 'object') said.upiQrEnabled = data.upiQr.enabled === true;
  // Gift vouchers (19 Oct): selling one is offered only where the shop has switched them on, inside its limits.
  if (data.giftVouchers && typeof data.giftVouchers === 'object') {
    const n = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);
    said.giftVouchers = { enabled: data.giftVouchers.enabled === true, minPaise: n(data.giftVouchers.minPaise), maxPaise: n(data.giftVouchers.maxPaise) };
  }
  if (data.shop && typeof data.shop === 'object') {
    // Inventory's platform id for this shop (12 Oct), for the WhatsApp service. A plain id or nothing.
    if (typeof data.shop.clientId === 'string' && /^[\w.-]{1,80}$/.test(data.shop.clientId)) said.platformClientId = data.shop.clientId;
    for (const key of ['name', 'address', 'phone', 'gstin', 'receiptFooter'] as const) {
      if (key in data.shop) said.details[key] = data.shop[key];
    }
  }
  // The shop's smallest cut for cloth, in cm (16 Nov): a product's own minCut wins.
  const minCutCm = data.lengths?.minCutCm;
  if (typeof minCutCm === 'number' && Number.isInteger(minCutCm) && minCutCm > 0) said.shopMinCut = minCutCm;
}

/** The return window, and what a salesperson may pay back without a manager. */
function takeReturnRules(data: CataloguePage, said: ShopFromInventory) {
  if (!data.returns || typeof data.returns !== 'object') return;
  if ('windowDays' in data.returns) {
    const w = data.returns.windowDays;
    if (w === null) said.returnWindow = null;
    else if (typeof w === 'number' && Number.isInteger(w) && w >= 0 && w <= 3650) said.returnWindow = w;
  }
  // "A salesperson may pay back up to" (3 Dec). null: no amount set -- at this till a manager then
  // approves every cashier return (owner's decision), whatever Inventory's hint says about "no limit".
  if ('staffMaxPaise' in data.returns) {
    const m = data.returns.staffMaxPaise;
    if (m === null) said.staffMax = null;
    else if (typeof m === 'number' && Number.isInteger(m) && m >= 0 && m <= 1_000_000_000) said.staffMax = m;
  }
}

/** What Inventory said about the shop, written to the till's settings; what cannot be taken goes on `problems`. */
async function applyShopSettings(clientId: string, said: ShopFromInventory, problems: string[]) {
  const mine = await prisma.shopSettings.findUnique({ where: { clientId }, select: { gstin: true, logoUrl: true, gstRegistration: true } });
  /*
   * A SHOP WITH A GSTIN IS REGISTERED. Inventory answers UNREGISTERED when its owner never chose
   * (7 Oct), so taking that word for a shop whose bills carry a GSTIN would turn every bill into a
   * plain receipt with no GST -- tax the shop owes, uncollected. Only a GST-registered business has a
   * GSTIN, so the contradiction is the owner's to settle, and the till keeps issuing tax invoices.
   */
  if (said.registration === 'UNREGISTERED' && mine?.gstin) {
    problems.push(`Inventory says this shop is not GST registered, but its bills carry GSTIN ${mine.gstin}. A shop with a GSTIN is registered: choose GST registered or Composition in Inventory (Settings -> Name, logo and bill details). Bills stay tax invoices until then.`);
  } else if (said.registration) {
    await prisma.shopSettings.updateMany({ where: { clientId }, data: { gstRegistration: said.registration } });
  }
  await applyLogo(clientId, said, mine?.logoUrl ?? null);
  const header = billHeader(said, mine, problems);
  if (Object.keys(header).length) await prisma.shopSettings.updateMany({ where: { clientId }, data: header });
  if (said.upiQrEnabled !== undefined) await prisma.shopSettings.updateMany({ where: { clientId }, data: { upiQrEnabled: said.upiQrEnabled } });
  if (said.giftVouchers !== undefined) await prisma.shopSettings.updateMany({ where: { clientId }, data: { giftVouchers: said.giftVouchers } });
  if (said.platformClientId) await prisma.inventoryLink.updateMany({ where: { clientId }, data: { platformClientId: said.platformClientId } });
  if (said.returnWindow !== undefined) await prisma.shopSettings.updateMany({ where: { clientId }, data: { returnWindowDays: said.returnWindow } });
  if (said.staffMax !== undefined) await prisma.shopSettings.updateMany({ where: { clientId }, data: { returnStaffMaxPaise: said.staffMax } });
  if (said.manualDiscount) {
    const percent = said.manualDiscount.unlimited === true ? 100 : Number(said.manualDiscount.maxPercent);
    if (Number.isFinite(percent) && percent >= 0 && percent <= 100) {
      await prisma.shopSettings.updateMany({ where: { clientId }, data: { manualDiscountMaxPercent: Math.round(percent) } });
    }
  }
}

/*
 * THE LOGO ON THE BILL COMES FROM INVENTORY while connected -- like the items, the prices and the
 * GST registration: one answer in one place (the owner, 7 Oct). Inventory's logo replaces whatever
 * the till had, and no logo there means no logo here. It shows on screen and on the printed bill;
 * the WhatsApp PDF carries a picture only when it is a JPEG.
 *
 * 25 Nov (owner: nothing may depend on another module): a boutique-run shop has no Inventory login and the
 * boutique API has no logo, so it could never have one. So when Inventory has NO logo, the shop's own
 * picture uploaded in POS (kept as data:image/..., never an https address) stays. An https logo here is
 * Inventory's: replaced when Inventory changes it, cleared when Inventory removes it.
 */
async function applyLogo(clientId: string, said: ShopFromInventory, current: string | null) {
  const ownUpload = typeof current === 'string' && current.startsWith('data:');
  const nextLogo = said.inventoryLogo ?? (ownUpload ? current : null);
  if (said.logoSaid && nextLogo !== current) {
    await prisma.shopSettings.updateMany({ where: { clientId }, data: { logoUrl: nextLogo } });
  }
}

/*
 * THE REST OF THE BILL'S HEADER COMES FROM INVENTORY TOO (7 Oct): name, address, phone, GSTIN and
 * footer, the same one source as the logo. What Inventory leaves empty: a bill must always name the
 * shop and say where it is, and a registered shop's tax invoice must carry its GSTIN -- so an empty
 * name, address or GSTIN keeps the till's and tells the owner what to fill in. An empty phone or
 * footer is simply none.
 */
function billHeader(said: ShopFromInventory, mine: { gstRegistration: string | null } | null, problems: string[]) {
  const { details } = said;
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const header: { shopName?: string; address?: string; gstin?: string; phone?: string | null; receiptFooter?: string | null } = {};
  const fill = 'Fill it in Inventory (Settings -> Name, logo and bill details); the till keeps its own until then.';
  if ('name' in details) {
    const v = text(details.name, 120);
    if (v) header.shopName = v; else problems.push(`Inventory has no shop name for the bill. ${fill}`);
  }
  if ('address' in details) {
    const v = text(details.address, 300);
    if (v) header.address = v; else problems.push(`Inventory has no address for this store's bills. ${fill}`);
  }
  if ('gstin' in details) {
    const v = text(details.gstin, 20)?.replace(/\s+/g, '').toUpperCase() ?? null;
    const registered = (said.registration ?? mine?.gstRegistration) === 'REGULAR' || (said.registration ?? mine?.gstRegistration) === 'COMPOSITION';
    if (v && /^[0-9]{2}[A-Z0-9]{13}$/.test(v)) header.gstin = v;
    else if (v) problems.push(`Inventory's GSTIN "${v}" is not 15 characters in the usual form, so the till kept its own. Check it in Inventory.`);
    else if (registered) problems.push(`Inventory has no GSTIN saved for this registered shop. ${fill}`);
  }
  if ('phone' in details) header.phone = text(details.phone, 40);
  if ('receiptFooter' in details) header.receiptFooter = text(details.receiptFooter, 300);
  return header;
}

/*
 * KEEPING STOCK IN STEP WITHOUT ANYONE PRESSING ANYTHING.
 *
 * The till sells from its own copy of the item list, which is what keeps a scan fast. Until now
 * that copy only moved when a manager pressed "Refresh items from Inventory" -- so if the online
 * shop or a second till sold the last piece, this one went on offering it until somebody thought
 * to press the button. The sale is still recorded and Inventory still takes it (stock simply goes
 * negative, with a warning), but the customer has been promised something that is not there.
 *
 * The cursor makes this cheap: each pass asks only for what changed since the last one, which is
 * usually nothing and costs one request per shop. The button stays -- a manager who has just
 * corrected a count in Inventory wants it now, not in three minutes.
 */
// 30 s, not 3 min (12 Nov, owner: changes in a blink). Until Inventory pushes changes, this is how
// fast an item, price or stock change made in Inventory reaches the till. Usually one cheap request.
const EVERY_MS = 30_000;
let timer: NodeJS.Timeout | null = null;
let running = false;

const FULL_EVERY_MS = 30 * 60_000;
// When each shop last had a full refresh. In memory: a restart begins with one, which is no harm.
const lastFull = new Map<string, number>();

const refreshing = new Set<string>();
const refreshAgain = new Set<string>();

/*
 * A PUSH THAT FINDS NOTHING (25 Nov, two-sided test with the Inventory session): Inventory pushed
 * "products" and "stock" within 1.6 s of a price and a stock change, the till pulled at once -- and
 * Inventory's "changed since" page left both out (its cursor did not move for them). Only the
 * half-hourly full refresh caught them, so the till sold at the old price for up to 30 minutes.
 *
 * Inventory only pushes when something the till shows changed. So a push whose quick pull brings
 * nothing means the quick pull missed it: pull everything instead. At most one such full pull per
 * shop every 15 seconds (a busy shop's sales move stock all day); one asked for inside that gap runs
 * when it ends, so the last change is never left out. A pull that fails (Inventory restarting) makes
 * the next one full as well. Once Inventory's cursor covers every change this rarely runs.
 */
const PUSH_FULL_GAP_MS = 15_000;
const lastPushFull = new Map<string, number>();
const fullDue = new Set<string>();
const fullLater = new Map<string, NodeJS.Timeout>();

/**
 * Refresh one shop now -- Inventory said its catalogue changed (12 Nov, pushed). Never two at once for
 * a shop; a push that lands mid-refresh runs one more after, so the last change is never missed.
 * `topics` are the push's ("products", "stock", "offers", "settings").
 */
export async function refreshShop(clientId: string, topics: string[] = []): Promise<void> {
  if (refreshing.has(clientId)) { refreshAgain.add(clientId); return; }
  refreshing.add(clientId);
  try {
    do {
      refreshAgain.delete(clientId);
      let full = fullDue.has(clientId);
      let r;
      try { r = await syncFor(clientId, { full }); }
      catch (error) { fullDue.add(clientId); throw error; }
      if (full) { fullDue.delete(clientId); lastFull.set(clientId, Date.now()); }
      if (!full && !(r.added || r.updated || r.switchedOff)) {
        const wait = PUSH_FULL_GAP_MS - (Date.now() - (lastPushFull.get(clientId) ?? 0));
        if (wait <= 0) {
          lastPushFull.set(clientId, Date.now());
          r = await syncFor(clientId, { full: true });
          lastFull.set(clientId, Date.now());
          full = true;
        } else if (!fullLater.has(clientId)) {
          fullDue.add(clientId);
          fullLater.set(clientId, setTimeout(() => {
            fullLater.delete(clientId);
            lastPushFull.set(clientId, Date.now());
            refreshShop(clientId, topics).catch(e => console.error(`[inventory-link] full refresh after a push for ${clientId} failed:`, (e as Error).message));
          }, wait).unref());
        }
      }
      // Settings and offers show on every screen (the header, the basket), not only the item list.
      const wide = topics.some(t => t === 'settings' || t === 'offers');
      if (r.added || r.updated || r.switchedOff || (full && wide)) notify(clientId, 'items', 'inventory-link', ...(wide ? ['shop' as const] : []));
    } while (refreshAgain.has(clientId));
  } finally { refreshing.delete(clientId); }
}

/*
 * A SHOP THAT ONLY A NEW KEY CAN MEND IS PAUSED, NOT ASKED EVERY 30 SECONDS (8 Dec: the live logs showed two shops
 * failing twice a minute all day -- a key Inventory refuses, and a key whose shop name differs from the one this till
 * sends to). Neither mends itself by being asked again. Inventory's key doctor sends a new switch key through
 * /from-inventory/pos/enable within minutes (confirmed by the Inventory session, 8 Dec); a different shop name needs a
 * person. So: said once, then the shop waits until its key or its Inventory shop changes -- the moment they do it is
 * asked at once -- with one quiet look an hour in case it was mended some other way. Everything else (Inventory
 * restarting, unreachable) keeps the 30-second pace, as it may pass by itself.
 */
const PAUSE_CODES = new Set(['KEY_REFUSED', 'SHOP_CHANGED']);
const PAUSE_RECHECK_MS = 60 * 60_000;
type Paused = { code: string; mark: string; since: number };
const paused = new Map<string, Paused>();
/** What would mend a paused shop: a new key, or its Inventory shop set. In memory only; never logged. */
const markOf = (l: { keyCipher: string; platformClientId: string | null }) => `${l.keyCipher}|${l.platformClientId ?? ''}`;
/** For the screens and tests: the shops waiting on a new key, and why. */
export const pausedCatalogueShops = () => [...paused].map(([clientId, p]) => ({ clientId, code: p.code, since: new Date(p.since) }));

/** Skip this pass? Unpauses (and says so) when what would mend it has changed, or an hour has gone by. */
function stillPaused(l: { clientId: string; keyCipher: string; platformClientId: string | null }) {
  const p = paused.get(l.clientId);
  if (!p) return false;
  if (p.mark !== markOf(l)) { paused.delete(l.clientId); console.log(`[inventory-link] ${l.clientId}: a new key or shop arrived, asking Inventory again`); return false; }
  if (Date.now() - p.since >= PAUSE_RECHECK_MS) { p.since = Date.now(); return false; }   // the hourly look; stays paused if it fails
  return true;
}

/** One shop's pass failed: a key only a new key can mend pauses it, said once; anything else is said and tried again. */
function shopFailed(l: { clientId: string; keyCipher: string; platformClientId: string | null }, error: Error) {
  const code = String((error as { details?: { code?: unknown } }).details?.code ?? '');
  if (!PAUSE_CODES.has(code)) { console.error(`[inventory-link] catalogue refresh for ${l.clientId} failed:`, error.message); return; }
  const again = paused.has(l.clientId);
  paused.set(l.clientId, { code, mark: markOf(l), since: Date.now() });
  // Said once when it starts (and once an hour after, at the quiet look) -- not twice a minute.
  if (!again) console.error(`[inventory-link] catalogue refresh for ${l.clientId} paused until a new key arrives (${code}):`, error.message);
  else console.error(`[inventory-link] ${l.clientId} still waiting for a new key (${code})`);
}

export function startCatalogueLoop(everyMs = EVERY_MS) {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const links = await prisma.inventoryLink.findMany({ where: { connected: true }, select: { clientId: true, keyCipher: true, platformClientId: true } });
      for (const l of links) {
        if (stillPaused(l)) continue;
        // Per shop, so one shop's bad key or slow answer never stops the others.
        try {
          // A FULL refresh every half hour (17 Nov, live on sphl): an unpublished product never showed on the
          // incremental page, so the till went on selling it. A full one takes off what Inventory no longer lists.
          // Or sooner, when a pull failed or a push's quick pull came back empty (fullDue, above).
          const full = fullDue.has(l.clientId) || Date.now() - (lastFull.get(l.clientId) ?? 0) > FULL_EVERY_MS;
          let r;
          try { r = await syncFor(l.clientId, { full }); }
          catch (error) { fullDue.add(l.clientId); throw error; }
          if (full) { lastFull.set(l.clientId, Date.now()); fullDue.delete(l.clientId); }
          if (r.added || r.updated || r.switchedOff) notify(l.clientId, 'items', 'inventory-link');
          if (paused.delete(l.clientId)) console.log(`[inventory-link] ${l.clientId}: Inventory answers again, items refreshing as before`);
        }
        catch (error) { shopFailed(l, error as Error); }
      }
    } catch (error) {
      // The list of shops is one query outside the per-shop catch, and a dropped pooler connection
      // here took the whole server down once before (30 Sep). The next pass simply tries again.
      console.error('[inventory-link] catalogue pass failed:', (error as Error).message);
    } finally { running = false; }
  }, everyMs);
  timer.unref();
}

/**
 * The photo of this variant's colour (20 Dec: Dark Green and Royal Blue both showed Dark Red's). Inventory ties an image
 * to a variant by `variantCode`; every variant of a colour shares it. Null when the colour has none -- the product photo then.
 */
export function imageForColour(product: CatalogueProduct, v: { variantCode?: unknown; colour?: string | null }): string | null {
  const own = (product.images ?? []).filter(i => i?.url && i.variantCode);
  if (!own.length) return null;
  const colour = (v.colour ?? '').trim().toLowerCase();
  const codes = new Set<string>([String(v.variantCode ?? '').trim()]);
  if (colour) for (const w of product.variants ?? []) if ((w.colour ?? '').trim().toLowerCase() === colour && w.variantCode) codes.add(String(w.variantCode).trim());
  const mine = own.filter(i => codes.has(String(i.variantCode).trim()));
  return (mine.find(i => i.isPrimary) ?? mine[0])?.url ?? null;
}

export async function applyProduct(clientId: string, product: CatalogueProduct, counts: Record<string, number>, problems: string[], gstCharged = true, shopMinCut: number | null = null) {
  const title = String(product.title ?? '').trim() || product.productCode;
  // The whole product's photo: a primary one with no variant of its own first (20 Dec).
  const primary = (product.images ?? []).find(i => i.isPrimary && !i.variantCode)?.url ?? (product.images ?? []).find(i => i.isPrimary)?.url ?? (product.images ?? []).find(i => !i.variantCode)?.url ?? product.images?.[0]?.url ?? null;
  const productOff = product.eligible === false;

  for (const v of product.variants ?? []) {
    const code = String(v.variantCode ?? '').trim();
    if (!code) { counts.skipped++; problems.push(`${title}: a variant with no code was skipped.`); continue; }
    const label = [title, v.colour, v.size].filter(Boolean).join(', ');
    const existing = await prisma.item.findUnique({ where: { clientId_code: { clientId, code } }, select: { id: true, active: true } });

    // Archived or unpublished in Inventory: stop selling it here.
    if (productOff || v.eligible === false) {
      if (existing?.active) {
        await prisma.item.update({ where: { id: existing.id }, data: { active: false } });
        counts.switchedOff++;
      }
      continue;
    }

    // The GST rate and price, or why the till cannot sell it (rateAndPrice says why a missing rate still sells).
    const priced = rateAndPrice(v, label, code, gstCharged, problems);
    if (!priced) { counts.skipped++; continue; }
    const { bps, pricePaise, exclusive } = priced;
    const barcode = await barcodeFor(clientId, v, label, code, problems);

    // A service has no stock: null, which Number() would make 0 -- "none left" on fall & pico (10 Oct).
    const available = v.stock?.available === null ? NaN : Number(v.stock?.available);
    const data = {
      name: title,
      colour: v.colour ?? null,
      size: v.size ?? null,
      hsn: v.hsn ?? null,
      pricePaise,
      taxRate: bps / 100,
      ...slabOf(v),
      ...detailsOf(product),
      barcode,
      // 28 Dec: the old sticker's code, so it scans here as it does in Inventory. Only when Inventory says (an older
      // Inventory leaves it as it was).
      ...('sku' in v ? { sku: skuOf(v.sku) } : {}),
      // 20 Dec: each colour its own photo -- the image tied to a variant of THIS colour, else the product's.
      imageUrl: imageForColour(product, v) ?? primary,
      variantGroup: product.productCode ?? null,
      // Marks the row as Inventory's. The public identity is `code`; see the Item model.
      inventoryVariantId: code,
      cachedQty: Number.isFinite(available) ? available : null,
      cachedQtyAt: new Date(),
      active: !exclusive,
      /*
       * SOLD BY LENGTH OR WEIGHT (16 Nov). Inventory sends unit only to a till that says it understands units;
       * pricePaise and stock are then per base unit (cm), so nothing above changes. Without unit: a piece.
       */
      ...unitOf(v.unit, shopMinCut)
    };

    if (existing) {
      await prisma.item.update({ where: { id: existing.id }, data });
      counts.updated++;
    } else {
      await prisma.item.create({ data: { clientId, code, ...data } });
      counts.added++;
    }
  }
}

/**
 * A SKU as the till keeps it: trimmed text, or null for none. One longer than SKU_MAX is NOT kept (28 Dec, Inventory
 * has no limit): cut short, it could be the start of another piece's SKU and scan to the wrong one.
 */
export const SKU_MAX = 200;
export const skuOf = (v: unknown): string | null => {
  const t = v === null || v === undefined ? '' : String(v).trim();
  return t && t.length <= SKU_MAX ? t : null;
};

/** The till's unit fields from a catalogue variant's `unit` block. A piece when there is none. */
function unitOf(unit: CatalogueUnit | null | undefined, shopMinCut: number | null): { soldBy: string; unitFactor: number; minCut: number | null; cutReturnable: boolean | null } {
  const soldBy = typeof unit?.soldBy === 'string' ? unit.soldBy.toUpperCase() : 'PIECE';
  const factor = Number(unit?.factor);
  if (soldBy === 'PIECE' || !Number.isInteger(factor) || factor < 1) return { soldBy: 'PIECE', unitFactor: 1, minCut: null, cutReturnable: null };
  const own = Number(unit?.minCut);
  const minCut = Number.isInteger(own) && own > 0 ? own : soldBy === 'METRE' ? shopMinCut : null;
  // The owner's "Cut cloth can be returned" (Inventory, 16 Nov). Not said: null, and Inventory decides on the return.
  const cutReturnable = typeof unit?.returnable === 'boolean' ? unit.returnable : null;
  return { soldBy, unitFactor: factor, minCut, cutReturnable };
}

/**
 * A variant's GST rate and price, as the till can sell them -- or null (said on `problems`) when it cannot.
 * Lifted out of applyProduct as it was (engineering audit, 7 Dec 2026).
 */
function rateAndPrice(v: CatalogueVariant, label: string, code: string, gstCharged: boolean, problems: string[]) {
  /*
   * NO RATE AT ALL is not a rate of nothing.
   *
   * Number(null) is 0, and 0 passes every check below -- a whole number, not negative, a whole
   * percent -- so a variant with no GST rate set in Inventory was taken at 0% and sold at 0% in a
   * GST-registered shop, silently, with nothing on the owner's list to say so (found on sphl by
   * the Inventory session, 6 Oct: two sarees, one at Rs 29,500).
   *
   * A deliberate 0 still sells: zero-rated goods are real. It is the ABSENCE that is a data gap,
   * and the contract already says so -- "a null taxRateBps is a data gap for the owner to fill in
   * Inventory, not something to guess".
   *
   * In a shop that charges no GST there is no gap to fill, so the absence is taken as the 0 it
   * effectively is and the item sells.
   *
   * GST IS OPTIONAL (7 Oct): a missing rate never stops an item selling. In a shop that charges GST
   * it sells at 0% and the owner gets a quiet line to set the rate; anywhere else there is nothing
   * to set.
   */
  const noRate = v.taxRateBps === null || v.taxRateBps === undefined || v.taxRateBps === '';
  if (gstCharged && noRate) {
    problems.push(`${label} (${code}): no GST rate in Inventory, so it sells at 0% GST. Set the rate there if it should carry GST.`);
  }
  const bps = noRate ? 0 : Number(v.taxRateBps);
  if (!Number.isInteger(bps) || bps < 0 || bps % 100 !== 0) {
    problems.push(`${label} (${code}): GST ${Number.isFinite(bps) ? bps / 100 : '?'}% is not a whole percent — not taken until the till supports it.`);
    return null;
  }
  const pricePaise = Number(v.pricePaise);
  if (!Number.isInteger(pricePaise) || pricePaise <= 0) {
    problems.push(`${label} (${code}): no usable price.`);
    return null;
  }
  const exclusive = v.priceIsExclusive === true;
  if (exclusive) problems.push(`${label} (${code}): priced before GST in Inventory — not sold at the till until it is priced including GST (in Inventory, or in the Boutique app for a shop it runs).`);
  // A garment with its rule is rated per piece at the till (slabOf); one without a rule keeps the old warning.
  if (v.taxSlabbed && !slabOf(v).taxSlabbed && pricePaise > 250_000 && bps === 500) {
    problems.push(`${label} (${code}): stitched and over Rs 2,500 but set to 5% GST. Check the rate with the accountant.`);
  }
  return { bps, pricePaise, exclusive };
}

/**
 * A READYMADE GARMENT'S GST RULE (16 Dec, owner: "fix gst and all"). Inventory sends it with every stitched item:
 * 5% up to Rs 2,500 per piece before GST, 18% above (taxRule; its taxRateBps is only the rate at the list price).
 * Kept only whole and sensible -- per piece, whole percents, a positive threshold -- or not at all (the item then
 * sells at its one rate, as before).
 */
export function slabOf(v: CatalogueVariant) {
  const r = v.taxRule;
  const low = Number(r?.lowRateBps), high = Number(r?.highRateBps), at = Number(r?.thresholdPaise);
  const whole = (n: number) => Number.isInteger(n) && n >= 0 && n % 100 === 0;
  if (!v.taxSlabbed || !r || r.perPiece !== true || !whole(low) || !whole(high) || high < low || !Number.isInteger(at) || at <= 0) {
    return { taxSlabbed: false, taxLowRate: null, taxHighRate: null, taxThresholdPaise: null };
  }
  return { taxSlabbed: true, taxLowRate: low / 100, taxHighRate: high / 100, taxThresholdPaise: at };
}

/**
 * WHAT THE FABRIC IS (16 Dec): Inventory's moreDetails, kept to show under a search match and to search by
 * ("kanchi rich pallu"). Never printed on the bill: the owner wants the bill short. An Inventory that does not
 * send the fields yet leaves what the item has alone; one that sends an empty list clears it. Words are tidied
 * and capped, so a long description cannot swell every search result.
 */
export function detailsOf(p: CatalogueProduct): { details?: Prisma.InputJsonValue | typeof Prisma.DbNull; detailsText?: string | null } {
  if (!Array.isArray(p.moreDetails) && p.kindType === undefined) return {};
  const tidy = (x: unknown, most: number) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, most) : '');
  const list = (Array.isArray(p.moreDetails) ? p.moreDetails : [])
    .map(d => ({ label: tidy(d?.label, 40), value: tidy(d?.value, 80) }))
    .filter(d => d.label && d.value)
    .slice(0, 24);
  const words = [tidy(p.kindType?.label, 60), ...list.map(d => d.value)].filter(Boolean);
  return {
    details: list.length ? list : Prisma.DbNull,
    detailsText: words.length ? words.join(' | ').toLowerCase().slice(0, 1200) : null
  };
}

/** The variant's barcode, unless another item here already has it: keep the item, drop the barcode. */
async function barcodeFor(clientId: string, v: CatalogueVariant, label: string, code: string, problems: string[]) {
  let barcode: string | null = v.barcode ? String(v.barcode) : null;
  if (barcode) {
    const clash = await prisma.item.findFirst({ where: { clientId, barcode, NOT: { code } }, select: { code: true } });
    if (clash) {
      problems.push(`${label} (${code}): barcode ${barcode} is already on ${clash.code} — left off this item.`);
      barcode = null;
    }
  }
  return barcode;
}
