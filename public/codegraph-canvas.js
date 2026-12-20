// Canvas for code-derived graphs.
//
// Function level: the module body as an entry flow. Top-level statements
// stack top to bottom on the left (the first one that actually runs is
// badged "程序从这里开始"); anonymous callbacks the statement registers
// are indented rows under it; named functions sit in a right column beside
// the first statement that calls them, with call edges. The layout is
// deterministic from the source, nodes cannot be dragged around freely, but
// the whole canvas pans (drag / wheel) and zooms (ctrl+wheel).
//
// Statement level: a structured flow view, not a free node graph. Statements
// stack vertically in source order, nested statements indent inside a C-shaped
// container for their if / loop / switch / try header, and the container's
// left rail carries the branch labels (true / false, body / exit). This reads
// like the code it came from, which is the point: the graph is a map of the
// code, not a second diagram to decode.
//
// Both levels: clicking a node selects it (the editor jumps to the line);
// double-click drills into a function or opens an inline editor for the
// node's editable spans (condition, numeric and string literals).

const NODE_W = 240;
const HEAD_H = 28;
const ROW_H = 18;
const LINE_GAP = 10;
const RAIL = 30;            // width of the branch-label rail on a container
const PAD_X = 14;
const CODE_FONT = '12px Consolas, "Courier New", monospace';

function el(tag, cls, parent, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  if (parent) parent.appendChild(n);
  return n;
}
function ns(tag, attrs, parent) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(n);
  return n;
}
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// Statement layout entry: { node, depth, x, y, w, h, children[], container }
// `container` is the id of the compound statement whose body this sits in.

export class CodeGraphCanvas {
  constructor(root, { onSelect = null, onDrill = null, onBack = null, onEdit = null, highlight = null, onContext = null } = {}) {
    this.root = root;
    this.gEdges = root.querySelector('#graph-edges');
    this.gNodes = root.querySelector('#graph-nodes');
    this.onSelect = onSelect;
    this.onDrill = onDrill;
    this.onBack = onBack;
    this.onEdit = onEdit;
    // Right-click on a node: the editor shows a jump menu (to code, into
    // the function, copy name). Receives (node, x, y) in screen coordinates.
    this.onContext = onContext;
    // Optional syntax highlighter (text, lang) -> html; the editor injects HL.
    this.highlight = highlight || ((s) => esc(s));
    this.data = { nodes: [], edges: [] };
    this.mode = 'functions';
    this.selected = null;
    this.view = { x: 40, y: 24, scale: 1 };
    this.nodeEls = new Map();
    this._bind();
  }

  setData(data, mode) {
    this.data = data || { nodes: [], edges: [] };
    this.mode = mode;
    this.selected = null;
    if (mode === 'functions') this._layoutFunctions();
    else this._layoutStatements();
    this.render();
    // Boxes with inline inputs and hint lines are a few px taller than the
    // text estimate. Re-layout once from the rendered heights so siblings
    // never overlap (both levels have such boxes).
    if (this.data.nodes.some((n) => n.slots?.length || n.callbacks?.length || n.comment)) { this._remeasure(); this._relayout(); this.render(); }
  }

  _relayout() {
    if (this.mode === 'functions') this._layoutFunctions();
    else this._layoutStatements(true);
  }

  // Record each rendered box's real height into _measured for the next pass.
  _remeasure() {
    this._measured = this._measured || new Map();
    const k = this.view.scale || 1;
    for (const [id, box] of this.nodeEls) {
      const h = box.getBoundingClientRect().height / k;
      if (h > 10) this._measured.set(id, h);
    }
    // Comment cards are measured too (keyed c:<id>), but only when their
    // min-height was not yet applied, so the estimate never sticks.
    if (this.commentEls) for (const [id, card] of this.commentEls) {
      if (card.style.minHeight) continue;
      const h = card.getBoundingClientRect().height / k;
      if (h > 10) this._measured.set('c:' + id, h);
    }
  }

  // ---- function level: entry flow ----------------------------------------
  //
  // Not a call-depth graph. The left column is the module body top to
  // bottom, so the first thing the eye finds is where the program starts
  // (badged). Anonymous callbacks hang off the statement that registers them
  // as indented rows ("完成后", "每帧"). Named functions sit in a right
  // column, each placed beside the first statement that calls it, with a
  // call edge from caller to callee.

