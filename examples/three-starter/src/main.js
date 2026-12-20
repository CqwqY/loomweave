// three-starter entry, linked to LoomWeave.
//
// This project owns its scene, camera, renderer and loop. LoomWeave never
// builds a second copy: it loads this module inside its viewport and reads /
// nudges the live objects through the mount() hand-off below. Run it
// standalone (Vite or any static server) and nothing about LoomWeave is needed.
import * as THREE from 'three';
import { createSceneFromDocument } from './loomweave-runtime.js';

// The shell imports THREE from here instead of re-importing 'three' itself:
// the module graph already has it once (via this file), so a second dynamic
// import of the same URL in the shell would race the module map in webviews.
export { THREE };

export async function mount({ mount, THREE: THREE_FROM_HOST } = {}) {
  const T = THREE_FROM_HOST || THREE;
  // antialias off: this box renders with SwiftShader; MSAA halves its frame rate.
  const renderer = new T.WebGLRenderer({ antialias: false, powerPreference: 'low-power' });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  document.body.appendChild(renderer.domElement);

  const scene = new T.Scene();
  scene.background = new T.Color(0x050505);
  const camera = new T.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 500);
  camera.position.set(6, 5, 8);
  camera.lookAt(0, 1, 0);

  scene.add(new T.AmbientLight(0xffffff, 0.45));
  const sun = new T.DirectionalLight(0xffffff, 1);
  sun.position.set(5, 10, 7);
  scene.add(sun);

  // Objects the editor may see, keyed by stable ids.
  const objects = {};
  const register = (id, obj) => { obj.name = id; scene.add(obj); objects[id] = obj; return obj; };

  // Entities from scene.loomweave.json are instantiated by the runtime and
  // registered under their entity id when the document is available.
  const sceneEl = document.getElementById('loomweave-scene');
  if (sceneEl) {
    try { await createSceneFromDocument(scene, JSON.parse(sceneEl.textContent), { THREE: T, register }); } catch (err) { console.warn('[loomweave] scene document skipped', err); }
  }

  const hero = register('hero', new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial({ color: 0xc9c9c9 })));
  hero.position.set(0, 1, 0);
  const floor = register('floor', new T.Mesh(new T.BoxGeometry(14, 0.2, 14), new T.MeshStandardMaterial({ color: 0x262626 })));
  floor.position.set(0, -0.1, 0);
  const ring = register('ring', new T.Mesh(new T.SphereGeometry(0.5, 32, 16), new T.MeshStandardMaterial({ color: 0xe8b04a })));
  ring.position.set(3, 0.5, -2);

  const raycaster = new T.Raycaster();
  const ndc = new T.Vector2();
  function raycast(nx, ny) {
    ndc.set(nx, ny);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObjects(Object.values(objects), false)[0];
    return hit ? hit.object.name : null;
  }

  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  });

  const clock = new T.Clock();
  renderer.setAnimationLoop(() => {
    const dt = clock.getDelta();
    scene.userData.scripts?.forEach((fn) => fn({ THREE: T, scene, dt }));
    renderer.render(scene, camera);
  });

  // The hand-off. Everything the editor does goes through these references.
  // THREE is handed over too: the editor's bridge needs the project's own
  // Matrix4 / Vector3 / EdgesGeometry classes to compute an object's oriented
  // box and outline edges without loading a second copy of three.
  if (typeof mount === 'function') mount({ mode: '3d', scene, camera, renderer, objects, raycast, THREE: T });
  return { scene, camera, renderer, objects, raycast, THREE: T };
}

// Standalone: fetch the scene document, stash it for mount(), then run.
if (typeof document !== 'undefined' && !window.__loomweave) {
  fetch('./scene.loomweave.json')
    .then((r) => r.json())
    .then((doc) => {
      const s = document.createElement('script');
      s.id = 'loomweave-scene';
      s.type = 'application/json';
      s.textContent = JSON.stringify(doc);
      document.body.appendChild(s);
    })
    .catch(() => { /* no scene file: mount with built-in objects only */ })
    .finally(() => mount());
}
