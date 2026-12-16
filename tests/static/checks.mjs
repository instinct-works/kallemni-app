/* Static guards: the things that must be true before this repo can be public. */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { execSync } from 'node:child_process';

const ROOT = new URL('../../', import.meta.url).pathname;
let failures = 0, checks = 0;
function check(name, fn) {
  checks++;
  try { fn(); console.log('ok  ' + name); }
  catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
}
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules' || name === 'build') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const files = walk(ROOT);
const rel = f => f.slice(ROOT.length);
const text = files.filter(f => ['.js', '.cjs', '.mjs', '.html', '.json', '.md', '.sh', '.py', '.java', '.xml', '.yml', '.yaml', '.txt'].includes(extname(f)));

check('no keystore or signing material in the tree', () => {
  const bad = files.filter(f => /\.(jks|keystore|p12|pfx)$/i.test(f));
  if (bad.length) throw new Error(bad.map(rel).join(', '));
});
check('no room file in the tree', () => {
  const bad = files.filter(f => /(^|\/)(ROOM|PRIVATE_ROOM)\.txt$/.test(f));
  if (bad.length) throw new Error(bad.map(rel).join(', '));
});
check('no signing password anywhere', () => {
  for (const f of text) {
    const needle = 'kalpass' + '123';       // split so this file does not trip its own check
    if (readFileSync(f, 'utf8').includes(needle)) throw new Error(rel(f) + ' contains the keystore password');
  }
});
check('the app source ships with an empty DEFAULT_ROOM', () => {
  const html = readFileSync(join(ROOT, 'kallemni/index.html'), 'utf8');
  if (!/var DEFAULT_ROOM = '';/.test(html)) throw new Error('DEFAULT_ROOM is not empty in index.html');
  if (!/var PRIVATE = false;/.test(html)) throw new Error('PRIVATE is not false in index.html');
});
check('no room code in any tracked file when ROOM_CODE is supplied', () => {
  const room = process.env.ROOM_CODE;
  if (!room) return;                                  // nothing to look for
  for (const f of text) {
    if (readFileSync(f, 'utf8').includes(room)) throw new Error(rel(f) + ' leaks the room code');
  }
});
check('manifest keeps the package, permissions and minSdk the app needs', () => {
  const m = readFileSync(join(ROOT, 'kallemni/android/AndroidManifest.xml'), 'utf8');
  for (const need of ['com.kallemni.app', 'android.permission.INTERNET', 'android.permission.RECORD_AUDIO',
                      'android.permission.FOREGROUND_SERVICE', 'android.permission.POST_NOTIFICATIONS']) {
    if (!m.includes(need)) throw new Error('manifest is missing ' + need);
  }
  if (!m.includes('android:exported="true"')) throw new Error('launcher activity is not exported');
  if (!/android:name="\.PttService"[\s\S]{0,120}android:exported="false"/.test(m)) throw new Error('service must not be exported');
});
check('every asset the page asks for exists', () => {
  const html = readFileSync(join(ROOT, 'kallemni/index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"#:]+)"/g)].map(m => m[1])
    .concat([...html.matchAll(/url\('([^']+)'\)/g)].map(m => m[1]))
    .filter(p => !p.startsWith('http') && !p.startsWith('data:'));
  for (const p of new Set(refs)) {
    if (p === 'manifest.json') continue;
    const candidates = [join(ROOT, 'kallemni', p), join(ROOT, 'kallemni/site_assets', p), join(ROOT, 'art', p)];
    if (!candidates.some(existsSync)) throw new Error('missing asset ' + p);
  }
});
check('the page only talks to the two brokers it names', () => {
  const core = readFileSync(join(ROOT, 'kallemni/core.js'), 'utf8');
  const urls = [...core.matchAll(/wss?:\/\/[^\s'"]+/g)].map(m => m[0]);
  const unexpected = urls.filter(u => !/broker\.(hivemq|emqx)\.(com|io)/.test(u));
  if (unexpected.length) throw new Error('unexpected endpoint ' + unexpected.join(', '));
});
check('build script refuses to sign without a keystore', () => {
  const sh = readFileSync(join(ROOT, 'kallemni/build_apk.sh'), 'utf8');
  if (!/KEYSTORE is not set; refusing/.test(sh)) throw new Error('no guard for a missing keystore');
  if (new RegExp('kalpass' + '123').test(sh)) throw new Error('password baked into the build script');
  if (/\/workspace\//.test(sh)) throw new Error('hard-coded /workspace path left in the build script');
});
check('no file in the tree is larger than 8 MB', () => {
  for (const f of files) {
    const size = statSync(f).size;
    if (size > 8 * 1024 * 1024) throw new Error(rel(f) + ' is ' + (size / 1e6).toFixed(1) + ' MB');
  }
});
console.log(`\n${checks - failures}/${checks} static checks passed`);
process.exit(failures ? 1 : 0);