  _layoutFunctions() {
    const nodes = this.data.nodes;
    const edges = this.data.edges;
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const tops = nodes.filter((n) => n.kind === 'top');
    const fns = nodes.filter((n) => n.kind === 'function');
    const TOP_W = NODE_W + 80;
    const FN_W = NODE_W;
    const GAP = 90;
    const CB_INDENT = 18;
    const ENTRY_H = 26;
    const hasEntry = tops.some((n) => n.isEntry);

    const wrap = (text, max) => {
      const out = [];
      for (const raw of String(text || '').split('\n')) {
        let line = raw;
        while (line.length > max) { let cut = line.lastIndexOf(' ', max); if (cut < max * 0.5) cut = max; out.push(line.slice(0, cut)); line = line.slice(cut).trimStart(); }
        out.push(line);
      }
      return out;
    };
    const pos = new Map();
    this._commentCards = new Map();
    // Comment card above a node at (x, y): reserves its height and returns
    // the y where the node itself starts.
    const withComment = (n, x, y, w) => {
      const ch = this._commentH(n, w);
      if (!ch) return y;
      this._commentCards.set(n.id, { x, y, w, h: ch, text: n.comment, target: n.id });
      return y + ch + 6;
    };

    // Left column: top-level statements in source order.
    let y = hasEntry ? ENTRY_H : 0;
    for (const n of tops) {
      const plain = String(n.phrase || n.text || '').replace(/\x01/g, '').replace(/\{\d+\}/g, '______');
      const lines = wrap(plain, Math.floor((TOP_W - 60) / 7));
      const condRows = n.slots?.some((s) => s.kind === 'condition' && s.hint) ? 1 : 0;
      // Callback rows: one per anonymous function registered by this statement.
      const cbRows = (n.callbacks || []).length;
      const est = HEAD_H + Math.max(0, lines.length - 1) * ROW_H + condRows * 16 + cbRows * ROW_H + 10;
      const h = this._measured?.get(n.id) || est;
      const ny = withComment(n, 0, y, TOP_W);
      pos.set(n.id, { x: 0, y: ny, w: TOP_W, h, lines, headerH: HEAD_H, callbacks: n.callbacks || [], cbIndent: CB_INDENT, kind: 'top' });
      y = ny + h + LINE_GAP;
    }
    const leftH = y;

    // Right column: functions. Place each beside its first caller (top-level
    // caller preferred, since that column is the spine), then resolve any
    // vertical overlap by pushing down.
    const callsInto = new Map(fns.map((f) => [f.id, []]));
    for (const e of edges) if (e.kind === 'call' && byId.has(e.from) && callsInto.has(e.to)) callsInto.get(e.to).push(e.from);
    const wantY = new Map();
    for (const f of fns) {
      const callers = callsInto.get(f.id) || [];
      const topCaller = callers.find((id) => byId.get(id)?.kind === 'top');
      const anchor = topCaller || callers[0];
      const ap = anchor && pos.get(anchor);
      const rows = 1 + (f.params?.length ? 1 : 0) + 1 + (f.callbacks?.length || 0);
      const h = this._measured?.get(f.id) || (HEAD_H + rows * ROW_H + 8);
      wantY.set(f.id, { y: ap ? ap.y : leftH, h, anchor });
    }
    fns.sort((a, b) => (a.line || 0) - (b.line || 0));
    let x = TOP_W + GAP;
    let cy = 0;
    // Functions with a top-level caller keep their anchor; those without
    // stack under the module body. A comment card sits above each box and
    // counts towards its footprint so nothing overlaps it.
    const anchored = fns.filter((f) => wantY.get(f.id).anchor && byId.get(wantY.get(f.id).anchor)?.kind === 'top');
    const loose = fns.filter((f) => !anchored.includes(f));
    const placed = [];
    for (const f of anchored) {
      const w = wantY.get(f.id);
      let fy = w.y;
      const ch = this._commentH(f, FN_W);
      for (const p of placed) if (fy < p.y + p.h + LINE_GAP && fy + w.h + ch + 6 + LINE_GAP > p.y) fy = p.y + p.h + LINE_GAP;
      const ny = withComment(f, x, fy, FN_W);
      pos.set(f.id, { x, y: ny, w: FN_W, h: w.h, kind: 'function' });
      placed.push(pos.get(f.id));
    }
    cy = Math.max(leftH, ...placed.map((p) => p.y + p.h + LINE_GAP), 0);
    for (const f of loose) {
      const w = wantY.get(f.id);
      const ny = withComment(f, x, cy, FN_W);
      pos.set(f.id, { x, y: ny, w: FN_W, h: w.h, kind: 'function' });
      cy = ny + w.h + LINE_GAP;
    }
    this._pos = pos;
    this._edges = edges.filter((e) => pos.has(e.from) && pos.has(e.to));
    this._entry = hasEntry ? tops.find((n) => n.isEntry) : null;
  }

