// Logic graph canvas: renders a LogicGraph as SVG edges plus absolutely
// positioned HTML nodes, with drag-to-move, drag-to-wire, click-to-select,
// Delete, double-click/toolbar to add, wheel-pan and a fitted viewport.
// The canvas owns only view state (pan, selection, in-progress wire); all
// mutations go through the LogicGraph so undo stays consistent.
import { NODE_CATALOG, NODE_TYPES, DATA_COLORS, portSpec } from '../src/graph.js';

const NODE_W = 150;
const ROW_H = 22;
const HEAD_H = 26;
const PAD = 10;

function el(tag, cls, parent) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (parent) parent.appendChild(n);
  return n;
}
function ns(tag, attrs, parent) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(n);
  return n;
}

export class GraphCanvas {
  constructor(root, graph, { onWarn = null } = {}) {
    this.root = root;              // .graph-canvas
    this.graph = graph;
    this.onWarn = onWarn;
    this.svg = root.querySelector('#graph-svg');
    this.gEdges = root.querySelector('#graph-edges');
    this.gWire = root.querySelector('#graph-wire');
    this.gNodes = root.querySelector('#graph-nodes');
    this.menu = document.getElementById('graph-menu');
    this.pan = { x: 40, y: 30 };
    this.selected = null;          // { kind: 'node'|'edge', id }
    this.drag = null;              // { id, dx, dy, moved }
    this.wire = null;              // { from: [node,port]|null, to: [node,port]|null }
    this.panning = null;
    this.nodeEls = new Map();      // nodeId -> element
    this.edgeEls = new Map();      // edgeId -> element
    this._unsub = graph.subscribe(() => this.render());
    this._bind();
    this.render();
  }

  destroy() { this._unsub(); }

  // ---- geometry -------------------------------------------------------------------------
  portPos(nodeId, dir, name) {
    // Measure the actual DOM socket so edges land exactly on the circle even
    // if the header height differs from the constant (fonts / zoom).
    const box = this.nodeEls.get(nodeId);
    const r = this.root.getBoundingClientRect();
    const port = box && box.querySelector(`.gport[data-dir="${dir}"][data-port="${CSS.escape(name)}"]`);
    if (port) {
      const b = port.getBoundingClientRect();
      return { x: b.left - r.left + b.width / 2, y: b.top - r.top + b.height / 2 };
    }
    // Fallback (before first render): derive from the node position.
    const n = this.graph.nodes.get(nodeId);
    const def = NODE_TYPES.get(n.type);
    const list = dir === 'in' ? def.ins : def.outs;
    const idx = list.findIndex((p) => p.name === name);
    return {
      x: this.pan.x + n.x + (dir === 'in' ? 0 : NODE_W),
      y: this.pan.y + n.y + HEAD_H + PAD + idx * ROW_H + ROW_H / 2,
    };
  }

  edgePath(e) {
    const a = this.portPos(e.from[0], 'out', e.from[1]);
    const b = this.portPos(e.to[0], 'in', e.to[1]);
    return bezier(a, b);
  }

  // ---- render ---------------------------------------------------------------------------
  render() {
    this.gNodes.textContent = '';
    this.gEdges.textContent = '';
    this.nodeEls.clear();
    this.edgeEls.clear();
    // Nodes first: edges measure their sockets from the rendered DOM.
    for (const n of this.graph.nodes.values()) this._renderNode(n);
    for (const e of this.graph.edges.values()) this._renderEdge(e);
    this._renderWire();
    const stat = document.getElementById('graph-stat');
    if (stat) stat.textContent = `${this.graph.nodes.size} 节点 / ${this.graph.edges.size} 连线`;
  }

