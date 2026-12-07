/**
 * check-key-refused -- the Boutique check on the owner's Inventory link page, when Inventory refuses the
 * till's key (3 Dec). Against Inventory's real local server: a key it never made is refused (401), and the
 * page must say "make a new key", not "Inventory did not answer". Restores the shop's link afterwards.
 *
 *   INVENTORY_BASE_URL... not needed: uses the stored link of pos-boutique-e2e-till (verify-boutique-real)
 */
import { prisma } from '../lib/prisma';
import { seal } from '../utils/credential';
import { learnFor, boutiqueCheck, boutiqueStatus } from '../services/module-service/links.service';

const SHOP = 'pos-boutique-e2e-till';
(async () => {
  let failed = 0;
  const ok = (name: string, c: boolean, d = '') => { if (!c) failed++; console.log(`  ${c ? 'ok' : 'FAIL'}  ${name}${c || !d ? '' : `\n          ${d}`}`); };
  const link = await prisma.inventoryLink.findUniqueOrThrow({ where: { clientId: SHOP } });
  try {
    await prisma.inventoryLink.update({ where: { clientId: SHOP }, data: { keyCipher: seal('sk_000000000000_not-a-key-Inventory-ever-made-xxxxxxxxxxxx') } });
    const outcome = await learnFor(SHOP);
    ok('a key Inventory refuses: KEY_REFUSED, not NO_ANSWER', outcome === 'KEY_REFUSED', outcome);
    ok('...kept as the last check', boutiqueCheck(SHOP)?.outcome === 'KEY_REFUSED');
    const said = JSON.stringify(await boutiqueStatus(SHOP));
    ok('...and the owner\'s page says to make a new key, not "did not answer"', /no longer accepts this till's key/.test(said) && !/did not answer/.test(said), said.slice(0, 300));
  } finally {
    await prisma.inventoryLink.update({ where: { clientId: SHOP }, data: { keyCipher: link.keyCipher } });
  }
  const back = await learnFor(SHOP);
  ok('the real key again: Inventory answers (linked or unchanged)', back === 'LINKED' || back === 'UNCHANGED', back);
  console.log(`\n${failed ? 'FAILED' : 'all ok'}`);
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
})();
