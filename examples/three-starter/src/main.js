// Three.js starter. Open this folder in LoomWeave to edit the scene visually
// and let an AI agent propose objects, materials and scripts alongside you.
import * as THREE from 'three';
import { createSceneFromDocument } from './loomweave-runtime.js';

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050505);
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 500);
camera.position.set(6, 5, 8);
camera.lookAt(0, 1, 0);

// Scene objects come from scene.loomweave.json (edited in LoomWeave).
createSceneFromDocument(scene, await fetch('./scene.loomweave.json').then((r) => r.json()));

addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});

const clock = new THREE.Clock();
function tick() {
  requestAnimationFrame(tick);
  const dt = clock.getDelta();
  scene.userData.scripts?.forEach((fn) => fn({ THREE, scene, dt }));
  renderer.render(scene, camera);
}
tick();