  _renderEdge(e) {
    const po = portSpec(this.graph.nodes.get(e.from[0]).type, 'out', e.from[1]);
    const p = ns('path', { d: this.edgePath(e), class: 'graph-edge' + (po && po.kind === 'data' ? ' data' : '') + (this.selected && this.selected.kind === 'edge' && this.selected.id === e.id ? ' selected' : '') }, this.gEdges);
    p.dataset.id = e.id;
    p.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); this.select({ kind: 'edge', id: e.id }); });
    this.edgeEls.set(e.id, p);
  }

  _renderNode(n) {
    const def = NODE_TYPES.get(n.type);
    if (!def) return;
    const box = el('div', 'gnode' + (this.selected && this.selected.kind === 'node' && this.selected.id === n.id ? ' selected' : ''), this.gNodes);
    box.style.left = (this.pan.x + n.x) + 'px';
    box.style.top = (this.pan.y + n.y) + 'px';
    box.style.width = NODE_W + 'px';
    box.dataset.id = n.id;
    const head = el('div', 'gnode-head', box);
    head.textContent = def.title;
    const tag = el('span', 'gtag', head);
    tag.textContent = def.group;
    const body = el('div', 'gnode-body', box);
    const rows = Math.max(def.ins.length, def.outs.length);
    for (let i = 0; i < rows; i++) {
      const row = el('div', 'grow', body);
      const pi = def.ins[i], po = def.outs[i];
      if (pi) {
        const lab = el('span', 'glabel', row); lab.textContent = pi.name;
        const port = el('span', 'gport' + (pi.kind === 'data' ? ' data' : '') + (this.graph.edgesAt(n.id, 'in', pi.name).length ? ' live' : ''), row);
        if (pi.kind === 'data') port.style.setProperty('--port', DATA_COLORS[pi.dataType] || '#a0a0a0');
        port.style.marginLeft = '-15px'; port.style.marginRight = '0';
        port.dataset.node = n.id; port.dataset.dir = 'in'; port.dataset.port = pi.name;
        port.addEventListener('pointerdown', (ev) => this._startWire(ev, n.id, 'in', pi));
      } else if (po) {
        row.classList.add('out');
      }
      if (po) {
        const lab = el('span', 'glabel', row); lab.textContent = po.name;
        const port = el('span', 'gport' + (po.kind === 'data' ? ' data' : '') + (this.graph.edgesAt(n.id, 'out', po.name).length ? ' live' : ''), row);
        if (po.kind === 'data') port.style.setProperty('--port', DATA_COLORS[po.dataType] || '#a0a0a0');
        port.style.marginRight = '-15px'; port.style.marginLeft = '0';
        port.dataset.node = n.id; port.dataset.dir = 'out'; port.dataset.port = po.name;
        port.addEventListener('pointerdown', (ev) => this._startWire(ev, n.id, 'out', po));
      }
    }
    for (const f of def.fields || []) {
      const row = el('div', 'gfield', body);
      const lab = el('label', '', row); lab.textContent = f.label || f.key;
      const input = makeFieldInput(f, n.fields[f.key], (v) => { this.graph.beginAction(); this.graph.setField(n.id, f.key, v); this.graph.endAction(); });
      row.appendChild(input);
    }
    head.addEventListener('pointerdown', (ev) => this._startDrag(ev, n.id));
    box.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); this.select({ kind: 'node', id: n.id }); });
    this.nodeEls.set(n.id, box);
  }

  _renderWire() {
    this.gWire.textContent = '';
    if (!this.wire || !this.wire.cur) return;
    let a, b;
    if (this.wire.dir === 'out') { a = this.wire.cur; b = this.wire.end; } else { a = this.wire.end; b = this.wire.cur; }
    ns('path', { d: bezier(a, b), class: 'graph-wire' }, this.gWire);
  }

  // ---- interaction ----------------------------------------------------------------------
  _bind() {
    const root = this.root;
    root.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.gnode') || ev.target.closest('.gport')) return;
      if (ev.button === 0) { this.select(null); this.hideMenu(); }
      if (ev.button === 1 || ev.button === 2 || ev.shiftKey) {
        this.panning = { sx: ev.clientX, sy: ev.clientY, px: this.pan.x, py: this.pan.y };
        root.classList.add('panning');
        root.setPointerCapture(ev.pointerId);
      }
    });
    root.addEventListener('pointermove', (ev) => {
      if (this.panning) {
        this.pan.x = this.panning.px + (ev.clientX - this.panning.sx);
        this.pan.y = this.panning.py + (ev.clientY - this.panning.sy);
        this._applyPan();
        return;
      }
      if (this.drag) {
        const n = this.graph.nodes.get(this.drag.id);
        const nx = n.x + ev.clientX - this.drag.lx, ny = n.y + ev.clientY - this.drag.ly;
        this.drag.lx = ev.clientX; this.drag.ly = ev.clientY;
        this.drag.moved = true;
        // Live position update without undo entries; recorded on release.
        n.x = nx; n.y = ny;
        this._applyPan();
        return;
      }
      if (this.wire) {
        const r = root.getBoundingClientRect();
        this.wire.end = { x: ev.clientX - r.left, y: ev.clientY - r.top };
        this._renderWire();
      }
    });
    const finishPan = () => { this.panning = null; root.classList.remove('panning'); };
    const finishDrag = () => {
      if (!this.drag) return;
      const d = this.drag; this.drag = null;
      const n = this.graph.nodes.get(d.id);
      if (!n) return;
      // Record the net move as one undo step: revert to origin then apply.
      const cur = { x: n.x, y: n.y };
      n.x = d.ox; n.y = d.oy;
      this.graph.moveNode(d.id, cur.x, cur.y);
    };
    const finishWire = () => {
      if (!this.wire) return;
      const w = this.wire; this.wire = null;
      root.classList.remove('wiring');
      this._renderWire();
      if (w.target) {
        const [fn, fp] = w.dir === 'out' ? [w.node, w.port] : [w.target.node, w.target.port];
        const [tn, tp] = w.dir === 'out' ? [w.target.node, w.target.port] : [w.node, w.port];
        try { this.graph.connect(fn, fp, tn, tp); } catch (err) { this.onWarn?.(String(err.message || err)); }
      }
    };
    root.addEventListener('pointerup', (ev) => {
      if (this.panning) finishPan();
      if (this.drag) finishDrag();
      if (this.wire) finishWire();
      ev.stopPropagation();
    });
    // Do not cancel the wire on pointerleave: with pointer capture the drag
    // continues outside the canvas and resolves on pointerup (drop on empty
    // space simply cancels).
    root.addEventListener('contextmenu', (ev) => { ev.preventDefault(); this.showMenu(ev.clientX, ev.clientY); });
    root.addEventListener('dblclick', (ev) => { if (!ev.target.closest('.gnode')) this.showMenu(ev.clientX, ev.clientY); });
    root.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      this.pan.x -= ev.deltaX; this.pan.y -= ev.deltaY;
      this._applyPan();
    }, { passive: false });
    root.addEventListener('keydown', (ev) => this._key(ev));
    // Drop a wire onto a port: the port's pointerup resolves the target.
    root.addEventListener('pointerup', (ev) => {
      if (!this.wire) return;
      const t = ev.target.closest && ev.target.closest('.gport');
      if (t) this.wire.target = { node: t.dataset.node, port: t.dataset.port };
    }, true);
  }

  _applyPan() {
    for (const [id, box] of this.nodeEls) {
      const n = this.graph.nodes.get(id);
      if (!n) continue;
      box.style.left = (this.pan.x + n.x) + 'px';
      box.style.top = (this.pan.y + n.y) + 'px';
    }
    for (const [id, p] of this.edgeEls) {
      const e = this.graph.edges.get(id);
      if (e) p.setAttribute('d', this.edgePath(e));
    }
  }

  _startDrag(ev, id) {
    ev.stopPropagation();
    this.select({ kind: 'node', id });
    const n = this.graph.nodes.get(id);
    this.drag = { id, lx: ev.clientX, ly: ev.clientY, ox: n.x, oy: n.y, moved: false };
    this.root.setPointerCapture(ev.pointerId);
  }

  _startWire(ev, nodeId, dir, port) {
    ev.stopPropagation();
    this.select({ kind: 'node', id: nodeId });
    this.root.classList.add('wiring');
    this.wire = { dir, cur: this.portPos(nodeId, dir, port.name), node: nodeId, port: port.name, kind: port.kind, end: this.portPos(nodeId, dir, port.name), target: null };
    this.root.setPointerCapture(ev.pointerId);
  }

  select(sel) {
    this.selected = sel;
    for (const [id, box] of this.nodeEls) box.classList.toggle('selected', !!(sel && sel.kind === 'node' && sel.id === id));
    for (const [id, p] of this.edgeEls) p.classList.toggle('selected', !!(sel && sel.kind === 'edge' && sel.id === id));
    this.hideMenu();
  }

  deleteSelected() {
    if (!this.selected) return;
    this.graph.beginAction();
    if (this.selected.kind === 'node') this.graph.removeNode(this.selected.id);
    else this.graph.disconnect(this.selected.id);
    this.graph.endAction();
    this.selected = null;
    this.render();
  }

  _key(ev) {
    if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); this.deleteSelected(); }
    else if (ev.key === 'Escape') { this.select(null); this.hideMenu(); }
  }

  // ---- add menu -------------------------------------------------------------------------
  showMenu(clientX, clientY) {
    const m = this.menu;
    m.textContent = '';
    const r = this.root.getBoundingClientRect();
    const groups = [...new Set(NODE_CATALOG.map((n) => n.group))];
    for (const g of groups) {
      el('div', 'gm-group', m).textContent = g;
      for (const n of NODE_CATALOG.filter((x) => x.group === g)) {
        const b = el('button', '', m);
        b.textContent = n.title;
        const t = el('span', 'gm-type', b); t.textContent = n.type;
        b.addEventListener('click', () => {
          const x = clientX - r.left - this.pan.x - NODE_W / 2;
          const y = clientY - r.top - this.pan.y - HEAD_H;
          this.graph.addNode(n.type, x, y);
          this.hideMenu();
        });
      }
    }
    m.style.left = (clientX - r.left) + 'px';
    m.style.top = (clientY - r.top) + 'px';
    m.classList.remove('hidden');
    // Keep the menu inside the canvas.
    const mw = m.offsetWidth, mh = m.offsetHeight;
    if (clientX - r.left + mw > r.width) m.style.left = (r.width - mw - 4) + 'px';
    if (clientY - r.top + mh > r.height) m.style.top = (r.height - mh - 4) + 'px';
  }

  hideMenu() { this.menu.classList.add('hidden'); }

  fit() {
    if (!this.graph.nodes.size) { this.pan = { x: 40, y: 30 }; this._applyPan(); return; }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of this.graph.nodes.values()) {
      minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + NODE_W); maxY = Math.max(maxY, n.y + HEAD_H + 40);
    }
    const r = this.root.getBoundingClientRect();
    const pad = 40;
    this.pan.x = Math.round((r.width - (maxX - minX)) / 2 - minX);
    this.pan.y = Math.round((r.height - (maxY - minY)) / 2 - minY);
    this._applyPan();
  }
}

function bezier(a, b) {
  const dx = Math.max(30, Math.abs(b.x - a.x) * 0.5);
  return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
}

function makeFieldInput(f, value, onChange) {
  if (f.type === 'boolean') {
    const i = el('input'); i.type = 'checkbox'; i.checked = !!value;
    i.addEventListener('change', () => onChange(i.checked));
    return i;
  }
  if (f.options && f.options.length) {
    const s = el('select');
    for (const o of f.options) { const op = el('option', '', s); op.value = o; op.textContent = o; }
    s.value = value;
    s.addEventListener('change', () => onChange(s.value));
    return s;
  }
  const i = el('input'); i.type = f.type === 'number' ? 'number' : 'text';
  if (f.type === 'number') i.step = 'any';
  i.value = value ?? '';
  i.addEventListener('change', () => onChange(f.type === 'number' ? Number(i.value) || 0 : i.value));
  return i;
}
