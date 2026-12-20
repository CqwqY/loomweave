// Integration tests for the LoomWeave document model and MCP tools.
// Run: node test/doc.test.mjs

import assert from 'node:assert/strict';
import { SceneDocument, newEntityId, isUIComponent } from '../src/doc.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ', name); }
  catch (err) { failed++; console.log('  FAIL', name, '-', err.message); }
}

console.log('doc.js');

test('addEntity assigns ent_ id and places in root', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'A' });
  assert.match(e.id, /^ent_[0-9a-z]{6}$/);
  assert.deepEqual(d.root.world, [e.id]);
});

test('ui layer goes to root.ui', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'B', layer: 'ui' });
  assert.deepEqual(d.root.ui, [e.id]);
  assert.deepEqual(d.root.world, []);
});

test('addComponent creates cmp_ id with defaults', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'MeshRenderer');
  assert.match(c.id, /^cmp_meshrenderer_[0-9a-z]{4}$/);
  assert.equal(c.fields.mesh, 'box');
  assert.equal(c.fields.castShadow, true);
});

test('unknown component type throws', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  assert.throws(() => d.addComponent(e.id, 'Nope'), /unknown component type/);
});

test('setField changes value and records undo', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  assert.equal(d.setField(e.id, c.id, 'intensity', 2), true);
  assert.equal(e.components.get(c.id).fields.intensity, 2);
  // Each top-level op pushes an actionStart marker + its entry: 3 ops -> 6.
  assert.equal(d.undo.length, 6);
  assert.equal(d.undo[5].type, 'setField');
});

test('setField with same value is a no-op', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  const before = d.undo.length;
  assert.equal(d.setField(e.id, c.id, 'intensity', 1), false);
  assert.equal(d.undo.length, before);
});

test('setTransform writes position array', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  d.setTransform(e.id, 'position', [1, 2, 3]);
  assert.deepEqual(e.transform.position, [1, 2, 3]);
});

test('undo restores previous field value', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  d.setField(e.id, c.id, 'intensity', 5);
  d.undoLast();
  assert.equal(e.components.get(c.id).fields.intensity, 1);
});

test('redo re-applies field value', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  d.setField(e.id, c.id, 'intensity', 5);
  d.undoLast();
  d.redoLast();
  assert.equal(e.components.get(c.id).fields.intensity, 5);
});

test('undo addEntity removes it; redo restores it', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'X' });
  d.undoLast();
  assert.equal(d.entities.has(e.id), false);
  assert.deepEqual(d.root.world, []);
  d.redoLast();
  assert.equal(d.entities.has(e.id), true);
  assert.deepEqual(d.root.world, [e.id]);
  assert.equal(d.entities.get(e.id).name, 'X');
});

test('undo removeEntity restores snapshot', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'Y' });
  d.removeEntity(e.id);
  assert.equal(d.entities.has(e.id), false);
  d.undoLast();
  assert.equal(d.entities.get(e.id).name, 'Y');
});

test('undo addComponent removes it; redo restores', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  d.undoLast();
  assert.equal(e.components.has(c.id), false);
  d.redoLast();
  assert.equal(e.components.has(c.id), true);
  assert.equal(e.components.get(c.id).type, 'Light');
});

test('removeEntity cascades to children', () => {
  const d = new SceneDocument();
  const p = d.addEntity({ name: 'P' });
  const c = d.addEntity({ name: 'C', parent: p.id });
  assert.ok(p.children.includes(c.id));
  d.removeEntity(p.id);
  assert.equal(d.entities.has(c.id), false);
});

test('proposeNodes lands as pending', () => {
  const d = new SceneDocument();
  const ids = d.proposeNodes([{ name: 'AI Box', components: { MeshRenderer: { mesh: 'sphere' } } }]);
  assert.equal(ids.length, 1);
  const e = d.entities.get(ids[0]);
  assert.equal(e.pending, true);
  assert.equal([...e.components.values()][0].type, 'MeshRenderer');
  assert.deepEqual(d.pendingIds(), [ids[0]]);
});

test('acceptPending clears flag', () => {
  const d = new SceneDocument();
  const [id] = d.proposeNodes([{ name: 'Z' }]);
  d.acceptPending(id);
  assert.equal(d.entities.get(id).pending, false);
  assert.deepEqual(d.pendingIds(), []);
});

