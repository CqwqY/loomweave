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
  // Built-in rendering (Three.js) and physics (cannon-es) components.
  MeshRenderer: {
    mesh: 'box', material: 'default', color: '#c9c9c9', castShadow: true, receiveShadow: true,
    metalness: 0.1, roughness: 0.65, emissive: '#000000', opacity: 1, wireframe: false
  },
  Light: { type: 'directional', color: '#ffffff', intensity: 1, range: 0, shadow: true },
  Camera: { projection: 'perspective', fov: 60, near: 0.1, far: 1000, clearColor: '#0f1115' },
  // Rigidbody follows Unity: mode replaces isKinematic (dynamic | static | kinematic).
  Rigidbody: {
    mode: 'dynamic', mass: 1, drag: 0.01, angularDrag: 0.05, gravityScale: 1, useGravity: true,
    freezeRotation: false, lockPosition: [false, false, false]
  },
  // Collider follows UE's split: simple primitive shapes vs complex mesh
  // collision (per-triangle of the rendered geometry).
  Collider: {
    collision: 'simple', shape: 'box', size: [1, 1, 1], radius: 0.5, height: 1,
    center: [0, 0, 0], isTrigger: false, friction: 0.3, restitution: 0.1
  },
  Script: { script: null, vars: {} },
  // Mirror of a live project object's self-declared fields (fields()/getField()/
  // setField() on the mount handle). Not in the catalogue: the project owns
  // the schema, the editor only renders and writes it back.
  LiveFields: {},
  Image: { sprite: null, color: '#ffffff', raycastTarget: true },
  Button: { interactable: true, transition: 'colorTint', onClick: null },
  Text: { text: 'Text', fontSize: 14, color: '#e6e6e6', alignment: 'left', font: null },
  InputField: { placeholder: 'Enter text...', content: '', contentType: 'standard', onSubmit: null },
  Slider: { minValue: 0, maxValue: 1, value: 0.5, onValueChanged: null },
  Toggle: { isOn: false, transition: 'fade', onValueChanged: null },
  ScrollView: { content: null, movementType: 'elastic', horizontal: false, vertical: true }
};

