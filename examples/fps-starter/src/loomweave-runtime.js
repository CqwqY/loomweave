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
// Every mesh carries its own editable-field protocol (color / shadows /
// solid) so the inspector can change level geometry live, not just move it.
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
    const solid = { mesh: m, e, box: null };
    m.userData.fields = meshFields(T, m, mat, solid, solids, !!mesh.fields.solid);
    if (mesh.fields.solid) { solid.box = worldAabb(T, m); solids.push(solid); }
  }
  return { solids, claimed };
}

// Editable fields for a level mesh. `solid` toggles collision on the fly:
// when it turns on, the collider list gets this mesh's AABB; when off, the
// entry is removed. The game loop reads `solids` by reference, so this is
// enough for the player to walk through a wall the moment it is unchecked.
function meshFields(T, mesh, mat, solid, solids, isSolid) {
  let solidOn = isSolid;
  return {
    fieldSchema() {
      return [
        { key: 'color', label: '颜色', type: 'color' },
        { key: 'castShadow', label: '投射阴影', type: 'bool' },
        { key: 'receiveShadow', label: '接收阴影', type: 'bool' },
        { key: 'solid', label: '碰撞体', type: 'bool' }
      ];
    },
    get(key) {
      if (key === 'color') return '#' + mat.color.getHexString();
      if (key === 'castShadow') return mesh.castShadow;
      if (key === 'receiveShadow') return mesh.receiveShadow;
      if (key === 'solid') return solidOn;
      return undefined;
    },
    set(key, value) {
      if (key === 'color') { try { mat.color.set(String(value)); } catch { return false; } return true; }
      if (key === 'castShadow') { mesh.castShadow = !!value; return true; }
      if (key === 'receiveShadow') { mesh.receiveShadow = !!value; return true; }
      if (key === 'solid') {
        solidOn = !!value;
        if (solidOn) {
          solid.box = worldAabb(T, mesh);
          if (!solids.includes(solid)) solids.push(solid);
        } else {
          const i = solids.indexOf(solid);
          if (i >= 0) solids.splice(i, 1);
        }
        return true;
      }
      return false;
    }
  };
}

export function worldAabb(T, mesh) {
  mesh.updateWorldMatrix(true, false);
  const b = new T.Box3().setFromObject(mesh);
  return { min: b.min.toArray(), max: b.max.toArray() };
}

export function applyTransform(obj, t) {
  const [px, py, pz] = t.position;
  const [rx, ry, rz] = t.rotation;
  const [sx, sy, sz] = t.scale;
  obj.position.set(px, py, pz);
  obj.rotation.set(rx, ry, rz);
  obj.scale.set(sx, sy, sz);
}