test('rejectPending removes entity', () => {
  const d = new SceneDocument();
  const [id] = d.proposeNodes([{ name: 'Z' }]);
  d.rejectPending(id);
  assert.equal(d.entities.has(id), false);
});

test('human edit on pending field: human wins after accept', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  d.setField(e.id, c.id, 'intensity', 9, { source: 'ai', pending: true });
  d.setField(e.id, c.id, 'intensity', 3, { source: 'human' });
  assert.equal(e.components.get(c.id).fields.intensity, 3);
});

test('serialize round-trips through load', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'R', layer: 'ui' });
  d.addComponent(e.id, 'Text', { text: 'Hi' });
  const snap = JSON.parse(JSON.stringify(d.serialize()));
  const d2 = new SceneDocument();
  d2.load(snap);
  assert.equal(d2.entities.get(e.id).name, 'R');
  assert.equal(d2.entities.get(e.id).components.get([...e.components.keys()][0]).fields.text, 'Hi');
  assert.deepEqual(d2.root.ui, [e.id]);
});

test('isUIComponent classifies', () => {
  assert.equal(isUIComponent('Button'), true);
  assert.equal(isUIComponent('MeshRenderer'), false);
});

test('undo stack stays bounded at 500', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  for (let i = 0; i < 600; i++) d.setField(e.id, c.id, 'intensity', i);
  assert.ok(d.undo.length <= 500, `expected <= 500, got ${d.undo.length}`);
});

test('trimming never splits an action group', () => {
  const d = new SceneDocument();
  // Each entity is an explicit 2-entry action (addEntity + transform), so a
  // torn group would show up as a setField without its addEntity.
  for (let i = 0; i < 400; i++) {
    d.beginAction('spawn');
    const e = d.addEntity({ name: `E${i}` });
    d.setTransform(e.id, 'position', [i, 0, 0]);
    d.endAction();
  }
  // Invariant 1: bounded, and starts with a marker (no orphan at the bottom).
  assert.ok(d.undo.length <= 500, `expected <= 500, got ${d.undo.length}`);
  assert.equal(d.undo[0].type, 'actionStart');
  // Invariant 2: every position setField shares a group with its addEntity.
  for (let i = 1; i < d.undo.length; i++) {
    const x = d.undo[i];
    if (x.type !== 'setField' || x.path !== 'position') continue;
    let j = i - 1;
    let found = false;
    while (j >= 0 && d.undo[j].type !== 'actionStart') { if (d.undo[j].type === 'addEntity') { found = true; break; } j--; }
    assert.ok(found, `orphan setField at ${i}`);
  }
  // Invariant 3: one undo step per surviving group, each removing exactly its
  // entity. Entities created by trimmed-away groups are (by design) no longer
  // undoable, so the remainder must equal 400 minus the surviving groups.
  const groups = d.undo.filter((x) => x.type === 'actionStart').length;
  let steps = 0;
  while (d.undoLast()) steps++;
  assert.equal(steps, groups, 'one undo step per surviving group');
  assert.equal(d.entities.size, 400 - groups, 'only trimmed-away entities remain');
});

test('addEntity and addComponent are separate undo steps', () => {
  const d = new SceneDocument();
  const before = d.entities.size;
  const e = d.addEntity({ name: 'G' });
  d.addComponent(e.id, 'Light');
  // First undo removes only the component; entity survives.
  d.undoLast();
  assert.equal(d.entities.size, before + 1);
  assert.equal(d.entities.get(e.id).components.size, 0);
  // Second undo removes the entity.
  d.undoLast();
  assert.equal(d.entities.size, before);
  // Redo twice brings both back.
  d.redoLast(); d.redoLast();
  assert.equal(d.entities.size, before + 1);
  assert.equal(d.entities.get(e.id).components.size, 1);
});

test('explicit beginAction groups entries into one undo step', () => {
  const d = new SceneDocument();
  d.beginAction('spawn');
  const e = d.addEntity({ name: 'H' });
  d.addComponent(e.id, 'Light');
  d.setField(e.id, [...e.components.keys()][0], 'intensity', 4);
  d.endAction();
  d.undoLast();
  // Whole group reverts: entity gone.
  assert.equal(d.entities.has(e.id), false);
  d.redoLast();
  assert.equal(d.entities.has(e.id), true);
  assert.equal(d.entities.get(e.id).components.size, 1);
});

