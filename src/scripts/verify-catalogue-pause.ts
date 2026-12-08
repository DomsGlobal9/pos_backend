/**
 * verify-catalogue-pause (8 Dec) -- a shop whose key Inventory refuses is asked once, said once, and paused until a
 * new key arrives; the moment one does it is asked again; any other failure keeps its 30-second pace.
 *
 * The live logs showed two shops failing twice a minute all day: only a new key mends a refused one, and Inventory's
 * key doctor sends that through /from-inventory/pos/enable (confirmed by the Inventory session, 8 Dec).
 *
 * In process, on the LOCAL test database, against a stand-in Inventory on 127.0.0.1. Its two shops are its own and
 * deleted at the end.
 *     node src/scripts/local-db.mjs start        (in another terminal)
 *     npm run verify:catalogue-pause
 */
import http from 'http';
import { AddressInfo } from 'net';
import { prisma } from '../lib/prisma';
import { seal } from '../utils/credential';
import { startCatalogueLoop, pausedCatalogueShops } from '../services/inventory-link/catalogue.service';

let passed = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); }
};
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

const run = Date.now().toString(36);
const REFUSED = `pause-refused-${run}`;
const BROKEN = `pause-broken-${run}`;
const KEYS = { old: `old-key-${run}-0123456789`, fresh: `new-key-${run}-0123456789`, boom: `boom-key-${run}-0123456789` };

// What this process says (the dev server on the same database may ask the stand-in too; only our own words count).
const said: string[] = [];
const realError = console.error;
const realLog = console.log;
const keep = (...a: unknown[]) => { const line = a.map(String).join(' '); if (line.includes(run)) said.push(line); };
console.error = (...a: unknown[]) => { keep(...a); if (!String(a[0]).includes('[inventory-link]')) realError(...a); };
const quietLog = (...a: unknown[]) => { keep(...a); if (!String(a[0]).includes('[inventory-link]')) realLog(...a); };

async function main() {
  const asked: string[] = [];
  const inventory = http.createServer((req, res) => {
    const key = String(req.headers['x-storefront-key'] ?? '');
    asked.push(key);
    res.writeHead(key === KEYS.boom ? 500 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no' }));
  });
  await new Promise<void>(r => inventory.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(inventory.address() as AddressInfo).port}`;
  const link = (clientId: string, key: string) => prisma.inventoryLink.create({ data: { clientId, connected: true, baseUrl, keyCipher: seal(key), keyPrefix: key.slice(0, 8), platformClientId: clientId } });
  await link(REFUSED, KEYS.old);
  await link(BROKEN, KEYS.boom);

  try {
    console.log('\nverify-catalogue-pause\n');
    console.log = quietLog;
    startCatalogueLoop(200);
    await wait(2_500);                      // about a dozen passes
    console.log = realLog;

    const refusedLines = said.filter(l => l.includes(REFUSED));
    ok('a refused key: paused after the first answer', pausedCatalogueShops().some(p => p.clientId === REFUSED && p.code === 'KEY_REFUSED'));
    ok('...said once, not once a pass', refusedLines.length === 1 && /paused until a new key arrives \(KEY_REFUSED\)/.test(refusedLines[0] ?? ''), refusedLines.join(' | '));
    ok('...and its words say Inventory sends a new one by itself', /Inventory sends a new one by itself, usually within minutes/.test(refusedLines[0] ?? ''), refusedLines[0]);
    const brokenLines = said.filter(l => l.includes(BROKEN));
    ok('any other failure (Inventory erroring) is not paused: it may pass by itself', !pausedCatalogueShops().some(p => p.clientId === BROKEN));
    ok('...so it keeps being asked each pass', brokenLines.length >= 5, `${brokenLines.length} lines`);

    // The key doctor's new key arrives (through /enable it is saved on the link like this).
    const before = asked.filter(k => k === KEYS.fresh).length;
    console.log = quietLog;
    await prisma.inventoryLink.update({ where: { clientId: REFUSED }, data: { keyCipher: seal(KEYS.fresh), keyPrefix: KEYS.fresh.slice(0, 8) } });
    await wait(800);
    console.log = realLog;
    ok('a new key: asked again at once, with the new key', asked.filter(k => k === KEYS.fresh).length > before);
    ok('...and says so', said.some(l => l.includes(REFUSED) && /a new key or shop arrived, asking Inventory again/.test(l)));
    ok('...refused again here, so paused again -- on the new key, said once more', pausedCatalogueShops().some(p => p.clientId === REFUSED) &&
      said.filter(l => l.includes(REFUSED) && /paused until a new key arrives/.test(l)).length === 2);
  } finally {
    console.log = realLog;
    console.error = realError;
    await prisma.inventoryLink.deleteMany({ where: { clientId: { in: [REFUSED, BROKEN] } } });
    inventory.close();
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
}

main()
  .catch(e => { console.error = realError; console.error(e); failed++; })
  .finally(async () => { await prisma.$disconnect(); process.exit(failed ? 1 : 0); });
