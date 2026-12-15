// Static checks for the public page in docs/. No browser, no dependencies.
//   node scripts/test-site.mjs          check
//   node scripts/test-site.mjs --bake   rewrite docs/sheet.json and the sheet
//                                       facts in docs/index.html from the real
//                                       `stk outline docs/scene.js` (needs stk on PATH)
// Run --bake after every edit to docs/scene.js: the page shows that file on its
// sheet, and the inked lines are its outline.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const docs = path.join(repo, 'docs');
const read = name => fs.readFileSync(path.join(docs, name), 'utf8');
const lf = text => text.replace(/\r\n/g, '\n');
const THRESHOLD = 16 * 1024;

// ---- the file on the sheet ----
const source = lf(read('scene.js'));
const sourceLines = source.replace(/\n$/, '').split('\n');
const sourceBytes = Buffer.byteLength(source);
const facts = {
  bytes: sourceBytes,
  // KiB: bytes / 1024. (stk itself prints the same number with the label KB.)
  size: `${(sourceBytes / 1024).toFixed(1)} KiB`,
  lines: sourceLines.length,
  sha256: createHash('sha256').update(source).digest('hex'),
};

function stkOutline() {
  let out;
  try {
    out = execFileSync('stk', ['outline', 'docs/scene.js'], { cwd: repo, encoding: 'utf8' });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return lf(out).split('\n')
    .map(line => /^\s*(\d+)  (.*)$/.exec(line))
    .filter(Boolean)
    .map(match => ({ line: Number(match[1]), text: match[2] }));
}

const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const outlinePre = outline => outline
  .map(entry => `${String(entry.line).padStart(4)}  ${escapeHtml(entry.text)}`).join('\n');

if (process.argv.includes('--bake')) {
  const outline = stkOutline();
  assert(outline, 'stk is not on PATH: cannot bake the outline');
  assert(outline.length > 0, 'stk outline returned no entries');
  const sheet = {
    file: 'docs/scene.js', command: 'stk outline docs/scene.js', threshold_bytes: THRESHOLD,
    ...facts, outline,
  };
  fs.writeFileSync(path.join(docs, 'sheet.json'), JSON.stringify(sheet, null, 1) + '\n');
  let html = read('index.html');
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  html = lf(html)
    .replace(/(<!-- sheet:outline:start -->\n)[\s\S]*?(\n<!-- sheet:outline:end -->)/,
      (_, a, b) => `${a}<pre data-sheet="outline">${outlinePre(outline)}</pre>${b}`)
    .replace(/(<span data-sheet="size">)[^<]*/g, `$1${facts.size}`)
    .replace(/(<span data-sheet="lines">)[^<]*/g, `$1${facts.lines}`)
    .replace(/(<span data-sheet="marks">)[^<]*/g, `$1${outline.length}`)
    .replace(/(<b data-gauge-n>)[^<]*/g, `$1${Math.round((100 * outline.length) / facts.lines)}%`);
  fs.writeFileSync(path.join(docs, 'index.html'), html.replace(/\n/g, eol));
  console.log(`baked: ${facts.size}, ${facts.lines} lines, ${outline.length} outline entries`);
}

const html = lf(read('index.html'));
const app = read('app.js');
const css = read('styles.css');
const sheet = JSON.parse(read('sheet.json'));

// STK really clamps this file: code, over 16 KiB. And it is still a short one.
assert(sourceBytes > THRESHOLD, `docs/scene.js is ${sourceBytes} bytes: STK would pass it through`);
assert(sourceBytes < 32 * 1024, 'docs/scene.js is over 32 KB: the "short file" line in the limits is no longer true');
const longest = Math.max(...sourceLines.map(line => line.length));
const textCols = Number(/export const TEXT_COLS = (\d+)/.exec(source)[1]);
assert(longest <= textCols, `docs/scene.js has a line of ${longest} columns: the sheet is ${textCols} wide and would cut it`);
assert(!/[^\x00-\x7e]/.test(source), 'docs/scene.js must stay printable ASCII: the glyph atlas has nothing else');
assert.equal(sheet.sha256, facts.sha256, 'docs/scene.js changed since the bake: run node scripts/test-site.mjs --bake');
assert.equal(sheet.lines, facts.lines);
assert.equal(sheet.size, facts.size);
for (const entry of sheet.outline) {
  assert((sourceLines[entry.line - 1] || '').startsWith(entry.text),
    `outline entry ${entry.line} is not the start of that line in docs/scene.js`);
}
const live = stkOutline();
if (live) assert.deepEqual(sheet.outline, live, 'docs/sheet.json no longer matches `stk outline docs/scene.js`');
assert(html.includes(`<pre data-sheet="outline">${outlinePre(sheet.outline)}</pre>`), 'static sheet in index.html does not match sheet.json');
for (const [key, value] of [['size', facts.size], ['lines', String(facts.lines)], ['marks', String(sheet.outline.length)]]) {
  const shown = [...html.matchAll(new RegExp(`<span data-sheet="${key}">([^<]*)`, 'g'))].map(m => m[1]);
  assert(shown.length > 0 && shown.every(text => text === value), `index.html shows ${key} ${shown} but the file says ${value}`);
}

// ---- must-have content ----
for (const line of ['git clone https://github.com/ryanportfolio/STK.git', 'cd STK', 'cargo install --path .', 'stk init --auto']) {
  assert(html.includes(`${line}\n`) || html.includes(`${line}<`), `install line missing: ${line}`);
}
for (const href of [
  'https://github.com/ryanportfolio/STK',
  'https://github.com/ryanportfolio/STK/blob/main/docs/usage.md',
  'https://savetokens.tips/',
]) assert(html.includes(`href="${href}"`), `link missing: ${href}`);
for (const match of html.matchAll(/href="#([^"]+)"/g)) {
  assert(html.includes(`id="${match[1]}"`), `broken anchor: #${match[1]}`);
}
for (const hook of ['data-scene', 'data-scene-pause', 'data-fig="outline"', 'data-fig="kept-out"', 'data-fig="read-back"', 'data-caveat="bill"', 'data-scene-state="off"']) {
  assert(html.includes(hook), `hook missing: ${hook}`);
}
assert(/<section[^>]*id="install"/.test(html), 'the install section must carry id="install"');
const fig = name => new RegExp(`data-fig="${name}"[^>]*>([^<]*)`).exec(html)[1];
assert.equal(fig('outline'), '~96%');
assert.equal(fig('kept-out'), '~21%');
assert.equal(fig('read-back'), '7 of 10');
assert(/data-caveat="bill"[^>]*>[^<]*Nobody has measured STK's effect on the bill/.test(html), 'bill caveat wording');
for (const section of html.split(/<section/).slice(1)) {
  if (section.includes('data-fig=')) assert(/estimate/i.test(section), 'a figure without the word "estimate" in its section');
}

// ---- paths, third parties, banned figures ----
const files = fs.readdirSync(docs, { recursive: true }).map(String);
assert(!files.some(file => path.basename(file).startsWith('_')), 'a name starting with _ would be dropped by Jekyll');
assert(!fs.existsSync(path.join(docs, 'burn.js')), 'docs/burn.js should be gone');
for (const [name, text] of [['index.html', html], ['styles.css', css]]) {
  for (const match of text.matchAll(/(?:src|href)="([^"]*)"|url\(\s*["']?([^"')]+)/g)) {
    const url = match[1] ?? match[2];
    assert(!/^\/(?!\/)/.test(url), `${name}: root-absolute URL ${url}`);
    if (/^(?:[a-z]+:)?\/\//i.test(url)) {
      assert(match[0].startsWith('href') && !/rel="(?:stylesheet|preload|preconnect|icon)"/.test(text.slice(Math.max(0, match.index - 80), match.index)),
        `${name}: third-party resource ${url}`);
    } else if (!/^(?:#|data:)/.test(url)) {
      assert(fs.existsSync(path.join(docs, url.split(/[?#]/)[0])), `${name}: ${url} does not exist under docs/`);
    }
  }
}
assert(!/<script[^>]+src="(?:[a-z]+:)?\/\//i.test(html), 'third-party script');
const banned = /est_tokens|bytes_avoided|tokens? (?:avoided|saved)|bytes avoided|\d[\d,.]*\s*(?:[kKmM]\s+)?(?:tokens|MB|GB)\b/i;
for (const [name, text] of [['index.html', html.replace(/<[^>]+>/g, ' ')], ['app.js', app], ['stage.js', read('stage.js')]]) {
  const hit = banned.exec(text);
  assert(!hit, `${name}: raw count on a public page: "${hit && hit[0]}"`);
}
const gainPath = path.join(docs, 'data', 'gain.json');
if (fs.existsSync(gainPath)) {
  const gain = JSON.parse(fs.readFileSync(gainPath, 'utf8').replace(/^﻿/, ''));
  for (const key of ['outline', 'read_back']) {
    const value = gain[key];
    if (value) for (const k of Object.keys(value)) assert(!/token|bytes/i.test(k), `gain.json ${key}.${k}`);
  }
}

// ---- readings against gain.json states ----
const FIGS = ['outline', 'kept-out', 'read-back'];
async function render(response) {
  const nodes = new Map();
  const node = (selector, textContent) => {
    if (!nodes.has(selector)) nodes.set(selector, { textContent, hidden: true, classList: { add() {}, remove() {} }, addEventListener() {} });
    return nodes.get(selector);
  };
  for (const name of FIGS) node(`[data-fig="${name}"]`, fig(name));
  node('[data-sample="outline"]', '6,428');
  node('[data-sample="read-back"]', '1,537');
  node('[data-date="outline"]', '2026-12-15');
  node('[data-date="read-back"]', '2026-12-15');
  node('[data-short]', 'More than half');
  const document = {
    documentElement: { dataset: {} },
    querySelector: selector => nodes.get(selector) || null,
    querySelectorAll: selector => (nodes.has(selector) ? [nodes.get(selector)] : []),
  };
  const context = {
    document, navigator: {}, console: { warn() {} }, setTimeout, clearTimeout,
    fetch: async () => {
      if (response === 'fail') throw new Error('network');
      return { ok: response.status === 200, status: response.status, text: async () => response.body };
    },
  };
  vm.runInNewContext(app.replace(/import\(/g, 'Promise.reject('), context);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  const shown = Object.fromEntries([...nodes].map(([selector, n]) => [selector, n.textContent]));
  for (const text of Object.values(shown)) assert(!/NaN|undefined|(^|[^\d.])0%/.test(text), `bad reading: ${text}`);
  return { fig: name => shown[`[data-fig="${name}"]`], shown };
}
const ok = body => ({ status: 200, body: typeof body === 'string' ? body : JSON.stringify(body) });
const dated = async (label, response) => {
  const page = await render(response);
  assert.deepEqual(FIGS.map(page.fig), ['~96%', '~21%', '7 of 10'], `${label}: the dated values must stay`);
};

const full = await render(ok({
  generated_at: '2027-01-02T03:04:05Z',
  outline: { clamps: 1234, reduction_median: 0.5, under_32kb_share: 0.4 },
  read_back: { snapshot_date: '2027-01-01', clamps: 99, kept_out_mean: 0.3, read_most_back_share: 0.8 },
}));
assert.deepEqual(FIGS.map(full.fig), ['~50%', '~30%', '8 of 10']);
assert.equal(full.shown['[data-sample="outline"]'], '1,234');
assert.equal(full.shown['[data-date="outline"]'], '2027-01-02');
assert.equal(full.shown['[data-date="read-back"]'], '2027-01-01');
assert.equal(full.shown['[data-short]'], 'About 4 in 10');
const bom = await render(ok('﻿' + JSON.stringify({ generated_at: '2027-01-02T00:00:00Z', outline: { clamps: 10, reduction_median: 0.9 }, read_back: { snapshot_date: '2027-01-01', clamps: 5, kept_out_mean: 0.25, read_most_back_share: 0.61 } })));
assert.deepEqual(FIGS.map(bom.fig), ['~90%', '~25%', '6 of 10'], 'a UTF-8 BOM must not break the fetch');
const noReadBack = await render(ok({ generated_at: '2027-01-02T00:00:00Z', outline: { clamps: 10, reduction_median: 0.9 }, read_back: null }));
assert.deepEqual(FIGS.map(noReadBack.fig), ['~90%', '~21%', '7 of 10'], 'read_back null keeps the dated read-back values');
await dated('old shape', ok({ generated_at: '2026-12-01T00:00:00Z', stk: { clamps: 2, dup_hits: 0, days: [] } }));
await dated('odd values', ok({ outline: { reduction_median: 'x', clamps: -1 }, read_back: { kept_out_mean: 0, read_most_back_share: 7 } }));
// A block is replaced whole or not at all: a figure without its sample or date stays dated.
await dated('outline without a sample', ok({ generated_at: '2027-01-02T00:00:00Z', outline: { reduction_median: 0.5 } }));
await dated('read-back without a sample', ok({ read_back: { snapshot_date: '2027-01-01', kept_out_mean: 0.3, read_most_back_share: 0.8 } }));
// Zero is a real share of clamps.
{
  const page = await render(ok({ generated_at: '2027-01-02T00:00:00Z', outline: { clamps: 1, reduction_median: 0.9, under_32kb_share: 0 }, read_back: { snapshot_date: '2027-01-01', clamps: 3, kept_out_mean: 0.9, read_most_back_share: 0 } }));
  assert.equal(page.shown['[data-short]'], 'Almost none');
  assert.deepEqual(FIGS.map(page.fig), ['~90%', '~90%', '0 of 10']);
}
// The kept-out mean is not floored at zero: zero and small negatives are data.
for (const kept of [0, -0.02, 0.004]) {
  const page = await render(ok({ generated_at: '2027-01-02T00:00:00Z', outline: { clamps: 10, reduction_median: 0.9 }, read_back: { snapshot_date: '2027-01-01', clamps: 2000, kept_out_mean: kept, read_most_back_share: 0.9 } }));
  assert.deepEqual(FIGS.map(page.fig), ['~90%', 'none', '9 of 10'], `kept_out_mean ${kept}`);
  assert.equal(page.shown['[data-sample="read-back"]'], '2,000');
  assert.equal(page.shown['[data-date="read-back"]'], '2027-01-01');
}
// A read-back block with one unusable figure is left whole at its dated values.
const half = await render(ok({ generated_at: '2027-01-02T00:00:00Z', outline: { clamps: 10, reduction_median: 0.9 }, read_back: { snapshot_date: '2027-01-01', clamps: 2000, kept_out_mean: 0.3, read_most_back_share: 7 } }));
assert.deepEqual(FIGS.map(half.fig), ['~90%', '~21%', '7 of 10']);
assert.equal(half.shown['[data-sample="read-back"]'], '1,537', 'a rejected read-back block must keep its dated sample');
assert.equal(half.shown['[data-date="read-back"]'], '2026-12-15', 'a rejected read-back block must keep its dated date');
// So is one without a date: its figures would sit beside the old date.
for (const snapshot_date of ['', undefined]) {
  const page = await render(ok({ generated_at: '2027-01-02T00:00:00Z', outline: { clamps: 10, reduction_median: 0.9 }, read_back: { snapshot_date, clamps: 99, kept_out_mean: 0.3, read_most_back_share: 0.8 } }));
  assert.deepEqual(FIGS.map(page.fig), ['~90%', '~21%', '7 of 10'], 'read-back without a date keeps the dated block');
  assert.equal(page.shown['[data-sample="read-back"]'], '1,537');
}
await dated('not json', ok('<html>'));
await dated('404', { status: 404, body: 'not found' });
await dated('failed fetch', 'fail');

console.log(`PASS: sheet (${facts.size}, ${facts.lines} lines, ${sheet.outline.length} outline entries${live ? ', checked against stk' : ', stk not on PATH: baked outline only'}), must-haves, paths, banned figures, gain.json states`);
