// LoomWeave scene document: Entity / Component / Field / Asset ID system,
// undo stack keyed by field ID, and AI-pending (unconfirmed) tracking.
// Pure data, no DOM or Three.js dependency, so the MCP server can share it.

let seq = 0;
function shortCode(len = 6) {
  const alphabet = '0123456789abcdefghjkmnpqrstuvwxyz';
  let s = '';
  for (let i = 0; i < len; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

export function newEntityId() { return `ent_${shortCode(6)}`; }
export function newComponentId(type) { return `cmp_${type.toLowerCase()}_${shortCode(4)}`; }
export function newAssetId(name) { return `as_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`; }
export function fieldId(componentId, path) { return `fld_${componentId.replace(/^cmp_/, '')}_${path.replace(/\./g, '_')}`; }

const COMPONENT_DEFAULTS = {
  MeshRenderer: { mesh: 'box', material: 'default', castShadow: true, receiveShadow: true },
  Light: { type: 'directional', color: '#ffffff', intensity: 1, range: 0, shadow: true },
  Camera: { projection: 'perspective', fov: 60, near: 0.1, far: 1000, clearColor: '#0f1115' },
  Rigidbody: { mass: 1, drag: 0, gravity: 1, isKinematic: false },
  Collider: { shape: 'box', size: [1, 1, 1], isTrigger: false },
  Script: { script: null, vars: {} },
  Image: { sprite: null, color: '#ffffff', raycastTarget: true },
  Button: { interactable: true, transition: 'colorTint', onClick: null },
  Text: { text: 'Text', fontSize: 14, color: '#e6e6e6', alignment: 'left', font: null },
  InputField: { placeholder: 'Enter text...', content: '', contentType: 'standard', onSubmit: null },
  Slider: { minValue: 0, maxValue: 1, value: 0.5, onValueChanged: null },
  Toggle: { isOn: false, transition: 'fade', onValueChanged: null },
  ScrollView: { content: null, movementType: 'elastic', horizontal: false, vertical: true }
};

export function isUIComponent(type) {
  return ['Image', 'Button', 'Text', 'InputField', 'Slider', 'Toggle', 'ScrollView', 'Canvas', 'Panel'].includes(type);
}

export class SceneDocument {
  constructor() {
    this.entities = new Map();
    this.root = { world: [], ui: [] };
    this.assets = new Map();
    this.styles = new Map();
    this.undo = [];
    this.redo = [];
    this._graveyard = new Map();
    this.listeners = new Set();
    this.revision = 0;
    this._explicitAction = false;
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(evt) { this.revision++; for (const fn of this.listeners) fn(evt, this); }

  addEntity({ name = 'Entity', layer = 'world', parent = null, pending = false } = {}) {
    const id = newEntityId();
    const entity = {
      id, name, layer, parent, children: [], components: new Map(), pending,
      transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
    };
    this.entities.set(id, entity);
    if (parent && this.entities.has(parent)) {
      this.entities.get(parent).children.push(id);
    } else {
      this.root[layer === 'ui' ? 'ui' : 'world'].push(id);
    }
    if (!pending) this._pushUndo({ type: 'addEntity', id });
    this._emit({ type: 'addEntity', id });
    return entity;
  }

  removeEntity(id) {
    const e = this.entities.get(id);
    if (!e) return false;
    for (const c of [...e.children]) this.removeEntity(c);
    if (e.parent && this.entities.has(e.parent)) {
      const p = this.entities.get(e.parent);
      p.children = p.children.filter((x) => x !== id);
    } else {
      this.root[e.layer === 'ui' ? 'ui' : 'world'] = this.root[e.layer === 'ui' ? 'ui' : 'world'].filter((x) => x !== id);
    }
    this.entities.delete(id);
    this._pushUndo({ type: 'removeEntity', snapshot: e });
    this._emit({ type: 'removeEntity', id });
    return true;
  }

  addComponent(entityId, type, values = {}) {
    const e = this.entities.get(entityId);
    if (!e) throw new Error(`entity not found: ${entityId}`);
    if (!COMPONENT_DEFAULTS[type]) throw new Error(`unknown component type: ${type}`);
    const id = newComponentId(type);
    const fields = { ...COMPONENT_DEFAULTS[type], ...values };
    e.components.set(id, { id, type, fields, pending: false });
    this._pushUndo({ type: 'addComponent', entityId, componentId: id });
    this._emit({ type: 'addComponent', entityId, componentId: id });
    return e.components.get(id);
  }

  setField(entityId, componentId, path, value, { source = 'human', pending = false } = {}) {
    const e = this.entities.get(entityId);
    if (!e) throw new Error(`entity not found: ${entityId}`);
    let target, key;
    if (componentId === 'transform') {
      target = e.transform; key = path;
    } else {
      const c = e.components.get(componentId);
      if (!c) throw new Error(`component not found: ${componentId}`);
      target = c.fields; key = path;
      c.pending = pending;
    }
    const prev = target[key];
    if (prev === value) return false;
    target[key] = value;
    this._pushUndo({ type: 'setField', entityId, componentId, path, prev, value, source });
    this._emit({ type: 'setField', entityId, componentId, path, value, prev, source });
    return true;
  }

  setTransform(entityId, path, value, opts = {}) {
    return this.setField(entityId, 'transform', path, value, opts);
  }

  // AI proposes a batch of node descriptions; they land as pending and are
  // invisible to the viewport until a human accepts them.
  proposeNodes(nodes, { source = 'ai' } = {}) {
    const ids = [];
    for (const n of nodes) {
      const e = this.addEntity({ name: n.name, layer: n.layer || 'world', parent: n.parent ?? null, pending: true });
      ids.push(e.id);
      if (n.transform) for (const [k, v] of Object.entries(n.transform)) this.setField(e.id, 'transform', k, v, { source, pending: true });
      if (n.components) for (const [type, values] of Object.entries(n.components || {})) this.addComponent(e.id, type, values);
    }
    return ids;
  }

  acceptPending(entityId) {
    const e = this.entities.get(entityId);
    if (!e) return false;
    e.pending = false;
    for (const c of e.components.values()) c.pending = false;
    this._pushUndo({ type: 'acceptPending', entityId });
    this._emit({ type: 'acceptPending', entityId });
    return true;
  }

  rejectPending(entityId) {
    const e = this.entities.get(entityId);
    if (!e || !e.pending) return false;
    this.removeEntity(entityId);
    return true;
  }

  // Every top-level mutation opens its own action unless an explicit action is
  // in progress (beginAction .. undoLast/redoLast). Inside an explicit action,
  // every entry joins the same undo step.
  _pushUndo(entry) {
    if (!this._explicitAction) {
      this.undo.push({ type: 'actionStart' });
      this.redo.length = 0;
    }
    this.undo.push(entry);
    this._trimUndo();
  }

  // Bound the undo stack by whole actions (never split a group), so trimming
  // can never orphan an entry from its marker or from the entity it needs.
  _trimUndo() {
    while (this.undo.length > 500) {
      // Drop the oldest action: a leading marker plus its entries up to the
      // next marker.
      let i = 1;
      while (i < this.undo.length && this.undo[i].type !== 'actionStart') i++;
      this.undo.splice(0, i);
    }
  }

  _writeField(entityId, componentId, path, value) {
    const e = this.entities.get(entityId);
    if (!e) return;
    if (componentId === 'transform') { e.transform[path] = value; return; }
    const c = e.components.get(componentId);
    if (c) c.fields[path] = value;
  }

  // Undo one *user action*. Actions are delimited by `beginAction()` markers
  // pushed onto the undo stack: "add entity + its default components" is one
  // action even though it pushes several entries. The redo stack mirrors the
  // same grouping with `actionStart` markers so redo replays a whole action.
  // Open an explicit multi-entry action. Every mutation until endAction()
  // joins the same undo step. Must be paired with endAction().
  beginAction(label = '') {
    this.undo.push({ type: 'actionStart', label });
    this.redo.length = 0;
    this._explicitAction = true;
  }

  // Close an explicit action. Further mutations open their own undo step.
  endAction() {
    this._explicitAction = false;
  }

  undoLast() {
    this._explicitAction = false;
    const group = [];
    while (this.undo.length) {
      const entry = this.undo.pop();
      if (entry.type === 'actionStart') break;
      this._invert(entry);
      group.push(entry);
    }
    if (!group.length) return null;
    // group is in undo (LIFO) order; redo pops LIFO again, so pushing it
    // as-is replays the entries in their original chronological order.
    this.redo.push({ type: 'actionStart' }, ...group);
    this._emit({ type: 'undo', entries: group });
    return group;
  }

  redoLast() {
    this._explicitAction = false;
    if (!this.redo.length) return null;
    const group = [];
    while (this.redo.length) {
      const entry = this.redo.pop();
      if (entry.type === 'actionStart') break;
      this._replay(entry);
      group.push(entry);
    }
    if (!group.length) return null;
    // Same reasoning as undoLast: keep LIFO order so the next undo inverts
    // in reverse chronological order again.
    this.undo.push({ type: 'actionStart' }, ...group);
    this._emit({ type: 'redo', entries: group });
    return group;
  }

  _invert(entry) {
    switch (entry.type) {
      case 'setField':
        this._writeField(entry.entityId, entry.componentId, entry.path, entry.prev);
        break;
      case 'addEntity':
        this._graveyard.set(entry.id, this.entities.get(entry.id));
        this._detachEntity(entry.id);
        break;
      case 'removeEntity':
        this._reattachEntity(entry.snapshot);
        break;
      case 'addComponent': {
        const e = this.entities.get(entry.entityId);
        if (e) { this._graveyard.set(entry.componentId, e.components.get(entry.componentId)); e.components.delete(entry.componentId); }
        break;
      }
      case 'acceptPending': {
        const e = this.entities.get(entry.entityId);
        if (e) { e.pending = true; for (const c of e.components.values()) c.pending = true; }
        break;
      }
      default: break;
    }
  }

  _replay(entry) {
    switch (entry.type) {
      case 'setField':
        this._writeField(entry.entityId, entry.componentId, entry.path, entry.value);
        break;
      case 'addEntity':
        this._reattachEntity(this._graveyard.get(entry.id));
        break;
      case 'removeEntity':
        this._detachEntity(entry.snapshot.id);
        break;
      case 'addComponent': {
        const e = this.entities.get(entry.entityId);
        const c = this._graveyard.get(entry.componentId);
        if (e && c) e.components.set(c.id, c);
        break;
      }
      case 'acceptPending': {
        const e = this.entities.get(entry.entityId);
        if (e) { e.pending = false; for (const c of e.components.values()) c.pending = false; }
        break;
      }
      default: break;
    }
  }

  _detachEntity(id) {
    const e = this.entities.get(id);
    if (!e) return;
    if (e.parent && this.entities.has(e.parent)) {
      const p = this.entities.get(e.parent);
      p.children = p.children.filter((x) => x !== id);
    } else {
      const k = e.layer === 'ui' ? 'ui' : 'world';
      this.root[k] = this.root[k].filter((x) => x !== id);
    }
    this.entities.delete(id);
  }

  _reattachEntity(e) {
    if (!e) return;
    this.entities.set(e.id, e);
    if (e.parent && this.entities.has(e.parent)) {
      const p = this.entities.get(e.parent);
      if (!p.children.includes(e.id)) p.children.push(e.id);
    } else {
      const k = e.layer === 'ui' ? 'ui' : 'world';
      if (!this.root[k].includes(e.id)) this.root[k].push(e.id);
    }
  }

  serialize() {
    const out = { entities: [], root: this.root, files: [] };
    for (const e of this.entities.values()) {
      out.entities.push({
        ...e,
        components: [...e.components.values()].map((c) => ({ id: c.id, type: c.type, fields: { ...c.fields }, pending: c.pending }))
      });
    }
    if (this.files) for (const f of this.files.values()) out.files.push({ path: f.path, kind: f.kind, content: f.content });
    return out;
  }

  pendingIds() {
    return [...this.entities.values()].filter((e) => e.pending).map((e) => e.id);
  }

  load(data) {
    this.entities.clear();
    this.root = data.root || { world: [], ui: [] };
    this.assets.clear();
    for (const e of data.entities || []) {
      const entity = { ...e, components: new Map() };
      for (const c of e.components || []) entity.components.set(c.id, { ...c, fields: { ...c.fields } });
      this.entities.set(e.id, entity);
    }
    if (Array.isArray(data.files)) {
      this.files = new Map();
      for (const f of data.files) if (f?.path) this.files.set(f.path, { path: f.path, kind: f.kind || 'script', content: f.content ?? '' });
    }
    this.undo.length = 0;
    this.redo.length = 0;
    this._emit({ type: 'load' });
  }
}
