import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { literal } from '../../utils/likeText';
import { isMeasured, UNITS } from '../../utils/units';
import { Actor, may, PERMISSIONS } from '../../types/actor';
import { forbidden } from '../../utils/httpError';

/**
 * Finding something to sell.
 *
 * The contract is carried over from Inventory's selling-search.service.ts, because it was worked
 * out against real cashiers and the reasons still hold:
 *
 *   1. An exact match on barcode, item code or SKU (the old software's, 28 Dec) returns ONE item with exact: true, and the
 *      screen adds it straight to the basket. A scanner types the code and presses Enter; asking
 *      the cashier to then click the only result is a click per sale, all day.
 *   2. If two items match exactly -- one item's barcode is another's code, which does happen --
 *      both are returned with exact: false so the cashier picks. Falling through to word search
 *      here answered "nothing matches", which is worse than either.
 *   3. Otherwise, word search where EVERY word must match. "red silk m" narrows; it must not
 *      widen to everything red.
 *   4. Sellable and in stock sorts first. A list led by out-of-stock items is a list scrolled past.
 *
 * NEVER A COST PRICE. Not here, not in a field the screen happens to ignore. The Item table has no
 * cost column at all, which is the strongest version of that rule -- it cannot leak what it does
 * not hold.
 *
 * In standalone mode this reads the POS's own Item table. With Inventory behind it, the same shape
 * is answered from the cache and refreshed through the Gateway; the screen cannot tell the
 * difference, which is the point.
 */

const LIMIT = 25;

const SELECT = {
  id: true, code: true, barcode: true, sku: true, name: true, colour: true, size: true,
  hsn: true, pricePaise: true, taxRate: true, cachedQty: true, cachedQtyAt: true, active: true,
  imageUrl: true, variantGroup: true, soldBy: true, unitFactor: true, minCut: true,
  taxSlabbed: true, taxLowRate: true, taxHighRate: true, taxThresholdPaise: true
} as const;
/** An item as the till reads it to sell: the fields above, typed by the query itself (7 Dec audit, was any). */
export type ItemRow = Prisma.ItemGetPayload<{ select: typeof SELECT }>;

export interface FoundItem {
  id: string;
  code: string;
  barcode: string | null;
  /** The old software's SKU (28 Dec), so the till's scan list knows it too. */
  sku: string | null;
  name: string;
  colour: string | null;
  size: string | null;
  hsn: string | null;
  pricePaise: number;
  taxRate: number;
  /** What is left here, so an assistant can say "last one" honestly. Null when unknown, which is
   * not the same as zero and must not be displayed as zero. */
  availableQty: number | null;
  /** Advisory only, and stale by design. A sale is NEVER blocked on it. */
  qtyAsOf: Date | null;
  imageUrl: string | null;
  /** Set when this item is one of several colours or sizes of the same thing. POS-SELL-006. */
  variantGroup: string | null;
  /** How many items share that group, including this one. 1 means it stands alone, so the screen
   * adds it straight to the basket instead of opening a picker. */
  variantCount: number;
  /** How many different colours / sizes that group has (search results only), so a row can say "2 colours · 4 sizes". */
  colourCount?: number;
  sizeCount?: number;
  /**
   * Set when this row STANDS FOR a group rather than for itself -- several colours of one saree
   * matched, so they are shown as one row and the cashier picks. The figure is the cheapest in the
   * group, so the screen can say "from ₹12,999" honestly.
   *
   * Null on an ordinary row, including a group's row when only one of its variants matched the
   * search: someone who typed "maroon" has already chosen, and making them choose again is a tap
   * for nothing.
   */
  priceFromPaise: number | null;
  /**
   * Sold by length or weight (16 Nov): the unit, how many base units make one (100 cm in a metre), and
   * the smallest step in base units. Null for a piece. pricePaise and availableQty are per base unit.
   */
  unit: { soldBy: string; short: string; factor: number; minCut: number | null } | null;
  /**
   * A readymade garment (16 Dec): its GST is lowRate or highRate by the price of ONE piece after discounts. The till
   * needs it to estimate the bill and to say how it works where a discount changes it. Only on items sold by the
   * piece, as the server charges it (sale-steps); null otherwise. (Was missing until 16 Dec evening: the server read
   * these and dropped them here, so the till never knew.)
   */
  taxSlabbed: boolean;
  taxLowRate: number | null;
  taxHighRate: number | null;
  taxThresholdPaise: number | null;
  /** What the fabric is (16 Dec), on a typed search's matches only: shown under the name, never printed. */
  details?: { label: string; value: string }[];
}

