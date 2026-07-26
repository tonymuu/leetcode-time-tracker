/**
 * Static checks: JS syntax, JSON validity, and that every file/element the
 * manifest and HTML pages reference actually exists.
 *
 * Run with:  node tools/check.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
let failures = 0;

function fail(msg) {
  failures++;
  console.log('  FAIL ' + msg);
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === 'web-ext-artifacts') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = walk(root);

console.log('JavaScript syntax');
for (const f of files.filter((f) => f.endsWith('.js'))) {
  try {
    new vm.Script(fs.readFileSync(f, 'utf8'), { filename: f });
  } catch (err) {
    fail(path.relative(root, f) + ' :: ' + err.message);
  }
}
console.log(`  checked ${files.filter((f) => f.endsWith('.js')).length} files`);

console.log('JSON validity');
for (const f of files.filter((f) => f.endsWith('.json'))) {
  try {
    JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (err) {
    fail(path.relative(root, f) + ' :: ' + err.message);
  }
}

console.log('Manifest references');
const mf = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const refs = [
  ...(mf.background.scripts || []),
  ...(mf.content_scripts || []).flatMap((cs) => cs.js || []),
  mf.action.default_popup,
  mf.options_ui.page,
  ...Object.values(mf.icons || {}),
  ...Object.values(mf.action.default_icon || {})
];
for (const r of new Set(refs)) {
  if (!fs.existsSync(path.join(root, r))) fail('manifest references missing file: ' + r);
}
if (mf.background.service_worker) fail('background.service_worker is not supported in Firefox');
if (mf.manifest_version !== 3) fail('expected manifest_version 3');

console.log('HTML references');
for (const f of files.filter((f) => f.endsWith('.html'))) {
  const html = fs.readFileSync(f, 'utf8');
  const dir = path.dirname(f);
  const re = /(?:src|href)="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    if (/^(https?:|data:|#)/.test(m[1])) continue;
    if (!fs.existsSync(path.resolve(dir, m[1]))) {
      fail(path.relative(root, f) + ' references missing ' + m[1]);
    }
  }
}

console.log('DOM ids used by scripts');
for (const [js, html] of [
  ['src/popup/popup.js', 'src/popup/popup.html'],
  ['src/options/options.js', 'src/options/options.html'],
  ['src/dashboard/dashboard.js', 'src/dashboard/dashboard.html']
]) {
  const src = fs.readFileSync(path.join(root, js), 'utf8');
  const doc = fs.readFileSync(path.join(root, html), 'utf8');
  const ids = new Set();
  let m;
  const idRe = /\$\('([A-Za-z0-9_]+)'\)|getElementById\('([A-Za-z0-9_]+)'\)/g;
  while ((m = idRe.exec(src))) ids.add(m[1] || m[2]);
  const present = new Set();
  const hRe = /id="([^"]+)"/g;
  while ((m = hRe.exec(doc))) present.add(m[1]);
  for (const id of ids) {
    if (!present.has(id)) fail(js + ' uses #' + id + ', absent from ' + path.basename(html));
  }
}

console.log('Message types');
const constants = fs.readFileSync(path.join(root, 'src/common/constants.js'), 'utf8');
const declared = new Set();
const msgBlock = /MSG:\s*\{([\s\S]*?)\n  \}/.exec(constants);
if (!msgBlock) fail('could not locate MSG block in constants.js');
else {
  let m;
  const kv = /([A-Z_]+):\s*'([^']+)'/g;
  while ((m = kv.exec(msgBlock[1]))) declared.add(m[1]);
}
const bg = fs.readFileSync(path.join(root, 'src/background/background.js'), 'utf8');
const handled = new Set();
let hm;
const hRe2 = /\[C\.MSG\.([A-Z_]+)\]\(/g;
while ((hm = hRe2.exec(bg))) handled.add(hm[1]);
for (const d of declared) {
  if (!handled.has(d)) fail('MSG.' + d + ' is declared but has no background handler');
}

// Every C.MSG.X referenced anywhere must be declared. (tools/ is excluded because
// this file contains the matching patterns themselves.)
const sourceFiles = files.filter(
  (f) => f.endsWith('.js') && !path.relative(root, f).startsWith('tools' + path.sep)
);
for (const f of sourceFiles) {
  const src = fs.readFileSync(f, 'utf8');
  let m;
  const useRe = /C\.MSG\.([A-Z_]+)/g;
  while ((m = useRe.exec(src))) {
    if (!declared.has(m[1])) fail(path.relative(root, f) + ' uses undeclared C.MSG.' + m[1]);
  }
  const rRe = /C\.REASON\.([A-Z_]+)/g;
  while ((m = rRe.exec(src))) {
    if (!new RegExp('\\b' + m[1] + ':').test(constants)) {
      fail(path.relative(root, f) + ' uses undeclared C.REASON.' + m[1]);
    }
  }
}

console.log(failures === 0 ? '\nAll static checks passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
