// Minimal runtime that turns a LoomWeave scene document into Three.js objects.
// Keep this file in your project; LoomWeave writes scene.loomweave.json.
// Framework-agnostic: THREE may be passed in (LoomWeave serves the project's
// own copy); falls back to the bare import when run standalone.
const GEOMETRY = {
  box: () => new THREE.BoxGeometry(1, 1, 1),
  sphere: () => new THREE.SphereGeometry(0.5, 32, 16),
  plane: () => new THREE.PlaneGeometry(1, 1),
  cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 24)
};

export async function createSceneFromDocument(scene, doc, { THREE, register } = {}) {
  const scripts = [];
  if (!THREE) THREE = await import('three');
  for (const e of doc.entities || []) {
    if (e.pending || e.layer === 'ui') continue;
    const mesh = (e.components || []).find((c) => c.type === 'MeshRenderer');
    const light = (e.components || []).find((c) => c.type === 'Light');
    const script = (e.components || []).find((c) => c.type === 'Script');
    let obj;
    if (mesh) {
      obj = new THREE.Mesh((GEOMETRY[mesh.fields.mesh] || GEOMETRY.box)(), new THREE.MeshStandardMaterial({ color: mesh.fields.color || '#c9c9c9' }));
      obj.castShadow = !!mesh.fields.castShadow;
      obj.receiveShadow = !!mesh.fields.receiveShadow;
    } else if (light) {
      obj = new THREE.DirectionalLight(light.fields.color || '#ffffff', Number(light.fields.intensity) || 1);
    } else {
      obj = new THREE.Object3D();
    }
    const [px, py, pz] = e.transform.position;
    const [rx, ry, rz] = e.transform.rotation;
    const [sx, sy, sz] = e.transform.scale;
    obj.position.set(px, py, pz);
    obj.rotation.set(rx, ry, rz);
    obj.scale.set(sx, sy, sz);
    obj.name = e.name;
    if (register) register(e.id, obj); else scene.add(obj);
    if (script?.fields?.script) {
      // Scripts are loaded relative to the project so the runtime stays
      // framework-agnostic. A failed import is a warning, not a crash.
      // Script paths in the scene document are relative to the project root.
      import(/* @vite-ignore */ new URL(script.fields.script, document.baseURI).href)
        .then((m) => { if (typeof m.default === 'function') scripts.push((ctx) => m.default({ ...ctx, entity: obj })); })
        .catch((err) => console.warn('[loomweave] script failed:', script.fields.script, err));
    }
  }
  scene.userData.scripts = scripts;
  return scene;
}
