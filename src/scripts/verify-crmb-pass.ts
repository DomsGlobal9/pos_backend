/**
 * verify-crmb-pass -- passes made by the Boutique app's OWN signer, checked by POS (20 Nov).
 *
 * crmb-passes.py loads CRM-B's inventory_app/scaleezy/client.py (read only, Django stubbed) and makes passes
 * with its make_pass(): as it is today (for Inventory), and with only the audience changed for POS. POS's
 * real pass reader then decides. Skips, saying so, when CRM-B is not checked out at D:\villy\CRM-B.
 */
import { spawnSync } from 'child_process';
import { existsSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const CRMB = existsSync('D:/villy/CRM-B/src/scaleezy_app/client.py') ? 'D:/villy/CRM-B/src/scaleezy_app' : 'D:/villy/CRM-B/src/inventory_app/scaleezy';
let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => { if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.error(`  FAIL  ${name}${detail ? `\n          ${detail}` : ''}`); } };

async function main() {
  console.log('\nverify-crmb-pass\n');
  if (!existsSync(`${CRMB}/client.py`)) { console.log('  CRM-B is not checked out here: nothing to check.\n\n0 passed, 0 failed\n'); return; }
  const out = spawnSync('python', ['-I', path.join(__dirname, 'crmb-passes.py'), CRMB], { encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`The Boutique app's signer did not run: ${out.stderr.slice(-400)}`);
  const p = JSON.parse(out.stdout);
  const dir = mkdtempSync(path.join(tmpdir(), 'crmb-'));
  writeFileSync(path.join(dir, 'pub.pem'), p.publicKey);
  process.env.BOUTIQUE_PUBLIC_KEY_PATH = path.join(dir, 'pub.pem');
  process.env.BOUTIQUE_KID = p.kid;
  const { readPass } = await import('../services/module-service/pass');
  const why = (t: string) => { try { readPass(t); return 'accepted'; } catch (e: any) { return e?.details?.code ?? e?.message; } };

  ok('their pass as it is today (aud "inventory") is refused at POS: a pass is for one module', why(p.asIs) === 'WRONG_AUDIENCE', why(p.asIs));
  const pass = (() => { try { return readPass(p.forPos); } catch (e: any) { return e; } })();
  ok('their own signer, with only the audience changed to POS, is accepted', pass?.tenant !== undefined, JSON.stringify(pass));
  ok('...the boutique account read as they name it (prefix and all)', pass?.tenant === p.tenant.toLowerCase(), pass?.tenant);
  ok('...and the person: their user id and full name', pass?.userId === '42' && pass?.name === 'Lakshmi Reddy');
  ok('...with what they may do', JSON.stringify(pass?.can) === '["pos:sell"]');
  const m = readPass(p.manager);
  ok('a manager\'s pass carries pos:manager', m.can.includes('pos:manager'));
  ok('their pass with no signed-in person ("system" / "CRM-B") bills nothing', why(p.nobody) === 'NO_PERSON', why(p.nobody));
  ok('their passes last 5 minutes, within what POS takes', p.passSeconds <= 300, String(p.passSeconds));
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
