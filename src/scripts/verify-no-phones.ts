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

async function refused(path: string, agent: string, body: unknown = {}, headers: Record<string, string> = {}) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': agent, ...headers }, body: JSON.stringify(body) });
  // "Too many tries" is no answer: it would pass as "not refused".
  if (r.status === 429) throw new Error('The sign-in limit (20 a minute) was reached. Wait a minute and run this again.');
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

  // The ScaleEzy phone app (29 Dec): it does not look like a browser, so it says what it is.
  const DART = 'Dart/3.5 (dart:io)';
  const app = (device?: string, os = 'android') => ({ 'x-scaleezy-app': os, ...(device === undefined ? {} : { 'x-scaleezy-device': device }) });
  const offline = { madeOfflineAt: new Date().toISOString() };
  for (const path of ['/auth/switch', '/sales']) {
    ok(`the app on an Android phone is refused at ${path}`, await refused(path, DART, {}, app('phone')));
    ok(`the app on an iPhone is refused at ${path}`, await refused(path, DART, {}, app('phone', 'ios')));
    for (const [name, device] of [['no device said', undefined], ['an empty device', ''], ['a made-up device', 'tablet-phone']] as const) {
      ok(`the app with ${name} counts as a phone at ${path}`, await refused(path, DART, {}, app(device)));
    }
    ok(`the app with an empty name still counts as the app at ${path}`, await refused(path, DART, {}, { 'x-scaleezy-app': '' }));
    ok(`the app on a tablet is not refused at ${path}`, !(await refused(path, DART, {}, app('tablet'))));
    ok(`the app on an iPad is not refused at ${path}`, !(await refused(path, DART, {}, app('tablet', 'ios'))));
    ok(`a tablet whose web view says "Mobile" is not refused at ${path}`, !(await refused(path, PHONES['an Android phone'], {}, app('tablet'))));
    ok(`a server call that says a device but is not the app stays as it was at ${path}`, !(await refused(path, 'node', {}, { 'x-scaleezy-device': 'phone' })));
  }
  ok('the app on a phone may sign in with email and password', !(await refused('/auth/open', DART, {}, app('phone'))));
  ok('the app on a phone cannot pass a live sale off as an offline one', await refused('/sales', DART, offline, app('phone')));
  ok("a tablet's offline bill is taken in", !(await refused('/sales', DART, offline, app('tablet'))));
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
