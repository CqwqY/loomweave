// Unit tests for the logic graph data layer (src/graph.js).
// Run: node test/graph.test.mjs
import assert from 'node:assert/strict';
import { LogicGraph, NODE_CATALOG, NODE_TYPES, portSpec, DATA_COLORS } from '../src/graph.js';

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('PASS', name); }
  catch (e) { console.log('FAIL', name, '-', e.message); process.exitCode = 1; }
}

test('catalogue is complete and unique', () => {
  const types = NODE_CATALOG.map((n) => n.type);
  assert.equal(new Set(types).size, types.length, 'duplicate node type');
  for (const n of NODE_CATALOG) {
    assert.ok(n.title && n.group, n.type + ' needs title/group');
    for (const p of [...n.ins, ...n.outs]) assert.ok(p.name && (p.kind === 'exec' || p.kind === 'data'), n.type + ' bad port');
  }
});

test('addNode seeds field defaults and rejects unknown types', () => {
  const g = new LogicGraph();
  const n = g.addNode('Rotate', 10.4, 20.6);
  assert.equal(n.x, 10); assert.equal(n.y, 21);
  assert.equal(n.fields.degrees, 90);
  assert.throws(() => g.addNode('Nope'));
});

test('connect validates ports, kind, self, duplicate and exec-input rule', () => {
  const g = new LogicGraph();
  const a = g.addNode('OnStart'), b = g.addNode('Log'), c = g.addNode('Branch');
  g.connect(a.id, 'out', b.id, 'in');
  assert.throws(() => g.connect(a.id, 'dt', b.id, 'in'), /port not found/);
  assert.throws(() => g.connect(a.id, 'out', b.id, 'message'), /cannot be mixed/);
  assert.throws(() => g.connect(c.id, 'true', c.id, 'in'), /itself/);
  assert.throws(() => g.connect(a.id, 'out', b.id, 'in'), /already exists/);
  assert.throws(() => g.connect(c.id, 'true', b.id, 'in'), /already connected/, 'exec input can take only one wire');
  // a data input accepts several wires: two number sources into one input
  const m1 = g.addNode('Add'), m2 = g.addNode('Multiply');
  g.connect(m1.id, 'out', c.id, 'condition');
  g.connect(m2.id, 'out', c.id, 'condition');
  assert.equal(g.edgesAt(c.id, 'in', 'condition').length, 2);
});

test('undo/redo mirror entries across add/remove node, edge, field and move', () => {
  const g = new LogicGraph();
  const a = g.addNode('OnStart'), b = g.addNode('Log'), c = g.addNode('Rotate');
  g.connect(a.id, 'out', b.id, 'in');
  g.connect(b.id, 'out', c.id, 'in');
  g.undoLast(); assert.equal(g.edges.size, 1);
  g.redoLast();  assert.equal(g.edges.size, 2);
  g.removeNode(b.id);
  assert.equal(g.nodes.size, 2); assert.equal(g.edges.size, 0);
  g.undoLast();
  assert.equal(g.nodes.size, 3); assert.equal(g.edges.size, 2, 'undo remove restores attached edges');
  for (let i = 0; i < 5; i++) g.undoLast();
  assert.equal(g.nodes.size, 0);
  for (let i = 0; i < 5; i++) g.redoLast();
  assert.equal(g.nodes.size, 3); assert.equal(g.edges.size, 2);
  g.setField(c.id, 'degrees', 45); g.moveNode(a.id, 7, 8);
  g.undoLast(); assert.equal(g.nodes.get(a.id).x, 0);
  g.undoLast(); assert.equal(g.nodes.get(c.id).fields.degrees, 90);
  g.redoLast(); assert.equal(g.nodes.get(c.id).fields.degrees, 45);
});

test('removing a node with edges is one undo group', () => {
  const g = new LogicGraph();
  const a = g.addNode('OnStart'), b = g.addNode('Log');
  g.connect(a.id, 'out', b.id, 'in');
  g.removeNode(b.id);
  g.undoLast();
  assert.equal(g.nodes.size, 2); assert.equal(g.edges.size, 1);
});

test('serialize/load round-trips nodes, edges and fields', () => {
  const g = new LogicGraph();
  const a = g.addNode('OnKeyDown', 5, 6), b = g.addNode('Rotate', 50, 60);
  g.connect(a.id, 'out', b.id, 'in');
  g.setField(b.id, 'degrees', 33);
  const g2 = new LogicGraph();
  g2.load(JSON.parse(JSON.stringify(g.serialize())));
  assert.equal(g2.nodes.size, 2); assert.equal(g2.edges.size, 1);
  assert.equal(g2.nodes.get(b.id).fields.degrees, 33);
  assert.equal(g2.nodes.get(a.id).x, 5);
  assert.equal(g2.undo.length, 0);
});

test('portSpec and edgesAt helpers', () => {
  assert.equal(portSpec('Branch', 'out', 'false').kind, 'exec');
  assert.equal(portSpec('Branch', 'in', 'condition').dataType, 'boolean');
  assert.equal(portSpec('Nope', 'in', 'x'), null);
  const g = new LogicGraph();
  const a = g.addNode('OnStart'), b = g.addNode('Log');
  const e = g.connect(a.id, 'out', b.id, 'in');
  assert.equal(g.edgesAt(a.id, 'out', 'out').length, 1);
  assert.equal(g.edgesAt(b.id, 'in', 'in')[0].id, e.id);
  assert.equal(g.edgesAt(b.id, 'in', 'message').length, 0);
});

test('DATA_COLORS covers every declared dataType', () => {
  for (const n of NODE_CATALOG) for (const p of [...n.ins, ...n.outs]) {
    if (p.kind === 'data') assert.ok(DATA_COLORS[p.dataType], 'missing colour for ' + p.dataType);
  }
  for (const t of NODE_TYPES.keys()) assert.ok(NODE_TYPES.get(t));
});

console.log(`\n${passed} passed`);
