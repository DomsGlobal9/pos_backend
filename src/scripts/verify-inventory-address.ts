// The Inventory address, whichever way it was pasted (3 Dec).
const cases = ['http://x:4036', 'http://x:4036/', 'http://x:4036/api/v1', 'http://x:4036/api/v1/pos/v1', 'http://x:4036/api/v1/pos/v1/', ' https://inv.example.com '];
(async () => {
  let bad = 0;
  for (const c of cases) {
    process.env.INVENTORY_BASE_URL = c;
    for (const k of Object.keys(require.cache)) if (k.includes('config')) delete require.cache[k];
    const { inventoryPosBase } = require('../config/env');
    const got = inventoryPosBase();
    const want = c.trim().startsWith('https') ? 'https://inv.example.com/api/v1/pos/v1' : 'http://x:4036/api/v1/pos/v1';
    if (got !== want) bad++;
    console.log(`${got === want ? 'ok  ' : 'FAIL'} ${JSON.stringify(c)} -> ${got}`);
  }
  process.exit(bad ? 1 : 0);
})();