  // ---- statement level: structured flow -----------------------------------

  _layoutStatements(fromMeasure = false) {
    const nodes = this.data.nodes;
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const COMPOUND = new Set(['if', 'loop', 'switch', 'try']);
    const isCompound = (n) => COMPOUND.has(n.kind);
    // Arms of a compound node, in edge order. A slot is one branch (then /
    // else / body / case ...) holding the statements that arm owns.
    // `branch` edges point at arm heads; `body` edges go into loop / try bodies.
    const arms = new Map(nodes.map((n) => [n.id, []]));
    for (const e of this.data.edges) {
      if (!byId.has(e.from) || !byId.has(e.to)) continue;
      if (e.kind !== 'branch' && e.kind !== 'body') continue;
      const from = byId.get(e.from);
      if (!isCompound(from)) continue;
      // An `if` without else wires false -> the statement after the if; that
      // target is outside this container and must not become an arm.
      if (e.kind === 'branch' && e.label === 'false' && from.kind === 'if' && !/\belse\b/.test(from.text || '')) continue;
      const list = arms.get(e.from);
      let slot = list.find((s) => s.label === (e.label || ''));
      if (!slot) { slot = { label: e.label || '', items: [] }; list.push(slot); }
      slot.items.push(e.to);
    }
    for (const list of arms.values()) for (const s of list) s.items = [...new Set(s.items)];

    // Everything claimed by an arm or a body edge is nested, not top-level.
    const inArm = new Set();
    for (const list of arms.values()) for (const s of list) for (const id of s.items) inArm.add(id);
    for (const e of this.data.edges) if (e.kind === 'body') inArm.add(e.to);

    // Measure text: wrap so a long statement stays readable. The header wraps
    // at a width tied to the node width minus the nesting indent, so deeper
    // nodes (narrower boxes) wrap a little earlier.
    const wrap = (text, max) => {
      const out = [];
      for (const raw of String(text || '').split('\n')) {
        let line = raw;
        while (line.length > max) { let cut = line.lastIndexOf(' ', max); if (cut < max * 0.5) cut = max; out.push(line.slice(0, cut)); line = line.slice(cut).trimStart(); }
        out.push(line);
      }
      return out;
    };
    const NODE_W_MAX = NODE_W + 80;
    const measure = (n, depth) => {
      const max = Math.max(24, Math.floor((NODE_W_MAX - RAIL * (depth + 1) - 60) / 7));
      // Measure the plain text of the phrase; inline inputs are wider than
      // the digits they replace, so count them as ~6 chars each.
      const plain = String(n.phrase || n.header || n.text || '').replace(/\x01/g, '').replace(/\{\d+\}/g, '______');
      const lines = wrap(plain, max);
      // A condition slot is an input (18px) with a hint line under it (12px):
      // the row it sits on is 30px instead of 18px. Count one such row per
      // condition; a second condition on the same line is rare and covered by
      // the min-height slack.
      const condRows = n.slots?.some((s) => s.kind === 'condition' && s.hint) ? 1 : 0;
      const estimate = HEAD_H + (lines.length - 1) * ROW_H + condRows * 16 + 10;
      // Second pass: trust the rendered height over the estimate.
      const h = fromMeasure ? (this._measured?.get(n.id) || estimate) : estimate;
      return { lines, h };
    };

    // Place a statement and everything nested inside it.
    const pos = new Map();
    const claimed = new Set();
    this._commentCards = new Map();
    const place = (n, x, y, depth) => {
      const m = measure(n, depth);
      // Each nesting level narrows the box so the containment is visible on
      // the right edge too, not only through the left indent.
      const w = NODE_W_MAX - RAIL * depth * 2;
      // The comment above the statement is its own card sitting right above
      // the box (as in the source), linked by a short vertical tick.
      let top = y;
      const ch = this._commentH(n, w);
      if (ch) { this._commentCards.set(n.id, { x, y: top, w, h: ch, text: n.comment, target: n.id }); top += ch + 6; }
      const p = { x, y: top, w, h: m.h, depth, headerH: HEAD_H, lines: m.lines, container: isCompound(n), rail: RAIL, arms: [], kidIds: [] };
      pos.set(n.id, p);
      claimed.add(n.id);
      const total = () => p.h + (top - y);
      if (!p.container) { p.total = total(); return p; }
      let cy = top + m.h;
      const innerX = x + RAIL;
      for (const slot of arms.get(n.id) || []) {
        // An arm is a vertical stack: its head, then everything chained by
        // `next` edges that is also inside an arm (so the chain stops at the
        // statement after the container).
        const stack = this._armStack(slot.items[0], byId, inArm);
        if (!stack.length) continue;
        const armY = cy;
        for (const c of stack) {
          if (claimed.has(c.id)) continue;
          const cp = place(c, innerX, cy, depth + 1);
          p.kidIds.push(c.id);
          cy += cp.total + 4;
        }
        p.arms.push({ label: slot.label, y: armY, h: Math.max(0, cy - armY - 4) });
      }
      p.h = Math.max(m.h, cy - top + 4);
      p.total = total();
      return p;
    };

    // Top level: statements no arm claims.
    let y = 0;
    for (const n of nodes) {
      if (inArm.has(n.id)) continue;
      const p = place(n, 0, y, 0);
      y += p.total + 6;
    }
    // Orphans (referenced by an edge but never claimed).
    for (const n of nodes) if (!claimed.has(n.id)) { const p = place(n, 0, y, 0); y += p.total + 6; }
    this._pos = pos;
    this._stmtEdges = this.data.edges.filter((e) => byId.has(e.from) && byId.has(e.to));
    this._arms = arms;
    this._inArm = inArm;
  }