export interface SearchResult {
  exact: boolean;
  items: FoundItem[];
  /**
   * An exact match whose code is ALSO the start of other codes ("COT-01" when "COT-010" exists). The
   * till adds an exact match by itself when the cashier stops typing -- but not this one, because the
   * cashier may simply have paused halfway through the longer code. Enter still adds it.
   */
  prefixOfOthers?: boolean;
}

function shape(row: ItemRow, variantCount = 1): FoundItem {
  return {
    id: row.id,
    code: row.code,
    barcode: row.barcode,
    sku: row.sku ?? null,
    name: row.name,
    colour: row.colour,
    size: row.size,
    hsn: row.hsn,
    pricePaise: row.pricePaise,
    taxRate: row.taxRate,
    availableQty: row.cachedQty,
    qtyAsOf: row.cachedQtyAt,
    imageUrl: row.imageUrl ?? null,
    variantGroup: row.variantGroup ?? null,
    variantCount,
    priceFromPaise: null,
    unit: isMeasured(row.soldBy) ? { soldBy: row.soldBy, short: UNITS[row.soldBy]?.short ?? row.soldBy.toLowerCase(), factor: row.unitFactor, minCut: row.minCut ?? null } : null,
    ...slabShown(row)
  };
}

/** The clothes rule as the till may use it: whole, and only for a piece -- the same test sale-steps charges by. */
function slabShown(row: { taxSlabbed: boolean; soldBy: string; taxLowRate: number | null; taxHighRate: number | null; taxThresholdPaise: number | null }) {
  const whole = row.taxSlabbed && row.soldBy === 'PIECE' && row.taxLowRate !== null && row.taxHighRate !== null && row.taxThresholdPaise !== null;
  return whole
    ? { taxSlabbed: true, taxLowRate: row.taxLowRate, taxHighRate: row.taxHighRate, taxThresholdPaise: row.taxThresholdPaise }
    : { taxSlabbed: false, taxLowRate: null, taxHighRate: null, taxThresholdPaise: null };
}

/**
 * Several colours of one saree become one row.
 *
 * Without this, searching "kanchipuram" in a shop that stocks it in three colours returns three
 * near-identical rows that each say "3 colours" -- which is worse than no grouping at all, and is
 * exactly what the first version of this feature did. Caught by looking at the screen.
 *
 * The rule: a group collapses only when MORE THAN ONE of its variants matched. One match means the
 * cashier's words already narrowed it -- "kanchipuram maroon" -- and collapsing there would make
 * them choose something they have already chosen.
 *
 * The cheapest variant represents the group, because "from ₹12,999" is the honest way to show a
 * range and the one a customer hears as a price.
 */
function collapseGroups(items: FoundItem[]): FoundItem[] {
  const byGroup = new Map<string, FoundItem[]>();
  for (const item of items) {
    if (!item.variantGroup) continue;
    const list = byGroup.get(item.variantGroup) ?? [];
    list.push(item);
    byGroup.set(item.variantGroup, list);
  }

  const collapsed = new Set<string>();
  const out: FoundItem[] = [];

  for (const item of items) {
    const group = item.variantGroup;
    const siblings = group ? byGroup.get(group) ?? [] : [];

    if (!group || siblings.length < 2) {
      out.push(item);
      continue;
    }
    if (collapsed.has(group)) continue;
    collapsed.add(group);

    const cheapest = siblings.reduce((low, s) => (s.pricePaise < low.pricePaise ? s : low), siblings[0]);
    out.push({
      ...cheapest,
      // The screen must not claim a stock figure for a row that stands for three different pieces.
      availableQty: null,
      qtyAsOf: null,
      priceFromPaise: cheapest.pricePaise
    });
  }

  return out;
}

/**
 * How many sellable items share each of these groups.
 *
 * One query for the whole result set rather than one per row: a search returning 25 items would
 * otherwise cost 25 extra round trips, on the screen with the tightest latency budget in the
 * product.
 */
