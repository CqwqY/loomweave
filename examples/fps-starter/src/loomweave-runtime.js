// LoomWeave runtime: scene.loomweave.json -> live objects.
// Each entity with a MeshRenderer becomes a THREE.Mesh registered under its
// entity id. Entities that the game code owns (player, enemies, spawners)
// carry a Script component instead and are claimed by the game systems.
const GEOMETRY = {
  box: (T) => new T.BoxGeometry(1, 1, 1),
  sphere: (T) => new T.SphereGeometry(0.5, 24, 16),
  plane: (T) => new T.PlaneGeometry(1, 1),
  cylinder: (T) => new T.CylinderGeometry(0.5, 0.5, 1, 20)
};

// Script component -> game system that owns entities carrying it.
const SYSTEMS = {};

export function registerSystem(name, claim) {
  SYSTEMS[name] = claim;
}

// Build every document entity the game does not claim. Returns the meshes it
// created keyed by entity id; those are the objects LoomWeave may move.
export function buildWorld(doc, { THREE: T, scene, register }) {
  const solids = [];
  const claimed = [];
  for (const e of doc.entities || []) {
    if (e.pending || e.layer === 'ui') continue;
    const script = (e.components || []).find((c) => c.type === 'Script');
    const sys = script?.fields?.script && SYSTEMS[script.fields.script];
    if (sys) { claimed.push(sys(e, { THREE: T, scene })); continue; }
    const mesh = (e.components || []).find((c) => c.type === 'MeshRenderer');
    if (!mesh) continue;
    const geo = (GEOMETRY[mesh.fields.mesh] || GEOMETRY.box)(T);
    const mat = new T.MeshStandardMaterial({ color: mesh.fields.color || '#3a3a3a' });
    const m = new T.Mesh(geo, mat);
    m.castShadow = !!mesh.fields.castShadow;
    m.receiveShadow = !!mesh.fields.receiveShadow !== false;
    if (register) register(e.id, m); else scene.add(m);
    applyTransform(m, e.transform);
    scene.add(m);
    if (mesh.fields.solid) solids.push({ mesh: m, e });
  }
  return { solids, claimed };
}

export function applyTransform(obj, t) {
  const [px, py, pz] = t.position;
  const [rx, ry, rz] = t.rotation;
  const [sx, sy, sz] = t.scale;
  obj.position.set(px, py, pz);
  obj.rotation.set(rx, ry, rz);
  obj.scale.set(sx, sy, sz);
}

// Axis-aligned collision: the player and enemies are capsules/points tested
// against every solid's world AABB. A rotated box is approximated by its AABB
// (levels are mostly axis-aligned; a tilted ramp is walked by its AABB step).
export function colliderFrom(mesh) {
  mesh.updateWorldMatrix(true, false);
  const b = new THREE.Box3().setFromObject(mesh);
  return { min: b.min.toArray(), max: b.max.toArray() };
}
