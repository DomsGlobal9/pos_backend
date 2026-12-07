/**
 * Run the COMPILED backend (dist/server.js) in production mode against the POS's production
 * database, locally on port 4012 -- the closest thing to the deployed service before it is deployed.
 * Reads .env.production (local, git-ignored) and overrides only what must differ on this machine.
 *
 *     npx tsc; node src/scripts/run-prodtest.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = { ...process.env };
for (const line of fs.readFileSync(path.join(root, '.env.production'), 'utf8').split(/\r?\n/)) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
  if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
Object.assign(env, {
  NODE_ENV: 'production',
  PORT: '4012',
  FRONTEND_URL: 'http://127.0.0.1:4173',
  // Live Inventory (from .env.production) unless a test run asks for none.
  ...(process.env.POS_PRODTEST_STANDALONE === '1' ? { INVENTORY_BASE_URL: '' } : {}),
  // dotenv must not pull the LOCAL .env on top: every value above is already set.
  DOTENV_CONFIG_PATH: path.join(root, '.env.production')
});
const child = spawn(process.execPath, [path.join(root, 'dist', 'server.js')], { cwd: root, env, stdio: 'inherit' });
child.on('exit', code => process.exit(code ?? 0));