async function countVariants(clientId: string, rows: ItemRow[]): Promise<Map<string, { n: number; colours: number; sizes: number }>> {
  const groups = [...new Set(rows.map(r => r.variantGroup).filter(Boolean))] as string[];
  if (groups.length === 0) return new Map();
  // 20 Dec: also how many DIFFERENT colours and sizes -- 2 colours x 4 sizes used to read "8 colours".
  const members = await prisma.item.findMany({
    where: { clientId, active: true, variantGroup: { in: groups } },
    select: { variantGroup: true, colour: true, size: true }
  });
  const by = new Map<string, { n: number; c: Set<string>; z: Set<string> }>();
  for (const m of members) {
    const g = by.get(m.variantGroup as string) ?? { n: 0, c: new Set<string>(), z: new Set<string>() };
    g.n += 1;
    if (m.colour?.trim()) g.c.add(m.colour.trim().toLowerCase());
    if (m.size?.trim()) g.z.add(m.size.trim().toLowerCase());
    by.set(m.variantGroup as string, g);
  }
  return new Map([...by].map(([k, g]) => [k, { n: g.n, colours: g.c.size, sizes: g.z.size }]));
}

const withCounts = async (clientId: string, rows: ItemRow[]): Promise<FoundItem[]> => {
  const counts = await countVariants(clientId, rows);
  return rows.map(r => {
    const c = r.variantGroup ? counts.get(r.variantGroup) : undefined;
    return { ...shape(r, c?.n ?? 1), colourCount: c?.colours ?? 0, sizeCount: c?.sizes ?? 0 };
  });
};

/**
 * THE SCAN LIST (25 Nov, owner: "within milliseconds, like a supermarket scanner"): every sellable item's code and
 * barcode with what the basket needs, so the till answers a scan from memory with no round trip. Only exact
 * matches use it; a typed name still asks search() above. The till refetches it the moment items change (the
 * live 'items' message), and the sale is priced and checked here at payment as always.
 */
export async function scanIndex(actor: Actor): Promise<{ items: FoundItem[]; at: string }> {
  const rows = await prisma.item.findMany({ where: { clientId: actor.clientId, active: true }, select: SELECT });
  return { items: rows.map(r => shape(r)), at: new Date().toISOString() };
}

export async function search(actor: Actor, rawQuery: unknown): Promise<SearchResult> {
  const q = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 80) : '';
  if (!q) return { exact: false, items: [] };

  const sellable = { clientId: actor.clientId, active: true };

  // A scanned or typed code. Escaped even for `equals`, because Prisma compares case-insensitively
  // with ILIKE and a bare percent there matched every code in the shop.
  const exact = await prisma.item.findMany({
    where: {
      ...sellable,
      OR: [
        { barcode: q },
        { code: { equals: literal(q), mode: 'insensitive' } },
        // 28 Dec: the sticker from the shop's old software. Its SKU may also be another item's barcode or code, or
        // shared by two old items: then several match and the cashier picks, below.
        { sku: { equals: literal(q), mode: 'insensitive' } }
      ]
    },
    select: SELECT,
    take: 6
  });

  /*
   * A scanned barcode is one specific piece -- a maroon saree, not "a saree in some colour". So an
   * exact match goes straight into the basket even when siblings exist. The picker is for someone
   * typing a name, which is the case where the colour has not been chosen yet.
   */
  if (exact.length === 1) {
    const longer = await prisma.item.count({
      where: {
        ...sellable, id: { not: exact[0].id },
        OR: [
          { code: { startsWith: literal(q), mode: 'insensitive' } },
          { barcode: { startsWith: literal(q) } },
          { sku: { startsWith: literal(q), mode: 'insensitive' } }
        ]
      }
    });
    return { exact: true, items: [shape(exact[0])], ...(longer > 0 ? { prefixOfOthers: true } : {}) };
  }
  if (exact.length > 1) return { exact: false, items: await withCounts(actor.clientId, exact) };

  const words = q.split(/\s+/).filter(Boolean).slice(0, 5);
  const matches = await prisma.item.findMany({
    where: {
      ...sellable,
      AND: words.map(word => ({
        OR: [
          { name: { contains: literal(word), mode: 'insensitive' as const } },
          { code: { contains: literal(word), mode: 'insensitive' as const } },
          // The product's own code, PRD-000057 (20 Dec: kept as the variant group); finds every colour and size of it.
          { variantGroup: { contains: literal(word), mode: 'insensitive' as const } },
          // Part of a barcode finds it too (7 Dec, suggest-as-you-type): "43210" for 8901234543210.
          { barcode: { contains: literal(word) } },
          // Part of an old SKU (28 Dec), as typed from a sticker that will not scan.
          { sku: { contains: literal(word), mode: 'insensitive' as const } },
          { colour: { contains: literal(word), mode: 'insensitive' as const } },
          { size: { equals: literal(word), mode: 'insensitive' as const } },
          // What the fabric is (16 Dec): "kanchi", "rich pallu", "pure zari" -- the words from Inventory.
          { detailsText: { contains: literal(word.toLowerCase()) } }
        ]
      }))
    },
    select: SELECT,
    orderBy: [{ name: 'asc' }, { code: 'asc' }],
    take: LIMIT
  });

  const items = collapseGroups(await withCounts(actor.clientId, matches));
  // The details only here, not in every scan: the scan list stays small, and a scan has no list to show them in.
  const withDetails = await prisma.item.findMany({ where: { id: { in: items.map(i => i.id) }, details: { not: Prisma.DbNull } }, select: { id: true, details: true } });
  const detailsById = new Map(withDetails.map(r => [r.id, r.details]));
  for (const item of items) {
    const d = detailsById.get(item.id);
    if (Array.isArray(d) && d.length) item.details = d as { label: string; value: string }[];
  }
  items.sort((a, b) => Number((b.availableQty ?? 1) > 0) - Number((a.availableQty ?? 1) > 0));
  return { exact: false, items };
}

