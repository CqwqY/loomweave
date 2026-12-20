// JS structure parser for the logic-graph view, built on acorn.
// The portable app ships no node_modules, so acorn is vendored as a single
// ESM file (scripts/sync-portable.mjs copies it to vendor-acorn/).
//
// Every extracted node carries exact [start, end) offsets and a line number,
// so the editor can jump to source and apply surgical edits without
// reformatting the user's code. This is a read-only structural view: the
// SourceFile writer applies edits back to those exact ranges.

import { parse } from '../vendor-acorn/acorn.mjs';

function parseAst(src) {
  return parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
}

function lineOf(src, pos) {
  let n = 1;
  for (let i = 0; i < pos; i++) if (src[i] === '\n') n++;
  return n;
}

function nodeType(n) {
  if (!n) return '';
  return n.type || '';
}

// A function node from acorn: FunctionDeclaration | FunctionExpression |
// ArrowFunctionExpression | ObjectMethod | ClassMethod.
function isFunction(n) {
  return !!n && ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod'].includes(n.type);
}

function fnName(n, fallbackIndex) {
  if (n.id && n.id.name) return n.id.name;
  if (n.key && (n.key.name || n.key.value)) return String(n.key.name || n.key.value);
  return `anon_${fallbackIndex}`;
}

function paramNames(params) {
  const out = [];
  for (const p of params || []) {
    if (p.type === 'Identifier') out.push(p.name);
    else if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') out.push(p.left.name);
    else if (p.type === 'RestElement' && p.argument.type === 'Identifier') out.push('...' + p.argument.name);
    else if (p.type === 'ObjectPattern') out.push('{' + p.properties.map((x) => (x.key && x.key.name) || '?').join(',') + '}');
    else if (p.type === 'ArrayPattern') out.push('[' + p.elements.map((x) => (x && x.name) || '?').join(',') + ']');
    else out.push('?');
  }
  return out;
}

// Extract all functions with their exact ranges. `end` for a declaration is
// the closing brace; for an expression it is the whole expression.
export function parseFunctions(src) {
  const ast = parseAst(src);
  const found = [];
  const seen = new Set();
  const visit = (n, parent) => {
    if (!n || typeof n !== 'object') return;
    if (isFunction(n) && n.body) {
      const start = n.start;
      const bodyStart = n.body.start;
      const key = start + ':' + bodyStart;
      if (!seen.has(key)) {
        seen.add(key);
        const isAnon = !(n.id && n.id.name) && !(n.key && (n.key.name || n.key.value));
        // Named variable assignment: const foo = () => {}
        let name = fnName(n, found.length);
        if (isAnon && parent) {
          if (parent.type === 'VariableDeclarator' && parent.id && parent.id.type === 'Identifier') name = parent.id.name;
          // acorn represents class methods as MethodDefinition and object
          // methods as Property, both wrapping a FunctionExpression.
          else if ((parent.type === 'MethodDefinition' || parent.type === 'Property') && parent.key && (parent.key.name || parent.key.value)) name = String(parent.key.name || parent.key.value);
        }
        found.push({
          id: name,
          name,
          params: paramNames(n.params),
          start,
          end: n.end,
          declEnd: n.body.type === 'BlockStatement' ? n.body.start : n.end,
          bodyStart: n.body.start,
          bodyEnd: n.body.end,
          line: lineOf(src, start),
          arrow: n.type === 'ArrowFunctionExpression',
          method: n.type === 'ObjectMethod' || n.type === 'ClassMethod',
          exprBody: n.body.type !== 'BlockStatement',
          // Exact editable span for two-way sync. Only spans we can safely
          // rewrite get one; everything else stays read-only.
          edit: (n.id && n.id.name)
            ? { key: 'name', label: '函数名', start: n.id.start, end: n.id.end, value: name }
            : (isAnon && parent && parent.type === 'VariableDeclarator' && parent.id && parent.id.type === 'Identifier')
              ? { key: 'name', label: '函数名', start: parent.id.start, end: parent.id.end, value: name }
              : null,
          ast: n
        });
      }
    }
    for (const k of Object.keys(n)) {
      if (k === 'ast' || k === 'loc' || k === 'range') continue;
      const v = n[k];
      if (Array.isArray(v)) for (const x of v) visit(x, n);
      else if (v && typeof v === 'object') visit(v, n);
    }
  };
  visit(ast, null);
  return found;
}