  // Height of a node's comment card at width w (0 when it has none). Wraps
  // the text at ~7px per char; second pass trusts the rendered height.
  _commentH(n, w) {
    if (!n.comment) return 0;
    const key = 'c:' + n.id;
    if (this._measured?.has(key)) return this._measured.get(key);
    const max = Math.max(20, Math.floor((w - 24) / 7));
    let lines = 0;
    for (const raw of String(n.comment).split('\n')) { lines += Math.max(1, Math.ceil(raw.length / max)); }
    return lines * 14 + 10;
  }

  // Statements of one arm: the head, then `next` targets while they stay
  // inside an arm (the chain stops at the statement after the container).
  _armStack(headId, byId, inArm) {
    const out = [];
    const seen = new Set();
    let cur = headId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const n = byId.get(cur);
      if (!n) break;
      out.push(n);
      const nxt = this.data.edges.find((e) => e.kind === 'next' && e.from === cur && inArm.has(e.to));
      cur = nxt ? nxt.to : null;
    }
    return out;
  }

  // ---- render ----------------------------------------------------------------

  render() {
    this.gNodes.textContent = '';
    this.gEdges.textContent = '';
    this.nodeEls.clear();
    this.commentEls = new Map();
    // Comment cards first so node boxes paint over the link tick.
    this._renderCommentCards();
    if (this.mode === 'functions') {
      for (const n of this.data.nodes) this._renderFunctionNode(n);
      for (const e of this._edges) this._renderCallEdge(e);
    } else {
      for (const n of this.data.nodes) this._renderStatementNode(n);
      for (const e of this._stmtEdges) this._renderFlowEdge(e);
    }
    this._applyView();
  }

  // Source comments as stand-alone cards: one above each node that has one,
  // same width as the node, joined by a short vertical tick. Selecting the
  // card selects the node it documents.
  _renderCommentCards() {
    if (!this._commentCards) return;
    for (const [id, c] of this._commentCards) {
      const card = el('div', 'cgcomment', this.gNodes);
      card.dataset.id = id;
      card.style.left = c.x + 'px';
      card.style.top = c.y + 'px';
      card.style.width = c.w + 'px';
      if (this._measured?.has('c:' + id)) card.style.minHeight = c.h + 'px';
      el('span', 'cg-comment-mark', card, '//');
      el('span', 'cg-comment-text', card, c.text);
      const node = this.data.nodes.find((n) => n.id === id);
      card.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); this.select(id); });
      card.addEventListener('dblclick', (ev) => { ev.stopPropagation(); if (node) this.onSelect?.(node); });
      if (this.onContext) card.addEventListener('contextmenu', (ev) => { ev.preventDefault(); ev.stopPropagation(); this.select(id); this.onContext(node, ev.clientX, ev.clientY); });
      this.commentEls = this.commentEls || new Map();
      this.commentEls.set(id, card);
      // Link tick from the card down to the node box.
      const p = this._pos.get(id);
      if (p) ns('path', { d: `M ${c.x + 14} ${c.y + c.h} L ${c.x + 14} ${p.y}`, class: 'graph-edge flow next comment-link' }, this.gEdges);
    }
  }

  _renderFunctionNode(n) {
    const p = this._pos.get(n.id);
    if (n.kind === 'top') return this._renderTopNode(n, p);
    const box = el('div', 'gnode cgnode fn' + (this.selected === n.id ? ' selected' : ''), this.gNodes);
    box.dataset.id = n.id;
    box.style.left = p.x + 'px';
    box.style.top = p.y + 'px';
    box.style.width = p.w + 'px';
    const head = el('div', 'gnode-head', box);
    if (n.exported) el('span', 'cg-kind', head, '导出');
    // Title: the translated reading ("重置回合") with the raw identifier
    // under it, so the node says what it does without losing the link to
    // the code. The input stays for renaming.
    if (n.reading) el('span', 'cg-title cg-reading', head, n.reading);
    if (n.edit) {
      const input = el('input', 'cg-edit' + (n.reading ? ' sub' : ''), head, n.name || '(anonymous)');
      input.dataset.editKey = n.edit.key;
      input.title = n.reading ? n.name : '';
      input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      input.addEventListener('dblclick', (ev) => ev.stopPropagation());
      input.addEventListener('change', () => this.onEdit?.(n, input.value));
    } else el('span', 'cg-title' + (n.reading ? ' sub' : ''), head, n.name || '(anonymous)');
    el('span', 'gtag', head, 'L' + (n.line || '?'));
    const body = el('div', 'gnode-body', box);
    if (n.params && n.params.length) el('div', 'grow', body, '(' + n.params.join(', ') + ')');
    el('div', 'cg-calls', body, `${n.calledBy || 0} 处被调 / ${n.callCount || 0} 处调用`);
    if (n.callbacks?.length) this._renderCallbacks(box, n, n.callbacks);
    this._wireNode(box, n, () => this.onDrill?.(n));
  }

  // Callback rows under a node: the anonymous functions it registers.
  // Event callbacks read "当 resize", object-property callbacks ("targets:
  // () => enemies") read as the property name.
  _renderCallbacks(box, n, cbs) {
    const list = el('div', 'cg-callbacks', box);
    for (const c of cbs) {
      const row = el('div', 'cg-callback', list);
      el('span', 'cg-cb-trigger' + (c.kind === 'prop' ? ' prop' : ''), row, c.trigger ? (c.kind === 'prop' ? c.trigger : `当 ${c.trigger}`) : '回调');
      const params = c.fn && c.fn.params && c.fn.params.length ? '(' + c.fn.params.join(', ') + ')' : '()';
      el('span', 'cg-cb-params', row, params);
      el('span', 'gtag', row, 'L' + (c.line || '?'));
      row.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); this.select(n.id); });
      row.addEventListener('dblclick', (ev) => { ev.stopPropagation(); this.onDrill?.(c.name); });
    }
    return list;
  }

  // A top-level statement of the module body, with its callbacks as
  // indented rows underneath the phrase. Double-click drills into the first
  // callback (the arrow function), since that is the behaviour this
  // statement registers; single click selects.
  _renderTopNode(n, p) {
    const tag = ({ '如果': 'if', '设': 'decl', '执行': 'expr', '导出': 'export', '默认导出': 'export' })[n.label] || 'expr';
    const box = el('div', 'gnode cgnode top tag-' + tag + (this.selected === n.id ? ' selected' : ''), this.gNodes);
    box.dataset.id = n.id;
    box.style.left = p.x + 'px';
    box.style.top = p.y + 'px';
    box.style.width = p.w + 'px';
    if (this._measured?.has(n.id)) box.style.minHeight = p.h + 'px';
    if (n.isEntry) el('div', 'cg-entry-badge', box, '程序从这里开始');
    const head = el('div', 'gnode-head', box);
    el('span', 'cg-kind', head, n.label || '执行');
    const code = el('code', 'cg-code', head);
    this._renderPhrase(code, n);
    el('span', 'gtag', head, 'L' + (n.line || '?'));
    const cbs = n.callbacks || [];
    if (cbs.length) this._renderCallbacks(box, n, cbs);
    this._wireNode(box, n, () => this.onDrill?.(cbs[0]?.name || null));
  }

  _renderStatementNode(n) {
    const p = this._pos.get(n.id);
    const isContainer = p.container;
    const box = el('div', 'gnode cgnode stmt kind-' + n.kind + (isContainer ? ' container' : '') + (this.selected === n.id ? ' selected' : ''), this.gNodes);
    box.dataset.id = n.id;
    box.style.left = p.x + 'px';
    box.style.top = p.y + 'px';
    box.style.width = p.w + 'px';
    // min-height, not height: the box grows if the measured phrase was off by
    // a line (an inline input wraps, a hint line lands on its own row). On the
    // first (measuring) pass there is no floor so the real content height shows.
    if (this._measured?.has(n.id)) box.style.minHeight = p.h + 'px';
    // Left rail: one label per arm, sitting at the top of the arm.
    if (isContainer) {
      const rail = el('div', 'cg-rail', box);
      for (const a of p.arms) {
        const lab = el('span', 'cg-rail-label', rail, a.label || '');
        lab.style.top = (a.y - p.y) + 'px';
      }
    }
    const head = el('div', 'gnode-head', box);
    el('span', 'cg-kind', head, n.label || n.kind);
    // Header: the semantic phrase with inline editable slots, e.g.
    // "把 自己.vel.y 减去 [20] × dt". Falls back to the raw header.
    const code = el('code', 'cg-code', head);
    this._renderPhrase(code, n);
    el('span', 'gtag', head, 'L' + (n.line || '?'));
    // Older `edits` (literal chips) are folded behind a toggle; conditions
    // are already inline in the phrase, so only literals land here.
    const lits = (n.edits || []).filter((e) => e.key !== 'condition');
    if (lits.length && !n.phrase) {
      const edits = el('div', 'cg-edits folded', box);
      const toggle = el('button', 'cg-chip-toggle', edits, lits.length + ' 个字面量');
      toggle.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      toggle.addEventListener('click', (ev) => { ev.stopPropagation(); edits.classList.toggle('open'); });
      for (const ed of lits) this._chip(edits, n, ed);
    }
    this._wireNode(box, n, () => this.onSelect?.(n));
  }

  // Render "text {0} text {1}" with each slot as an inline input, and
  // \x01name\x01 marks (untranslated identifiers) as dimmed spans.
  _renderPhrase(code, n) {
    const text = n.phrase || n.header || n.text || '';
    const frag = document.createDocumentFragment();
    const pushText = (str) => {
      // Split on \x01...\x01 so unknown identifiers render dimmed.
      const parts = str.split(/\x01([^\x01]*)\x01/);
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) { const u = el('span', 'cg-unknown', frag, parts[i]); u.title = '未翻译的名称（可在 loomweave.lexicon.json 补充）'; }
        else if (parts[i]) frag.appendChild(document.createTextNode(parts[i]));
      }
    };
    const parts = String(text).split(/(\{\d+\})/);
    for (const part of parts) {
      const m = /^\{(\d+)\}$/.exec(part);
      if (!m) { pushText(part); continue; }
      const ed = n.slots?.[Number(m[1])];
      if (!ed) { frag.appendChild(document.createTextNode(part)); continue; }
      const chip = el('label', 'cg-chip inline ' + (ed.kind || ''), frag);
      chip.title = ed.hint ? `条件: ${ed.hint}` : `${ed.label}: ${ed.value}`;
      const inp = el('input', 'cg-chip-input', chip);
      inp.value = String(ed.value).replace(/\s*\n\s*/g, ' ');
      inp.size = Math.max(1, Math.min(28, inp.value.length + 1));
      inp.dataset.editStart = ed.start; inp.dataset.editEnd = ed.end;
      // Conditions show the translated reading underneath the raw input so
      // the user reads "血量 ≤ 0" without hovering.
      if (ed.kind === 'condition' && ed.hint) el('span', 'cg-chip-hint', chip, ed.hint);
      inp.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      inp.addEventListener('dblclick', (ev) => ev.stopPropagation());
      inp.addEventListener('change', () => this.onEdit?.(n, inp.value, ed));
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); }
        if (ev.key === 'Escape') { inp.value = String(ed.value).replace(/\s*\n\s*/g, ' '); inp.blur(); }
      });
    }
    code.appendChild(frag);
  }

  _chip(parent, n, ed) {
    const chip = el('label', 'cg-chip', parent);
    el('span', 'cg-chip-label', chip, ed.label);
    const inp = el('input', 'cg-chip-input', chip);
    inp.value = String(ed.value);
    inp.dataset.editStart = ed.start; inp.dataset.editEnd = ed.end;
    inp.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    inp.addEventListener('dblclick', (ev) => ev.stopPropagation());
    inp.addEventListener('change', () => this.onEdit?.(n, inp.value, ed));
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); }
      if (ev.key === 'Escape') { inp.value = String(ed.value); inp.blur(); }
    });
    return chip;
  }

  _wireNode(box, n, onDbl) {
    box.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); this.select(n.id); });
    box.addEventListener('dblclick', (ev) => { ev.stopPropagation(); onDbl(); });
    if (this.onContext) {
      box.addEventListener('contextmenu', (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        this.select(n.id);
        this.onContext(n, ev.clientX, ev.clientY);
      });
    }
    this.nodeEls.set(n.id, box);
  }

  _renderCallEdge(e) {
    const a = this._pos.get(e.from), b = this._pos.get(e.to);
    if (!a || !b) return;
    const sel = this.selected === e.id;
    // Sequential flow between neighbouring module-body statements: a short
    // connector in the gap between the boxes.
    if (e.kind === 'next') {
      if (Math.abs(b.y - (a.y + a.h)) > 14) return;
      const x = a.x + 12;
      ns('path', { d: `M ${x} ${a.y + a.h} L ${x} ${b.y}`, class: 'graph-edge flow next' }, this.gEdges);
      ns('path', { d: this._arrow(x, b.y - 1, 'down'), class: 'cg-arrow' }, this.gEdges);
      return;
    }
    const y1 = a.y + HEAD_H / 2, y2 = b.y + HEAD_H / 2;
    if (b.x > a.x + a.w) {
      // Caller left, callee right: bezier from the caller's right edge.
      const x1 = a.x + a.w, x2 = b.x;
      const dx = Math.max(40, (x2 - x1) * 0.5);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      ns('path', { d, class: 'graph-edge call' + (sel ? ' selected' : ''), 'data-from': e.from, 'data-to': e.to }, this.gEdges);
      ns('path', { d: this._arrow(x2, y2, 'right'), class: 'cg-arrow' }, this.gEdges);
      if (e.label) {
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        const t = ns('text', { x: mx, y: my - 4, class: 'cg-edge-label', 'data-from': e.from, 'data-to': e.to }, this.gEdges);
        t.textContent = e.label;
      }
      return;
    }
    // Same column (function calls function): loop out to the left of the
    // column and back in, so the edge never crosses a box.
    const lane = a.x - 26 - (Math.abs(a.y - b.y) % 3) * 8;
    const x1 = a.x, x2 = b.x;
    const d = `M ${x1} ${y1} C ${lane} ${y1}, ${lane} ${y2}, ${x2} ${y2}`;
    ns('path', { d, class: 'graph-edge call' + (sel ? ' selected' : ''), 'data-from': e.from, 'data-to': e.to }, this.gEdges);
    ns('path', { d: this._arrow(x2, y2, 'right'), class: 'cg-arrow' }, this.gEdges);
    if (e.label) {
      const t = ns('text', { x: lane - 4, y: (y1 + y2) / 2, class: 'cg-edge-label', 'text-anchor': 'end', 'data-from': e.from, 'data-to': e.to }, this.gEdges);
      t.textContent = e.label;
    }
  }

  // Dim every call edge that does not touch the selected function, so the
  // graph answers "what does this one call / who calls it" at a glance.
  _highlightEdges() {
    const sel = this.selected;
    for (const p of this.gEdges.querySelectorAll('[data-from]')) {
      const on = !sel || p.dataset.from === sel || p.dataset.to === sel;
      p.classList.toggle('dim', !on);
    }
  }

  _renderFlowEdge(e) {
    const a = this._pos.get(e.from), b = this._pos.get(e.to);
    if (!a || !b) return;
    // Nesting is already expressed by containment; only cross-container
    // control flow is drawn. Each kind gets its own lane to the left of the
    // boxes so edges never pile up on one x.
    if (e.kind === 'branch' || e.kind === 'body') return;
    if (e.kind === 'next') {
      // Sequential flow between two top-level (or same-depth) statements: a
      // short vertical connector in the gap, only when they are neighbours.
      if (a.depth !== b.depth || Math.abs(b.y - (a.y + a.h)) > 12) return;
      const x = a.x + 10;
      ns('path', { d: `M ${x} ${a.y + a.h} L ${x} ${b.y}`, class: 'graph-edge flow next' }, this.gEdges);
      ns('path', { d: this._arrow(x, b.y - 1, 'down'), class: 'cg-arrow' }, this.gEdges);
      return;
    }
    const lane = { exit: -10, back: -22, jump: -34 }[e.kind] ?? -10;
    const x1 = a.x + lane, x2 = b.x + lane;
    const y1 = a.y + HEAD_H / 2, y2 = b.y + HEAD_H / 2;
    // Back edges (loop) leave from the bottom of the loop body and return
    // to the header; exit / jump edges go from a header to the statement
    // after the construct.
    const d = e.kind === 'back'
      ? `M ${x1} ${a.y + a.h - 6} C ${x1 - 28} ${a.y + a.h}, ${x2 - 28} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1 - 18} ${y1}, ${x2 - 18} ${y2}, ${x2} ${y2}`;
    ns('path', { d, class: 'graph-edge flow ' + e.kind + (this.selected === e.id ? ' selected' : '') }, this.gEdges);
    ns('path', { d: this._arrow(x2, y2, 'right'), class: 'cg-arrow' }, this.gEdges);
    if (e.label) {
      const t = ns('text', { x: Math.min(x1, x2) - 4, y: (y1 + y2) / 2, class: 'cg-edge-label', 'text-anchor': 'end' }, this.gEdges);
      t.textContent = e.label;
    }
  }

  _arrow(x, y, dir) {
    const s = 5;
    if (dir === 'down') return `M ${x - s} ${y - s * 1.6} L ${x} ${y} L ${x + s} ${y - s * 1.6}`;
    return `M ${x - s * 1.6} ${y - s} L ${x} ${y} L ${x - s * 1.6} ${y + s}`;
  }

  select(id) {
    this.selected = id;
    for (const [nid, box] of this.nodeEls) box.classList.toggle('selected', nid === id);
    this._highlightEdges();
    const node = this.data.nodes.find((n) => n.id === id);
    if (node) this.onSelect?.(node);
  }

  // ---- interaction ---------------------------------------------------------------

  _bind() {
    const root = this.root;
    let drag = null;
    root.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.gnode')) return;
      if (ev.button !== 0 && ev.button !== 1) return;
      drag = { sx: ev.clientX, sy: ev.clientY, ox: this.view.x, oy: this.view.y };
      root.classList.add('panning');
      root.setPointerCapture?.(ev.pointerId);
      ev.preventDefault();
    });
    root.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      this.view.x = drag.ox + (ev.clientX - drag.sx);
      this.view.y = drag.oy + (ev.clientY - drag.sy);
      this._applyView();
    });
    const end = () => { drag = null; root.classList.remove('panning'); };
    root.addEventListener('pointerup', end);
    root.addEventListener('pointercancel', end);
    root.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      if (ev.ctrlKey || ev.metaKey) {
        // Zoom around the cursor so the point under the mouse stays put.
        const r = root.getBoundingClientRect();
        const mx = ev.clientX - r.left, my = ev.clientY - r.top;
        const k = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
        const nscale = Math.max(0.4, Math.min(2.5, this.view.scale * k));
        const wx = (mx - this.view.x) / this.view.scale, wy = (my - this.view.y) / this.view.scale;
        this.view.x = mx - wx * nscale; this.view.y = my - wy * nscale; this.view.scale = nscale;
      } else {
        this.view.x -= ev.deltaX; this.view.y -= ev.deltaY;
      }
      this._applyView();
    }, { passive: false });
  }

  _applyView() {
    const t = `translate(${this.view.x}px, ${this.view.y}px) scale(${this.view.scale})`;
    this.gNodes.style.transform = t;
    this.gNodes.style.transformOrigin = '0 0';
    // Edges are in the same coordinate space; transform the <g> too.
    this.gEdges.style.transform = t;
    this.gEdges.style.transformOrigin = '0 0';
  }

  fit() {
    const r = this.root.getBoundingClientRect();
    let maxX = 0, maxY = 0;
    for (const p of this._pos?.values() || []) { maxX = Math.max(maxX, p.x + p.w); maxY = Math.max(maxY, p.y + p.h); }
    if (!maxX || !maxY) { this.view = { x: 40, y: 24, scale: 1 }; this._applyView(); return; }
    const s = Math.min(1, (r.width - 40) / maxX, (r.height - 40) / maxY);
    // Never shrink past the point where 12px code stops being legible; the
    // user pans instead of reading ants.
    this.view = { x: 20, y: 20, scale: Math.max(0.7, s) };
    this._applyView();
  }

  focus(id) {
    const node = this.data.nodes.find((n) => n.id === id);
    if (!node) return;
    this.select(id);
    const p = this._pos.get(id);
    if (!p) return;
    const r = this.root.getBoundingClientRect();
    this.view.x = Math.round(r.width / 2 - (p.x + p.w / 2) * this.view.scale);
    this.view.y = Math.round(r.height / 2 - (p.y + p.h / 2) * this.view.scale);
    this._applyView();
  }
}