test('endAction closes the group: later edits are separate steps', () => {
  const d = new SceneDocument();
  d.beginAction('spawn');
  const b = d.addEntity({ name: 'B' });
  d.addComponent(b.id, 'Light');
  d.endAction();
  const c = d.addEntity({ name: 'C' });
  d.undoLast();
  assert.equal(d.entities.has(c.id), false, 'first undo removes only C');
  assert.equal(d.entities.has(b.id), true);
  d.undoLast();
  assert.equal(d.entities.has(b.id), false, 'second undo removes B group');
  d.redoLast();
  assert.equal(d.entities.has(b.id), true, 'redo restores B group');
  assert.equal(d.entities.has(c.id), false, 'C stays undone');
});

test('empty beginAction/endAction does not swallow the previous action', () => {
  const d = new SceneDocument();
  const a = d.addEntity({ name: 'A' });
  d.beginAction('noop');
  d.endAction();
  d.undoLast();
  assert.equal(d.entities.has(a.id), true, 'empty group is skipped');
  d.undoLast();
  assert.equal(d.entities.has(a.id), false);
});

test('two separate actions undo independently', () => {
  const d = new SceneDocument();
  const a = d.addEntity({ name: 'A' });
  const b = d.addEntity({ name: 'B' });
  d.undoLast();
  assert.equal(d.entities.has(b.id), false);
  assert.equal(d.entities.has(a.id), true);
});

console.log('AI field suggestions (human-wins, rejectable, undoable)');

test('AI suggestion after a human edit never overwrites the human value', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'MeshRenderer');
  d.setField(e.id, c.id, 'color', '#111111', { source: 'human' });
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  assert.equal(e.components.get(c.id).fields.color, '#111111', 'live value untouched');
  assert.equal(e.components.get(c.id).suggestions.color, '#ff0000', 'suggestion stored beside');
});

test('human edit after an AI suggestion wins and consumes the suggestion', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'MeshRenderer');
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  d.setField(e.id, c.id, 'color', '#111111', { source: 'human' });
  assert.equal(e.components.get(c.id).fields.color, '#111111');
  assert.equal(e.components.get(c.id).suggestions, undefined);
});

test('field-level AI suggestion is listed as pending and can be rejected', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  const def = e.components.get(c.id).fields.color;
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  assert.deepEqual(d.pendingIds(), [e.id]);
  assert.equal(d.rejectSuggestion(e.id, c.id, 'color'), true);
  assert.deepEqual(d.pendingIds(), []);
  assert.equal(e.components.get(c.id).fields.color, def, 'default value intact');
});

test('accepting a field suggestion applies it; undo restores value and suggestion', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'Light');
  const def = e.components.get(c.id).fields.color;
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  d.acceptSuggestion(e.id, c.id, 'color');
  assert.equal(e.components.get(c.id).fields.color, '#ff0000');
  assert.deepEqual(d.pendingIds(), []);
  d.undoLast();
  assert.equal(e.components.get(c.id).fields.color, def, 'value reverted');
  assert.equal(e.components.get(c.id).suggestions?.color, '#ff0000', 'suggestion restored');
});

test('undoing an AI suggestion leaves no pending residue', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'MeshRenderer');
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  d.undoLast();
  assert.equal(e.components.get(c.id).suggestions, undefined);
  assert.deepEqual(d.pendingIds(), []);
});

test('acceptPending also accepts field suggestions on a human-owned entity', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'MeshRenderer');
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  d.acceptPending(e.id);
  assert.equal(e.components.get(c.id).fields.color, '#ff0000');
  assert.deepEqual(d.pendingIds(), []);
});

test('transform suggestions are stored on the entity', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  d.setTransform(e.id, 'position', [9, 9, 9], { source: 'ai', pending: true });
  assert.deepEqual(e.transform.position, [0, 0, 0], 'live transform untouched');
  assert.deepEqual(e.suggestions.position, [9, 9, 9]);
  d.acceptSuggestion(e.id, 'transform', 'position');
  assert.deepEqual(e.transform.position, [9, 9, 9]);
});

