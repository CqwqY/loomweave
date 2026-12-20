// LoomWeave logic graph: the data behind the visual-scripting canvas.
// Nodes carry a type from a small built-in catalogue plus per-port default
// values; edges connect an output port to an input port. Pure data with its
// own undo stack, so the MCP server can drive it exactly like the scene doc.
//
// Phase 1 scope: nodes + edges + positions, undo/redo, serialize. The node
// catalogue here is a starter set (event / action / math / logic) that the
// canvas can already render and wire; the runtime (compiling a graph into a
// project script) is phase 3.

function shortCode(len = 6) {
  const alphabet = '0123456789abcdefghjkmnpqrstuvwxyz';
  let s = '';
  for (let i = 0; i < len; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

export function newNodeId() { return `node_${shortCode(6)}`; }
export function newEdgeId() { return `edge_${shortCode(6)}`; }

// Each catalogue entry declares its ports. `exec` ports carry control flow,
// `data` ports carry values (typed). `fields` are inline editable values on
// the node itself (shown as a small input inside the node body).
export const NODE_CATALOG = [
  { type: 'OnStart', group: 'Events', title: '开始时', ins: [], outs: [{ name: 'out', kind: 'exec' }] },
  { type: 'OnUpdate', group: 'Events', title: '每帧', ins: [], outs: [{ name: 'out', kind: 'exec' }, { name: 'dt', kind: 'data', dataType: 'number' }] },
  { type: 'OnKeyDown', group: 'Events', title: '按键按下', ins: [], outs: [{ name: 'out', kind: 'exec' }, { name: 'key', kind: 'data', dataType: 'string' }], fields: [{ key: 'key', label: '按键', type: 'string', value: 'Space' }] },
  { type: 'OnCollision', group: 'Events', title: '碰撞时', ins: [], outs: [{ name: 'out', kind: 'exec' }, { name: 'other', kind: 'data', dataType: 'entity' }] },
  { type: 'SetPosition', group: 'Actions', title: '设置位置', ins: [{ name: 'in', kind: 'exec' }, { name: 'target', kind: 'data', dataType: 'entity' }, { name: 'position', kind: 'data', dataType: 'vec3' }], outs: [{ name: 'out', kind: 'exec' }] },
  { type: 'Rotate', group: 'Actions', title: '旋转', ins: [{ name: 'in', kind: 'exec' }, { name: 'target', kind: 'data', dataType: 'entity' }, { name: 'degrees', kind: 'data', dataType: 'number' }], outs: [{ name: 'out', kind: 'exec' }], fields: [{ key: 'degrees', label: '角度', type: 'number', value: 90 }] },
  { type: 'Log', group: 'Actions', title: '打印日志', ins: [{ name: 'in', kind: 'exec' }, { name: 'message', kind: 'data', dataType: 'any' }], outs: [{ name: 'out', kind: 'exec' }], fields: [{ key: 'message', label: '内容', type: 'string', value: 'Hello' }] },
  { type: 'Add', group: 'Math', title: '加', ins: [{ name: 'a', kind: 'data', dataType: 'number' }, { name: 'b', kind: 'data', dataType: 'number' }], outs: [{ name: 'out', kind: 'data', dataType: 'number' }], fields: [{ key: 'a', label: 'A', type: 'number', value: 0 }, { key: 'b', label: 'B', type: 'number', value: 0 }] },
  { type: 'Multiply', group: 'Math', title: '乘', ins: [{ name: 'a', kind: 'data', dataType: 'number' }, { name: 'b', kind: 'data', dataType: 'number' }], outs: [{ name: 'out', kind: 'data', dataType: 'number' }], fields: [{ key: 'a', label: 'A', type: 'number', value: 1 }, { key: 'b', label: 'B', type: 'number', value: 1 }] },
  { type: 'Branch', group: 'Logic', title: '分支', ins: [{ name: 'in', kind: 'exec' }, { name: 'condition', kind: 'data', dataType: 'boolean' }], outs: [{ name: 'true', kind: 'exec' }, { name: 'false', kind: 'exec' }], fields: [{ key: 'condition', label: '条件', type: 'boolean', value: true }] },
  { type: 'Compare', group: 'Logic', title: '比较', ins: [{ name: 'a', kind: 'data', dataType: 'number' }, { name: 'b', kind: 'data', dataType: 'number' }], outs: [{ name: 'out', kind: 'data', dataType: 'boolean' }], fields: [{ key: 'op', label: '运算', type: 'string', value: '>', options: ['>', '>=', '<', '<=', '==', '!='] }] },
];

export const NODE_TYPES = new Map(NODE_CATALOG.map((n) => [n.type, n]));

export function portSpec(nodeType, dir, name) {
  const def = NODE_TYPES.get(nodeType);
  if (!def) return null;
  return (dir === 'in' ? def.ins : def.outs).find((p) => p.name === name) || null;
}

// Data-port colour by type (matches the canvas legend). Exec ports are white.
export const DATA_COLORS = {
  number: '#e8b04a',
  string: '#9ccf6a',
  boolean: '#d97b6c',
  vec3: '#6ab0c9',
  entity: '#c48ad6',
  any: '#a0a0a0',
};

export class LogicGraph {
  constructor() {
    this.nodes = new Map();   // id -> { id, type, x, y, fields }
    this.edges = new Map();   // id -> { id, from: [nodeId, port], to: [nodeId, port] }
    this.undo = [];
    this.redo = [];
    this.listeners = new Set();
    this.revision = 0;
    this._explicitAction = false;
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(evt) { this.revision++; for (const fn of this.listeners) fn(evt, this); }

  _pushUndo(entry) {
    if (!this._explicitAction) {
      this.undo.push({ type: 'actionStart' });
      this.redo.length = 0;
    }
    this.undo.push(entry);
    while (this.undo.length > 500) {
      let i = 1;
      while (i < this.undo.length && this.undo[i].type !== 'actionStart') i++;
      this.undo.splice(0, i);
    }
  }

  beginAction() {
    this.undo.push({ type: 'actionStart' });
    this.redo.length = 0;
    this._explicitAction = true;
  }
  endAction() { this._explicitAction = false; }

  addNode(type, x = 0, y = 0, { id: explicitId = null } = {}) {
    const def = NODE_TYPES.get(type);
    if (!def) throw new Error(`unknown node type: ${type}`);
    const id = explicitId && !this.nodes.has(explicitId) ? explicitId : newNodeId();
    const fields = {};
    for (const f of def.fields || []) fields[f.key] = f.value;
    const node = { id, type, x: Math.round(x), y: Math.round(y), fields };
    this.nodes.set(id, node);
    this._pushUndo({ type: 'addNode', id });
    this._emit({ type: 'addNode', id });
    return node;
  }

  removeNode(id) {
    const n = this.nodes.get(id);
    if (!n) return false;
    const attached = [...this.edges.values()].filter((e) => e.from[0] === id || e.to[0] === id);
    if (attached.length && !this._explicitAction) this.beginAction();
    for (const e of attached) this._removeEdge(e.id);
    this.nodes.delete(id);
    this._pushUndo({ type: 'removeNode', snapshot: { ...n, fields: { ...n.fields } }, edges: attached.map((e) => ({ ...e, from: [...e.from], to: [...e.to] })) });
    if (attached.length && !this._explicitAction) this.endAction();
    this._emit({ type: 'removeNode', id });
    return true;
  }
  _removeEdge(id) {
    const e = this.edges.get(id);
    if (!e) return false;
    this.edges.delete(id);
    this._pushUndo({ type: 'removeEdge', snapshot: { ...e, from: [...e.from], to: [...e.to] } });
    this._emit({ type: 'removeEdge', id });
    return true;
  }

  // Connect an output port to an input port. Rejects dangling ports, duplicate
  // links and the one-exec-input rule (a data input may take several wires,
  // but an exec input can have at most one).
  connect(fromNode, fromPort, toNode, toPort, { id: explicitId = null } = {}) {
    const a = this.nodes.get(fromNode), b = this.nodes.get(toNode);
    if (!a || !b) throw new Error('node not found');
    const po = portSpec(a.type, 'out', fromPort), pi = portSpec(b.type, 'in', toPort);
    if (!po || !pi) throw new Error('port not found');
    if (po.kind !== pi.kind) throw new Error('exec and data ports cannot be mixed');
    if (fromNode === toNode) throw new Error('cannot connect a node to itself');
    if (pi.kind === 'exec' && [...this.edges.values()].some((e) => e.to[0] === toNode && e.to[1] === toPort)) {
      throw new Error('exec input already connected');
    }
    if ([...this.edges.values()].some((e) => e.from[0] === fromNode && e.from[1] === fromPort && e.to[0] === toNode && e.to[1] === toPort)) {
      throw new Error('edge already exists');
    }
    const id = explicitId && !this.edges.has(explicitId) ? explicitId : newEdgeId();
    const edge = { id, from: [fromNode, fromPort], to: [toNode, toPort] };
    this.edges.set(id, edge);
    this._pushUndo({ type: 'addEdge', id });
    this._emit({ type: 'addEdge', id });
    return edge;
  }

  disconnect(id) {
    const e = this.edges.get(id);
    if (!e) return false;
    return this._removeEdge(id);
  }

  setField(id, key, value) {
    const n = this.nodes.get(id);
    if (!n) return false;
    const prev = n.fields[key];
    if (prev === value) return false;
    n.fields[key] = value;
    this._pushUndo({ type: 'setField', id, key, prev, value });
    this._emit({ type: 'setField', id, key, value, prev });
    return true;
  }

  moveNode(id, x, y) {
    const n = this.nodes.get(id);
    if (!n) return false;
    if (n.x === x && n.y === y) return false;
    const prev = { x: n.x, y: n.y };
    n.x = Math.round(x); n.y = Math.round(y);
    this._pushUndo({ type: 'moveNode', id, prev, value: { x: n.x, y: n.y } });
    this._emit({ type: 'moveNode', id });
    return true;
  }

  // Invert returns the mirror entry (no external snapshot state): addNode
  // <-> removeNode, addEdge <-> removeEdge, setField/moveNode swap prev/value.
  // undoLast pushes the mirror to redo; redoLast inverts it back.
  _invert(entry) {
    switch (entry.type) {
      case 'addNode': {
        const n = this.nodes.get(entry.id);
        const snapshot = n ? { ...n, fields: { ...n.fields } } : null;
        const edges = [...this.edges.values()].filter((e) => e.from[0] === entry.id || e.to[0] === entry.id).map((e) => ({ ...e, from: [...e.from], to: [...e.to] }));
        for (const e of edges) this.edges.delete(e.id);
        if (n) this.nodes.delete(entry.id);
        return { type: 'removeNode', snapshot, edges };
      }
      case 'removeNode': {
        const n = entry.snapshot;
        if (!n) return { type: 'addNode', id: null };
        this.nodes.set(n.id, { ...n, fields: { ...n.fields } });
        for (const e of entry.edges) this.edges.set(e.id, { ...e, from: [...e.from], to: [...e.to] });
        return { type: 'addNode', id: n.id };
      }
      case 'addEdge': {
        const e = this.edges.get(entry.id);
        if (!e) return { type: 'removeEdge', snapshot: null };
        const snap = { ...e, from: [...e.from], to: [...e.to] };
        this.edges.delete(entry.id);
        return { type: 'removeEdge', snapshot: snap };
      }
      case 'removeEdge': {
        const e = entry.snapshot;
        if (!e) return { type: 'addEdge', id: null };
        this.edges.set(e.id, { ...e, from: [...e.from], to: [...e.to] });
        return { type: 'addEdge', id: e.id };
      }
      case 'setField': {
        const n = this.nodes.get(entry.id);
        if (!n) return entry;
        const cur = n.fields[entry.key];
        n.fields[entry.key] = entry.prev;
        return { type: 'setField', id: entry.id, key: entry.key, prev: cur, value: entry.prev };
      }
      case 'moveNode': {
        const n = this.nodes.get(entry.id);
        if (!n) return entry;
        const cur = { x: n.x, y: n.y };
        n.x = entry.prev.x; n.y = entry.prev.y;
        return { type: 'moveNode', id: entry.id, prev: cur, value: { ...entry.prev } };
      }
      default: return entry;
    }
  }

  undoLast() {
    this._explicitAction = false;
    const group = [];
    const mirrors = [];
    while (this.undo.length) {
      const entry = this.undo.pop();
      if (entry.type === 'actionStart') break;
      mirrors.push(this._invert(entry));
      group.push(entry);
    }
    if (!group.length) return null;
    this.redo.push({ type: 'actionStart' }, ...mirrors);
    this._emit({ type: 'undo', entries: group });
    return group;
  }

  redoLast() {
    this._explicitAction = false;
    if (!this.redo.length) return null;
    const group = [];
    const mirrors = [];
    while (this.redo.length) {
      const entry = this.redo.pop();
      if (entry.type === 'actionStart') break;
      mirrors.push(this._invert(entry));
      group.push(entry);
    }
    if (!group.length) return null;
    this.undo.push({ type: 'actionStart' }, ...mirrors);
    this._emit({ type: 'redo', entries: group });
    return group;
  }

  serialize() {
    return {
      nodes: [...this.nodes.values()].map((n) => ({ id: n.id, type: n.type, x: n.x, y: n.y, fields: { ...n.fields } })),
      edges: [...this.edges.values()].map((e) => ({ id: e.id, from: [...e.from], to: [...e.to] }))
    };
  }

  load(data) {
    this.nodes.clear();
    this.edges.clear();
    for (const n of data?.nodes || []) this.nodes.set(n.id, { id: n.id, type: n.type, x: n.x || 0, y: n.y || 0, fields: { ...(n.fields || {}) } });
    for (const e of data?.edges || []) this.edges.set(e.id, { id: e.id, from: [...e.from], to: [...e.to] });
    this.undo.length = 0;
    this.redo.length = 0;
    this._emit({ type: 'load' });
  }

  // Edges touching a port, used by the canvas to know which sockets are live.
  edgesAt(nodeId, dir, port) {
    return [...this.edges.values()].filter((e) => (dir === 'out' ? e.from : e.to)[0] === nodeId && (dir === 'out' ? e.from : e.to)[1] === port);
  }
}
