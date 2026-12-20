// JS structure parser for the code-graph view, built on acorn.
// The portable app ships no node_modules, so acorn is vendored as a single
// ESM file (scripts/sync-portable.mjs copies it to vendor-acorn/).
//
// Every extracted node carries exact [start, end) offsets and a line number,
// so the editor can jump to source and apply surgical edits without
// reformatting the user's code. This is a read-only structural view: the
// SourceFile writer applies edits back to those exact ranges.

import { parse } from '../vendor-acorn/acorn.mjs';
import { LEXICON, createLexicon } from './lexicon.js';

function parseAst(src) {
  return parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
}

// Comments in the file as { start, end, line, block, text }, in order.
function parseComments(src) {
  const out = [];
  parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, onComment: out, locations: true });
  for (const c of out) {
    c.line = c.loc.start.line;
    c.text = String(c.value || '').split('\n').map((l) => l.replace(/^\s*\*\s?/, '').trim()).filter(Boolean).join(' ');
  }
  return out;
}

// The comment that documents a node: the run of comment lines directly above
// it (same indentation or less, no blank line between) or a trailing comment
// on its own line. Returned as one line of text, or ''.
function leadingComment(src, node, comments) {
  if (!comments || !comments.length || !node) return '';
  const nodeLine = lineOf(src, node.start);
  const srcIndent = (pos) => { const ls = src.lastIndexOf('\n', pos - 1) + 1; return /^\s*/.exec(src.slice(ls, pos))[0].length; };
  const indent = srcIndent(node.start);
  // Walk comments backwards from the node's line, collecting a contiguous
  // block that ends on the line just above and is not indented deeper.
  const picked = [];
  let expect = nodeLine - 1;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    const endLine = lineOf(src, c.end);
    if (endLine > nodeLine) continue;
    if (endLine !== expect) { if (picked.length) break; if (endLine < expect - 1) break; continue; }
    if (srcIndent(c.start) > indent) { if (picked.length) break; continue; }
    if (!c.text) { if (picked.length) break; expect = endLine - 1; continue; }
    picked.unshift(c);
    expect = endLine - 1;
    if (c.line < endLine) break; // a multi-line block comment is one unit
  }
  const text = picked.map((c) => c.text).join(' ');
  return text.length > 160 ? text.slice(0, 157) + '...' : text;
}