test('deleting a parent and undoing restores the whole subtree', () => {
  const d = new SceneDocument();
  const p = d.addEntity({ name: 'P' });
  const c1 = d.addEntity({ name: 'C1', parent: p.id });
  const c2 = d.addEntity({ name: 'C2', parent: c1.id });
  d.removeEntity(p.id);
  assert.equal(d.entities.size, 0);
  d.undoLast();
  assert.equal(d.entities.has(p.id), true);
  assert.equal(d.entities.has(c1.id), true);
  assert.equal(d.entities.has(c2.id), true, 'grandchild restored too');
  assert.deepEqual(d.entities.get(p.id).children, [c1.id]);
  assert.deepEqual(d.entities.get(c1.id).children, [c2.id]);
});

test('a failed proposeNodes batch leaves nothing behind', () => {
  const d = new SceneDocument();
  const before = d.entities.size;
  assert.throws(() => d.proposeNodes([{ name: 'A' }, { name: 'B', components: { Nope: {} } }]), /unknown component type/);
  assert.equal(d.entities.size, before, 'partial batch rolled back');
  assert.equal(d.undo.length, 0);
});

test('an AI-proposed entity is itself undoable', () => {
  const d = new SceneDocument();
  const before = d.entities.size;
  d.proposeNodes([{ name: 'AI' }]);
  assert.equal(d.entities.size, before + 1);
  d.undoLast();
  assert.equal(d.entities.size, before);
});

test('suggestions survive serialize/load round-trip', () => {
  const d = new SceneDocument();
  const e = d.addEntity();
  const c = d.addComponent(e.id, 'MeshRenderer');
  d.setField(e.id, c.id, 'color', '#ff0000', { source: 'ai', pending: true });
  const d2 = new SceneDocument();
  d2.load(JSON.parse(JSON.stringify(d.serialize())));
  assert.equal(d2.entities.get(e.id).components.get(c.id).suggestions.color, '#ff0000');
  assert.deepEqual(d2.pendingIds(), [e.id]);
});

console.log('mcp/exporter.mjs');

const { exportSceneJs } = await import('../mcp/exporter.mjs');

test('exportCode produces Three.js source for a mesh', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'Box' });
  d.addComponent(e.id, 'MeshRenderer', { mesh: 'sphere' });
  d.setTransform(e.id, 'position', [1, 2, 3]);
  const src = exportSceneJs(d);
  assert.match(src, /new THREE\.Mesh\(new THREE\.SphereGeometry/);
  assert.match(src, /n0\.position\.set\(1, 2, 3\)/);
  assert.match(src, /scene\.add\(n0\)/);
});

test('exportCode skips pending (unconfirmed AI) nodes', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'Confirmed' });
  d.addComponent(e.id, 'MeshRenderer');
  d.proposeNodes([{ name: 'AI Suggestion', components: { MeshRenderer: { mesh: 'sphere' } } }]);
  const src = exportSceneJs(d);
  assert.match(src, /Confirmed/);
  assert.doesNotMatch(src, /AI Suggestion/);
  assert.match(src, /Skipped 1 pending/);
});

test('exportCode emits a Light attached to a Mesh node instead of dropping it', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'Lamp' });
  d.addComponent(e.id, 'MeshRenderer', { mesh: 'box' });
  d.addComponent(e.id, 'Light', { color: '#ffccaa', intensity: 2 });
  const src = exportSceneJs(d);
  assert.match(src, /new THREE\.Mesh\(new THREE\.BoxGeometry/);
  assert.match(src, /new THREE\.DirectionalLight\(0xffccaa, 2\)/);
  assert.match(src, /n0\.add\(l0\)/);
  // No fallback ambient light, since a Light exists.
  assert.doesNotMatch(src, /AmbientLight/);
});