// Deep copy of a component type's default fields (null when unknown type).
export function componentDefaults(type) {
  return COMPONENT_DEFAULTS[type] ? JSON.parse(JSON.stringify(COMPONENT_DEFAULTS[type])) : null;
}
export function isUIComponent(type) {
  return ['Image', 'Button', 'Text', 'InputField', 'Slider', 'Toggle', 'ScrollView', 'Canvas', 'Panel'].includes(type);
}
// Component catalogue for the "add component" menu: every known type with
// its layer grouping. `custom` types (not in COMPONENT_DEFAULTS) are still
// allowed by addComponent; they simply start with no fields.
export const COMPONENT_CATALOG = [
  { group: '物理', types: ['Rigidbody', 'Collider'] },
  { group: '渲染', types: ['MeshRenderer', 'Light', 'Camera'] },
  { group: '逻辑', types: ['Script'] },
  { group: 'UI', types: ['Image', 'Button', 'Text', 'InputField', 'Slider', 'Toggle', 'ScrollView'] },
];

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
    this._silentAction = false;
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(evt) { this.revision++; for (const fn of this.listeners) fn(evt, this); }

  addEntity({ name = 'Entity', layer = 'world', parent = null, pending = false, id: explicitId = null } = {}) {
    // An explicit id lets the editor mirror a live project object 1:1.
    const id = explicitId && !this.entities.has(explicitId) ? explicitId : newEntityId();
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
    // Pending (AI-proposed) entities are undoable too: the proposal itself
    // is an action the human may want to take back.
    this._pushUndo({ type: 'addEntity', id });
    this._emit({ type: 'addEntity', id });
    return entity;
  }

  removeEntity(id) {
    const e = this.entities.get(id);
    if (!e) return false;
    // Removing a parent removes its subtree. Make that one undo step so a
    // single undo brings back the whole subtree, not just the root.
    const subtree = e.children.length > 0;
    const opened = subtree && !this._explicitAction;
    if (opened) this.beginAction('removeTree');
    this._removeOne(e);
    if (opened) this.endAction();
    return true;
  }

  _removeOne(e) {
    for (const cid of [...e.children]) {
      const c = this.entities.get(cid);
      if (c) this._removeOne(c);
    }
    const id = e.id;
    if (e.parent && this.entities.has(e.parent)) {
      const p = this.entities.get(e.parent);
      p.children = p.children.filter((x) => x !== id);
    } else {
      const k = e.layer === 'ui' ? 'ui' : 'world';
      this.root[k] = this.root[k].filter((x) => x !== id);
    }
    this.entities.delete(id);
    this._pushUndo({ type: 'removeEntity', snapshot: e });
    this._emit({ type: 'removeEntity', id });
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

  // Remove one component. Undoable as its own step (the component object is
  // parked in the graveyard so redo can bring the very same object back).
  removeComponent(entityId, componentId) {
    const e = this.entities.get(entityId);
    const c = e?.components.get(componentId);
    if (!e || !c) return false;
    // Park the live component object so undo/redo restore the very same object
    // (suggestions and all), not a reconstructed copy.
    this._graveyard.set(componentId, c);
    e.components.delete(componentId);
    this._pushUndo({ type: 'removeComponent', entityId, componentId });
    this._emit({ type: 'removeComponent', entityId, componentId });
    return true;
  }

  // Rename an entity. The editor used to write e.name directly, which left
  // renames outside the undo stack; every rename now goes through here.
  renameEntity(entityId, name) {
    const e = this.entities.get(entityId);
    if (!e) return false;
    const next = String(name ?? '');
    if (e.name === next) return false;
    const prev = e.name;
    e.name = next;
    this._pushUndo({ type: 'renameEntity', entityId, prev, value: next });
    this._emit({ type: 'renameEntity', entityId, value: next, prev });
    return true;
  }

  setField(entityId, componentId, path, value, { source = 'human', pending = false } = {}) {
    const e = this.entities.get(entityId);
    if (!e) throw new Error(`entity not found: ${entityId}`);
    let target, comp = null;
    if (componentId === 'transform') {
      target = e.transform;
    } else {
      comp = e.components.get(componentId);
      if (!comp) throw new Error(`component not found: ${componentId}`);
      target = comp.fields;
    }
    const isAi = source === 'ai' || pending;

    if (isAi) {
      // AI never writes the live value. The suggestion is stored beside the
      // field and only becomes real when a human accepts it. This is what
      // makes "human edits win" hold in every ordering, and gives the human
      // a rejectable per-field proposal.
      const bag = comp ? (comp.suggestions ??= {}) : (e.suggestions ??= {});
      const prevSuggestion = bag[path];
      if (prevSuggestion === value) return false;
      bag[path] = value;
      this._pushUndo({ type: 'suggestField', entityId, componentId, path, value, prevSuggestion });
      this._emit({ type: 'suggestField', entityId, componentId, path, value, source });
      return true;
    }

    // Human write: the real value changes and any AI suggestion on this
    // field is consumed -- the human's decision is final.
    const hadSuggestion = this._clearSuggestion(e, comp, path);
    const prev = target[path];
    if (prev === value && !hadSuggestion) return false;
    target[path] = value;
    this._pushUndo({ type: 'setField', entityId, componentId, path, prev, value, source, clearedSuggestion: hadSuggestion || undefined });
    this._emit({ type: 'setField', entityId, componentId, path, value, prev, source });
    return true;
  }

  _getSuggestion(e, comp, path) {
    return comp ? comp.suggestions?.[path] : e.suggestions?.[path];
  }

  _clearSuggestion(e, comp, path) {
    const bag = comp ? comp.suggestions : e.suggestions;
    if (!bag || !(path in bag)) return undefined;
    const v = bag[path];
    delete bag[path];
    if (Object.keys(bag).length === 0) {
      if (comp) delete comp.suggestions; else delete e.suggestions;
    }
    return v;
  }

  // Accept an AI suggestion on one field: it becomes the live value.
  acceptSuggestion(entityId, componentId, path) {
    const e = this.entities.get(entityId);
    if (!e) return false;
    const comp = componentId === 'transform' ? null : e.components.get(componentId);
    if (componentId !== 'transform' && !comp) return false;
    const v = this._getSuggestion(e, comp, path);
    if (v === undefined) return false;
    const target = comp ? comp.fields : e.transform;
    this._pushUndo({ type: 'acceptSuggestion', entityId, componentId, path, prev: target[path], value: v });
    target[path] = v;
    this._clearSuggestion(e, comp, path);
    this._emit({ type: 'acceptSuggestion', entityId, componentId, path, value: v });
    return true;
  }

  // Reject an AI suggestion on one field: drop it, keep the live value.
  rejectSuggestion(entityId, componentId, path) {
    const e = this.entities.get(entityId);
    if (!e) return false;
    const comp = componentId === 'transform' ? null : e.components.get(componentId);
    if (componentId !== 'transform' && !comp) return false;
    const v = this._getSuggestion(e, comp, path);
    if (v === undefined) return false;
    this._pushUndo({ type: 'rejectSuggestion', entityId, componentId, path, value: v });
    this._clearSuggestion(e, comp, path);
    this._emit({ type: 'rejectSuggestion', entityId, componentId, path });
    return true;
  }

  setTransform(entityId, path, value, opts = {}) {
    return this.setField(entityId, 'transform', path, value, opts);
  }

  // Record an editor-side operation (file create / delete / rename on disk,
  // which live outside the scene document) as one undo step. `invert` and
  // `replay` are async functions the editor supplies; they are invoked by
  // undoLast / redoLast through the 'external' entry type.
  async recordExternalStep(label, invert, replay) {
    if (typeof invert !== 'function' || typeof replay !== 'function') return false;
    this._pushUndo({ type: 'external', label, invert, replay });
    this._emit({ type: 'externalStep', label });
    return true;
  }

  // Record a field change that was already applied silently (e.g. the net
  // result of a gizmo drag) as ONE undo step. The live value is assumed to
  // already equal `value`; only the history entry is written.
  recordFieldStep(entityId, componentId, path, prev, value, source = 'human') {
    const e = this.entities.get(entityId);
    if (!e) return false;
    if (prev.length === value.length && prev.every((v, i) => v === value[i])) return false;
    this._pushUndo({ type: 'setField', entityId, componentId, path, prev: Array.isArray(prev) ? [...prev] : prev, value: Array.isArray(value) ? [...value] : value, source });
    this._emit({ type: 'setField', entityId, componentId, path, value, prev, source });
    return true;
  }

  // AI proposes a batch of node descriptions; they land as pending and are
  // invisible to the viewport until a human accepts them. The batch is
  // atomic: if any node fails, nothing from the batch stays behind.
  proposeNodes(nodes, { source = 'ai' } = {}) {
    this.beginAction('propose');
    try {
      const ids = [];
      for (const n of nodes) {
        const e = this.addEntity({ name: n.name, layer: n.layer || 'world', parent: n.parent ?? null, pending: true });
        ids.push(e.id);
        if (n.transform) for (const [k, v] of Object.entries(n.transform)) this.setField(e.id, 'transform', k, v, { source, pending: true });
        if (n.components) for (const [type, values] of Object.entries(n.components || {})) this.addComponent(e.id, type, values);
      }
      this.endAction();
      return ids;
    } catch (err) {
      this.endAction();
      this.undoLast();
      throw err;
    }
  }

  // An entity is "pending" if the AI created it, or if any of its fields has
  // an AI suggestion waiting for a human decision.
  hasSuggestions(e) {
    if (e.suggestions && Object.keys(e.suggestions).length) return true;
    for (const c of e.components.values()) if (c.suggestions && Object.keys(c.suggestions).length) return true;
    return false;
  }

  acceptPending(entityId) {
    const e = this.entities.get(entityId);
    if (!e) return false;
    const hadSuggestion = this.hasSuggestions(e);
    if (!e.pending && !hadSuggestion) return false;
    this._pushUndo({ type: 'acceptPending', entityId, wasPending: e.pending, hadSuggestion });
    e.pending = false;
    for (const c of e.components.values()) c.pending = false;
    // Accepting the entity also accepts every field suggestion on it.
    if (hadSuggestion) {
      if (e.suggestions) for (const k of Object.keys(e.suggestions)) this.acceptSuggestion(entityId, 'transform', k);
      for (const c of e.components.values()) if (c.suggestions) for (const k of Object.keys(c.suggestions)) this.acceptSuggestion(entityId, c.id, k);
    }
    this._emit({ type: 'acceptPending', entityId });
    return true;
  }

  rejectPending(entityId) {
    const e = this.entities.get(entityId);
    if (!e) return false;
    if (e.pending) { this.removeEntity(entityId); return true; }
    // Entity itself is human-owned; only its field suggestions are rejected.
    let any = false;
    if (e.suggestions) for (const k of Object.keys(e.suggestions)) any = this.rejectSuggestion(entityId, 'transform', k) || any;
    for (const c of e.components.values()) if (c.suggestions) for (const k of Object.keys(c.suggestions)) any = this.rejectSuggestion(entityId, c.id, k) || any;
    return any;
  }

  // Every top-level mutation opens its own action unless an explicit action is
  // in progress (beginAction .. undoLast/redoLast). Inside an explicit action,
  // every entry joins the same undo step.
  _pushUndo(entry) {
    // A silent action mirrors external state (the running project) rather
    // than recording a user decision; its entries must not reach the stacks,
    // otherwise Ctrl+Z would "un-mirror" a live object.
    if (this._silentAction) return;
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
  // `silent` records nothing at all (used while mirroring the running
  // project: that is state arriving from outside, not a user action).
  beginAction(label = '', { silent = false } = {}) {
    if (silent) { this._silentAction = true; return; }
    this.undo.push({ type: 'actionStart', label });
    this.redo.length = 0;
    this._explicitAction = true;
  }

  // Close an explicit action. Further mutations open their own undo step.
  endAction() {
    this._explicitAction = false;
    this._silentAction = false;
  }

  undoLast() {
    this._explicitAction = false;
    this._silentAction = false;
    const group = [];
    const pending = [];
    while (this.undo.length) {
      const entry = this.undo.pop();
      if (entry.type === 'actionStart') break;
      const r = this._invert(entry);
      if (r && typeof r.then === 'function') pending.push(r);
      group.push(entry);
    }
    if (!group.length) return null;
    // group is in undo (LIFO) order; redo pops LIFO again, so pushing it
    // as-is replays the entries in their original chronological order.
    this.redo.push({ type: 'actionStart' }, ...group);
    this._emit({ type: 'undo', entries: group });
    // External (disk) steps invert asynchronously; expose a promise the
    // editor awaits before re-rendering.
    return pending.length ? Object.assign(group, { done: Promise.all(pending) }) : group;
  }

  redoLast() {
    this._explicitAction = false;
    this._silentAction = false;
    if (!this.redo.length) return null;
    const group = [];
    const pending = [];
    while (this.redo.length) {
      const entry = this.redo.pop();
      if (entry.type === 'actionStart') break;
      const r = this._replay(entry);
      if (r && typeof r.then === 'function') pending.push(r);
      group.push(entry);
    }
    if (!group.length) return null;
    // Same reasoning as undoLast: keep LIFO order so the next undo inverts
    // in reverse chronological order again.
    this.undo.push({ type: 'actionStart' }, ...group);
    this._emit({ type: 'redo', entries: group });
    return pending.length ? Object.assign(group, { done: Promise.all(pending) }) : group;
  }

  _bag(entityId, componentId, create = false) {
    const e = this.entities.get(entityId);
    if (!e) return null;
    if (componentId === 'transform') {
      if (create) e.suggestions ??= {};
      return e.suggestions || null;
    }
    const c = e.components.get(componentId);
    if (!c) return null;
    if (create) c.suggestions ??= {};
    return c.suggestions || null;
  }

  _invert(entry) {
    switch (entry.type) {
      case 'setField': {
        // Restore the cleared AI suggestion first, then the previous value.
        if (entry.clearedSuggestion !== undefined) {
          const b = this._bag(entry.entityId, entry.componentId, true);
          if (b) b[entry.path] = entry.clearedSuggestion;
        }
        this._writeField(entry.entityId, entry.componentId, entry.path, entry.prev);
        break;
      }
      case 'suggestField': {
        const b = this._bag(entry.entityId, entry.componentId, true);
        if (b) {
          if (entry.prevSuggestion === undefined) delete b[entry.path]; else b[entry.path] = entry.prevSuggestion;
          // Drop the bag when it is empty so "has suggestions" stays exact.
          const e = this.entities.get(entry.entityId);
          const c = entry.componentId === 'transform' ? null : e?.components.get(entry.componentId);
          if (b === e?.suggestions && !Object.keys(b).length) delete e.suggestions;
          if (c && b === c.suggestions && !Object.keys(b).length) delete c.suggestions;
        }
        break;
      }
      case 'acceptSuggestion': {
        // Undo an acceptance: value goes back, suggestion comes back.
        this._writeField(entry.entityId, entry.componentId, entry.path, entry.prev);
        const b = this._bag(entry.entityId, entry.componentId, true);
        if (b) b[entry.path] = entry.value;
        break;
      }
      case 'rejectSuggestion': {
        const b = this._bag(entry.entityId, entry.componentId, true);
        if (b) b[entry.path] = entry.value;
        break;
      }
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
      case 'removeComponent': {
        const e = this.entities.get(entry.entityId);
        const c = this._graveyard.get(entry.componentId);
        if (e && c) e.components.set(c.id, c);
        break;
      }
      case 'renameEntity': {
        const e = this.entities.get(entry.entityId);
        if (e) e.name = entry.prev;
        break;
      }
      case 'external':
        return Promise.resolve(entry.invert());
      case 'acceptPending': {
        const e = this.entities.get(entry.entityId);
        if (!e) break;
        if (entry.wasPending) e.pending = true;
        // Field suggestions accepted by this action were pushed as their own
        // acceptSuggestion entries inside the same group, so they invert
        // themselves; nothing else to do here.
        break;
      }
      default: break;
    }
  }

  _replay(entry) {
    switch (entry.type) {
      case 'setField':
        this._writeField(entry.entityId, entry.componentId, entry.path, entry.value);
        if (entry.clearedSuggestion !== undefined) {
          const b = this._bag(entry.entityId, entry.componentId, false);
          if (b) delete b[entry.path];
        }
        break;
      case 'suggestField': {
        const b = this._bag(entry.entityId, entry.componentId, true);
        if (b) b[entry.path] = entry.value;
        break;
      }
      case 'acceptSuggestion': {
        this._writeField(entry.entityId, entry.componentId, entry.path, entry.value);
        const b = this._bag(entry.entityId, entry.componentId, false);
        if (b) delete b[entry.path];
        break;
      }
      case 'rejectSuggestion': {
        const b = this._bag(entry.entityId, entry.componentId, false);
        if (b) delete b[entry.path];
        break;
      }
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
      case 'removeComponent': {
        const e = this.entities.get(entry.entityId);
        if (e) { this._graveyard.set(entry.componentId, e.components.get(entry.componentId)); e.components.delete(entry.componentId); }
        break;
      }
      case 'renameEntity': {
        const e = this.entities.get(entry.entityId);
        if (e) e.name = entry.value;
        break;
      }
      case 'external':
        return Promise.resolve(entry.replay());
      case 'acceptPending': {
        const e = this.entities.get(entry.entityId);
        if (e && entry.wasPending) e.pending = false;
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
    // Runtime mirrors (entities tagged `live` or legacy `ent_live_*` rows) are
    // recreated from the project on mount; they must never be persisted into
    // scene.loomweave.json or the next Play would build duplicate objects.
    const keep = (e) => !e.live && !/^ent_live_/.test(String(e.id));
    const kept = new Set([...this.entities.values()].filter(keep).map((e) => e.id));
    const root = {
      world: (this.root?.world || []).filter((id) => kept.has(id)),
      ui: (this.root?.ui || []).filter((id) => kept.has(id))
    };
    const out = { entities: [], root };
    for (const e of this.entities.values()) {
      if (!keep(e)) continue;
      const { components, ...rest } = e;
      out.entities.push({
        ...rest,
        ...(e.suggestions ? { suggestions: { ...e.suggestions } } : {}),
        components: [...components.values()].map((c) => ({
          id: c.id, type: c.type, fields: { ...c.fields }, pending: c.pending,
          ...(c.suggestions ? { suggestions: { ...c.suggestions } } : {})
        }))
      });
    }
    return out;
  }

  pendingIds() {
    return [...this.entities.values()].filter((e) => e.pending || this.hasSuggestions(e)).map((e) => e.id);
  }

  load(data) {
    this.entities.clear();
    const root = data.root || { world: [], ui: [] };
    this.root = { world: [...(root.world || [])], ui: [...(root.ui || [])] };
    this.assets.clear();
    const dropped = new Set();
    for (const e of data.entities || []) {
      // Legacy files may contain runtime mirrors written by an older editor;
      // they are not real scene content and are rebuilt on mount.
      if (e.live || /^ent_live_/.test(String(e.id || ''))) { dropped.add(e.id); continue; }
      const { components, ...rest } = e;
      const entity = { ...rest, components: new Map() };
      if (e.suggestions) entity.suggestions = { ...e.suggestions };
      for (const c of components || []) {
        // Older scene files predate newer component fields (e.g. MeshRenderer
        // material params, Rigidbody mode, Collider friction); backfill them
        // from the defaults so the inspector and runtimes always see them.
        const base = COMPONENT_DEFAULTS[c.type];
        const comp = { ...c, fields: base ? { ...componentDefaults(c.type), ...c.fields } : { ...c.fields } };
        if (c.suggestions) comp.suggestions = { ...c.suggestions };
        entity.components.set(c.id, comp);
      }
      this.entities.set(e.id, entity);
    }
    if (dropped.size) {
      this.root.world = this.root.world.filter((id) => !dropped.has(id));
      this.root.ui = this.root.ui.filter((id) => !dropped.has(id));
    }
    this.undo.length = 0;
    this.redo.length = 0;
    this._emit({ type: 'load' });
  }
}
