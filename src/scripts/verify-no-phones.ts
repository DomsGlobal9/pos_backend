/**
 * verify-no-phones (17 Dec) -- the server refuses a phone's browser at PIN and sale (not at sign-in), and lets everything
 * else through. Against the running local server.
 *     npm run verify:no-phones
 */
const API = process.env.POS_TEST_BASE ?? 'http://localhost:4007/api/v1';
const PHONES = {
  'an Android phone': 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36',
  'an iPhone': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
};
const OTHERS = {
  'an Android tablet': 'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36',
  'an iPad': 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  'a counter computer': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36',
  'another server (node)': 'node'
};

let passed = 0, failed = 0;
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${detail}`); }
};

async function refused(path: string, agent: string, body: unknown = {}) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': agent }, body: JSON.stringify(body) });
  const j: any = await r.json().catch(() => ({}));
  return JSON.stringify(j).includes('PHONE_NOT_ALLOWED');
}

async function main() {
  console.log('\nverify-no-phones\n');
  for (const path of ['/auth/switch', '/sales']) {
    for (const [name, agent] of Object.entries(PHONES)) ok(`${name} is refused at ${path}`, await refused(path, agent));
    for (const [name, agent] of Object.entries(OTHERS)) ok(`${name} is not refused at ${path}`, !(await refused(path, agent)));
  }
  for (const [name, agent] of Object.entries(PHONES)) ok(`${name} may sign in with email and password`, !(await refused('/auth/open', agent)));
  ok('a bill made offline on a phone before the rule is still taken in', !(await refused('/sales', PHONES['an iPhone'], { madeOfflineAt: new Date().toISOString() })));
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
