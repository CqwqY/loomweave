// Unit tests for the acorn-backed code structure parser.
// Run: node test/codeparse.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseFunctions, parseCalls, parseStatements,
  buildFunctionGraph, buildStatementGraph, applyEdits, renameFunction, writeNodeEdit
} from '../src/codeparse.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('PASS', name); }
  catch (e) { console.log('FAIL', name, '-', e.message); process.exitCode = 1; }
}

const SRC = `
import { helper } from './x.js';
function alpha(a, b = 2) {
  const x = a + b;
  if (x > 1) { beta(x); }
  return helper(x);
}
function beta(v) { return v * 2; }
const gamma = (p) => { alpha(p, 3); };
const delta = q => q + 1;
class C { method(z) { return beta(z); } }
const obj = { run() { gamma(1); } };
// comment with function fake() {}
const s = "function nope() {}";
`;

test('parseFunctions finds declarations, arrows, methods; skips comments/strings', () => {
  const fns = parseFunctions(SRC);
  const names = fns.map((f) => f.name);
  for (const n of ['alpha', 'beta', 'gamma', 'delta', 'method', 'run']) assert.ok(names.includes(n), 'missing ' + n);
  assert.ok(!names.includes('fake'), 'comment parsed as function');
  assert.ok(!names.includes('nope'), 'string parsed as function');
  assert.equal(fns.filter((f) => f.name === 'alpha').length, 1, 'duplicate alpha');
});

test('function ranges are exact source slices', () => {
  const fn = parseFunctions(SRC).find((f) => f.name === 'beta');
  assert.equal(SRC.slice(fn.start, fn.end), 'function beta(v) { return v * 2; }');
  assert.equal(fn.line, 8);
  assert.deepEqual(fn.params, ['v']);
});

test('arrow with default param and destructuring', () => {
  const src = 'const f = ({a, b}, [c], ...rest) => a;';
  const fn = parseFunctions(src).find((f) => f.name === 'f');
  assert.ok(fn, 'arrow not found');
  assert.deepEqual(fn.params, ['{a,b}', '[c]', '...rest']);
});

test('parseCalls extracts local and member calls with offsets', () => {
  const fn = parseFunctions(SRC).find((f) => f.name === 'alpha');
  const calls = parseCalls(SRC, fn.bodyStart, fn.bodyEnd, fn);
  const names = calls.map((c) => c.name);
  assert.ok(names.includes('beta'), 'beta call missing');
  assert.ok(names.includes('helper'), 'helper call missing');
  const beta = calls.find((c) => c.name === 'beta');
  assert.equal(SRC.slice(beta.start, beta.end), 'beta');
  assert.equal(beta.line, 5);
});

test('buildFunctionGraph maps calls to function ids', () => {
  const g = buildFunctionGraph(SRC);
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.ok(ids.has('alpha') && ids.has('beta') && ids.has('gamma'));
  const e = g.edges.find((x) => x.from === 'alpha' && x.to === 'beta');
  assert.ok(e, 'alpha -> beta edge missing');
  assert.equal(e.line, 5);
  const ge = g.edges.find((x) => x.from === 'gamma' && x.to === 'alpha');
  assert.ok(ge, 'gamma -> alpha edge missing');
});

test('parseStatements splits if/return/decl with exact ranges', () => {
  const fn = parseFunctions(SRC).find((f) => f.name === 'alpha');
  const stmts = parseStatements(SRC, fn);
  assert.equal(stmts.length, 3);
  assert.equal(stmts[0].kind, 'decl');
  assert.equal(stmts[0].name, 'x');
  assert.equal(stmts[1].kind, 'if');
  assert.equal(stmts[1].condition, 'x > 1');
  assert.ok(stmts[1].text.startsWith('if (x > 1)'));
  assert.equal(stmts[2].kind, 'return');
  for (const s of stmts) assert.equal(SRC.slice(s.start, s.end), s.text, 'range mismatch for ' + s.kind);
});