function lineOf(src, pos) {
  let n = 1;
  for (let i = 0; i < pos; i++) if (src[i] === '\n') n++;
  return n;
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

// Generic AST walker: visits every node, passes the parent.
function walk(n, parent, visit) {
  if (!n || typeof n !== 'object') return;
  visit(n, parent);
  for (const k of Object.keys(n)) {
    if (k === 'ast' || k === 'loc' || k === 'range') continue;
    const v = n[k];
    if (Array.isArray(v)) for (const x of v) walk(x, n, visit);
    else if (v && typeof v === 'object') walk(v, n, visit);
  }
}

// Extract all functions with their exact ranges. `end` for a declaration is
// the closing brace; for an expression it is the whole expression.
export function parseFunctions(src) {
  const ast = parseAst(src);
  const found = [];
  const seen = new Set();
  walk(ast, null, (n, parent) => {
    if (!isFunction(n) || !n.body) return;
    const start = n.start;
    const bodyStart = n.body.start;
    const key = start + ':' + bodyStart;
    if (seen.has(key)) return;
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
    // A function that is the value of an object-literal property
    // ({ targets: () => enemies }) is a callback registered on that object,
    // not a named function of the module; class methods are real methods.
    const propValue = isAnon && parent && parent.type === 'Property' && parent.value === n;
    found.push({
      id: name,
      name,
      kind: propValue ? 'callback' : 'function',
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
  });
  return found;
}

// Call sites inside [start,end). Returns { name, receiver, start, end, line }.
export function parseCalls(src, start, end, fn) {
  const out = [];
  const root = fn && fn.ast ? fn.ast : null;
  walk(root || parseAst(src), null, (n) => {
    if (n.type !== 'CallExpression' || n.start < start || n.start >= end) return;
    const c = n.callee;
    if (c && c.type === 'Identifier') out.push({ name: c.name, receiver: null, start: c.start, end: c.end, line: lineOf(src, c.start) });
    else if (c && c.type === 'MemberExpression' && c.property && c.property.type === 'Identifier' && !c.computed) {
      const recv = c.object && c.object.type === 'Identifier' ? c.object.name : null;
      out.push({ name: c.property.name, receiver: recv, start: c.property.start, end: c.property.end, line: lineOf(src, c.property.start) });
    }
  });
  // De-duplicate by offset.
  const seen = new Set();
  return out.filter((c) => { const k = c.start + ':' + c.end; if (seen.has(k)) return false; seen.add(k); return true; });
}

// ---- statement -> control-flow graph ---------------------------------------------------

// How a statement is classified for the graph. `kind` drives colour and the
// branch ports; `label` is the short verb shown in the node header.
const STMT_KIND = {
  IfStatement: 'if', ForStatement: 'loop', ForInStatement: 'loop', ForOfStatement: 'loop', WhileStatement: 'loop', DoWhileStatement: 'loop',
  ReturnStatement: 'return', ThrowStatement: 'throw', BreakStatement: 'break', ContinueStatement: 'continue',
  VariableDeclaration: 'decl', ExpressionStatement: 'expr', SwitchStatement: 'switch', TryStatement: 'try', BlockStatement: 'block'
};
const KIND_LABEL = { if: '如果', loop: '重复', return: '返回', throw: '抛出', break: '跳出循环', continue: '下一轮', decl: '设', expr: '执行', switch: '分支', try: '尝试', block: '块' };

// ---- semantic translation ---------------------------------------------------------
// Turns a statement into a plain-language phrase with editable slots. The
// phrase is Chinese so it reads like a Scratch block ("直到 血量 = 0", "对
// 敌人 里的每一个 敌"), and each {n} slot maps to an exact source span the
// user can edit in place. Slots carry `kind` so the canvas can render a
// number / string / condition input.

// Translate an expression to a phrase, pushing editable leaves into slots.
// Returns a string that may contain {n} placeholders and \x01name\x01 marks
// around identifiers the lexicon could not translate (rendered dimmed).
function exprPhrase(n, src, slots, opts = {}) {
  if (!n) return '';
  const lex = opts.lex || LEXICON;
  const t = (x) => src.slice(x.start, x.end).trim();
  const sub = (x) => exprPhrase(x, src, slots, opts);
  const slot = (x, kind, label) => { slots.push({ start: x.start, end: x.end, value: t(x), kind, label }); return `{${slots.length - 1}}`; };
  // Identifier -> Chinese, or camel-split, or dimmed original.
  const ident = (name) => {
    const hit = lex.get(name);
    if (hit) return hit;
    const w = lex.words(name);
    if (w) return w;
    return `\x01${name}\x01`;
  };
  // Receiver of a member access, with known globals kept readable.
  const recv = (x) => {
    if (x.type === 'ThisExpression') return '自己';
    if (x.type === 'Identifier' && (x.name === 'Math' || x.name === 'JSON' || x.name === 'Object' || x.name === 'Array' || x.name === 'console' || x.name === 'document' || x.name === 'window' || x.name === 'THREE')) return x.name;
    return sub(x);
  };
  switch (n.type) {
    case 'Identifier': return ident(n.name);
    case 'Literal': {
      if (typeof n.value === 'string') return slot(n, 'string', '文本');
      if (typeof n.value === 'number') return slot(n, 'number', '数值');
      if (n.regex) return '/' + n.regex.pattern + '/' + n.regex.flags;
      return String(n.value);
    }
    case 'TemplateLiteral': {
      if (!n.expressions.length) return slot(n, 'string', '文本');
      let s = '';
      for (let i = 0; i < n.quasis.length; i++) { s += n.quasis[i].value.cooked; if (n.expressions[i]) s += '{' + sub(n.expressions[i]) + '}'; }
      return s;
    }
    case 'MemberExpression': {
      if (n.computed) {
        // arr[i] -> 第 i 个; obj[key] -> 的[key]
        if (n.object.type === 'Identifier' && n.property.type !== 'Literal') return `${sub(n.object)} 的第 ${sub(n.property)} 个`;
        return `${sub(n.object)} 的[${sub(n.property)}]`;
      }
      const obj = recv(n.object);
      const prop = n.property.name;
      // Qualified lookup first (Math.min, hud.showStart), then bare member.
      const recvText = src.slice(n.object.start, n.object.end);
      const q = lex.project.has(`${recvText}.${prop}`) ? lex.get(`${recvText}.${prop}`) : null;
      if (q) return q;
      // Special-case well-known globals so Math.min reads as a whole word.
      if (n.object.type === 'Identifier' && ['Math', 'JSON', 'Object', 'Array', 'console', 'document', 'window'].includes(n.object.name)) {
        const g = lex.get(`${n.object.name}.${prop}`);
        if (g) return g;
      }
      const m = lex.member(recvText, prop);
      if (m) {
        if (prop === 'length') return `${obj} 的长度`;
        // Single-letter axes and short props read better without 的.
        if (/^[xyzwrgb]$/.test(prop)) return `${obj}.${m}`;
        return `${obj} 的${m}`;
      }
      // Unknown property: translate the name alone (camel-split or dimmed).
      return `${obj}.${ident(prop)}`;
    }
    case 'ThisExpression': return '自己';
    case 'UnaryExpression': {
      const op = { '!': '非 ', '-': '-', '+': '', 'typeof': '类型 ', 'void': 'void ' }[n.operator] || n.operator + ' ';
      const arg = sub(n.argument);
      // Negative of a compound expression reads ambiguously without parens.
      const wrap = (n.operator === '-' || n.operator === '!') && !['Identifier', 'Literal', 'MemberExpression'].includes(n.argument.type);
      return op + (wrap ? `(${arg})` : arg);
    }
    case 'UpdateExpression': return `${sub(n.argument)} ${n.operator === '++' ? '加一' : '减一'}${n.prefix ? '（先）' : '（后）'}`;
    case 'BinaryExpression': case 'LogicalExpression': {
      const op = { '===': '=', '==': '≈', '!==': '≠', '!=': '≠', '<': '<', '>': '>', '<=': '≤', '>=': '≥', '+': '+', '-': '-', '*': '×', '/': '÷', '%': '取余', '**': '^', '&&': '并且', '||': '或者', '??': '否则' }[n.operator] || n.operator;
      // A ternary inside an arithmetic / comparison expression needs parens
      // or "a ? 1 : 0 - b" reads as "a ? 1 : (0 - b)".
      const wrap = (x) => (x.type === 'ConditionalExpression' ? `(${sub(x)})` : sub(x));
      return `${wrap(n.left)} ${op} ${wrap(n.right)}`;
    }
    case 'AssignmentExpression': {
      const op = { '=': '设为', '+=': '加上', '-=': '减去', '*=': '乘以', '/=': '除以', '%=': '取余', '**=': '^=' }[n.operator] || n.operator;
      return `把 ${sub(n.left)} ${op} ${sub(n.right)}`;
    }
    case 'CallExpression': {
      const c = n.callee;
      const args = (n.arguments || []).map((a) => sub(a)).join(', ');
      // foo(a) -> 词典名(a); obj.method(a) -> obj 的 动作(a) / 全限定名(a)
      if (c.type === 'Identifier') return `${ident(c.name)}(${args})`;
      if (c.type === 'MemberExpression' && !c.computed) {
        const recvText = src.slice(c.object.start, c.object.end);
        const q = lex.get(`${recvText}.${c.property.name}`);
        if (q) return `${q}(${args})`;
        const obj = recv(c.object);
        const m = lex.method(recvText, c.property.name);
        if (m) {
          // Three-style verbs (set/copy/add) read as "obj 的位置 设为(...)";
          // if the receiver already ends in 的X, drop the extra 的.
          if (m.style === 'of') return `${obj} ${m.text}(${args})`;
          // k.has(x) -> k 包含 x; this.foo(x) -> 自己 foo(x)
          if (c.object.type === 'ThisExpression') return `自己 ${m.text}(${args})`;
          return `${obj} ${m.text}(${args})`;
        }
        return `${obj}.${ident(c.property.name)}(${args})`;
      }
      return `${sub(c)}(${args})`;
    }
    case 'NewExpression': {
      const args = (n.arguments || []).map((a) => sub(a)).join(', ');
      const name = n.callee.type === 'Identifier' ? n.callee.name : (n.callee.property && n.callee.property.name) || '';
      const ctor = lex.ctor(name) || lex.ctor(src.slice(n.callee.start, n.callee.end));
      return `新建 ${ctor || ident(name || '对象')}(${args})`;
    }
    case 'ConditionalExpression': return `${sub(n.test)} ? ${sub(n.consequent)} : ${sub(n.alternate)}`;
    case 'ArrayExpression': return `[${n.elements.map((e) => (e ? sub(e) : '')).join(', ')}]`;
    case 'ObjectExpression': return n.properties.length ? `{${n.properties.map((p) => (p.type === 'SpreadElement' ? '...' + sub(p.argument) : `${p.key ? (p.key.name || p.key.value) : sub(p.value)}${p.value ? ': ' + sub(p.value) : ''}`)).join(', ')}}` : '{}';
    case 'ArrowFunctionExpression': case 'FunctionExpression': return '(函数)';
    case 'AwaitExpression': return `等待 ${sub(n.argument)}`;
    case 'SequenceExpression': return n.expressions.map((e) => sub(e)).join(', ');
    // for (const x of ys): the head declaration names the loop variable.
    case 'VariableDeclaration': return n.declarations.map((d) => (d.id.type === 'Identifier' ? d.id.name : sub(d.id))).join(', ');
    default: return t(n);
  }
}

// Phrase for one statement. Returns { text, slots } where text has {n} slots.
function semanticPhrase(src, s, lex) {
  const slots = [];
  const t = (x) => src.slice(x.start, x.end).trim();
  const sub = (x) => exprPhrase(x, src, slots, { lex });
  switch (s.type) {
    case 'IfStatement': return { text: `如果 ${condSlot(s.test, src, slots, lex)}`, slots };
    case 'WhileStatement': return { text: `当 ${condSlot(s.test, src, slots, lex)} 时 重复`, slots };
    case 'DoWhileStatement': return { text: `重复 … 直到 ${condSlot(s.test, src, slots, lex)}`, slots };
    case 'ForOfStatement': return { text: `对 ${sub(s.right)} 里的每一个 ${sub(s.left)} 重复`, slots };
    case 'ForInStatement': return { text: `对 ${sub(s.right)} 里的每个键 ${sub(s.left)} 重复`, slots };
    case 'ForStatement': {
      const init = s.init ? sub(s.init) : '无';
      const test = s.test ? condSlot(s.test, src, slots, lex) : '一直';
      const upd = s.update ? sub(s.update) : '无';
      return { text: `从 ${init} 开始，当 ${test} 时重复，每轮 ${upd}`, slots };
    }
    case 'ReturnStatement': return { text: s.argument ? `返回 ${sub(s.argument)}` : '返回', slots };
    case 'ThrowStatement': return { text: `抛出错误 ${sub(s.argument)}`, slots };
    case 'BreakStatement': return { text: s.label ? `跳出 ${s.label.name}` : '跳出循环', slots };
    case 'ContinueStatement': return { text: s.label ? `跳到 ${s.label.name} 下一轮` : '进入下一轮', slots };
    case 'VariableDeclaration': {
      const kw = '设';
      const decls = s.declarations.map((d) => {
        const name = d.id.type === 'Identifier' ? d.id.name : sub(d.id);
        if (!d.init) return `${kw} ${name}`;
        // An array / object literal is one editable value, not a dozen number
        // chips: "设 出生点 = [[-15, -15], ...]" with one box for the list.
        if (d.init.type === 'ArrayExpression' || d.init.type === 'ObjectExpression') {
          const v = src.slice(d.init.start, d.init.end);
          slots.push({ start: d.init.start, end: d.init.end, value: v.trim(), kind: 'value', label: '值' });
          return `${kw} ${name} = {${slots.length - 1}}`;
        }
        return `${kw} ${name} = ${sub(d.init)}`;
      });
      return { text: decls.join('; '), slots };
    }
    case 'ExpressionStatement': return { text: sub(s.expression) + '', slots };
    case 'SwitchStatement': return { text: `看 ${sub(s.discriminant)} 是哪种情况`, slots };
    case 'TryStatement': return { text: '尝试执行', slots };
    case 'EmptyStatement': return { text: '（空）', slots };
    // A class at module level is a type definition, not a step; its methods
    // are function nodes of their own, so the body is not repeated here.
    case 'ClassDeclaration': return { text: `定义类 ${s.id ? s.id.name : '（匿名）'}${s.superClass ? ' 继承 ' + sub(s.superClass) : ''}`, slots };
    default: return { text: t(s), slots };
  }
}
// Whole expression as one editable slot (conditions). The slot's `value` is
// the raw source (what gets written back); `hint` is the translated phrase
// shown as the label so the user reads "非 自己.enabled" but edits the code.
function condSlot(x, src, slots, lex) {
  // The hint is the condition translated with literals spelled out, so the
  // user reads "血量 ≤ 0" while the input box holds the raw expression.
  const inner = [];
  let hint = '';
  try { hint = exprPhrase(x, src, inner, { lex }); } catch { hint = ''; }
  hint = hint.replace(/\{(\d+)\}/g, (_, i) => (inner[Number(i)]?.value ?? ''));
  slots.push({ start: x.start, end: x.end, value: src.slice(x.start, x.end).trim(), kind: 'condition', label: '条件', hint });
  return `{${slots.length - 1}}`;
}

function stmtKind(s) { return STMT_KIND[s.type] || (s.type || '').replace(/Statement$/, '').toLowerCase() || 'stmt'; }
function isExit(s) { return s && (s.type === 'ReturnStatement' || s.type === 'ThrowStatement'); }
function isJump(s) { return s && (s.type === 'BreakStatement' || s.type === 'ContinueStatement'); }
function isLoop(s) { return s && STMT_KIND[s.type] === 'loop'; }
function isBranch(s) { return s && (s.type === 'IfStatement' || s.type === 'SwitchStatement' || s.type === 'TryStatement'); }
function bodyList(s) { return !s ? [] : Array.isArray(s) ? s : s.type === 'BlockStatement' ? s.body : [s]; }

// Human-readable header for a node: the statement's own code with its body
// stripped ("if (x > 1)", "for (const a of b)"), so the header says what the
// line decides and the body lives in the child nodes.
function headText(src, s) {
  const t = (n) => src.slice(n.start, n.end).trim();
  const clip = (str) => { const one = str.replace(/\s+/g, ' '); return one.length > 90 ? one.slice(0, 87) + '...' : one; };
  const out = (() => { switch (s.type) {
    case 'IfStatement': return `if (${t(s.test)})`;
    case 'ForStatement': return `for (${s.init ? t(s.init) : ''}; ${s.test ? t(s.test) : ''}; ${s.update ? t(s.update) : ''})`;
    case 'ForInStatement': return `for (${t(s.left)} in ${t(s.right)})`;
    case 'ForOfStatement': return `for (${t(s.left)} of ${t(s.right)})`;
    case 'WhileStatement': return `while (${t(s.test)})`;
    case 'DoWhileStatement': return `do ... while (${t(s.test)})`;
    case 'ReturnStatement': return 'return' + (s.argument ? ' ' + t(s.argument) : '') + ';';
    case 'ThrowStatement': return `throw ${t(s.argument)};`;
    case 'BreakStatement': return 'break' + (s.label ? ' ' + s.label.name : '') + ';';
    case 'ContinueStatement': return 'continue' + (s.label ? ' ' + s.label.name : '') + ';';
    case 'VariableDeclaration': return src.slice(s.start, s.end).trim().replace(/\s+/g, ' ');
    case 'ExpressionStatement': {
      const e = s.expression;
      if (e.type === 'CallExpression') {
        const c = e.callee;
        const name = c.type === 'Identifier' ? c.name : (c.property && (c.property.name || c.property.value)) || '?';
        const recv = c.object && c.object.type === 'Identifier' ? c.object.name + '.' : '';
        return recv + name + '(' + (e.arguments || []).map(t).join(', ') + ');';
      }
      if (e.type === 'AssignmentExpression') return `${t(e.left)} ${e.operator} ${t(e.right)};`;
      if (e.type === 'AwaitExpression') return `await ${t(e.argument)};`;
      if (e.type === 'UpdateExpression') return t(e) + ';';
      return t(e) + ';';
    }
    case 'SwitchStatement': return `switch (${t(s.discriminant)})`;
    case 'TryStatement': return 'try';
    case 'BlockStatement': return '{ ... }';
    default: return src.slice(s.start, Math.min(s.end, s.start + 80)).trim().replace(/\s+/g, ' ');
  }
  })();
  return clip(out);
}

// Build the control-flow graph of one function body.
//
// Every statement becomes a node. Compound statements (if / loop / switch /
// try) are expanded recursively, so nested blocks show their statements too;
// each node records `depth` so the layout can indent them under their parent.
//
// Edge kinds:
//   next    - sequential fall-through (from the previous reachable statement)
//   branch  - if: true / false; switch: one per case; try: catch
//   body    - loop / try: into the body
//   back    - last statement of a loop body back to the loop header
//   exit    - loop / switch: control leaves the construct (to what follows it)
//   jump    - break (to after the enclosing construct) / continue (to the loop header)
//   call    - a call site inside this statement to another function in the file
//
// Pass 1 assigns ids to every statement (so "the next statement" is known
// before pass 2 wires edges). Pass 2 lowers each statement with three pieces
// of context: the id of what follows it, and the enclosing loop / breakable
// construct for jumps.
export function buildControlFlow(src, fn, opts = {}) {
  const lex = opts.lex || LEXICON;
  const body = fn.ast && fn.ast.body;
  const nodes = [];
  const edges = [];
  const fns = parseFunctions(src);
  const comments = parseComments(src);
  const stmtComments = new Map(); // ast statement -> its leading comment
  const byName = new Map(fns.map((f) => [f.name, f.id]));
  const idOf = new Map();       // ast node -> graph id
  const parentOf = new Map();   // ast node -> parent ast node
  const order = [];             // all statements in source order
  let seq = 0;

  // Pass 1: ids + parents for every statement, depth-first. The function
  // body itself gets no node (it is the graph, not a statement in it).
  // `else if` chains stay flat: an alternate that is itself an IfStatement
  // is treated as a sibling of the outer if (same depth), not as a child.
  (function assign(s, parent) {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s)) { for (const x of s) assign(x, parent); return; }
    if (!s.type) return;
    if (parent) parentOf.set(s, parent);
    const isRootBlock = s.type === 'BlockStatement' && !parent;
    if (!isRootBlock) { idOf.set(s, `s${seq++}`); order.push(s); }
    const kids = [];
    if (s.type === 'IfStatement') {
      kids.push(bodyList(s.consequent));
      if (s.alternate && s.alternate.type !== 'IfStatement') kids.push(bodyList(s.alternate));
      // else-if: the alternate is lowered as a sibling, see pass 2.
      if (s.alternate && s.alternate.type === 'IfStatement') { parentOf.set(s.alternate, parent); assign(s.alternate, parent); }
    }
    else if (isLoop(s)) kids.push(bodyList(s.body));
    else if (s.type === 'SwitchStatement') for (const c of s.cases || []) kids.push(c.consequent || []);
    else if (s.type === 'TryStatement') { kids.push(bodyList(s.block)); for (const h of s.handlers || []) kids.push(bodyList(h.body)); if (s.finalizer) kids.push(bodyList(s.finalizer)); }
    else if (s.type === 'BlockStatement') kids.push(s.body);
    for (const k of kids) assign(k, s);
  })(body, null);

  // The statement that follows `s` in control flow: next sibling in its
  // parent's list, else whatever follows the parent (recursively).
  function nextOf(s) {
    let cur = s;
    while (cur) {
      const p = parentOf.get(cur);
      if (!p) return null;
      // Find cur's index in p's statement list(s).
      const lists = p.type === 'IfStatement' ? [bodyList(p.consequent), p.alternate ? bodyList(p.alternate) : []]
        : isLoop(p) ? [bodyList(p.body)]
          : p.type === 'SwitchStatement' ? (p.cases || []).map((c) => c.consequent || [])
            : p.type === 'TryStatement' ? [bodyList(p.block), ...(p.handlers || []).map((h) => bodyList(h.body)), p.finalizer ? bodyList(p.finalizer) : []]
              : p.type === 'BlockStatement' ? [p.body] : [];
      for (const l of lists) {
        const i = l.indexOf(cur);
        if (i >= 0 && i + 1 < l.length) {
          // Next sibling: skip bare blocks by descending into them.
          let n = l[i + 1];
          while (n && n.type === 'BlockStatement' && n.body.length) n = n.body[0];
          return n && idOf.has(n) ? n : null;
        }
      }
      cur = p; // end of this list: continue after the parent construct
    }
    return null;
  }

  // Enclosing loop / breakable construct of a statement.
  function enclosing(s, pred) {
    let cur = s;
    while (cur) { const p = parentOf.get(cur); if (!p) return null; if (pred(p)) return p; cur = p; }
    return null;
  }

  const E = (fromAst, toAst, kind, label) => {
    const from = idOf.get(fromAst), to = toAst ? idOf.get(toAst) : null;
    if (!from || !to || from === to) return;
    if (edges.some((e) => e.from === from && e.to === to && e.kind === kind)) return;
    edges.push({ id: `e${edges.length}_${from}_${kind}_${to}`, from, to, kind, label: label || '' });
  };

  // "Where control goes after s finishes normally": for a plain statement
  // that is nextOf(s); for a compound one, nextOf(s) is reached from the
  // tails of its arms, which lower() wires.
  const tailOf = (s) => {
    // Last statement inside s that control can fall out of.
    if (s.type === 'IfStatement') {
      if (s.alternate) return tailOf(s.alternate);
      return null; // no else: falls through from the header too (handled as branch false)
    }
    if (isLoop(s) || s.type === 'SwitchStatement' || s.type === 'TryStatement') return null;
    if (s.type === 'BlockStatement') return s.body.length ? tailOf(s.body[s.body.length - 1]) : s;
    return s;
  };
  // All statements inside s from which control can fall through to "after s".
  function fallTails(s) {
    if (s.type === 'BlockStatement') { if (!s.body.length) return [s]; const t = fallTails(s.body[s.body.length - 1]); return t.length ? t : []; }
    if (isExit(s) || isJump(s)) return [];
    if (s.type === 'IfStatement') {
      const out = [];
      const a = s.consequent ? fallTails(s.consequent) : [];
      out.push(...(a.length ? a : [s]));
      if (s.alternate) { const b = fallTails(s.alternate); out.push(...b); }
      return out;
    }
    if (isLoop(s)) return []; // a loop never falls through from inside; its exit edge is from the header
    if (s.type === 'SwitchStatement' || s.type === 'TryStatement') return []; // exit edge is from the header
    return [s];
  }

  // Pass 2: nodes + edges.
  // A call is attributed to the innermost statement that contains it, so a
  // call inside an if body hangs off that body statement, not off the if.
  const ownsCall = new Map(); // call start offset -> statement
  for (const s of order) {
    const list = parseCalls(src, s.start, s.end, fn);
    for (const c of list) {
      const cur = ownsCall.get(c.start);
      if (!cur || (s.end - s.start) < (cur.end - cur.start)) ownsCall.set(c.start, s);
    }
  }
  for (const s of order) {
    const id = idOf.get(s);
    const kind = stmtKind(s);
    // The comment just above this statement (if any) explains the step.
    stmtComments.set(s, leadingComment(src, s, comments));
    const calls = parseCalls(src, s.start, s.end, fn).filter((c) => byName.has(c.name) && byName.get(c.name) !== fn.id && ownsCall.get(c.start) === s);
    // depth = number of enclosing compound statements
    let depth = 0; for (let p = parentOf.get(s); p; p = parentOf.get(p)) if (isBranch(p) || isLoop(p)) depth++;
    // Editable spans: the test expression of a condition, plus every numeric
    // and string literal directly inside this statement (but not inside a
    // nested statement, which owns its own literals). Each span is exact, so
    // the editor rewrites the file without touching anything else.
    const edits = [];
    if (s.test) edits.push({ key: 'condition', label: '条件', start: s.test.start, end: s.test.end, value: src.slice(s.test.start, s.test.end).trim() });
    // Literals whose nearest enclosing statement is s (nested statements own theirs).
    const literalOf = new Map();
    (function scan(n, owner) {
      if (!n || typeof n !== 'object') return;
      if (idOf.has(n)) owner = n;
      if (n.type === 'Literal' && (typeof n.value === 'number' || typeof n.value === 'string')) literalOf.set(n, owner);
      if (n.type === 'TemplateLiteral' && n.expressions.length === 0) literalOf.set(n, owner);
      for (const k of Object.keys(n)) {
        if (k === 'ast' || k === 'loc' || k === 'range') continue;
        const v = n[k];
        if (Array.isArray(v)) for (const x of v) scan(x, owner);
        else if (v && typeof v === 'object') scan(v, owner);
      }
    })(s, s);
    for (const [n, owner] of literalOf) {
      if (owner !== s) continue;
      const isNum = n.type === 'Literal' && typeof n.value === 'number';
      edits.push({ key: `lit_${n.start}`, label: isNum ? '数值' : '字符串', start: n.start, end: n.end, value: src.slice(n.start, n.end) });
    }
    // Semantic phrase: plain-language header with {n} slots that index into
    // `slots` (exact spans). Falls back to the raw header if translation
    // bails out on an exotic node.
    let phrase = null, slots = [];
    try { const r = semanticPhrase(src, s, lex); phrase = r.text; slots = r.slots; } catch (e) { phrase = null; if (process.env.LW_PHRASE_DEBUG) console.error('phrase fail', s.type, e.message); }
    nodes.push({
      id, kind, label: KIND_LABEL[kind] || kind, header: headText(src, s),
      phrase, slots,
      text: src.slice(s.start, s.end).trim(),
      line: lineOf(src, s.start),
      start: s.start, end: s.end, depth,
      comment: stmtComments.get(s) || '',
      calls: calls.map((c) => ({ name: c.name, receiver: c.receiver })),
      edits,
      edit: edits[0] || null
    });
    const after = nextOf(s);
    if (s.type === 'IfStatement') {
      E(s, firstOf(s.consequent), 'branch', 'true');
      if (s.alternate) E(s, firstOf(s.alternate), 'branch', 'false');
      else E(s, after, 'branch', 'false');
      for (const t of fallTails(s)) if (t !== s) E(t, after, 'next', '');
    } else if (isLoop(s)) {
      E(s, firstOf(s.body), 'body', '循环体');
      const last = lastOf(s.body);
      if (last && !isExit(last) && !isJump(last)) E(last, s, 'back', '下一轮');
      E(s, after, 'exit', '退出');
    } else if (s.type === 'SwitchStatement') {
      for (const c of s.cases || []) E(s, firstOf(c.consequent), 'branch', c.test ? 'case ' + src.slice(c.test.start, c.test.end).trim() : 'default');
      E(s, after, 'exit', '退出');
    } else if (s.type === 'TryStatement') {
      E(s, firstOf(s.block), 'body', 'try');
      for (const h of s.handlers || []) E(s, firstOf(h.body), 'branch', 'catch');
      if (s.finalizer) E(s, firstOf(s.finalizer), 'exit', 'finally');
    } else if (isExit(s)) {
      // end of flow
    } else if (s.type === 'BreakStatement') {
      const target = enclosing(s, (p) => isLoop(p) || p.type === 'SwitchStatement');
      E(s, target ? nextOf(target) : null, 'jump', 'break');
    } else if (s.type === 'ContinueStatement') {
      const target = enclosing(s, isLoop);
      E(s, target, 'jump', 'continue');
    } else {
      E(s, after, 'next', '');
    }
  }
  // firstOf(x): first statement control reaches when entering x (descends bare blocks).
  function firstOf(x) {
    if (!x) return null;
    if (Array.isArray(x)) x = x[0];
    if (!x) return null;
    if (x.type === 'BlockStatement') return x.body.length ? firstOf(x.body[0]) : null;
    return idOf.has(x) ? x : null;
  }
  function lastOf(x) {
    if (!x) return null;
    if (Array.isArray(x)) x = x[x.length - 1];
    if (!x) return null;
    if (x.type === 'BlockStatement') return x.body.length ? lastOf(x.body[x.body.length - 1]) : null;
    return idOf.has(x) ? x : null;
  }

  // Call edges from a statement to a function node (rendered differently).
  for (const n of nodes) for (const c of n.calls) edges.push({ id: `call_${n.id}_${c.name}`, from: n.id, to: `fn:${c.name}`, kind: 'call', label: c.receiver ? `${c.receiver}.${c.name}` : c.name });

  return { nodes, edges };
}


// ---- graph builders ---------------------------------------------------------------------

// Build the file-level graph. Two kinds of nodes:
//   - entry   : top-level statements and exported functions, in source order.
//               This is "where the program starts": module body first, then
//               the functions it hands to the host (mount / main / default).
//   - function: named functions declared anywhere, linked by calls.
// Anonymous callbacks (arrow functions passed to addEventListener / then /
// setAnimationLoop) are NOT nodes of their own; they hang off the statement
// that registers them as `callbacks` so the flow reads "当 resize 时 -> ...".
export function buildFunctionGraph(src, { lex = LEXICON } = {}) {
  const ast = parseAst(src);
  const fns = parseFunctions(src);
  const comments = parseComments(src);
  const byName = new Map(fns.map((f) => [f.name, f]));
  const nodes = [];
  const edges = [];

  // Named functions only (anon_N and object-property callbacks are not
  // nodes of their own; see collectCallbacks).
  const named = fns.filter((f) => f.kind !== 'callback' && !/^anon_\d+$/.test(f.name));
  const fnNodes = new Map();
  for (const f of named) {
    const exported = ast.body.some((s) => s.type === 'ExportNamedDeclaration' && s.declaration && s.declaration.start === f.start)
      || ast.body.some((s) => s.type === 'ExportDefaultDeclaration' && s.declaration && s.declaration.start === f.start);
    const n = {
      id: f.id, kind: 'function', name: f.name, params: f.params, line: f.line,
      start: f.start, end: f.end, declEnd: f.declEnd, bodyStart: f.bodyStart, bodyEnd: f.bodyEnd,
      callCount: 0, calledBy: 0, exported, edit: f.edit, callbacks: [],
      label: exported ? '函数 · 导出' : '函数', _fn: f,
      comment: leadingComment(src, f.ast, comments),
      // Reading name: the identifier translated (dictionary / camel-split),
      // so resetRound reads "重置回合"; null when nothing translates.
      reading: null,
    };
    { const r = lex.words(f.name) || lex.get(f.name); n.reading = r || null; }
    // Callbacks registered inside this function's body (not nested in a named
    // function) hang off it, same as top-level statements. Only those with a
    // readable trigger: an inline arrow passed to map / sort has none and
    // would just be noise on a long function.
    n.callbacks = collectCallbacks(f.ast.body, src, lex, fns)
      .filter((c) => c.start > f.bodyStart && c.end < f.bodyEnd && c.trigger && !/^(每个|保留满足)$/.test(c.trigger));
    nodes.push(n);
    fnNodes.set(f, n);
  }

  // Top-level statements (module body), excluding the function declarations
  // themselves, imports/exports of them, and the bare `export {}` lines.
  const fnStarts = new Set(fns.map((f) => f.start));
  const fnEnds = new Set(fns.map((f) => f.end));
  const topNodes = [];
  for (const s of ast.body) {
    const isFnDecl = s.type === 'FunctionDeclaration' || (s.type === 'ExportNamedDeclaration' && s.declaration?.type === 'FunctionDeclaration') || (s.type === 'ExportDefaultDeclaration' && /Function/.test(s.declaration?.type || ''));
    if (isFnDecl) continue;
    if (s.type === 'ImportDeclaration') continue;
    if (s.type === 'ExportNamedDeclaration' && !s.declaration) continue; // export { THREE }
    // const foo = () => {} / export default function () {} already appear as
    // a function node; do not list the declaration a second time.
    const decl = s.declaration || s;
    if (decl.type === 'VariableDeclaration' && fnStarts.has(decl.declarations[0]?.init?.start)) continue;
    const start = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? (s.declaration?.start ?? s.start) : s.start;
    const end = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? (s.declaration?.end ?? s.end) : s.end;
    const text = src.slice(start, end).trim();
    let phrase = null, slots = [];
    try { const r = semanticPhrase(src, s, lex); phrase = r.text; slots = r.slots; } catch { phrase = null; }
    const id = `top_${start}`;
    const node = {
      id, kind: 'top', name: text.split('\n')[0].slice(0, 40), phrase, slots, text,
      line: lineOf(src, start), start, end, depth: 0,
      callCount: 0, calledBy: 0, exported: false, edit: null, callbacks: [],
      comment: leadingComment(src, { start }, comments),
      label: s.type === 'ExportNamedDeclaration' ? '导出' : s.type === 'ExportDefaultDeclaration' ? '默认导出' : s.type === 'VariableDeclaration' ? '设' : s.type === 'IfStatement' ? '如果' : s.type === 'ExpressionStatement' ? '执行' : s.type,
    };
    // Anonymous callbacks registered by this statement.
    node.callbacks = collectCallbacks(s, src, lex, fns);
    nodes.push(node);
    topNodes.push(node);
  }

  // Edges: top-level flow (next), calls (top -> function, function -> function).
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (let i = 0; i < topNodes.length - 1; i++) {
    // A top-level statement ending in an unconditional return / throw stops flow.
    if (/^(return|throw)\b/.test(topNodes[i].text)) continue;
    edges.push({ id: `top_${i}`, from: topNodes[i].id, to: topNodes[i + 1].id, kind: 'next', label: '' });
  }
  // Every identifier a function's parameters bind (incl. destructuring and
  // defaults), so a call to a shadowed name is not mistaken for recursion.
  const boundNames = (fn) => {
    const out = new Set();
    for (const p of fn.ast?.params || []) walk(p, null, (n) => { if (n.type === 'Identifier') out.add(n.name); });
    return out;
  };
  const addCalls = (fromNode, fromStart, fromEnd) => {
    const calls = parseCalls(src, fromStart, fromEnd, null);
    const seen = new Set();
    // A parameter that shadows a function name (mount({ mount })) makes the
    // call inside the body refer to the parameter, not to this function.
    const shadowed = fromNode._fn ? boundNames(fromNode._fn) : new Set();
    for (const c of calls) {
      const f = byName.get(c.name);
      if (!f || !fnNodes.has(f) || (f.start >= fromStart && f.end <= fromEnd)) continue; // self / nested decl
      if (shadowed.has(c.name)) continue;
      const to = fnNodes.get(f).id;
      if (seen.has(to)) continue;
      seen.add(to);
      edges.push({ id: `call_${fromNode.id}_${c.name}_${c.start}`, from: fromNode.id, to, line: c.line, start: c.start, end: c.end, kind: 'call', label: c.receiver ? `${c.receiver}.${c.name}` : c.name });
      byId.get(to).calledBy++;
    }
    fromNode.callCount = seen.size;
  };
  for (const n of nodes) {
    if (n.kind === 'top') addCalls(n, n.start, n.end);
    else addCalls(n, n.bodyStart, n.bodyEnd);
    delete n._fn;
  }
  // Where the program starts: the first top-level statement that is not a
  // bare declaration (imports / constants only set things up). If every top
  // statement is a declaration (a library module), there is no entry and the
  // view just lists what the module exports.
  const entry = topNodes.find((n) => !/^(const|let|var|export\s*\{)/.test(n.text) && n.callCount > 0)
    || topNodes.find((n) => !/^(const|let|var|export\s*\{)/.test(n.text))
    || null;
  if (entry) entry.isEntry = true;
  topNodes.forEach((n, i) => { n.order = i; });
  return { nodes, edges, functions: fns, top: topNodes, entry };
}

// Anonymous functions inside statement `s` (not nested inside another named
// function): each becomes { name, phrase, line, start, end, trigger }.
function collectCallbacks(s, src, lex, allFns) {
  const out = [];
  const fns = allFns || parseFunctions(src);
  walk(s, null, (n, parent) => {
    if (!isFunction(n) || !n.body) return;
    const isNamed = (n.id && n.id.name) || (n.key && (n.key.name || n.key.value));
    if (isNamed) return;
    const f = fns.find((x) => x.start === n.start && x.bodyStart === n.body.start);
    // const foo = () => {} is a named function node, not a callback.
    if (f && f.kind !== 'callback' && !/^anon_\d+$/.test(f.name)) return;
    // Trigger: the event name passed next to the callback, if any.
    let trigger = '';
    let kind = 'event';
    if (parent && parent.type === 'Property' && parent.key) { trigger = String(parent.key.name || parent.key.value || ''); kind = 'prop'; }
    if (parent && parent.type === 'CallExpression') {
      const args = parent.arguments || [];
      const idx = args.indexOf(n);
      const ev = args[idx - 1];
      const m = parent.callee && parent.callee.property && parent.callee.property.name;
      // Promise / loop hooks name the callback by method; an event listener
      // by the event name passed next to it. Method wins so fetch(url).then()
      // reads "完成后", not the URL.
      const byMethod = { then: '完成后', catch: '出错时', finally: '最后', setAnimationLoop: '每帧', map: '每个', filter: '保留满足', forEach: '每个' };
      if (byMethod[m]) trigger = byMethod[m];
      else if (ev && ev.type === 'Literal' && typeof ev.value === 'string') trigger = ev.value;
    }
    out.push({
      name: f ? f.name : 'anon', line: lineOf(src, n.start), start: n.start, end: n.end,
      bodyStart: n.body.start, bodyEnd: n.body.end, trigger, kind,
      fn: f,
    });
  });
  return out;
}

// Kept for callers: statement graph is now the control-flow graph.
export function buildStatementGraph(src, fn, opts) { return buildControlFlow(src, fn, opts); }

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
  walk(ast, null, (n) => {
    if (isFunction(n) && n.id && n.id.name === oldName) edits.push({ start: n.id.start, end: n.id.end, text: newName });
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'Identifier' && n.callee.name === oldName) edits.push({ start: n.callee.start, end: n.callee.end, text: newName });
  });
  return applyEdits(src, edits);
}