// Call sites inside [start,end). Returns { name, receiver, start, end, line }.
export function parseCalls(src, start, end, fn) {
  const out = [];
  const root = fn && fn.ast ? fn.ast : null;
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'CallExpression' && n.start >= start && n.start < end) {
      const c = n.callee;
      if (c && c.type === 'Identifier') out.push({ name: c.name, receiver: null, start: c.start, end: c.end, line: lineOf(src, c.start) });
      else if (c && c.type === 'MemberExpression' && c.property && c.property.type === 'Identifier' && !c.computed) {
        const recv = c.object && c.object.type === 'Identifier' ? c.object.name : null;
        out.push({ name: c.property.name, receiver: recv, start: c.property.start, end: c.property.end, line: lineOf(src, c.property.start) });
      }
    }
    for (const k of Object.keys(n)) {
      if (k === 'ast') continue;
      const v = n[k];
      if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(root || parseAst(src));
  // De-duplicate by offset.
  const seen = new Set();
  return out.filter((c) => { const k = c.start + ':' + c.end; if (seen.has(k)) return false; seen.add(k); return true; });
}

// Top-level statements of one function body, with exact ranges.
export function parseStatements(src, fn) {
  const body = fn.ast && fn.ast.body;
  if (!body || body.type !== 'BlockStatement') {
    // Expression-bodied arrow: one statement covering the expression.
    const expr = fn.ast && fn.ast.body;
    if (!expr) return [];
    return [{ id: `stmt_${fn.line}_0`, kind: 'expr', name: '表达式', condition: '', start: expr.start, end: expr.end, text: src.slice(expr.start, expr.end).trim(), line: fn.line, blockStart: null, blockEnd: null }];
  }
  return body.body.map((s, i) => {
    const kindMap = { IfStatement: 'if', ForStatement: 'for', ForInStatement: 'for', ForOfStatement: 'for', WhileStatement: 'while', DoWhileStatement: 'while', SwitchStatement: 'switch', ReturnStatement: 'return', ThrowStatement: 'throw', VariableDeclaration: 'decl', ExpressionStatement: 'expr', BreakStatement: 'break', ContinueStatement: 'continue', TryStatement: 'try', BlockStatement: 'block' };
    const kind = kindMap[s.type] || s.type.replace(/Statement$/, '').toLowerCase();
    let condition = '';
    if (s.test) condition = src.slice(s.test.start, s.test.end).trim();
    else if (s.left && s.right && (kind === 'for' || kind === 'forin' || kind === 'forof')) condition = src.slice(s.left.start, s.right.end).trim();
    let name = '';
    if (s.type === 'VariableDeclaration') name = s.declarations.map((d) => (d.id && d.id.name) || '?').join(',');
    else if (s.type === 'ExpressionStatement' && s.expression && s.expression.type === 'CallExpression') {
      const c = s.expression.callee;
      name = c && (c.name || (c.property && c.property.name)) || '';
    } else if (condition) name = kind;
    else name = kind;
    return {
      id: `stmt_${lineOf(src, s.start)}_${i}`,
      kind, name, condition,
      start: s.start, end: s.end,
      text: src.slice(s.start, s.end).trim(),
      line: lineOf(src, s.start),
      blockStart: s.consequent && s.consequent.type === 'BlockStatement' ? s.consequent.start : null,
      blockEnd: s.consequent && s.consequent.type === 'BlockStatement' ? s.consequent.end : null,
      // Only the test expression is safe to rewrite in place: replacing the
      // whole statement would lose formatting, comments and nested blocks.
      edit: s.test ? { key: 'condition', label: '条件', start: s.test.start, end: s.test.end, value: condition } : null,
      ast: s
    };
  });
}