test('exportCode handles a Light-only node and excludes the UI layer', () => {
  const d = new SceneDocument();
  const l = d.addEntity({ name: 'Sun' });
  d.addComponent(l.id, 'Light');
  d.setTransform(l.id, 'position', [5, 10, 7]);
  const ui = d.addEntity({ name: 'HUD', layer: 'ui' });
  d.addComponent(ui.id, 'Text', { text: 'Score' });
  const src = exportSceneJs(d);
  assert.match(src, /n0 = new THREE\.DirectionalLight/);
  assert.match(src, /n0\.position\.set\(5, 10, 7\)/);
  assert.doesNotMatch(src, /HUD/);
  assert.doesNotMatch(src, /AmbientLight/);
});

test('removeComponent is one undo step and redo restores the same object', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'A' });
  const c = d.addComponent(e.id, 'Light', { intensity: 3 });
  const depth0 = d.undo.length;
  assert.equal(d.removeComponent(e.id, c.id), true);
  assert.equal(e.components.has(c.id), false);
  assert.ok(d.undo.length > depth0, 'remove pushed an undo entry');
  d.undoLast();
  assert.equal(e.components.get(c.id), c, 'undo restores the very same component object');
  assert.equal(e.components.get(c.id).fields.intensity, 3);
  d.redoLast();
  assert.equal(e.components.has(c.id), false, 'redo removes it again');
});

test('renameEntity is undoable; identical rename records nothing', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'A' });
  const depth0 = d.undo.length;
  assert.equal(d.renameEntity(e.id, 'A'), false, 'same name is a no-op');
  assert.equal(d.undo.length, depth0);
  assert.equal(d.renameEntity(e.id, 'B'), true);
  assert.equal(e.name, 'B');
  d.undoLast();
  assert.equal(e.name, 'A');
  d.redoLast();
  assert.equal(e.name, 'B');
});

test('a silent action leaves the undo stack untouched', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'A' });
  const depth0 = d.undo.length;
  d.beginAction('mirror', { silent: true });
  d.setTransform(e.id, 'position', [1, 2, 3], { source: 'live' });
  const e2 = d.addEntity({ name: 'Mirrored' });
  d.removeEntity(e2.id);
  d.endAction();
  assert.equal(d.undo.length, depth0, 'silent action pushed nothing');
  assert.deepEqual(e.transform.position, [1, 2, 3], 'values still applied');
  // Undo after a silent action undoes the previous *user* step, not the mirror.
  const u = d.undoLast();
  assert.ok(u && u.some((x) => x.type === 'addEntity' && x.id === e.id));
  d.undoLast(); // may be null / earlier step; just ensure no throw
});

test('recordFieldStep records a pre-applied change as one step', () => {
  const d = new SceneDocument();
  const e = d.addEntity({ name: 'A' });
  const depth0 = d.undo.length;
  e.transform.position = [5, 0, 0];           // applied silently by a drag
  assert.equal(d.recordFieldStep(e.id, 'transform', 'position', [0, 0, 0], [5, 0, 0]), true);
  assert.equal(d.undo.length, depth0 + 2, 'one marker + one entry');
  assert.equal(d.recordFieldStep(e.id, 'transform', 'position', [5, 0, 0], [5, 0, 0]), false, 'no-op records nothing');
  d.undoLast();
  assert.deepEqual(e.transform.position, [0, 0, 0]);
  d.redoLast();
  assert.deepEqual(e.transform.position, [5, 0, 0]);
});

test('external steps (disk ops) run their invert/replay and expose done', async () => {
  const d = new SceneDocument();
  const log = [];
  await d.recordExternalStep('create a.js',
    async () => { log.push('invert'); },
    async () => { log.push('replay'); });
  const u = d.undoLast();
  assert.ok(u, 'group returned');
  assert.ok(u.done, 'async step exposes a promise');
  await u.done;
  assert.deepEqual(log, ['invert']);
  const r = d.redoLast();
  await r.done;
  assert.deepEqual(log, ['invert', 'replay']);
  // Mixed group: a scene edit and an external step undo together.
  const e = d.addEntity({ name: 'X' });
  await d.recordExternalStep('rename', async () => { log.push('inv2'); }, async () => {});
  d.undoLast().done && null;
  const g = d.undoLast();
  assert.ok(g.some((x) => x.type === 'addEntity'));
  assert.ok(g.some((x) => x.type === 'external'));
  await g.done;
  assert.ok(log.includes('inv2'));
  assert.equal(d.entities.has(e.id), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