/**
 * Every colour and size of one thing. POS-SELL-006, the data behind WF-PRODUCT-01.
 *
 * A saree shop's search for "kanchipuram" returns the same saree five times in five colours, and a
 * cashier then reads five near-identical rows to find the one in the customer's hand. This turns
 * that into one row and a picker.
 *
 * Out-of-stock variants are RETURNED, not filtered out. "We have it in green but not in blue" is
 * something the assistant needs to be able to say, and a picker that silently omits blue makes
 * them say "we do not have it" instead.
 */
export async function variantsOf(actor: Actor, group: string): Promise<FoundItem[]> {
  const rows = await prisma.item.findMany({
    where: { clientId: actor.clientId, active: true, variantGroup: group },
    select: SELECT
  });
  // Sorted here rather than in the query: SQL cannot put S before M before L, and a size picker in
  // the wrong order is the first thing a shop assistant will complain about.
  return rows
    .sort(bySizeThenColour)
    .map(r => shape(r, rows.length));
}

/**
 * The order a size picker has to be in.
 *
 * Sorting sizes as text is wrong in both directions a clothing shop actually uses them:
 *
 *     letters    L, M, S, XL        instead of   S, M, L, XL
 *     numbers    10, 38, 40, 8      instead of   8, 10, 38, 40
 *
 * Both are the kind of thing nobody writes a ticket about; they just find the till annoying and
 * go slower. So letters get a known running order, numbers sort numerically, and anything else
 * (a saree is "Free") falls to the end alphabetically. Colour breaks the tie.
 */
const LETTER_SIZES = ['xxs', 'xs', 's', 'm', 'l', 'xl', 'xxl', 'xxxl', '2xl', '3xl'];

export function sizeRank(size: string | null): [number, number, string] {
  const text = (size ?? '').trim().toLowerCase();
  if (!text) return [3, 0, ''];

  const letter = LETTER_SIZES.indexOf(text);
  if (letter >= 0) return [0, letter, text];

  const number = Number(text);
  if (Number.isFinite(number)) return [1, number, text];

  return [2, 0, text];
}

function bySizeThenColour(a: { size: string | null; colour: string | null }, b: { size: string | null; colour: string | null }) {
  const [aGroup, aValue, aText] = sizeRank(a.size);
  const [bGroup, bValue, bText] = sizeRank(b.size);
  if (aGroup !== bGroup) return aGroup - bGroup;
  if (aValue !== bValue) return aValue - bValue;
  if (aText !== bText) return aText < bText ? -1 : 1;
  return (a.colour ?? '') < (b.colour ?? '') ? -1 : (a.colour ?? '') > (b.colour ?? '') ? 1 : 0;
}

