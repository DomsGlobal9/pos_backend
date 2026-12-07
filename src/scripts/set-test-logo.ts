// Gives the LOCAL test shop (dev-shop) a logo, through the same setLogo the till's Settings uses.
// Pass "clear" to take it away again.
import fs from 'fs';
import { setLogo } from '../services/shop/shop.service';
import { ownerActor } from '../services/module-service/counter.service';

(async () => {
  const actor = ownerActor('dev-shop', 'logo test');
  if (process.argv[2] === 'clear') { await setLogo(actor, null); console.log('logo cleared'); process.exit(0); }
  const b64 = fs.readFileSync('C:/Users/HP/AppData/Local/Temp/claude/b71fa22aed10ecda/95a9d53e-5eaf-4bc1-820f-a27005b307f7/scratchpad/test-logo.jpg').toString('base64');
  await setLogo(actor, `data:image/jpeg;base64,${b64}`);
  console.log('logo set on dev-shop');
  process.exit(0);
})().catch(e => { console.error('FAILED', e?.message ?? e); process.exit(1); });
