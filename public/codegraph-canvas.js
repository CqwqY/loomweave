// Read-only canvas for code-derived graphs (function level, drill-down to
// statement level). Layout is deterministic from source line numbers: the
// graph is a map of the code, not a freely-editable diagram. Selecting a node
// reports { node, line } so the editor can jump to the matching source line.

const NODE_W = 220;
const ROW_H = 20;
const HEAD_H = 30;
const LINE_GAP = 12;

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

export class CodeGraphCanvas {
  constructor(root, { onSelect = null, onDrill = null, onBack = null, onEdit = null } = {}) {
    this.root = root;
    this.gEdges = root.querySelector('#graph-edges');
    this.gNodes = root.querySelector('#graph-nodes');
    this.onSelect = onSelect;
    this.onDrill = onDrill;
    this.onBack = onBack;
    this.onEdit = onEdit;
    this.data = { nodes: [], edges: [] };
    this.selected = null;
    this.pan = { x: 40, y: 30 };
    this.nodeEls = new Map();
    this._bind();
  }

  setData(data, mode) {
    this.data = data || { nodes: [], edges: [] };
    this.mode = mode;
    // Deterministic layout: source order vertically, one column.
    const sorted = [...this.data.nodes].sort((a, b) => (a.line || 0) - (b.line || 0));
    const pos = new Map();
    let y = 0;
    for (const n of sorted) {
      pos.set(n.id, { x: 0, y });
      y += this._nodeHeight(n) + LINE_GAP;
    }
    this._pos = pos;
    this.selected = null;
    this.render();
  }

  _nodeHeight(n) {
    const rows = this.mode === 'functions' ? 1 + (n.params?.length ? 1 : 0) : 1;
    return HEAD_H + rows * ROW_H + 10;
  }

  render() {
    this.gNodes.textContent = '';
    this.gEdges.textContent = '';
    this.nodeEls.clear();
    for (const n of this.data.nodes) this._renderNode(n);
    for (const e of this.data.edges) this._renderEdge(e);
  }

  _renderEdge(e) {
    const a = this._pos.get(e.from), b = this._pos.get(e.to);
    if (!a || !b) return;
    const p1 = { x: this.pan.x + a.x + NODE_W, y: this.pan.y + a.y + HEAD_H / 2 };
    const p2 = { x: this.pan.x + b.x, y: this.pan.y + b.y + HEAD_H / 2 };
    const dx = Math.max(40, Math.abs(p2.x - p1.x) * 0.6);
    ns('path', {
      d: `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`,
      class: 'graph-edge' + (this.selected && this.selected === e.id ? ' selected' : '')
    }, this.gEdges);
  }

  _renderNode(n) {
    const p = this._pos.get(n.id);
    const box = el('div', 'gnode cgnode' + (this.selected === n.id ? ' selected' : ''), this.gNodes);
    box.style.left = (this.pan.x + p.x) + 'px';
    box.style.top = (this.pan.y + p.y) + 'px';
    box.style.width = NODE_W + 'px';
    box.dataset.id = n.id;
    const head = el('div', 'gnode-head', box);
    const title = this.mode === 'functions' ? (n.name || '(anonymous)') : `${n.kind}: ${n.name || ''}`;
    if (n.edit) {
      const input = el('input', 'cg-edit', head, title);
      input.dataset.editKey = n.edit.key;
      input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      input.addEventListener('dblclick', (ev) => ev.stopPropagation());
      input.addEventListener('change', () => {
        input.value = n.edit.value;
        this.onEdit?.(n, input.value);
      });
    } else {
      el('span', 'cg-title', head, title);
    }
    el('span', 'gtag', head, 'L' + (n.line || '?'));
    const body = el('div', 'gnode-body', box);
    if (this.mode === 'functions') {
      if (n.params && n.params.length) el('div', 'grow', body, '(' + n.params.join(', ') + ')');
      el('div', 'cg-calls', body, `${n.callCount || 0} 处调用`);
    } else {
      el('div', 'cg-text', body, (n.text || '').slice(0, 90));
    }
    box.addEventListener('pointerdown', (ev) => { ev.stopPropagation(); this.select(n.id); });
    box.addEventListener('dblclick', (ev) => {
      ev.stopPropagation();
      if (this.mode === 'functions') this.onDrill?.(n);
      else this.onSelect?.(n);
    });
    this.nodeEls.set(n.id, box);
  }

  select(id) {
    this.selected = id;
    for (const [nid, box] of this.nodeEls) box.classList.toggle('selected', nid === id);
    const node = this.data.nodes.find((n) => n.id === id);
    if (node) this.onSelect?.(node);
  }

  _bind() {
    const root = this.root;
    root.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.gnode')) return;
      if (ev.button === 0) this.select(null);
      if (ev.button === 1 || ev.button === 2 || ev.shiftKey) {
        const p = { sx: ev.clientX, sy: ev.clientY, ox: this.pan.x, oy: this.pan.y };
        const move = (e) => { this.pan.x = p.ox + e.clientX - p.sx; this.pan.y = p.oy + e.clientY - p.sy; this._applyPan(); };
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      }
    });
    root.addEventListener('wheel', (ev) => { ev.preventDefault(); this.pan.x -= ev.deltaX; this.pan.y -= ev.deltaY; this._applyPan(); }, { passive: false });
  }

  _applyPan() {
    for (const [id, box] of this.nodeEls) {
      const p = this._pos.get(id);
      if (!p) continue;
      box.style.left = (this.pan.x + p.x) + 'px';
      box.style.top = (this.pan.y + p.y) + 'px';
    }
    this.renderEdgesOnly();
  }

  renderEdgesOnly() {
    this.gEdges.textContent = '';
    for (const e of this.data.edges) this._renderEdge(e);
  }

  fit() { this.pan = { x: 40, y: 20 }; this._applyPan(); }
  focus(id) {
    const node = this.data.nodes.find((n) => n.id === id);
    if (!node) return;
    this.select(id);
    const p = this._pos.get(id);
    const r = this.root.getBoundingClientRect();
    this.pan.y = Math.round(r.height / 2 - p.y - this._nodeHeight(node) / 2);
    this._applyPan();
  }
}