// ---- graph builders ---------------------------------------------------------------------

export function buildFunctionGraph(src) {
  const fns = parseFunctions(src);
  const byName = new Map(fns.map((f) => [f.name, f.id]));
  const nodes = fns.map((f) => ({
    id: f.id, name: f.name, params: f.params, line: f.line,
    start: f.start, end: f.end, declEnd: f.declEnd,
    bodyStart: f.bodyStart, bodyEnd: f.bodyEnd,
    callCount: 0,
    edit: f.edit
  }));
  const edges = [];
  for (const f of fns) {
    const calls = parseCalls(src, f.bodyStart, f.bodyEnd, f);
    for (const c of calls) {
      const to = byName.get(c.name);
      if (to && to !== f.id) edges.push({ id: `call_${f.id}_${c.name}_${c.start}`, from: f.id, to, line: c.line, start: c.start, end: c.end });
    }
    const node = nodes.find((x) => x.id === f.id);
    if (node) node.callCount = calls.length;
  }
  return { nodes, edges, functions: fns };
}

export function buildStatementGraph(src, fn) {
  const stmts = parseStatements(src, fn);
  const fns = parseFunctions(src);
  const byName = new Map(fns.map((f) => [f.name, f.id]));
  const nodes = stmts.map(({ ast, ...rest }) => rest);
  const edges = [];
  for (const s of stmts) {
    const calls = parseCalls(src, s.start, s.end, fn);
    for (const c of calls) {
      const to = byName.get(c.name);
      if (to) edges.push({ id: `call_${s.id}_${c.name}_${c.start}`, from: s.id, to, line: c.line, start: c.start, end: c.end });
    }
  }
  return { nodes, edges };
}

// ---- source edits (used by the two-way sync) -------------------------------------------

// Apply a list of edits to source. Edits are { start, end, text }; they must not
// overlap. Applied right-to-left so earlier offsets stay valid.
export function applyEdits(src, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = src;
  let lastStart = Infinity;
  for (const e of sorted) {
    if (e.end > lastStart) throw new Error('overlapping edits');
    if (e.start < 0 || e.end > out.length || e.start > e.end) throw new Error('invalid edit range');
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
}

// Apply a single node edit. `node.edit` is produced by parseFunctions /
// parseStatements and pins the exact source span. Validates the replacement
// by re-parsing so a syntax error can never be written back.
export function writeNodeEdit(src, node, value) {
  if (!node || !node.edit) throw new Error('this node has no editable span');
  const e = node.edit;
  if (typeof value !== 'string' || !value.trim()) throw new Error('empty value');
  if (e.key === 'name' && !/^[$A-Za-z_][$\w]*$/.test(value)) throw new Error('invalid function name');
  const out = applyEdits(src, [{ start: e.start, end: e.end, text: value }]);
  // Syntax gate: refuse edits that break the file.
  try { parseAst(out); } catch (err) { throw new Error('edit would break syntax: ' + err.message); }
  return out;
}

// Rename a function: declaration id plus every call site with that name.
export function renameFunction(src, oldName, newName) {
  if (!/^[$A-Za-z_][$\w]*$/.test(newName)) throw new Error('invalid function name');
  const fns = parseFunctions(src);
  const f = fns.find((x) => x.name === oldName);
  if (!f) throw new Error('function not found: ' + oldName);
  const edits = [];
  const ast = parseAst(src);
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (isFunction(n) && n.id && n.id.name === oldName) edits.push({ start: n.id.start, end: n.id.end, text: newName });
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'Identifier' && n.callee.name === oldName) edits.push({ start: n.callee.start, end: n.callee.end, text: newName });
    for (const k of Object.keys(n)) {
      const v = n[k];
      if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(ast);
  return applyEdits(src, edits);
}