/**
 * The rows a sale will actually be priced from.
 *
 * Separate from search on purpose. The browser sends item ids and quantities and NOTHING ELSE that
 * matters -- no prices. A till that accepts a price from its own client is a till where anyone who
 * can open dev tools sells a silk saree for a rupee. So the sale re-reads every price here, from
 * the database, inside its own transaction.
 */
export async function forSale(tx: Prisma.TransactionClient | typeof prisma, clientId: string, itemIds: string[]) {
  if (itemIds.length === 0) return new Map<string, ItemRow>();
  const rows = await tx.item.findMany({
    where: { id: { in: itemIds }, clientId },
    select: SELECT
  });
  return new Map<string, ItemRow>(rows.map(r => [r.id, r]));
}

/**
 * The item list as the OWNER sees it, for the Items screen. POS-STAND-003.
 *
 * Not the sell search: that one shows only what can be sold, groups a saree's colours into one
 * row, and never carries a cost. This is the opposite -- every item including the ones switched
 * off, one row each, so the person who has to correct a price can find the thing they typed
 * wrong. Owner only, for the same reason the import is.
 */
export async function listForManaging(actor: Actor, rawQuery: unknown) {
  if (!may(actor, PERMISSIONS.SETTINGS)) {
    throw forbidden('Only the owner can see and change the item list.', { code: 'NOT_PERMITTED' });
  }
  const asked = (rawQuery ?? {}) as { q?: unknown; stock?: unknown };
  const q = String(asked.q ?? '').trim();
  // Standalone stock (28 Oct): the low and out lists, by the shop's own low-stock level.
  const settings = await prisma.shopSettings.findUnique({ where: { clientId: actor.clientId }, select: { lowStockAt: true } });
  const lowStockAt = settings?.lowStockAt ?? 2;
  const stock = String(asked.stock ?? '');
  const stockWhere = stock === 'out' ? { cachedQty: { lte: 0 }, active: true } : stock === 'low' ? { cachedQty: { gt: 0, lte: lowStockAt }, active: true } : {};
  const where = {
    clientId: actor.clientId,
    ...stockWhere,
    ...(q
      ? {
        OR: [
          { code: { contains: q, mode: 'insensitive' as const } },
          { name: { contains: q, mode: 'insensitive' as const } },
          { barcode: { contains: q } },
          { sku: { contains: q, mode: 'insensitive' as const } }
        ]
      }
      : {})
  };
  const [rows, total, outCount, lowCount] = await Promise.all([
    prisma.item.findMany({
      where, orderBy: stock ? [{ cachedQty: 'asc' as const }, { name: 'asc' as const }] : [{ active: 'desc' as const }, { name: 'asc' as const }], take: 200,
      select: {
        code: true, name: true, pricePaise: true, taxRate: true, taxSlabbed: true, taxLowRate: true, taxHighRate: true, taxThresholdPaise: true, soldBy: true, hsn: true, barcode: true, sku: true,
        cachedQty: true, colour: true, size: true, variantGroup: true, active: true
      }
    }),
    prisma.item.count({ where: { clientId: actor.clientId } }),
    prisma.item.count({ where: { clientId: actor.clientId, active: true, cachedQty: { lte: 0 } } }),
    prisma.item.count({ where: { clientId: actor.clientId, active: true, cachedQty: { gt: 0, lte: lowStockAt } } })
  ]);
  const link = await prisma.inventoryLink.findUnique({
    where: { clientId: actor.clientId }, select: { connected: true }
  });
  return {
    // The screen hides its own Add form when Inventory owns the list, rather than offering a form
    // that can only be refused.
    fromInventory: link?.connected === true,
    total,
    shown: rows.length,
    lowStockAt, outCount, lowCount,
    items: rows.map(r => ({
      code: r.code, name: r.name, pricePaise: r.pricePaise, taxRate: r.taxRate, hsn: r.hsn,
      barcode: r.barcode, sku: r.sku ?? null, qty: r.cachedQty, colour: r.colour, size: r.size, group: r.variantGroup,
      active: r.active,
      // "5% or 18% GST by price" on the Items screen (16 Dec; was dropped here, so it never showed).
      taxSlabbed: slabShown(r).taxSlabbed
    }))
  };
}