test('buildStatementGraph links statement calls to functions', () => {
  const fn = parseFunctions(SRC).find((f) => f.name === 'alpha');
  const g = buildStatementGraph(SRC, fn);
  assert.ok(g.nodes.length >= 3);
  assert.ok(g.edges.some((e) => e.to === 'beta' && e.line === 5), 'if-statement beta call not linked');
});

test('applyEdits applies right-to-left and rejects overlaps', () => {
  assert.equal(applyEdits('abcdef', [{ start: 0, end: 1, text: 'X' }, { start: 4, end: 6, text: 'Y' }]), 'XbcdY');
  assert.throws(() => applyEdits('abcdef', [{ start: 0, end: 3, text: 'X' }, { start: 2, end: 4, text: 'Y' }]), /overlap/);
  assert.throws(() => applyEdits('abc', [{ start: 5, end: 6, text: 'X' }]), /invalid/);
});

test('renameFunction updates declaration and all call sites', () => {
  const out = renameFunction(SRC, 'beta', 'double');
  assert.ok(out.includes('function double(v)'), 'declaration not renamed');
  assert.ok(out.includes('double(x);'), 'call site not renamed');
  assert.ok(out.includes('return double(z);'), 'method call not renamed');
  assert.ok(!out.includes('beta('), 'old name remains');
  assert.throws(() => renameFunction(SRC, 'beta', '1bad'), /invalid/);
  assert.throws(() => renameFunction(SRC, 'nope', 'x'), /not found/);
});

test('real example project parses without false functions', () => {
  const src = fs.readFileSync(path.join(root, 'examples', 'three-starter', 'src', 'main.js'), 'utf8');
  const g = buildFunctionGraph(src);
  const names = g.nodes.map((n) => n.name);
  assert.ok(names.includes('mount'));
  assert.ok(names.includes('register'));
  assert.ok(names.includes('raycast'));
  assert.ok(!names.includes('if'), 'if misparsed as function');
  assert.ok(!names.includes('catch'), 'catch misparsed as function');
  assert.equal(g.nodes.filter((n) => n.name === 'mount').length, 1);
  const ray = g.functions.find((f) => f.name === 'raycast');
  const stmts = parseStatements(src, ray);
  assert.ok(stmts.length >= 4);
  assert.ok(stmts.some((s) => s.kind === 'return'));
});

test('writeNodeEdit rewrites only the function name span', () => {
  const g = buildFunctionGraph(SRC);
  const node = g.nodes.find((n) => n.name === 'beta');
  assert.ok(node.edit && node.edit.key === 'name');
  const out = writeNodeEdit(SRC, node, 'double');
  assert.ok(out.includes('function double(v)'));
  assert.ok(out.includes('beta(x);'), 'call sites untouched by span edit (use renameFunction for that)');
  assert.throws(() => writeNodeEdit(SRC, node, '1bad'), /invalid function name/);
  assert.throws(() => writeNodeEdit(SRC, node, ''), /empty value/);
});

test('writeNodeEdit rewrites an if condition without touching the block', () => {
  const fn = parseFunctions(SRC).find((f) => f.name === 'alpha');
  const g = buildStatementGraph(SRC, fn);
  const ifNode = g.nodes.find((n) => n.kind === 'if');
  assert.ok(ifNode.edit && ifNode.edit.key === 'condition');
  const out = writeNodeEdit(SRC, ifNode, 'x > 9');
  assert.ok(out.includes('if (x > 9) { beta(x); }'));
  assert.ok(out.includes('return helper(x);'));
});

test('writeNodeEdit refuses syntax-breaking edits', () => {
  const fn = parseFunctions(SRC).find((f) => f.name === 'alpha');
  const g = buildStatementGraph(SRC, fn);
  const ifNode = g.nodes.find((n) => n.kind === 'if');
  assert.throws(() => writeNodeEdit(SRC, ifNode, 'x > ('), /break syntax/);
});

console.log(`\n${passed} passed`);
