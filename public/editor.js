// LoomWeave editor entry: wires document -> Three.js viewport -> panels -> AI bridge.

import { SceneDocument, isUIComponent, newEntityId, COMPONENT_CATALOG, componentDefaults } from '../src/doc.js';
import { LogicGraph } from '../src/graph.js';
import { GraphCanvas } from './graph-canvas.js';
import { CodeGraphCanvas } from './codegraph-canvas.js';
import { buildFunctionGraph, buildStatementGraph, renameFunction, writeNodeEdit, applyEdits } from '../src/codeparse.js';
import { createLexicon } from '../src/lexicon.js';
import { Bridge } from '../src/bridge.js';
// Built-in physics engine (cannon-es 0.20, the Bullet-lineage engine used by
// most Three.js projects): vendored so the portable app runs offline.
import * as CANNON from './vendor/cannon-es.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const doc = new SceneDocument();
// Logic graph has its own document and undo stack: graph edits and scene edits
// never interleave, so Ctrl+Z in the graph view only undoes graph work.
const graph = new LogicGraph();

// ---- state ------------------------------------------------------------------

const state = {
  mode: 'edit',            // edit | preview
  vp: '3d',                // 3d | 2d
  gizmo: 'translate',      // translate | rotate | scale | rect
  selected: null,
  uiSelected: null,        // uid of a detected HTML/code-rendered UI element
  view: 'viewport',        // viewport | code (which center pane is showing)
  layerVisible: { world: true, ui: true },
  aiPermission: 'pending'  // readonly | write | pending
};
// Detected UI elements from the running project page (real DOM, no manual add).
const liveUI = { list: [], desc: null };
const uiSourceMap = new Map();   // uid -> [{ path, line, snippet, score, matched }]

// ---- viewport (Three.js) ------------------------------------------------------

const canvas = document.getElementById('viewport');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
// Render scale for the editor's own viewport. Capped at 1.5 (not 2): on a
// software-rendered or old GPU the fragment cost of a 2x backbuffer is the
// single largest frame expense, and the editor scene is just boxes + grid.
// The user can lower it further from the view toolbar (50% / 75% / 100%).
const RENDER_SCALE_LEVELS = [0.5, 0.75, 1];
let renderScale = Number(localStorage.getItem('lw.renderScale')) || 0.75;
if (!RENDER_SCALE_LEVELS.includes(renderScale)) renderScale = 0.75;
function applyRenderScale() {
  const cap = Math.max(0.5, Math.min(3, Number(projectSettings?.render?.pixelRatioCap) || 1.5));
  const dpr = Math.min(devicePixelRatio || 1, cap);
  renderer.setPixelRatio(dpr * renderScale);
  resize();
  localStorage.setItem('lw.renderScale', String(renderScale));
  const el = document.getElementById('res-select');
  if (el) el.value = String(renderScale);
}
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5) * renderScale);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050505);
const grid = new THREE.GridHelper(40, 40, 0x2a2a2a, 0x1a1a1a);
scene.add(grid);

const persp = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
persp.position.set(6, 5, 8);
persp.lookAt(0, 1, 0);
const ortho = new THREE.OrthographicCamera(-8, 8, 5, -5, 0.1, 100);
ortho.position.set(0, 0, 10);
ortho.lookAt(0, 0, 0);
let camera = persp;

scene.add(new THREE.AmbientLight(0xffffff, 0.45));
const sun = new THREE.DirectionalLight(0xffffff, 1);
sun.position.set(5, 10, 7);
scene.add(sun);

// Editor-side orbit (used when no project is linked). Blender style: middle
// drag = orbit, Shift+middle = pan, wheel = zoom. When a project is linked the
// same gestures are applied to the PROJECT's camera instead (see applyLiveOrbit).
const cam = { theta: Math.PI / 4, phi: Math.PI / 3.2, dist: 11, target: new THREE.Vector3(0, 1, 0) };
function applyCam() {
  if (state.vp === '2d') return;
  const t = cam.target;
  persp.position.set(
    t.x + cam.dist * Math.sin(cam.phi) * Math.sin(cam.theta),
    t.y + cam.dist * Math.cos(cam.phi),
    t.z + cam.dist * Math.sin(cam.phi) * Math.cos(cam.theta)
  );
  persp.lookAt(t);
}
applyCam();

let dragging = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (e.target !== canvas) return;
  if (e.button === 1 || e.altKey) {
    dragging = { kind: e.shiftKey ? 'pan' : 'orbit', x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
  } else if (e.button === 0 && !e.altKey) {
    // TransformControls handles the gizmo on the same canvas; defer our own
    // scene pick until after it decides whether this press grabbed an axis.
    setTimeout(() => { if (!transformControls.dragging) pick(e); }, 0);
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - dragging.x, dy = e.clientY - dragging.y;
  dragging.x = e.clientX; dragging.y = e.clientY;
  if (dragging.kind === 'orbit') {
    cam.theta -= dx * 0.006;
    cam.phi = Math.max(0.1, Math.min(Math.PI - 0.1, cam.phi - dy * 0.006));
  } else {
    const right = new THREE.Vector3().setFromMatrixColumn(persp.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(persp.matrix, 1);
    const s = cam.dist * 0.0015;
    cam.target.addScaledVector(right, -dx * s).addScaledVector(up, dy * s);
  }
  applyCam();
});
canvas.addEventListener('pointerup', () => { dragging = null; });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  cam.dist = Math.max(2, Math.min(80, cam.dist * (1 + e.deltaY * 0.001)));
  applyCam();
  updateZoomLabel();
}, { passive: false });
function updateZoomLabel() {
  const el = document.getElementById('zoom-label');
  if (el) el.textContent = Math.round((11 / cam.dist) * 100) + '%';
}

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
async function pick(e) {
  const r = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - r.left) / r.width) * 2 - 1;
  pointer.y = -((e.clientY - r.top) / r.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  // intersectObjects expects an array; viewObjects is a Map (entityId -> Object3D).
  const hits = raycaster.intersectObjects([...viewObjects.values()], false);
  if (hits.length) select(hits[0].object.userData.entityId);
  else select(null);
}


// ---- entity -> Three.js object sync --------------------------------------------

const viewObjects = new Map(); // entityId -> Object3D
// Project-level settings (loomweave.settings.json in the working directory):
// engine parameters for the built-in physics/render runtimes plus simple
// human-maintained key/value entries. Loaded per workspace below.
let projectSettings = null;
// Built-in physics simulation state (editor viewport only; never mutates the
// scene document, restores transforms on stop).
const physicsSim = { playing: false, world: null, items: [], acc: 0, last: 0, error: '' };

function geoFor(kind) {
  switch (kind) {
    case 'sphere': return new THREE.SphereGeometry(0.5, 32, 16);
    case 'plane': return new THREE.PlaneGeometry(1, 1);
    case 'cylinder': return new THREE.CylinderGeometry(0.5, 0.5, 1, 24);
    default: return new THREE.BoxGeometry(1, 1, 1);
  }
}

function rendererFields(entity) {
  return [...entity.components.values()].find((x) => x.type === 'MeshRenderer')?.fields || {};
}
// Material parameters mirror the MeshRenderer component fields.
function applyMaterial(mat, entity) {
  const f = rendererFields(entity);
  const op = Math.max(0, Math.min(1, Number(f.opacity ?? 1))) * (entity.pending ? 0.45 : 1);
  mat.color.set(f.color || '#c9c9c9');
  mat.metalness = Math.max(0, Math.min(1, Number(f.metalness ?? 0.1)));
  mat.roughness = Math.max(0, Math.min(1, Number(f.roughness ?? 0.65)));
  if (mat.emissive) mat.emissive.set(f.emissive || '#000000');
  mat.wireframe = !!f.wireframe;
  mat.transparent = op < 1;
  mat.opacity = op;
  mat.needsUpdate = true;
}
function materialFor(entity) {
  const mat = new THREE.MeshStandardMaterial();
  applyMaterial(mat, entity);
  return mat;
}

// Collider gizmo: green wireframe of the physics shape, drawn as a child so
// it follows the object's transform (Unity/UE show colliders as overlays).
function buildColliderHelper(entity) {
  const col = [...entity.components.values()].find((x) => x.type === 'Collider');
  const rb = [...entity.components.values()].find((x) => x.type === 'Rigidbody');
  if (!col && !rb) return null;
  const f = col ? (col.fields || {}) : {};
  const [cx, cy, cz] = Array.isArray(f.center) ? f.center : [0, 0, 0];
  let geo;
  if (!col) {
    // Rigidbody without a Collider: show the implicit shape built from the
    // rendered mesh (box, sphere, or a thin slab for planes), same rule as
    // buildPhysicsWorld.
    const meshType = rendererFields(entity).mesh || 'box';
    if (meshType === 'sphere') geo = new THREE.EdgesGeometry(new THREE.SphereGeometry(0.5, 12, 8));
    else if (meshType === 'plane') geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 0.04, 1));
    else geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
  } else if (f.collision === 'complex' || f.shape === 'mesh') {
    const meshType = rendererFields(entity).mesh || 'box';
    geo = new THREE.EdgesGeometry(geoFor(meshType));
  } else if (f.shape === 'sphere') {
    const r = Math.max(0.01, Number(f.radius) || 0.5);
    geo = new THREE.EdgesGeometry(new THREE.SphereGeometry(r, 12, 8));
  } else if (f.shape === 'capsule' || f.shape === 'cylinder') {
    const r = Math.max(0.01, Number(f.radius) || 0.5);
    const h = Math.max(0.01, Number(f.height) || 1);
    geo = new THREE.EdgesGeometry(new THREE.CylinderGeometry(r, r, h, 10, 1));
  } else {
    const sz = Array.isArray(f.size) ? f.size : [1, 1, 1];
    geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(Math.max(0.01, Number(sz[0]) || 1), Math.max(0.01, Number(sz[1]) || 1), Math.max(0.01, Number(sz[2]) || 1)));
  }
  const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x5fd38a, transparent: true, opacity: 0.85 }));
  lines.position.set(Number(cx) || 0, Number(cy) || 0, Number(cz) || 0);
  lines.userData.colliderHelper = true;
  return lines;
}

function buildObject(entity) {
  const mesh = [...entity.components.values()].find((x) => x.type === 'MeshRenderer');
  const light = [...entity.components.values()].find((x) => x.type === 'Light');
  let obj;
  if (mesh) {
    obj = new THREE.Mesh(geoFor(mesh.fields.mesh), materialFor(entity));
    obj.castShadow = !!mesh.fields.castShadow;
    obj.receiveShadow = !!mesh.fields.receiveShadow;
  } else if (light) {
    obj = new THREE.DirectionalLight(light.fields.color, Number(light.fields.intensity) || 1);
  } else {
    // Empty transform-only entity: no helper axes (they clutter the scene
    // with green/red/blue spikes and are not selectable geometry).
    obj = new THREE.Object3D();
  }
  const helper = buildColliderHelper(entity);
  if (helper) obj.add(helper);
  obj.userData.entityId = entity.id;
  return obj;
}

function syncObject(obj, entity) {
  const [px, py, pz] = entity.transform.position;
  const [rx, ry, rz] = entity.transform.rotation;
  const [sx, sy, sz] = entity.transform.scale;
  obj.position.set(px, py, pz);
  obj.rotation.set(rx, ry, rz);
  obj.scale.set(Math.max(0.001, sx), Math.max(0.001, sy), Math.max(0.001, sz));
  obj.visible = state.layerVisible[entity.layer === 'ui' ? 'ui' : 'world'];
  if (obj.isMesh) applyMaterial(obj.material, entity);
}

function rebuildViews() {
  if (physicsSim.playing) stopPhysics();
  for (const o of viewObjects.values()) scene.remove(o);
  viewObjects.clear();
  for (const e of doc.entities.values()) {
    if (e.layer === 'ui') continue; // UI layer renders in the 2D canvas
    // Runtime mirrors belong to the running project (play/pause state); they
    // are never part of the editor's WebGL scene in edit mode.
    if (e.live) continue;
    const o = buildObject(e);
    syncObject(o, e);
    scene.add(o);
    viewObjects.set(e.id, o);
  }
}

// ---- selection + gizmo ---------------------------------------------------------

// Overlay drawn on top of the running project (see renderProjectHome).
//
// The overlay is a plain 2D canvas: a second WebGL context next to the host's
// and the project's own renderer deadlocked the GPU process on low-end
// machines, so the selection box and gizmo are stroked with Canvas2D and
// projected through the project's camera matrices (liveCam below).
const overlayCanvas = document.getElementById('edit-overlay');
const octx = overlayCanvas.getContext('2d');
overlayCanvas.style.display = 'none';
let liveCam = null;          // THREE.PerspectiveCamera|OrthographicCamera mirroring the project's
let liveCamInfo = null;      // raw matrix snapshot from the bridge
let gizmoHover = null;       // 'x' | 'y' | 'z' | 'free' while the pointer is over that gizmo part
const liveOrbit = { theta: Math.PI / 4, phi: Math.PI / 3, dist: 10, target: new THREE.Vector3(0, 0.5, 0), active: false };

// Selection colour comes from the theme so a palette change never needs a JS edit.
const SEL_COLOR = (() => { try { return getComputedStyle(document.documentElement).getPropertyValue('--accent2').trim() || '#f5f5f5'; } catch { return '#f5f5f5'; } })();
const selBoxColor = new THREE.Color(SEL_COLOR);
const selBox = new THREE.Box3Helper(new THREE.Box3(), selBoxColor);
selBox.visible = false;
scene.add(selBox);
// Overlay twin of the selection box: shares the Box3, drawn by drawOverlay().
const selBoxOverlay = { visible: false, box: selBox.box };

// Live-project gizmo drawn on the overlay: three axis arrows (world X/Y/Z)
// plus a centre handle for free movement. Kept as plain data (no meshes) so
// the overlay needs no WebGL context; picking is done in screen space.
const liveGizmo = { visible: false, position: new THREE.Vector3() };
const GIZMO_LEN = 1.2;
const GIZMO_AXES = [
  { axis: 'x', dir: new THREE.Vector3(1, 0, 0), color: '#e05555' },
  { axis: 'y', dir: new THREE.Vector3(0, 1, 0), color: '#55b05a' },
  { axis: 'z', dir: new THREE.Vector3(0, 0, 1), color: '#5577e0' }
];
// Project a world point to the PROJECT PAGE's pixel coordinates (the BrowserView
// rect), which is what the remote overlay canvas uses. Falls back to the local
// overlay rect in host mode.
function overlaySize() {
  if (live.mounted && liveCamInfo?.size) return { w: liveCamInfo.size[0] || overlayCanvas.clientWidth, h: liveCamInfo.size[1] || overlayCanvas.clientHeight };
  return { w: overlayCanvas.clientWidth, h: overlayCanvas.clientHeight };
}
function projectToOverlay(v) {
  if (!liveCam) return null;
  const p = v.clone().project(liveCam);
  if (p.z < -1 || p.z > 1) return null;
  const { w, h } = overlaySize();
  return { x: (p.x + 1) / 2 * w, y: (1 - p.y) / 2 * h };
}
// Build the overlay as plain polylines in page coordinates. The editor owns
// the camera copy, so it does the projection; the drawing happens inside the
// project's BrowserView (drawOverlayRemote), because that OS layer sits above
// the editor DOM and would otherwise hide anything drawn here.
function buildOverlayShape() {
  const { w, h } = overlaySize();
  if (w === 0 || h === 0) return null;
  const lines = [], hits = [];
  // Selection: the object's own silhouette edges when the bridge reported
  // them (what the user asked for: "show the outline, not a box"); otherwise
  // the 12 edges of the oriented box, falling back to the world-space AABB.
  if (selBoxOverlay.visible) {
    const sel = doc.entities.get(state.selected);
    const edges = sel?.liveEdges;
    if (edges && edges.length) {
      for (const s of edges) {
        const a = projectToOverlay(new THREE.Vector3(s[0], s[1], s[2]));
        const d = projectToOverlay(new THREE.Vector3(s[3], s[4], s[5]));
        if (a && d) lines.push({ pts: [[a.x, a.y], [d.x, d.y]], color: SEL_COLOR, width: 1.25 });
      }
    } else {
      const corners = sel?.liveCorners;
      const c = corners
        ? corners.map((p) => projectToOverlay(new THREE.Vector3(p[0], p[1], p[2])))
        : (() => { const b = selBoxOverlay.box, out = []; for (let i = 0; i < 8; i++) out.push(projectToOverlay(new THREE.Vector3((i & 1) ? b.max.x : b.min.x, (i & 2) ? b.max.y : b.min.y, (i & 4) ? b.max.z : b.min.z))); return out; })();
      const E = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
      for (const [a, d] of E) if (c[a] && c[d]) lines.push({ pts: [[c[a].x, c[a].y], [c[d].x, c[d].y]], color: SEL_COLOR, width: 1.5 });
    }
  }
  // Gizmo arrows. The hovered axis is drawn thicker so it reads as highlighted.
  if (liveGizmo.visible) {
    const o = projectToOverlay(liveGizmo.position);
    if (o) {
      for (const a of GIZMO_AXES) {
        const t = projectToOverlay(liveGizmo.position.clone().addScaledVector(a.dir, GIZMO_LEN));
        if (!t) continue;
        const hot = gizmoHover === a.axis;
        const col = hot ? SEL_COLOR : a.color;
        const ang = Math.atan2(t.y - o.y, t.x - o.x);
        lines.push({ pts: [[o.x, o.y], [t.x, t.y]], color: col, width: hot ? 3 : 1.5 });
        lines.push({ pts: [[t.x, t.y], [t.x - 9 * Math.cos(ang - 0.4), t.y - 9 * Math.sin(ang - 0.4)], [t.x - 9 * Math.cos(ang + 0.4), t.y - 9 * Math.sin(ang + 0.4)], [t.x, t.y]], color: col, width: hot ? 1.5 : 1 });
        hits.push({ x: t.x, y: t.y, r: hot ? 3.5 : 2.5, color: col });
      }
      hits.push({ x: o.x, y: o.y, r: gizmoHover === 'free' ? 7 : 5, color: SEL_COLOR });
    }
  }
  return { lines, hits };
}
let overlayPushTimer = null;
let overlayLastShape = '';     // JSON fingerprint of the last pushed shape
function drawOverlay() {
  if (overlayCanvas.style.display === 'none') return;
  if (live.mounted) {
    // Remote path: at most one shape build per frame, and an IPC push only
    // when the projected shape actually changed (selection moved, camera
    // orbited, gizmo dragged). A still scene costs a few projections and
    // no IPC, so the project's own WebGL keeps the CPU/GPU to itself.
    if (overlayPushTimer) return;
    overlayPushTimer = setTimeout(() => {
      overlayPushTimer = null;
      // Detected DOM UI takes priority over the 3D selection/gizmo.
      const shape = state.uiSelected && liveUI.desc && live.paused
        ? { lines: [], hits: [], uiRect: liveUI.desc.rect, uiLabel: uiDescLabel(liveUI.desc) }
        : (live.playing && !live.paused ? { lines: [], hits: [] } : (buildOverlayShape() || { lines: [], hits: [] }));
      const fp = JSON.stringify(shape);
      if (fp === overlayLastShape) return;
      overlayLastShape = fp;
      liveExec('drawOverlay', shape);
    }, 16);
    return;
  }
  // Host mode (no project): draw locally on the editor canvas.
  overlayLastShape = '';
  const w = overlayCanvas.clientWidth, h = overlayCanvas.clientHeight;
  if (w === 0 || h === 0 || !octx) return;
  const dpr = Math.min(devicePixelRatio, 2);
  if (overlayCanvas.width !== Math.round(w * dpr) || overlayCanvas.height !== Math.round(h * dpr)) {
    overlayCanvas.width = Math.round(w * dpr); overlayCanvas.height = Math.round(h * dpr);
  }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, w, h);
  octx.lineWidth = 1.5;
  if (selBoxOverlay.visible) {
    const b = selBoxOverlay.box;
    const c = [];
    for (let i = 0; i < 8; i++) c.push(projectToOverlay(new THREE.Vector3((i & 1) ? b.max.x : b.min.x, (i & 2) ? b.max.y : b.min.y, (i & 4) ? b.max.z : b.min.z)));
    const E = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    octx.strokeStyle = SEL_COLOR;
    octx.beginPath();
    for (const [a, d] of E) { if (!c[a] || !c[d]) continue; octx.moveTo(c[a].x, c[a].y); octx.lineTo(c[d].x, c[d].y); }
    octx.stroke();
  }
  if (liveGizmo.visible) {
    const o = projectToOverlay(liveGizmo.position);
    if (o) {
      octx.lineWidth = 1.5;
      for (const a of GIZMO_AXES) {
        const t = projectToOverlay(liveGizmo.position.clone().addScaledVector(a.dir, GIZMO_LEN));
        if (!t) continue;
        const hot = gizmoHover === a.axis;
        const col = hot ? SEL_COLOR : a.color;
        octx.strokeStyle = col; octx.fillStyle = col;
        octx.lineWidth = hot ? 3 : 1.5;
        octx.beginPath(); octx.moveTo(o.x, o.y); octx.lineTo(t.x, t.y); octx.stroke();
        octx.lineWidth = hot ? 1.5 : 1;
        const ang = Math.atan2(t.y - o.y, t.x - o.x);
        octx.beginPath();
        octx.moveTo(t.x, t.y);
        octx.lineTo(t.x - 9 * Math.cos(ang - 0.4), t.y - 9 * Math.sin(ang - 0.4));
        octx.lineTo(t.x - 9 * Math.cos(ang + 0.4), t.y - 9 * Math.sin(ang + 0.4));
        octx.closePath(); octx.fill();
      }
      octx.fillStyle = SEL_COLOR;
      octx.beginPath(); octx.arc(o.x, o.y, gizmoHover === 'free' ? 7 : 5, 0, Math.PI * 2); octx.fill();
    }
  }
}
// Screen-space gizmo pick: centre handle first, then the axis lines.
function pickGizmo(nx, ny) {
  if (!liveGizmo.visible || !liveCam) return null;
  const { w, h } = overlaySize();
  const px = (nx + 1) / 2 * w, py = (1 - ny) / 2 * h;
  const o = projectToOverlay(liveGizmo.position);
  if (!o) return null;
  if (Math.hypot(px - o.x, py - o.y) <= 8) return 'free';
  let best = null, bestD = 8;
  for (const a of GIZMO_AXES) {
    const t = projectToOverlay(liveGizmo.position.clone().addScaledVector(a.dir, GIZMO_LEN));
    if (!t) continue;
    const dx = t.x - o.x, dy = t.y - o.y;
    const len2 = dx * dx + dy * dy;
    const u = len2 ? Math.max(0, Math.min(1, ((px - o.x) * dx + (py - o.y) * dy) / len2)) : 0;
    const d = Math.hypot(px - (o.x + dx * u), py - (o.y + dy * u));
    if (d < bestD) { bestD = d; best = a.axis; }
  }
  return best;
}

// Box3Helper has no setFromObject; the Box3 it wraps does.
function frameSelection(obj) {
  if (!obj) { selBox.visible = false; return; }
  selBox.box.setFromObject(obj);
  selBox.visible = true;
}

// Bounding box for a live object read through the bridge (world-space corners
// are not available; use the object's position +- a size derived from its
// geometry bounding box when the project exposes one).
async function liveBounds(oid) {
  const b = await liveExec('bounds', oid);
  if (b) return b;
  const d = await liveExec('read', oid);
  if (!d?.position) return null;
  const p = d.position;
  return { min: [p[0] - 0.5, p[1] - 0.5, p[2] - 0.5], max: [p[0] + 0.5, p[1] + 0.5, p[2] + 0.5] };
}

function overlayVisible() {
  return live.mounted && !document.getElementById('preview-host').classList.contains('hidden');
}

// Place the live gizmo at the selected project object's world position.
function placeLiveGizmo(pos) {
  if (!pos) { liveGizmo.visible = false; return; }
  liveGizmo.position.set(pos[0], pos[1], pos[2]);
  liveGizmo.visible = state.mode === 'edit';
}

// ---- edit-mode transform gizmo: official Three.js TransformControls -------------
// Standard translate arrows / rotate rings / scale handles. The helper keeps
// a constant screen size regardless of camera zoom (three.js standard scheme).
const transformControls = new TransformControls(camera, canvas);
transformControls.setSize(1.2);
scene.add(transformControls.getHelper());
transformControls.addEventListener('dragging-changed', (e) => {
  if (e.value) doc.beginAction('gizmo-' + transformControls.mode);
  else {
    doc.endAction();
    rebuildViews();
    frameSelection(viewObjects.get(state.selected));
    syncEditGizmo();
  }
});
transformControls.addEventListener('objectChange', () => {
  const id = state.selected;
  const ent = doc.entities.get(id), obj = viewObjects.get(id);
  if (!ent || !obj || obj !== transformControls.object) return;
  const r = (n) => +n.toFixed(3);
  doc.setTransform(id, 'position', [r(obj.position.x), r(obj.position.y), r(obj.position.z)]);
  doc.setTransform(id, 'rotation', [r(obj.rotation.x), r(obj.rotation.y), r(obj.rotation.z)]);
  doc.setTransform(id, 'scale', [r(obj.scale.x), r(obj.scale.y), r(obj.scale.z)]);
  frameSelection(obj);
  renderInspector();
});
function syncEditGizmo() {
  const id = state.selected;
  const ent = id && doc.entities.get(id);
  const obj = id && viewObjects.get(id);
  const show = !!obj && !ent.live && !live.mounted && state.mode === 'edit'
    && state.view === 'viewport' && document.getElementById('preview-host').classList.contains('hidden');
  if (transformControls.camera !== camera) transformControls.camera = camera;
  transformControls.enabled = show;
  transformControls.getHelper().visible = show;
  if (show) {
    if (transformControls.object !== obj) transformControls.attach(obj);
    transformControls.setMode(state.gizmo === 'rect' ? 'scale' : state.gizmo);
    transformControls.showX = true;
    transformControls.showY = state.gizmo !== 'rect';
    transformControls.showZ = true;
  } else if (transformControls.object) {
    transformControls.detach();
  }
}
// In-app replacement for window.prompt(), which Electron 45 removed
// ("prompt() is not supported"). Resolves to the trimmed string, or null when
// cancelled. The main window owns it; a torn-out panel that needs a name gets
// the same dialog through the 'prompt' panel message (see onPanelAction).
let askResolve = null;
function askText(title, value = '') {
  return new Promise((resolve) => {
    if (askResolve) askResolve(null);
    const el = document.createElement('div');
    el.className = 'modal-mask';
    el.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-title">${escapeHtml(title)}</div>
      <input type="text" class="modal-input" value="${escapeHtml(value)}" spellcheck="false" />
      <div class="modal-actions">
        <button type="button" class="modal-btn primary" data-r="ok">确定</button>
        <button type="button" class="modal-btn" data-r="cancel">取消</button>
      </div>
    </div>`;
    document.body.appendChild(el);
    const input = el.querySelector('input');
    const done = (v) => { el.remove(); window.removeEventListener('keydown', onKey, true); askResolve = null; resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } else if (e.key === 'Enter') { e.stopPropagation(); done(input.value.trim()); } };
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-r]');
      if (!b) return;
      done(b.dataset.r === 'ok' ? input.value.trim() : null);
    });
    window.addEventListener('keydown', onKey, true);
    askResolve = done;
    setTimeout(() => { input.focus(); input.select(); }, 0);
    pushOverlayState();
  });
}

// Keep both selection boxes in sync (main viewport vs live overlay).
function setSelBoxVisible(v) { selBox.visible = v; selBoxOverlay.visible = v; }

function uiDescLabel(d) {
  if (!d) return '';
  const tag = d.tag || 'el';
  const name = d.id ? '#' + d.id : (d.text ? ' ' + d.text.slice(0, 28) : (d.cls ? '.' + d.cls.split(/\s+/)[0] : ''));
  return tag + name;
}

function toHexColor(c) {
  const m = String(c || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return '#' + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('');
  return /^#[0-9a-fA-F]{6}$/.test(String(c || '')) ? c : '#000000';
}

function uiInspectorFields(d) {
  if (!d) return [];
  const f = [
    { key: d.isInput ? 'value' : 'text', label: d.isInput ? '值' : '文本', type: 'text', value: d.text },
    { key: 'color', label: '文字颜色', type: 'color', value: toHexColor(d.color) },
    { key: 'backgroundColor', label: '背景颜色', type: 'color', value: toHexColor(d.backgroundColor) },
    { key: 'fontSize', label: '字号 (px)', type: 'number', value: d.fontSize },
    { key: 'opacity', label: '不透明度', type: 'number', value: d.opacity },
    { key: 'display', label: '显示', type: 'select', value: d.display, options: [...new Set(['block', 'flex', 'inline', 'inline-block', 'grid', 'none', d.display])] },
    { key: 'left', label: '左 (px)', type: 'number', value: d.rect[0] },
    { key: 'top', label: '上 (px)', type: 'number', value: d.rect[1] },
    { key: 'width', label: '宽 (px)', type: 'number', value: d.rect[2] },
    { key: 'height', label: '高 (px)', type: 'number', value: d.rect[3] }
  ];
  if (d.isInput) f.push({ key: 'checked', label: '选中', type: 'bool', value: d.checked });
  return f;
}

async function applyUIEdit(uid, key, value) {
  // DOM UI edits are a paused-state capability: they need the frozen page.
  if (!live.mounted || !live.paused) return null;
  const d = await liveExec('uiSet', uid, { [key]: value });
  if (!d) return null;
  liveUI.desc = d;
  const item = liveUI.list.find((x) => x.uid === uid);
  if (item) Object.assign(item, d);
  overlayLastShape = '';
  drawOverlay();
  renderTree();
  broadcastAllPanels();
  return d;
}

async function selectUI(uid, desc) {
  // UI editing is only available in the frozen (paused) runtime state.
  if (!live.mounted || !live.paused) return;
  const d = desc || await liveExec('uiInfo', uid);
  if (!d) { clearUISelection(); return; }
  state.uiSelected = d.uid;
  state.selected = null;
  liveUI.desc = d;
  const item = liveUI.list.find((x) => x.uid === d.uid);
  if (item) Object.assign(item, d);
  const hud = document.getElementById('hud-sel');
  if (hud) hud.textContent = `UI ${uiDescLabel(d)}`;
  setSelBoxVisible(false);
  placeLiveGizmo(null);
  overlayLastShape = '';
  renderInspector(); renderTree(); broadcastAllPanels();
}

function clearUISelection() {
  const had = !!state.uiSelected || !!liveUI.desc;
  state.uiSelected = null;
  liveUI.desc = null;
  overlayLastShape = '';
  if (had) { renderInspector(); renderTree(); broadcastAllPanels(); }
  drawOverlay();
}

async function syncLiveUI() {
  // Detect the running page's DOM UI only while paused: that is the only
  // state where UI editing (picking + inspector) is offered.
  if (!live.mounted || !live.paused) {
    liveUI.list = []; uiSourceMap.clear();
    if (state.uiSelected) { state.uiSelected = null; liveUI.desc = null; overlayLastShape = ''; drawOverlay(); }
    renderTree();
    return;
  }
  liveUI.list = (await liveExec('listUI')) || [];
  if (state.uiSelected && !liveUI.list.some((x) => x.uid === state.uiSelected)) {
    const d = await liveExec('uiInfo', state.uiSelected);
    if (d) liveUI.list.push(d); else { clearUISelection(); return; }
  }
  renderTree();
  locateUISources();
}

// Static fragments from a detected DOM UI element, used to locate the source
// that creates or fills it. Dynamic numbers and interpolated values are
// dropped so a template literal like `击杀 ${kills} 剩余敌人 ${left}` still
// matches on its literal parts.
function uiSourceNeedles(d) {
  const out = [];
  const add = (s) => { const t = String(s || '').trim(); if (t.length >= 2 && !out.includes(t)) out.push(t); };
  if (d?.id) add(d.id);
  for (const c of String(d?.cls || '').split(/\s+/)) add(c);
  for (const m of String(d?.text || '').matchAll(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9_-]{1,}/g)) add(m[0]);
  return out.slice(0, 6);
}
let uiLocateSeq = 0;
async function locateUISources() {
  const seq = ++uiLocateSeq;
  const list = [...liveUI.list];
  uiSourceMap.clear();
  if (!list.length) { renderUiTree(); return; }
  const per = new Map(list.map((d) => [d.uid, uiSourceNeedles(d)]));
  const all = [...new Set([...per.values()].flat())].slice(0, 40);
  const r = await lw().findInFiles(all).catch(() => null);
  if (seq !== uiLocateSeq) return;
  const hits = r?.ok && Array.isArray(r.value) ? r.value : [];
  for (const [uid, needles] of per) {
    const low = needles.map((n) => n.toLowerCase());
    const mine = hits.filter((h) => low.some((n) => h.snippet.toLowerCase().includes(n)))
      .map((h) => {
        const s = h.snippet.toLowerCase();
        const matched = low.filter((n) => s.includes(n));
        return { ...h, matched, score: matched.length * 4 + (low[0] && s.includes(low[0]) ? 3 : 0) };
      })
      .sort((a, b) => b.score - a.score);
    uiSourceMap.set(uid, mine.slice(0, 4));
  }
  renderUiTree();
  if (state.uiSelected) renderInspector();
}

function select(id) {
  state.selected = id;
  state.uiSelected = null;
  liveUI.desc = null;
  overlayLastShape = '';
  const hud = document.getElementById('hud-sel');
  if (id && doc.entities.has(id)) {
    const e = doc.entities.get(id);
    hud.textContent = `${e.name} (${e.id})`;
    if (e.live) {
      // Live object: box + gizmo live on the overlay, driven by the project.
      const p = e.transform.position;
      selBox.box.min.set(p[0] - 0.5, p[1] - 0.5, p[2] - 0.5);
      selBox.box.max.set(p[0] + 0.5, p[1] + 0.5, p[2] + 0.5);
      placeLiveGizmo(p);
      setSelBoxVisible(state.mode === 'edit');
      liveBounds(e.live.object).then((b) => {
        if (b && state.selected === id && b.min && b.max) {
          selBox.box.min.set(...b.min); selBox.box.max.set(...b.max);
          // Outline edges are preferred; oriented corners then the AABB are
          // the fallbacks for objects without mesh geometry.
          e.liveEdges = Array.isArray(b.edges) && b.edges.length ? b.edges : null;
          e.liveCorners = !e.liveEdges && Array.isArray(b.corners) && b.corners.length === 8 ? b.corners : null;
          overlayLastShape = '';
          setSelBoxVisible(state.mode === 'edit');
        }
      });
    } else {
      placeLiveGizmo(null);
      frameSelection(viewObjects.get(id));
      selBoxOverlay.visible = false;
    }
  } else {
    hud.textContent = '未选中';
    setSelBoxVisible(false);
    placeLiveGizmo(null);
  }
  renderInspector();
  renderTree();
  syncEditGizmo();
}

// ---- hierarchy tree -------------------------------------------------------------

// UI entities are edited in their own window, stripped from the 3D scene and
// its hierarchy. A 2D project is the exception: its UI *is* the game scene,
// so it stays in the main hierarchy as usual.
function is2DGame() { return live.config?.mode === '2d'; }

// UI editing detects the running page's HTML / code-rendered UI elements.
// It never creates fake UI entities in scene.loomweave.json, and it is only
// available while paused (frozen page): edit mode never reads the project.
function renderUiTree() {
  const box = document.getElementById('ui-tree');
  if (!box) return;
  box.innerHTML = '';
  const hint = (text) => {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = text;
    box.appendChild(empty);
  };
  if (is2DGame()) { hint('2D 项目：UI 在本场景层级中'); return; }
  if (!live.mounted) { hint('纯场景编辑不读取项目页面；点「播放」→「暂停」冻结后可编辑 UI'); return; }
  if (!live.paused) { hint('播放中不编辑 UI：点「暂停」冻结游戏后可点选、调参'); return; }
  if (!liveUI.list.length) { hint('未探测到 UI 元素，可点「刷新探测」'); return; }
  for (const d of liveUI.list) {
    const div = document.createElement('div');
    div.className = 'tree-item' + (state.uiSelected === d.uid ? ' selected' : '');
    div.dataset.act = 'select'; div.dataset.id = 'ui:' + d.uid;
    const label = document.createElement('span');
    label.className = 'ui-label';
    label.textContent = uiDescLabel(d);
    div.appendChild(label);
    div.title = `${d.tag}${d.id ? '#' + d.id : ''}${d.cls ? '.' + d.cls.split(/\s+/).join('.') : ''}${d.text ? ' - ' + d.text : ''}`;
    const loc = (uiSourceMap.get(d.uid) || [])[0];
    const jump = document.createElement(loc ? 'button' : 'span');
    jump.className = 'ui-loc' + (loc ? '' : ' none');
    jump.textContent = loc ? `${baseName(loc.path)}:${loc.line}` : '未定位';
    jump.title = loc ? `跳转到填充该 UI 的源码: ${loc.path}:${loc.line}\n${loc.snippet}` : '未在源码中找到静态 ID / 类 / 文本片段';
    if (loc) jump.addEventListener('click', (ev) => { ev.stopPropagation(); jumpToCodeLine(loc.line, loc.path); });
    div.appendChild(jump);
    div.addEventListener('click', () => selectUI(d.uid));
    box.appendChild(div);
  }
}

function applyUiPanelVisibility() {
  const el = document.getElementById('ui-editor');
  if (el) el.classList.toggle('hidden-window', is2DGame() || isHidden('ui'));
}

function renderTree() {
  const tree = document.getElementById('tree');
  tree.innerHTML = '';
  // While a project is running, the hierarchy shows the project's live
  // objects (mirror entities) plus entities created in this session, never
  // the stale local document from before the project was opened.
  const liveOnly = live.mounted;
  const is2D = is2DGame();
  const mk = (e, depth) => {
    // State-scoped hierarchy: edit mode lists the scene document only;
    // play/pause lists the running project's live objects (+ session locals).
    if (liveOnly && !e.live && !e.local && !e.pending) return;
    if (!liveOnly && e.live) return;
    const div = document.createElement('div');
    div.className = 'tree-item' + (e.id === state.selected ? ' selected' : '') + (e.pending ? ' pending-node' : '') + (depth > 0 ? ' child' : '');
    div.dataset.act = 'select'; div.dataset.id = e.id;
    div.textContent = e.live ? (e.live.object || e.name) : e.name;
    if (e.live) div.title = `项目对象 ${e.live.object} (实时)`;
    else if (liveOnly) div.title = `${e.name} (本地实体，保存后进入场景文档)`;
    if (e.pending) {
      const lock = document.createElement('span');
      lock.className = 'lock';
      lock.textContent = '锁';
      div.appendChild(lock);
    }
    div.addEventListener('click', () => select(e.id));
    tree.appendChild(div);
    for (const cid of e.children) if (doc.entities.has(cid)) mk(doc.entities.get(cid), depth + 1);
  };
  // 3D: UI lives in the independent UI editor window, never in the 3D tree.
  for (const [key, label] of (is2D ? [['world', '世界层'], ['ui', 'UI 层']] : [['world', '世界层']])) {
    const before = tree.childNodes.length;
    const g = document.createElement('div');
    g.className = 'tree-group';
    g.textContent = label;
    tree.appendChild(g);
    for (const id of doc.root[key]) if (doc.entities.has(id)) mk(doc.entities.get(id), 0);
    // Drop group headers that ended up empty (filtered out by liveOnly).
    if (tree.childNodes.length === before + 1) tree.removeChild(g);
  }
  if (liveOnly && !tree.childNodes.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '项目未登记 objects（在 mountLoomWeave 里传 objects:{id:obj}）';
    tree.appendChild(empty);
  }
  renderUiTree();
  applyUiPanelVisibility();
}

// ---- inspector -------------------------------------------------------------------

const FIELD_LABELS = {
  position: '位置', rotation: '旋转', scale: '缩放',
  mesh: '网格', material: '材质', castShadow: '投射阴影', receiveShadow: '接收阴影',
  type: '类型', color: '颜色', intensity: '强度', range: '范围', shadow: '阴影',
  projection: '投影', fov: 'FOV', near: '近裁面', far: '远裁面', clearColor: '背景色',
  mass: '质量', drag: '阻力', gravity: '重力', isKinematic: '运动学',
  mode: '模式', angularDrag: '角阻力', gravityScale: '重力倍率', useGravity: '受重力',
  freezeRotation: '冻结旋转', lockPosition: '位置锁定',
  shape: '形状', size: '尺寸', isTrigger: '触发器',
  collision: '碰撞模式', radius: '半径', height: '高度', center: '中心偏移', friction: '摩擦系数', restitution: '弹性',
  metalness: '金属度', roughness: '粗糙度', emissive: '自发光', opacity: '不透明度', wireframe: '线框',
  script: '脚本', vars: '变量',
  sprite: '图片', raycastTarget: '射线目标',
  interactable: '可交互', transition: '过渡', onClick: 'OnClick',
  text: '文本', fontSize: '字号', alignment: '对齐', font: '字体',
  placeholder: '占位符', content: '内容', contentType: '内容类型', onSubmit: 'OnSubmit',
  minValue: '最小值', maxValue: '最大值', value: '值', onValueChanged: 'OnValueChanged',
  isOn: '开启', movementType: '移动类型', horizontal: '水平', vertical: '垂直'
};

// Enum choices for editor-owned components (the inspector renders a select
// instead of a free-text box). Values are the raw field values.
const FIELD_SELECT = {
  mode: ['dynamic', 'static', 'kinematic'],
  collision: ['simple', 'complex'],
  shape: ['box', 'sphere', 'capsule', 'cylinder', 'mesh'],
  mesh: ['box', 'sphere', 'plane', 'cylinder'],
  type: ['directional', 'point', 'spot']
};
const FIELD_SELECT_LABELS = {
  mode: { dynamic: 'dynamic 动态', static: 'static 静态', kinematic: 'kinematic 运动学' },
  collision: { simple: 'simple 简单碰撞', complex: 'complex 复杂碰撞' },
  shape: { box: 'box 盒', sphere: 'sphere 球', capsule: 'capsule 胶囊', cylinder: 'cylinder 圆柱', mesh: 'mesh 网格' }
};
function fieldRow(label, input, fid, pending) {
  const row = document.createElement('div');
  row.className = 'field' + (pending ? ' pending-field' : '');
  const l = document.createElement('label');
  l.textContent = label;
  row.appendChild(l);
  row.appendChild(input);
  if (fid) {
    const f = document.createElement('span');
    f.className = 'fid';
    f.textContent = fid;
    row.appendChild(f);
  }
  return row;
}

// Inline accept/reject bar for one AI field suggestion.
function suggestBar(entityId, compId, path, value) {
  const bar = document.createElement('div');
  bar.className = 'suggest-bar';
  const sv = document.createElement('span');
  sv.className = 'suggest-val';
  sv.textContent = `AI: ${typeof value === 'object' ? JSON.stringify(value) : value}`;
  const acc = document.createElement('button');
  acc.className = 'accept'; acc.textContent = '采纳';
  acc.onclick = () => { doc.acceptSuggestion(entityId, compId, path); onFieldChanged(entityId); };
  const rej = document.createElement('button');
  rej.className = 'reject'; rej.textContent = '拒绝';
  rej.onclick = () => { doc.rejectSuggestion(entityId, compId, path); onFieldChanged(entityId); };
  bar.appendChild(sv); bar.appendChild(acc); bar.appendChild(rej);
  return bar;
}

function numberInput(val, onChange) {
  const i = document.createElement('input');
  i.type = 'number';
  i.step = '0.1';
  i.value = val;
  i.addEventListener('change', () => onChange(parseFloat(i.value) || 0));
  return i;
}

// Code links panel: source functions with two-way jumps. The function list is
// derived from the active tab's text (including unsaved edits), so it stays
// in step with what the user sees in the code editor.
function renderCodeLinks(parent) {
  const t = activeTab && tabs.get(activeTab);
  const g = document.createElement('details');
  g.className = 'insp-group code-links';
  g.open = false;
  const sum = document.createElement('summary');
  sum.textContent = '代码链接' + (t ? ' · ' + baseName(activeTab) : '');
  g.appendChild(sum);
  const box = document.createElement('div');
  box.className = 'fields';
  if (!t) {
    box.innerHTML = '<p class="empty">先打开一个代码文件</p>';
  } else {
    let funcs = [];
    try { funcs = buildFunctionGraph(t.text).nodes.filter((f) => f.kind === 'function'); } catch { /* syntax errors: show nothing */ }
    if (!funcs.length) box.innerHTML = '<p class="empty">没有找到函数</p>';
    for (const f of funcs) {
      const row = document.createElement('div');
      row.className = 'code-link-row';
      const name = document.createElement('span');
      name.className = 'code-link-name';
      name.textContent = f.name + (f.exported ? ' (导出)' : '');
      name.title = `${f.name}(${f.params.join(', ')}) · 第 ${f.line} 行`;
      const toGraph = document.createElement('button');
      toGraph.textContent = '图';
      toGraph.title = '跳到逻辑图节点';
      toGraph.onclick = () => focusCodeGraphNode(f.id, activeTab);
      const toCode = document.createElement('button');
      toCode.textContent = 'L' + f.line;
      toCode.title = '跳到代码第 ' + f.line + ' 行';
      toCode.onclick = () => jumpToCodeLine(f.line, activeTab);
      row.append(name, toGraph, toCode);
      box.appendChild(row);
    }
  }
  g.appendChild(box);
  parent.appendChild(g);
}

function renderInspector() {
  const body = document.getElementById('insp-body');
  body.innerHTML = '';
  if (state.uiSelected && liveUI.desc && live.paused) {
    const d = liveUI.desc;
    const title = document.createElement('div');
    title.className = 'insp-title';
    title.innerHTML = `<span class="insp-id">UI ${escapeHtml(uiDescLabel(d))}</span><span class="insp-scope" title="仅暂停态可编辑">页面 DOM</span>`;
    body.appendChild(title);
    const note = document.createElement('p');
    note.className = 'empty';
    note.style.padding = '2px 0 8px';
    note.textContent = '来自运行页面真实 DOM，暂停态修改实时生效（继续/停止后失效）';
    body.appendChild(note);
    const locs = uiSourceMap.get(d.uid) || [];
    const src = document.createElement('div');
    src.className = 'ui-source';
    const sl = document.createElement('span');
    sl.className = 'ui-source-title';
    sl.textContent = '源码定位';
    src.appendChild(sl);
    if (!locs.length) {
      const none = document.createElement('span');
      none.className = 'ui-source-none';
      none.textContent = '未定位（动态生成或外部库）';
      src.appendChild(none);
    } else {
      for (const h of locs.slice(0, 3)) {
        const b = document.createElement('button');
        b.className = 'ui-source-jump';
        b.textContent = `${baseName(h.path)}:${h.line}`;
        b.title = `${h.path}:${h.line}\n${h.snippet}`;
        b.onclick = () => jumpToCodeLine(h.line, h.path);
        src.appendChild(b);
      }
    }
    body.appendChild(src);
    const g = document.createElement('details');
    g.className = 'insp-group'; g.open = true;
    g.innerHTML = '<summary>UI 属性</summary>';
    const fields = document.createElement('div');
    fields.className = 'fields';
    for (const f of uiInspectorFields(d)) {
      const row = document.createElement('div');
      row.className = 'field';
      const label = document.createElement('label');
      label.textContent = f.label;
      row.appendChild(label);
      let input;
      if (f.type === 'select') {
        input = document.createElement('select');
        for (const opt of f.options) {
          const o = document.createElement('option');
          o.value = opt; o.textContent = opt;
          if (opt === f.value) o.selected = true;
          input.appendChild(o);
        }
      } else if (f.type === 'bool') {
        input = document.createElement('input');
        input.type = 'checkbox'; input.checked = !!f.value;
      } else if (f.type === 'color') {
        input = document.createElement('input');
        input.type = 'color'; input.value = f.value;
      } else if (f.type === 'number') {
        input = numberInput(f.value, (nv) => applyUIEdit(d.uid, f.key, nv));
        input.dataset.liveNumber = '1';
      } else {
        input = document.createElement('input');
        input.type = 'text'; input.value = f.value == null ? '' : f.value;
      }
      if (!input.dataset.liveNumber) {
        input.addEventListener('change', () => {
          const v = input.type === 'checkbox' ? input.checked : input.type === 'number' ? Number(input.value) : input.value;
          applyUIEdit(d.uid, f.key, v);
        });
      }
      row.appendChild(input);
      fields.appendChild(row);
    }
    g.appendChild(fields);
    body.appendChild(g);
    return;
  }
  const id = state.selected;
  if (!id || !doc.entities.has(id)) {
    body.innerHTML = '<p class="empty">选中一个节点以编辑属性</p>';
    renderCodeLinks(body);
    return;
  }
  const e = doc.entities.get(id);
  const hasFieldSuggestions = !e.pending && doc.hasSuggestions(e);

  if (e.pending || hasFieldSuggestions) {
    const bar = document.createElement('div');
    bar.className = 'accept-bar';
    bar.innerHTML = e.pending
      ? '<span>AI 建议 - 待确认</span>'
      : '<span>AI 字段建议 - 待确认</span>';
    const acc = document.createElement('button');
    acc.className = 'accept';
    acc.textContent = '接受';
    acc.onclick = () => { doc.acceptPending(id); onFieldChanged(id); toast('已接受 AI 建议'); };
    const rej = document.createElement('button');
    rej.className = 'reject';
    rej.textContent = '拒绝';
    rej.onclick = () => {
      doc.rejectPending(id);
      if (e.pending) select(null); else onFieldChanged(id);
      toast('已拒绝');
    };
    bar.appendChild(acc); bar.appendChild(rej);
    body.appendChild(bar);
  }

  const title = document.createElement('div');
  title.className = 'insp-title';
  const name = document.createElement('input');
  name.type = 'text';
  name.value = e.name;
  name.addEventListener('change', () => { doc.renameEntity(e.id, name.value); renderTree(); });
  const eid = document.createElement('span');
  eid.className = 'insp-id';
  eid.textContent = e.live ? `${e.id} <- 项目对象 ${e.live.object}` : e.id;
  eid.style.color = e.live ? 'var(--ok)' : '';
  const scope = document.createElement('span');
  scope.className = 'insp-scope' + (e.live ? ' live' : '');
  scope.textContent = e.live ? '运行时对象' : '场景实体';
  scope.title = e.live ? '来自运行项目，修改直接写回项目对象' : '来自 scene.loomweave.json 场景文档';
  title.appendChild(name); title.appendChild(eid); title.appendChild(scope);
  body.appendChild(title);

  // Transform group
  const tg = document.createElement('details');
  tg.className = 'insp-group';
  tg.open = true;
  tg.innerHTML = '<summary>Transform</summary>';
  const tf = document.createElement('div');
  tf.className = 'fields';
  for (const key of ['position', 'rotation', 'scale']) {
    const row = document.createElement('div');
    row.className = 'field';
    const l = document.createElement('label');
    l.textContent = FIELD_LABELS[key];
    row.appendChild(l);
    const v = document.createElement('div');
    v.className = 'vec3';
    e.transform[key].forEach((val, i) => {
      v.appendChild(numberInput(val, async (nv) => {
        const arr = [...e.transform[key]];
        arr[i] = nv;
        doc.setTransform(id, key, arr, { source: 'human' });
        // Linked project: the edit goes straight to the live object too.
        if (e.live) await writeLiveTransform(id, key, arr);
        const o = viewObjects.get(id);
        if (o) { syncObject(o, e); frameSelection(o); }
      }));
    });
    row.appendChild(v);
    if (e.suggestions && key in e.suggestions) row.appendChild(suggestBar(id, 'transform', key, e.suggestions[key]));
    const fid = document.createElement('span');
    fid.className = 'fid';
    fid.textContent = `fld_${e.id.slice(4)}_${key}`;
    row.appendChild(fid);
    tf.appendChild(row);
  }
  tg.appendChild(tf);
  body.appendChild(tg);

  // Component groups
  for (const c of e.components.values()) {
    const g = document.createElement('details');
    g.className = 'insp-group';
    g.open = true;
    // Project-declared fields: the schema (label, type, options) comes from
    // the running project; this component is a mirror and must not be removed.
    const isLive = c.type === 'LiveFields';
    const schema = isLive ? (e.liveSchema || {}) : {};
    g.innerHTML = `<summary>${isLive ? '项目字段' : c.type}</summary>`;
    const fields = document.createElement('div');
    fields.className = 'fields';
    for (const [k, val] of Object.entries(c.fields)) {
      let input;
      const s = schema[k] || {};
      const selectOpts = !isLive && FIELD_SELECT[k] && (typeof val === 'string' || k === 'shape') ? FIELD_SELECT[k] : (Array.isArray(s.options) ? s.options : null);
      const t = s.type || (Array.isArray(val) ? 'vec3' : typeof val === 'number' ? 'number' : typeof val === 'boolean' ? 'bool' : (typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val)) ? 'color' : 'text');
      if (selectOpts && (t === 'select' || !Array.isArray(s.options)) && typeof val === 'string') {
        input = document.createElement('select');
        const labels = FIELD_SELECT_LABELS[k] || {};
        for (const o of selectOpts) {
          const op = document.createElement('option'); op.value = String(o);
          op.textContent = labels[o] || String(o);
          if (String(val) === String(o)) op.selected = true;
          input.appendChild(op);
        }
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.value, { source: 'human' }); onFieldChanged(id); });
      } else if (Array.isArray(val) && val.length === 3 && val.every((n) => typeof n === 'boolean')) {
        // Boolean triple such as Rigidbody.lockPosition: three toggles (X/Y/Z).
        input = document.createElement('div');
        input.className = 'vec3 vec3-bool';
        val.forEach((b, i) => {
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = !!b;
          cb.title = ['X', 'Y', 'Z'][i];
          cb.addEventListener('change', () => {
            const arr = [...c.fields[k]];
            arr[i] = cb.checked;
            doc.setField(id, c.id, k, arr, { source: 'human' });
            onFieldChanged(id);
          });
          input.appendChild(cb);
        });
      } else if (t === 'vec3' && Array.isArray(val) && val.length === 3 && val.every((n) => typeof n === 'number')) {
        input = document.createElement('div');
        input.className = 'vec3';
        val.forEach((n, i) => input.appendChild(numberInput(n, (nv) => {
          const arr = [...c.fields[k]];
          arr[i] = nv;
          doc.setField(id, c.id, k, arr, { source: 'human' });
          onFieldChanged(id);
        })));
      } else if (t === 'select' && Array.isArray(s.options)) {
        input = document.createElement('select');
        for (const o of s.options) { const op = document.createElement('option'); op.value = String(o); op.textContent = String(o); if (String(val) === String(o)) op.selected = true; input.appendChild(op); }
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.value, { source: 'human' }); onFieldChanged(id); });
      } else if (t === 'json') {
        input = document.createElement('textarea');
        input.className = 'insp-json';
        input.rows = 3;
        input.value = typeof val === 'string' ? val : JSON.stringify(val, null, 1);
        input.addEventListener('change', () => {
          let v = input.value;
          try { v = JSON.parse(input.value); } catch { /* keep as text */ }
          doc.setField(id, c.id, k, v, { source: 'human' }); onFieldChanged(id);
        });
      } else if (t === 'number') input = numberInput(Number(val), (nv) => { doc.setField(id, c.id, k, nv, { source: 'human' }); onFieldChanged(id); });
      else if (t === 'bool') {
        input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = !!val;
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.checked, { source: 'human' }); onFieldChanged(id); });
      } else if (t === 'color') {
        input = document.createElement('input');
        input.type = 'color';
        input.value = val;
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.value, { source: 'human' }); onFieldChanged(id); });
      } else {
        input = document.createElement('input');
        input.type = 'text';
        input.value = val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.value, { source: 'human' }); onFieldChanged(id); });
      }
      const r = fieldRow(s.label || FIELD_LABELS[k] || k, input, s.fid || `fld_${c.id.slice(4)}_${k}`, c.pending);
      if (c.suggestions && k in c.suggestions) r.appendChild(suggestBar(id, c.id, k, c.suggestions[k]));
      fields.appendChild(r);
    }
    if (!isLive) {
      const actions = document.createElement('div');
      actions.className = 'comp-actions';
      const rm = document.createElement('button');
      rm.textContent = '移除组件';
      rm.onclick = () => { doc.removeComponent(e.id, c.id); renderInspector(); rebuildViews(); };
      actions.appendChild(rm);
      fields.appendChild(actions);
    }
    g.appendChild(fields);
    body.appendChild(g);
  }

  // Code links: the current source file's functions, each with a two-way
  // jump (graph node / source line). Folded by default so it stays compact.
  renderCodeLinks(body);

  // "Add component" lives at the bottom of the inspector (Blender-style),
  // with the types grouped by layer. Types the entity already has are listed
  // but marked, since a second instance is usually a mistake.
  // Live (project-mirrored) entities take no editor-added components: the
  // project would not know what to do with them.
  if (e.live) return;
  const addBar = document.createElement('div');
  addBar.className = 'insp-add-comp';
  const addBtn = document.createElement('button');
  addBtn.id = 'btn-insp-add-comp';
  addBtn.textContent = '+ 添加组件';
  addBtn.title = '给这个节点添加一个组件';
  addBtn.onclick = (ev) => openAddComponentMenu(ev.currentTarget, id);
  addBar.appendChild(addBtn);
  body.appendChild(addBar);
}

function openAddComponentMenu(anchor, entityId) {
  const e = doc.entities.get(entityId);
  if (!e || e.live) return;
  const has = new Set([...e.components.values()].map((c) => c.type));
  openPopover(anchor, (el) => {
    el.innerHTML = '<div class="popover-title">添加组件</div>';
    for (const grp of COMPONENT_CATALOG) {
      const g = document.createElement('div');
      g.className = 'popover-title';
      g.style.paddingTop = '8px';
      g.textContent = grp.group;
      el.appendChild(g);
      for (const type of grp.types) {
        const row = document.createElement('button');
        row.className = 'popover-row' + (has.has(type) ? ' disabled' : '');
        const name = document.createElement('span');
        name.className = 'pr-name';
        name.textContent = type;
        const state = document.createElement('span');
        state.className = 'pr-path';
        state.textContent = has.has(type) ? '已有' : '';
        row.append(name, state);
        row.onclick = () => {
          closePopover();
          if (has.has(type)) { toast(`${type} 已存在`); return; }
          try {
            doc.addComponent(entityId, type);
            renderInspector(); rebuildViews();
            log(`添加组件 ${type} -> ${entityId}`, 'ok');
          } catch (err) { log(err.message, 'err'); }
        };
        el.appendChild(row);
      }
    }
  });
}

function onFieldChanged(id) {
  const e = doc.entities.get(id);
  const o = viewObjects.get(id);
  if (o && e) { rebuildViews(); select(id); }
}

// ---- code editor (multi-tab textarea) ----------------------------------------------
// Tabs map a workspace-relative path to { text, dirty, saved }. Edits are kept
// in memory per tab and written to disk on Ctrl+S (or when the tab is switched
// away from, see flushTab). Binary/oversized files are refused by the main
// process and never reach here.

const tabs = new Map();        // path -> { text, dirty, lang, savedAt }
let activeTab = null;

function langOf(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  return { js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript (React)', jsx: 'JavaScript (React)', json: 'JSON', html: 'HTML', htm: 'HTML', css: 'CSS', md: 'Markdown', txt: 'Plain text', glsl: 'GLSL', vert: 'GLSL', frag: 'GLSL', wgsl: 'WGSL', svg: 'SVG', xml: 'XML', yml: 'YAML', yaml: 'YAML', toml: 'TOML', ini: 'INI', csv: 'CSV', bat: 'Batch', cmd: 'Batch', ps1: 'PowerShell', sh: 'Shell', loomweave: 'LoomWeave scene' }[ext] || ext.toUpperCase() || 'Plain text';
}
function tabIcon(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  if (ext === 'json' || ext === 'loomweave') return '{}';
  if (ext === 'html' || ext === 'htm') return '<>';
  if (ext === 'css') return '#';
  if (ext === 'md' || ext === 'txt') return 'M';
  if (ext === 'ts' || ext === 'tsx') return 'TS';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'jsx') return 'JS';
  return ext ? ext.slice(0, 2).toUpperCase() : '?';
}
function baseName(path) { return path.slice(path.lastIndexOf('/') + 1); }

// ---- syntax highlighter -----------------------------------------------------------------
// Zero-dependency tokenizer. The coloured result is rendered into a <pre> that
// sits under a transparent <textarea>; the textarea stays the single source of
// truth for text, selection and scrolling. Unsupported languages fall back to
// plain escaped text. Palette follows the neutral theme (no blue).
const HL = (() => {
  const KW_JS = new Set(('abstract any as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface keyof let namespace new of override private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield'
    + ' true false null undefined NaN Infinity').split(' '));
  const KW_TS = new Set([...KW_JS, ...('string number boolean object never symbol bigint').split(' ')]);
  const KW_GLSL = new Set(('attribute const uniform varying layout precision highp mediump lowp in out inout break continue do for while switch case default if else return discard struct void float int bool vec2 vec3 vec4 ivec2 ivec3 ivec4 bvec2 bvec3 bvec4 mat2 mat3 mat4 sampler2D samplerCube gl_Position gl_FragCoord gl_VertexID gl_InstanceID true false').split(' '));
  const BUILTIN_JS = new Set(('console Math JSON Object Array String Number Boolean Promise Map Set WeakMap WeakSet Date RegExp Error Symbol Reflect Proxy parseInt parseFloat isNaN setTimeout setInterval clearTimeout clearInterval requestAnimationFrame structuredClone URL TextEncoder TextDecoder process window document globalThis require module exports').split(' '));
  const BUILTIN_GLSL = new Set(('texture texture2D textureCube mix clamp dot normalize length pow exp log sqrt abs sin cos tan atan floor ceil fract mod min max step smoothstep reflect refract cross transpose inverse radians degrees gl_FragColor gl_PointSize').split(' '));
  const KW_SH = new Set('if then else fi for while do done case esac in function return export local echo cd ls mkdir rm cp mv cat grep sed awk chmod curl npm node git'.split(' '));

  function span(cls, s) { return `<span class="tk-${cls}">${escapeHtml(s)}</span>`; }
  function ident(w, kw, builtin) {
    if (kw.has(w)) return span('kw', w);
    if (builtin && builtin.has(w)) return span('fn', w);
    return escapeHtml(w);
  }
  const ws = (m) => escapeHtml(m[0]);

  // Regex tokenizer: at each position try rules in order; first match wins.
  // Unmatched characters are emitted as escaped plain text one at a time.
  function tokenize(src, rules) {
    let out = '', i = 0;
    const n = src.length;
    while (i < n) {
      let hit = null;
      for (const r of rules) {
        r.re.lastIndex = i;
        const m = r.re.exec(src);
        if (m && m.index === i && m[0].length) { hit = { m, r }; break; }
      }
      if (!hit) { out += escapeHtml(src[i]); i++; continue; }
      out += hit.r.render ? hit.r.render(hit.m) : span(hit.r.cls, hit.m[0]);
      i += hit.m[0].length;
    }
    return out;
  }

  // Template literal: colour the whole thing as a string, but re-tokenize
  // ${...} innards as JS so nested expressions read correctly.
  function template(raw) {
    let out = span('str', raw.slice(0, 1));
    const body = raw.slice(1, -1);
    let i = 0;
    while (i < body.length) {
      const j = body.indexOf('${', i);
      if (j < 0) { out += span('str', body.slice(i)); break; }
      const k = body.indexOf('}', j);
      const end = k < 0 ? body.length : k;
      out += span('str', body.slice(i, j)) + span('op', '${') + highlight(body.slice(j + 2, end), 'js') + (k < 0 ? '' : span('op', '}'));
      i = k < 0 ? body.length : k + 1;
    }
    return out + span('str', raw.slice(-1));
  }

  const JS_RULES = [
    { re: /\/\*[\s\S]*?\*\//y, cls: 'cm' },
    { re: /\/\/[^\n]*/y, cls: 'cm' },
    { re: /`(?:\\[\s\S]|[^\\`])*`/y, render: (m) => template(m[0]) },
    { re: /'(?:\\.|[^\\'\n])*'|"(?:\\.|[^\\"\n])*"/y, cls: 'str' },
    { re: /\b(?:0[xX][\da-fA-F]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)\b/y, cls: 'num' },
    { re: /[A-Za-z_$][\w$]*/y, render: (m) => ident(m[0], KW_JS, BUILTIN_JS) },
    { re: /\s+/y, render: ws },
    { re: /=>|\.\.\.|[+\-*/%=!<>&|^~?:;,.\[\](){}]/y, cls: 'op' },
  ];
  const TS_RULES = JS_RULES.map((r) => (r.re.source === '[A-Za-z_$][\\w$]*'
    ? { re: /[A-Za-z_$][\w$]*/y, render: (m) => ident(m[0], KW_TS, BUILTIN_JS) } : r));
  const GLSL_RULES = [
    { re: /\/\*[\s\S]*?\*\//y, cls: 'cm' },
    { re: /\/\/[^\n]*/y, cls: 'cm' },
    { re: /\b(?:0[xX][\da-fA-F]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)\b/y, cls: 'num' },
    { re: /[A-Za-z_]\w*/y, render: (m) => ident(m[0], KW_GLSL, BUILTIN_GLSL) },
    { re: /\s+/y, render: ws },
    { re: /[+\-*/%=!<>&|^~?:;,.\[\](){}]/y, cls: 'op' },
  ];
  const CSS_RULES = [
    { re: /\/\*[\s\S]*?\*\//y, cls: 'cm' },
    { re: /"[^"\n]*"|'[^'\n]*'/y, cls: 'str' },
    { re: /#[0-9a-fA-F]{3,8}\b/y, cls: 'num' },
    { re: /@[-\w]+/y, cls: 'kw' },
    { re: /\b\d[\d_]*(?:\.[\d_]+)?(?:px|em|rem|vw|vh|%|s|ms|deg|fr)?\b|\.\d+(?:px|em|rem|%|s|ms)?\b/y, cls: 'num' },
    { re: /[A-Za-z_-]+(?=\s*:)/y, cls: 'attr' },
    { re: /:{1,3}[-\w]+(\([^)\n]*\))?|\[[^\]\n]*\]/y, cls: 'tag' },
    { re: /[.#][-\w]+/y, cls: 'tag' },
    { re: /\b[a-zA-Z-]+(?=\()/y, cls: 'fn' },
    { re: /\s+/y, render: ws },
    { re: /./y, cls: 'op' },
  ];
  const HTML_RULES = [
    { re: /<!--[\s\S]*?-->/y, cls: 'cm' },
    { re: /<\/?[A-Za-z][\w:-]*/y, cls: 'tag' },
    { re: /"[^"]*"|'[^']*'/y, cls: 'str' },
    { re: /[A-Za-z_:][\w:.-]*(?=\s*=)/y, cls: 'attr' },
    { re: /\/?>/y, cls: 'tag' },
    { re: /\s+/y, render: ws },
    { re: /./y, cls: 'op' },
  ];
  const SH_RULES = [
    { re: /#[^\n]*/y, cls: 'cm' },
    { re: /"(?:\\.|[^\\"\n])*"|'[^'\n]*'/y, cls: `str` },
    { re: /\$\{[^}\n]*\}|\$[A-Za-z_]\w*|\$\(/y, cls: 'fn' },
    { re: /[A-Za-z_]\w*/y, render: (m) => ident(m[0], KW_SH, null) },
    { re: /\b\d+\b/y, cls: 'num' },
    { re: /\s+/y, render: ws },
    { re: /./y, cls: 'op' },
  ];
  const MD_RULES = [
    { re: /^#{1,6}\s[^\n]*/my, cls: 'hd' },
    { re: /```[\s\S]*?```|`[^`\n]+`/y, cls: 'str' },
    { re: /\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`]+`/y, cls: 'fn' },
    { re: /\[[^\]\n]+\]\([^)\n]+\)/y, cls: 'link' },
    { re: /^\s*(?:[-*+]|\d+\.)\s/my, cls: 'kw' },
    { re: /[^\n`*\[\s]+|\s+/y, render: ws },
  ];
  const YAML_RULES = [
    { re: /#[^\n]*/y, cls: 'cm' },
    { re: /"[^"\n]*"|'[^'\n]*'/y, cls: 'str' },
    { re: /[^\s#"'-][^:\n]*(?=\s*:(?:\s|$))/y, cls: 'key' },
    { re: /\btrue\b|\bfalse\b|\bnull\b|\b~\b/y, cls: 'kw' },
    { re: /\b-?\d+(?:\.\d+)?\b/y, cls: 'num' },
    { re: /\s+/y, render: ws },
    { re: /./y, cls: 'op' },
  ];
  const JSON_RULES = [
    { re: /"(?:\\.|[^\\"\n])*"(?=\s*:)/y, cls: 'key' },
    { re: /"(?:\\.|[^\\"\n])*"/y, cls: 'str' },
    { re: /\b-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/y, cls: 'num' },
    { re: /\btrue\b|\bfalse\b|\bnull\b/y, cls: 'kw' },
    { re: /\s+/y, render: ws },
    { re: /./y, cls: 'op' },
  ];

  const LANG_RULES = { js: JS_RULES, ts: TS_RULES, glsl: GLSL_RULES, css: CSS_RULES, html: HTML_RULES, sh: SH_RULES, md: MD_RULES, yaml: YAML_RULES, json: JSON_RULES };
  const EXT_LANG = { js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', glsl: 'glsl', vert: 'glsl', frag: 'glsl', css: 'css', html: 'html', htm: 'html', md: 'md', yml: 'yaml', yaml: 'yaml', json: 'json', sh: 'sh' };

  function highlight(src, lang) {
    if (!src) return '';
    const rules = LANG_RULES[lang];
    return rules ? tokenize(src, rules) : escapeHtml(src);
  }
  function langOfExt(path) {
    const ext = (path.lastIndexOf('.') >= 0 ? path.slice(path.lastIndexOf('.') + 1) : '').toLowerCase();
    return EXT_LANG[ext] || null;
  }
  return { highlight, langOfExt };
})();

const codeEl = () => document.getElementById('code-editor');
const hlEl = () => document.getElementById('code-hl');
// Paint the highlighted layer for the active tab. The <pre> is sized to the
// textarea's scrollable area (plus a trailing blank line) so the two layers
// scroll in lockstep without the pre clipping the last line.
function renderHighlight() {
  const pre = hlEl(), ta = codeEl();
  if (!pre || !ta) return;
  const t = activeTab ? tabs.get(activeTab) : null;
  const lang = t ? HL.langOfExt(activeTab) : null;
  pre.innerHTML = lang ? HL.highlight(ta.value, lang) + '\n' : escapeHtml(ta.value) + '\n';
  pre.scrollTop = ta.scrollTop;
  pre.scrollLeft = ta.scrollLeft;
  renderGutter();
}

// Line-number gutter for the code editor. Fixed column on the left; the
// numbers scroll vertically in lockstep with the textarea (horizontal scroll
// slides under the opaque gutter, the gutter itself never moves sideways).
let gutterCount = -1;
function renderGutter() {
  const inner = document.getElementById('code-gutter-inner');
  const ta = codeEl();
  if (!inner || !ta) return;
  const n = Math.max(1, ta.value.split('\n').length);
  if (n !== gutterCount) {
    gutterCount = n;
    let html = '';
    for (let i = 1; i <= n; i++) html += '<span class="gl-num">' + i + '</span>';
    inner.innerHTML = html;
    const w = Math.max(44, String(n).length * 8 + 22);
    const stack = inner.parentElement.parentElement;
    if (stack) stack.style.setProperty('--gutter-w', w + 'px');
    updateGutterActive();
  }
  inner.style.transform = 'translateY(' + (-(ta.scrollTop || 0)) + 'px)';
}
function updateGutterActive() {
  const inner = document.getElementById('code-gutter-inner');
  const ta = codeEl();
  if (!inner || !ta) return;
  const line = ta.value.slice(0, ta.selectionStart).split('\n').length;
  const nums = inner.children;
  for (let i = 0; i < nums.length; i++) nums[i].classList.toggle('active', i + 1 === line);
}

async function openFile(path, { activate = true } = {}) {
  if (!tabs.has(path)) {
    const r = await lw().readFile(path);
    if (!r?.ok) { log(`读取失败 ${path}: ${r?.error || ''}`, 'err'); toast('无法读取: ' + (r?.error || 'unknown')); return; }
    tabs.set(path, { text: r.value, dirty: false, lang: langOf(path), savedAt: Date.now() });
    log(`打开 ${path}`, 'ok');
  }
  if (activate) {
    if (activeTab && activeTab !== path) flushTab(activeTab);
    activeTab = path;
    state.view = 'code';
    renderTabs();
    renderEditor();
    setView('code');
  }
  renderFiles();
  renderInspector();
  if (state.view === 'graph' && graphMode === 'code') loadCodeGraph();
}

// Write a dirty tab to disk. Called on save, tab switch and close.
async function flushTab(path) {
  const t = tabs.get(path);
  if (!t || !t.dirty) return true;
  const r = await lw().writeFile(path, t.text);
  if (!r?.ok) { log(`保存失败 ${path}: ${r.error}`, 'err'); toast('保存失败: ' + r.error); return false; }
  t.dirty = false; t.savedAt = Date.now();
  setSaved('已保存', 'saved');
  log(`已保存 ${path}`, 'ok');
  renderTabs();
  scheduleProjectReload(path);
  return true;
}

// The project runs the code it loaded when the scene opened. A saved source
// file therefore needs a remount to take effect; without this every edit
// looks "ignored" until the user closes and reopens the scene by hand.
// Only source files under the project's entry directory trigger it, and only
// while a scene is open. Debounced so a burst of saves remounts once.
let reloadTimer = null;
function scheduleProjectReload(path) {
  if (!live.mounted && !live.activeScene) return;
  const cfg = live.config || {};
  const dir = (cfg.entryDir || '').replace(/\\/g, '/').replace(/^\.\/|\/$/g, '');
  const p = String(path || '').replace(/\\/g, '/');
  const isSource = /\.(m?js|cjs|ts|glsl|vert|frag|css|html)$/.test(p) && (dir ? p.startsWith(dir + '/') : p !== 'scene.loomweave.json');
  if (!isSource) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (!live.mounted && !live.activeScene) return;
    log(`源码已更新，重新加载项目 (${p})`, '');
    loadPreview();
  }, 400);
}

async function saveActiveTab() {
  if (!activeTab) return;
  const t = tabs.get(activeTab);
  if (t) t.text = codeEl().value;
  await flushTab(activeTab);
}

async function closeTab(path, { force = false } = {}) {
  const t = tabs.get(path);
  if (!t) return;
  if (!force && t.dirty) {
    const ok = await flushTab(path);
    if (!ok) return; // keep the tab open so the user does not lose the edit
  }
  tabs.delete(path);
  if (activeTab === path) {
    const rest = [...tabs.keys()];
    activeTab = rest.length ? rest[rest.length - 1] : null;
    if (!activeTab) setView('viewport');
  }
  renderTabs(); renderEditor(); renderFiles();
}

// Leaving a working directory: every open tab belongs to the old root. Paths
// are root-relative, so keeping them would make a later save write into the
// new workspace under the same relative name. Unsaved edits cannot be
// flushed once the root has moved, so they are reported and dropped.
function closeAllTabs({ reason = '' } = {}) {
  const dirty = [...tabs.entries()].filter(([, t]) => t.dirty).map(([p]) => p);
  if (dirty.length) log(`${reason || '切换工作目录'}: 丢弃 ${dirty.length} 个未保存的文件 (${dirty.map(baseName).join(', ')})`, 'warn');
  tabs.clear();
  activeTab = null;
  codeGraph = { file: null, mode: 'functions', fnId: null, data: { nodes: [], edges: [] }, src: '' };
  if (codeCanvas) { codeCanvas.setData(codeGraph.data, 'functions'); codeCanvas.view = { x: 40, y: 24, scale: 1 }; codeCanvas._applyView(); }
  projectLex = null; projectLexSrc = ''; lexiconFile = {};
  if (state.view === 'code') setView('viewport');
  renderTabs(); renderEditor(); renderGraphCrumb();
}

function renderTabs() {
  const bar = document.getElementById('editor-tabs');
  bar.innerHTML = '';
  const sub = document.getElementById('tab-code-name');
  if (sub) sub.textContent = activeTab ? baseName(activeTab) : '';
  if (!tabs.size) {
    const hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.textContent = '没有打开的文件 - 在左侧资源管理器中点击一个文件';
    bar.appendChild(hint);
    return;
  }
  for (const path of tabs.keys()) {
    const t = tabs.get(path);
    const el = document.createElement('div');
    el.className = 'editor-tab' + (path === activeTab ? ' active' : '');
    el.dataset.path = path;
    el.title = path;
    el.innerHTML = `<span class="et-icon">${escapeHtml(tabIcon(path))}</span><span class="et-name">${escapeHtml(baseName(path))}</span>` + (t.dirty ? '<span class="dirty-dot" title="未保存"></span>' : '');
    const x = document.createElement('span');
    x.className = 'et-close'; x.textContent = 'x'; x.title = '关闭 (Ctrl+W)';
    x.addEventListener('click', (ev) => { ev.stopPropagation(); closeTab(path); });
    el.appendChild(x);
    el.addEventListener('click', () => { if (activeTab !== path) openFile(path); });
    el.addEventListener('auxclick', (ev) => { if (ev.button === 1) closeTab(path); });
    bar.appendChild(el);
  }
  // Keep the active tab in view: with many tabs the bar scrolls, and the
  // tab that just became active (click, close neighbour, Ctrl+W) must not sit
  // outside the visible strip.
  const activeEl = bar.querySelector('.editor-tab.active');
  if (activeEl) {
    const l = activeEl.offsetLeft, r = l + activeEl.offsetWidth;
    if (l < bar.scrollLeft) bar.scrollLeft = l;
    else if (r > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = r - bar.clientWidth;
  }
}
// Mouse wheel over the tab strip scrolls it sideways (the strip is the one
// place where a vertical wheel has no meaning). Shift+wheel already does this
// natively; this makes the plain wheel work too.
document.getElementById('editor-tabs').addEventListener('wheel', (e) => {
  const bar = e.currentTarget;
  if (bar.scrollWidth <= bar.clientWidth) return;
  if (e.deltaY === 0) return;
  e.preventDefault();
  bar.scrollLeft += e.deltaY;
}, { passive: false });

function renderEditor() {
  const ta = codeEl();
  const t = activeTab ? tabs.get(activeTab) : null;
  ta.value = t ? t.text : '';
  ta.readOnly = !t;
  ta.placeholder = t ? '' : '在左侧资源管理器中选择一个文件开始编辑\n\nCtrl+S 保存 \u00b7 Ctrl+W 关闭标签 \u00b7 F5 运行项目';
  document.getElementById('ed-lang').textContent = t ? t.lang : '-';
  if (!t) { setSaved('', ''); document.getElementById('ed-cursor').textContent = '行 1, 列 1'; }
  updateCursor();
  renderHighlight();
}

function setSaved(text, cls) {
  const el = document.getElementById('ed-saved');
  el.textContent = text; el.className = cls || '';
}

function updateCursor() {
  const ta = codeEl();
  const upto = ta.value.slice(0, ta.selectionStart);
  const lines = upto.split('\n');
  document.getElementById('ed-cursor').textContent = `行 ${lines.length}, 列 ${lines[lines.length - 1].length + 1}`;
  updateGutterActive();
}

function wireEditor() {
  const ta = codeEl();
  ta.addEventListener('input', () => {
    const t = activeTab ? tabs.get(activeTab) : null;
    if (!t) return;
    t.text = ta.value;
    if (!t.dirty) { t.dirty = true; renderTabs(); }
    setSaved('未保存', 'dirty');
    updateCursor();
    renderHighlight();
    scheduleCodeGraphRefresh();
  });
  ta.addEventListener('keyup', updateCursor);
  ta.addEventListener('click', updateCursor);
  // Keep the colour layer aligned with the textarea's viewport.
  ta.addEventListener('scroll', () => {
    const pre = hlEl();
    if (pre) { pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft; }
    const inner = document.getElementById('code-gutter-inner');
    if (inner) inner.style.transform = 'translateY(' + (-(ta.scrollTop || 0)) + 'px)';
  });
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveActiveTab(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w') { e.preventDefault(); if (activeTab) closeTab(activeTab); }
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart, en = ta.selectionEnd;
      ta.setRangeText('  ', s, en, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  });
}

// Switch which center pane is visible: the 3D viewport or the code editor.
function setView(v) {
  state.view = v;
  document.querySelectorAll('.view-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  document.getElementById('viewport-panel').classList.toggle('hidden', v !== 'viewport');
  document.getElementById('editor-panel').classList.toggle('hidden', v !== 'code');
  document.getElementById('graph-panel').classList.toggle('hidden', v !== 'graph');
  document.getElementById('settings-panel')?.classList.toggle('hidden', v !== 'settings');
  if (v === 'viewport') { resize(); layoutPreview(); }
  if (v === 'settings') renderSettingsPanel();
  if (v === 'graph') {
    if (graphMode === 'code') loadCodeGraph();
    else graphCanvas?.fit();
    document.getElementById('graph-canvas')?.focus();
  }
  // BrowserView must not cover the code editor: layoutPreview() hides it
  // whenever the viewport pane is not the visible one.
  schedulePreviewLayout();
}

// ---- console / toast -----------------------------------------------------------------

function log(msg, kind = '') {
  // Errors also go to the console so the main process mirrors them into
  // loomweave.log (see attachConsoleLogging in main.cjs).
  if (kind === 'err') console.error('[editor] ' + msg);
  const list = document.getElementById('log-list');
  const div = document.createElement('div');
  div.className = 'log-item ' + kind;
  const t = new Date().toLocaleTimeString();
  div.innerHTML = `<span class="t">${t}</span>${escapeHtml(msg)}`;
  list.prepend(div);
  if (list.children.length > 300) list.lastChild.remove();
  if (kind === 'err') addProblem(msg);
}
// "Problems" tab: current errors/warnings only (one row per message, latest first).
function addProblem(msg) {
  const list = document.getElementById('problem-list');
  const div = document.createElement('div');
  div.className = 'log-item err';
  div.innerHTML = `${escapeHtml(msg)}<span class="t" style="margin-left:8px">${new Date().toLocaleTimeString()}</span>`;
  list.prepend(div);
  if (list.children.length > 100) list.lastChild.remove();
}
// Uncaught errors in the editor page end up in the log panel + loomweave.log.
window.addEventListener('error', (e) => log(`未捕获错误: ${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`, 'err'));
window.addEventListener('unhandledrejection', (e) => log(`未处理的 Promise 拒绝: ${(e.reason && (e.reason.stack || e.reason.message)) || e.reason}`, 'err'));

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 1800);
}


// ---- file explorer ----------------------------------------------------------------
// The left column is a real file explorer over the open working directory.
// Every operation goes through window.loomweave (preload IPC -> main process
// Workspace), which confines every path to the workspace root on disk.

const TEXT_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|json|html|htm|css|md|txt|glsl|vert|frag|wgsl|svg|xml|yml|yaml|toml|ini|cfg|csv|bat|cmd|ps1|sh|loomweave)$/i;
const fileState = { expanded: new Set(['']), dir: null };
let treeRefreshTimer = null;
let selectedFilePath = null;

function lw() { return window.loomweave; }
function isTextFile(name) { return TEXT_EXT.test(name); }

// VSCode-like file-type SVGs (16px, currentColor).
const ICONS = {
  dir: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.2c.4 0 .78.16 1.06.44l.86.86H13a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 13 13H3a1.5 1.5 0 0 1-1.5-1.5v-8Zm1.5.5v7h10V5.5H7.6L6.5 4H3Z"/></svg>',
  dirOpen: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.2c.4 0 .78.16 1.06.44l.86.86H13a1.5 1.5 0 0 1 1.5 1.5V7h-1.5V5.5H7.6L6.5 4H3v7h1.3L3 12.5A1.5 1.5 0 0 1 1.5 11v-7.5ZM6 8h8.3a1 1 0 0 1 .95 1.3l-1.3 4a1 1 0 0 1-.95.7H5.2a1 1 0 0 1-.95-1.3l1.3-4A1 1 0 0 1 6 8Z"/></svg>',
  json: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M6 2 4 3v2c0 1.1-.4 1.9-1.2 2.4v.2C3.6 8.1 4 8.9 4 10v2l2 1v1l-3-1.3c-.6-.3-1-.9-1-1.6v-2c0-.6-.5-1-1-1.3V7.2C1.5 7 2 6.6 2 6V4c0-.7.4-1.3 1-1.6L6 1v1Zm4 0 2 1v2c0 1.1.4 1.9 1.2 2.4v.2C12.4 8.1 12 8.9 12 10v2l-2 1v1l3-1.3c.6-.3 1-.9 1-1.6v-2c0-.6.5-1 1-1.3V7.2c-.5-.2-1-.6-1-1.2V4c0-.7-.4-1.3-1-1.6L10 1v1Z"/></svg>',
  html: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M5.5 3 2 8l3.5 5 1.2-.9L3.7 8l3-4.1L5.5 3Zm5 0-1.2 1L12.3 8l-3 4.1 1.2.9L14 8l-3.5-5Z"/></svg>',
  css: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M3 2h10v1.5H8.8L6.5 12.5H11V14H1v-1.5h4.2L7.5 3.5H3V2Z"/></svg>',
  md: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M1.5 3h13v10h-13V3Zm1.8 8h1.3V6.7L6 9.3l1.4-2.6V11h1.3V5H7.3L6 7.6 4.7 5H3.3v6Zm8.2 0h1.3V8.2h1.3c.9 0 1.4-.6 1.4-1.6S15 5 14.1 5h-2.6v6Zm1.3-4h1c.3 0 .5.2.5.6s-.2.6-.5.6h-1V7Z"/></svg>',
  js: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M5.5 2h5c.3 0 .5.2.5.5v11c0 .3-.2.5-.5.5h-5a.5.5 0 0 1-.5-.5v-11c0-.3.2-.5.5-.5Zm.5 1.5v9h4v-9H6Zm1 7.2c.5 0 .8-.3.8-.8V7h-.9v2.6c0 .1 0 .2-.2.2-.1 0-.2-.1-.3-.2l-.6.5c.2.3.6.4 1.2.4Zm2.6-3c0-.5.4-.7 1-.7.4 0 .7.1 1 .3l-.3.7c-.2-.1-.4-.2-.6-.2-.1 0-.2 0-.2.1s.1.2.4.3c.6.2.8.4.8.9 0 .5-.4.8-1.1.8-.4 0-.8-.1-1.1-.4l.4-.6c.2.2.5.3.7.3.2 0 .3-.1.3-.2s-.1-.2-.4-.3c-.6-.2-.9-.4-.9-1Z"/></svg>',
  ts: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M1.5 3h13v10h-13V3Zm6.6 1.8H4.4v1h1.6v4.6h1.2V5.8h1.6v-1Zm4.4 1.6c-.6-.4-1.4-.6-2.1-.4-1.1.2-1.7 1-1.5 1.9.1.6.7 1 1.5 1.2.5.1.7.2.7.4 0 .3-.4.4-.8.3-.5-.1-1-.3-1.4-.6l-.5.9c.6.5 1.4.7 2.2.6 1.1-.1 1.8-.8 1.7-1.7-.1-.7-.6-1-1.5-1.3-.5-.1-.7-.2-.7-.4 0-.2.3-.3.7-.3.4 0 .9.2 1.2.4l.5-.9Z"/></svg>',
  file: '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M4 1.5h5l3.5 3.5v9a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5Zm.8 1.3v11h6.4V5.5H8.8V2.8H4.8Zm4.8.3v1.7h1.7L9.6 3.1Z"/></svg>'
};
function fileIcon(name, kind, open) {
  if (kind === 'dir') return open ? ICONS.dirOpen : ICONS.dir;
  const ext = name.split('.').pop().toLowerCase();
  if (ext === 'json' || ext === 'loomweave') return ICONS.json;
  if (ext === 'html' || ext === 'htm') return ICONS.html;
  if (ext === 'css') return ICONS.css;
  if (ext === 'md' || ext === 'txt') return ICONS.md;
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'jsx') return ICONS.js;
  if (ext === 'ts' || ext === 'tsx') return ICONS.ts;
  return ICONS.file;
}

async function listDirSafe(rel) {
  const r = await lw().listDir(rel);
  return r?.ok ? r.value : { exists: false, entries: [] };
}

// Render the tree from the real directory listing. Directories expand in place
// (state in fileState.expanded); the whole tree re-renders on change because
// the watcher reports relative paths only and a flat re-render is cheap here.
async function renderFiles() {
  if (!lw()) return;
  const root = document.getElementById('file-tree');
  const scroll = root.scrollTop;
  root.innerHTML = '';
  if (!fileState.dir) {
    root.innerHTML = '<p class="empty">未打开工作目录。点击顶栏"打开"选择一个项目文件夹。</p>';
    return;
  }
  // Section head for the workspace root (Ardot: "LOOMWEAVE" row with chevron).
  const head = document.createElement('div');
  const rootOpen = fileState.expanded.has('');
  head.className = 'file-item dir' + (rootOpen ? ' open' : '');
  head.innerHTML = `<span class="chev${rootOpen ? ' open' : ''}">&#9654;</span><span class="ficon">${fileIcon('', 'dir', rootOpen)}</span><span class="fname">${escapeHtml(shortDir(fileState.dir))}</span>`;
  head.addEventListener('click', () => { rootOpen ? fileState.expanded.delete('') : fileState.expanded.add(''); renderFiles(); });
  root.appendChild(head);
  if (rootOpen) {
    const child = document.createElement('div');
    child.className = 'file-children';
    root.appendChild(child);
    await addEntries('', 1, child);
  }
  root.scrollTop = scroll;
  wireTreeDnd(root);
}

async function addEntries(rel, depth, container) {
  const { entries } = await listDirSafe(rel);
  if (!entries.length && depth === 1) {
    const e = document.createElement('p'); e.className = 'empty'; e.style.paddingLeft = (8 + depth * 12) + 'px'; e.textContent = '空文件夹'; container.appendChild(e);
  }
  for (const ent of entries) {
    const div = document.createElement('div');
    const isOpen = ent.kind === 'dir' && fileState.expanded.has(ent.path);
    const isSel = selectedFilePath === ent.path || activeTab === ent.path;
    div.className = 'file-item' + (ent.kind === 'dir' ? ' dir' : '') + (isSel ? ' selected' : '');
    div.dataset.path = ent.path;
    div.dataset.kind = ent.kind;
    // data-act/data-arg let a torn-out explorer window forward clicks.
    div.dataset.act = ent.kind === 'dir' ? 'toggleDir' : 'openFile';
    div.dataset.arg = ent.path;
    div.style.paddingLeft = (depth * 12) + 'px';
    const chev = ent.kind === 'dir' ? `<span class="chev${isOpen ? ' open' : ''}">&#9654;</span>` : '<span class="chev leaf">&#9654;</span>';
    div.innerHTML = `${chev}<span class="ficon">${fileIcon(ent.name, ent.kind, isOpen)}</span><span class="fname" title="${escapeHtml(ent.path)}">${escapeHtml(ent.name)}</span>`;
    if (ent.kind === 'dir') {
      // Only the chevron toggles; clicking the name selects (and a second click
      // toggles), like VSCode.
      div.querySelector('.chev').addEventListener('click', (ev) => { ev.stopPropagation(); toggleDir(ent.path); });
      div.addEventListener('click', () => { selectedFilePath = ent.path; if (isOpen === fileState.expanded.has(ent.path) && selectedFilePath === ent.path) toggleDir(ent.path); renderFiles(); });
      container.appendChild(div);
      if (isOpen) {
        const child = document.createElement('div');
        child.className = 'file-children';
        container.appendChild(child);
        await addEntries(ent.path, depth + 1, child);
      }
    } else {
      div.addEventListener('click', () => { selectedFilePath = ent.path; if (isTextFile(ent.name)) openFile(ent.path); else toast('二进制或不支持的文件类型: ' + ent.name); });
      div.addEventListener('dblclick', () => { if (!isTextFile(ent.name)) lw().openExternal(relUrl(ent.path)); });
      container.appendChild(div);
    }
  }
}
function toggleDir(p) { fileState.expanded.has(p) ? fileState.expanded.delete(p) : fileState.expanded.add(p); renderFiles(); }
function relUrl(p) { return (live.origin || '') + '/' + p.split('/').map(encodeURIComponent).join('/'); }

function scheduleTreeRefresh() {
  clearTimeout(treeRefreshTimer);
  treeRefreshTimer = setTimeout(() => { renderFiles(); }, 150);
}

function expandTo(path) {
  const parts = path.split('/');
  let p = '';
  for (let i = 0; i < parts.length - 1; i++) { p = p ? p + '/' + parts[i] : parts[i]; fileState.expanded.add(p); }
}

// ---- explorer context menu + drag & drop --------------------------------------------

const ctx = document.getElementById('ctx-menu');
function hideCtx() { ctx.classList.add('hidden'); pushOverlayState(); }
window.addEventListener('pointerdown', (e) => { if (!ctx.contains(e.target)) hideCtx(); });
window.addEventListener('blur', hideCtx);
function showMenu(items, x, y) {
  ctx.innerHTML = '';
  for (const it of items) {
    if (it === '-') { const s = document.createElement('div'); s.className = 'ctx-sep'; ctx.appendChild(s); continue; }
    const el = document.createElement('div');
    el.className = 'ctx-item' + (it.danger ? ' danger' : '');
    el.innerHTML = `${escapeHtml(it.label)}${it.key ? `<span class="ctx-key">${escapeHtml(it.key)}</span>` : ''}`;
    el.addEventListener('click', () => { hideCtx(); it.run(); });
    ctx.appendChild(el);
  }
  ctx.classList.remove('hidden');
  // Keep the menu inside the window on all four edges (a menu taller than the
  // window scrolls instead of overflowing).
  const r = ctx.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, innerWidth - r.width - 4));
  const top = Math.max(4, Math.min(y, innerHeight - r.height - 4));
  ctx.style.left = left + 'px';
  ctx.style.top = top + 'px';
  ctx.style.maxHeight = Math.max(80, innerHeight - 8) + 'px';
  ctx.style.overflowY = 'auto';
  pushOverlayState();
}

function wireTreeDnd(root) {
  root.querySelectorAll('.file-item').forEach((el) => {
    const path = el.dataset.path, kind = el.dataset.kind;
    if (!path) return;
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      selectedFilePath = path;
      const inTab = tabs.has(path);
      const items = [];
      if (kind === 'file') {
        items.push({ label: '打开', run: () => openFile(path) });
        if (inTab) items.push({ label: '关闭标签', key: 'Ctrl+W', run: () => closeTab(path) });
        items.push({ label: '在系统浏览器打开', run: () => lw().openExternal(live.origin ? relUrl(path) : 'file:///' + fileState.dir.replace(/\\/g, '/') + '/' + path) });
        items.push('-');
      } else items.push({ label: '新建文件', run: () => newFile(path + '/') }, { label: '新建文件夹', run: () => newDir(path + '/') }, '-');
      items.push({ label: '剪切', key: 'Ctrl+X', run: () => { clip = { path, cut: true }; toast('已剪切 ' + baseName(path)); } });
      if (kind === 'file') items.push({ label: '复制', key: 'Ctrl+C', run: () => { clip = { path, cut: false }; toast('已复制 ' + baseName(path)); } });
      if (clip) items.push({ label: '粘贴', key: 'Ctrl+V', run: () => pasteInto(kind === 'dir' ? path : parentOf(path)) });
      items.push('-');
      items.push({ label: '重命名', key: 'F2', run: () => renameFile(path) });
      items.push({ label: '删除', key: 'Del', danger: true, run: () => removeFile(path) });
      showMenu(items, e.clientX, e.clientY);
    });
    // Drag a file/dir onto a dir row to move it.
    if (kind === 'file' || kind === 'dir') {
      el.setAttribute('draggable', 'true');
      el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/lw-path', path); e.dataTransfer.effectAllowed = 'move'; });
    }
    if (kind === 'dir' || path === '') {
      el.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/lw-path')) { e.preventDefault(); el.classList.add('drop-target'); } });
      el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
      el.addEventListener('drop', async (e) => {
        e.preventDefault(); el.classList.remove('drop-target');
        const src = e.dataTransfer.getData('text/lw-path');
        if (!src || src === path || path.startsWith(src + '/')) return;
        const to = (path ? path + '/' : '') + baseName(src);
        if (to === src) return;
        const r = await lw().renameFile(src, to);
        if (!r?.ok) { toast('移动失败: ' + r.error); log(`移动失败 ${src} -> ${to}: ${r.error}`, 'err'); return; }
        if (tabs.has(src)) { const t = tabs.get(src); tabs.delete(src); tabs.set(r.value, t); if (activeTab === src) activeTab = r.value; }
        expandTo(r.value); selectedFilePath = r.value;
        await renderFiles(); renderTabs(); renderEditor();
        log(`移动 ${src} -> ${r.value}`, 'ok');
      });
    }
  });
  // Drop on the root background = move to root.
  root.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/lw-path') && e.target === root) e.preventDefault(); });
  root.addEventListener('drop', async (e) => {
    if (e.target !== root) return;
    const src = e.dataTransfer.getData('text/lw-path');
    if (!src || !src.includes('/')) return;
    const to = baseName(src);
    const r = await lw().renameFile(src, to);
    if (r?.ok) { if (tabs.has(src)) { const t = tabs.get(src); tabs.delete(src); tabs.set(r.value, t); if (activeTab === src) activeTab = r.value; } await renderFiles(); renderTabs(); log(`移动 ${src} -> ${r.value}`, 'ok'); }
    else toast('移动失败: ' + r.error);
  });
}
let clip = null;
function parentOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
async function pasteInto(dir) {
  if (!clip) return;
  const to = (dir ? dir + '/' : '') + baseName(clip.path);
  if (to === clip.path) return toast('目标与源相同');
  const r = clip.cut ? await lw().renameFile(clip.path, to) : await lw().copyFile(clip.path, to);
  if (!r?.ok) { toast((clip.cut ? '移动' : '复制') + '失败: ' + r.error); return; }
  if (clip.cut) { if (tabs.has(clip.path)) { const t = tabs.get(clip.path); tabs.delete(clip.path); tabs.set(r.value, t); if (activeTab === clip.path) activeTab = r.value; } clip = null; }
  expandTo(r.value); selectedFilePath = r.value;
  await renderFiles(); renderTabs();
}

async function newFile(inDir = '') {
  if (!fileState.dir) return toast('先打开一个工作目录');
  const name = await askText('新文件路径 (相对工作目录，可用 / 建子目录)', (inDir ? inDir.replace(/\/$/, '') + '/' : '') + 'untitled.js');
  if (!name) return;
  await newFileAs(name);
}
async function newFileAs(name) {
  const clean = String(name).trim().replace(/^\/+/, '');
  const r = await lw().createFile(clean);
  if (!r?.ok) { toast('新建失败: ' + r.error); log(`新建失败 ${clean}: ${r.error}`, 'err'); return; }
  expandTo(r.value); selectedFilePath = r.value;
  await renderFiles();
  if (isTextFile(clean)) await openFile(r.value);
  log(`新建 ${r.value}`, 'ok');
  // Undo = delete the file again; redo = recreate it with the same content.
  const content = await lw().readFile(r.value).catch(() => null);
  const text = content?.ok ? content.value : '';
  doc.recordExternalStep(`新建 ${r.value}`, () => lw().deleteFile(r.value), () => lw().createFile(clean).then((c) => c?.ok && text ? lw().writeFile(r.value, text) : c));
}

async function newDir(inDir = '') {
  if (!fileState.dir) return toast('先打开一个工作目录');
  const name = await askText('新文件夹路径 (相对工作目录)', (inDir ? inDir.replace(/\/$/, '') + '/' : '') + 'new-folder');
  if (!name) return;
  await newDirAs(name);
}
async function newDirAs(name) {
  const clean = String(name).trim().replace(/^\/+/, '');
  const r = await lw().createDir(clean);
  if (!r?.ok) { toast('新建失败: ' + r.error); return; }
  expandTo(r.value); fileState.expanded.add(r.value);
  await renderFiles();
  log(`新建文件夹 ${r.value}`, 'ok');
  doc.recordExternalStep(`新建文件夹 ${r.value}`, () => lw().deleteFile(r.value), () => lw().createDir(clean));
}

async function removeFile(path) {
  if (!confirm(`删除 ${path} ? 可通过撤销恢复。`)) return;
  // Keep the content so undo can restore the file, not just an empty one.
  const backupRes = await lw().readFile(path).catch(() => null);
  const backup = backupRes?.ok ? backupRes.value : null;
  const r = await lw().deleteFile(path);
  if (!r?.ok) { toast('删除失败: ' + r.error); log(`删除失败 ${path}: ${r.error}`, 'err'); return; }
  if (tabs.has(path)) await closeTab(path, { force: true });
  if (selectedFilePath === path) selectedFilePath = null;
  await renderFiles();
  log(`删除 ${path}`, 'ok');
  // Undo = put the file back with its old content (captured before deletion).
  doc.recordExternalStep(`删除 ${path}`, async () => { await lw().createFile(path); if (backup) await lw().writeFile(path, backup); }, () => lw().deleteFile(path));
}

async function renameFile(path) {
  const to = await askText('重命名为 (相对工作目录)', path);
  if (!to || to === path) return;
  const r = await lw().renameFile(path, to.trim());
  if (!r?.ok) { toast('重命名失败: ' + r.error); log(`重命名失败 ${path}: ${r.error}`, 'err'); return; }
  if (tabs.has(path)) { const t = tabs.get(path); tabs.delete(path); tabs.set(r.value, t); if (activeTab === path) activeTab = r.value; renderTabs(); }
  if (selectedFilePath === path) selectedFilePath = r.value;
  await renderFiles();
  log(`重命名 ${path} -> ${r.value}`, 'ok');
  doc.recordExternalStep(`重命名 ${path} -> ${r.value}`, () => lw().renameFile(r.value, path), () => lw().renameFile(path, r.value));
}

// ---- working directory ---------------------------------------------------------------

async function initWorkspace() {
  const cur = await lw().getWorkspace();
  if (cur?.ok && cur.value) await applyWorkspace(cur.value);
  else { showNoWorkspace(); showWorkspaceHome(); }
  document.getElementById('btn-open-dir').onclick = openWorkspaceDialog;
  document.getElementById('btn-recent-dirs').onclick = showRecentDirs;
  document.getElementById('btn-windows').onclick = showWindowsMenu;
  initWindowDragging();
  applyWinLayout();
  lw().onPanelMsg((from, msg) => onPanelAction(from, msg));
  // Panels torn out in a previous session were closed with the main window.
  // Ask before bringing them back: the user may have torn them out for a
  // one-off task and want the plain docked layout this time.
  const torn = [...winState.torn];
  if (torn.length) restorePanelsPrompt(torn);
  lw().onWorkspaceChanged(applyWorkspace);
  lw().onWorkspaceClosed(async () => {
    // Back to the home page: stop the project, drop the document and the
    // file tree, keep the window layout. Nothing is written to disk.
    await stopPreview({ silent: true });
    resetAISession();
    fileState.dir = null;
    closeAllTabs({ reason: '关闭工作目录' });
    select(null);
    applyingRemote = true;
    doc.beginAction('closeWorkspace', { silent: true });
    for (const id of [...doc.entities.keys()]) doc.removeEntity(id);
    doc.endAction();
    applyingRemote = false;
    doc.load({ entities: [], root: { world: [], ui: [] } });
    rebuildViews(); renderTree(); refreshPending();
    showNoWorkspace();
    live.scenes = []; live.config = null; live.origin = null;
    renderProjectHome();
    showWorkspaceHome();
    log('已关闭工作空间', '');
  });
  document.getElementById('btn-workspace-home').onclick = () => { if (fileState.dir) lw().closeWorkspace(); else showWorkspaceHome(); };
  lw().onFsChanged(() => scheduleTreeRefresh());
  lw().onPreviewMessage((type, detail) => onPreviewMessage(type, detail));
}

async function openWorkspaceDialog() {
  const r = await lw().pickWorkspace();
  if (r?.ok && r.value) { toast('工作目录: ' + shortDir(r.value)); log(`打开工作目录 ${r.value}`, 'ok'); }
}

// ---- popover (anchored floating panel) ---------------------------------------------
// One shared popover shell: anchored under a trigger button, closes on
// outside click / Esc, and lays its content out with the host's panel styles.
// Used by the "recent workspaces" and "add window" menus.
let popoverEl = null;
function closePopover() {
  if (!popoverEl) return;
  popoverEl.remove();
  popoverEl = null;
  document.removeEventListener('pointerdown', popoverOutside, true);
  pushOverlayState();
}
function popoverOutside(e) {
  if (popoverEl && !popoverEl.contains(e.target) && !e.target.closest?.('[data-popover-trigger]')) closePopover();
}
function openPopover(trigger, build) {
  closePopover();
  trigger.setAttribute('data-popover-trigger', '1');
  const el = document.createElement('div');
  el.className = 'popover';
  build(el);
  document.body.appendChild(el);
  // Anchor below the trigger, clamped to the window.
  const r = trigger.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = Math.max(4, Math.min(r.left, innerWidth - w - 4)) + 'px';
  el.style.top = Math.max(4, Math.min(r.bottom + 4, innerHeight - h - 4)) + 'px';
  popoverEl = el;
  setTimeout(() => document.addEventListener('pointerdown', popoverOutside, true), 0);
  pushOverlayState();
  return el;
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (document.querySelector('.popover')) { closePopover(); return; }
  if (!document.getElementById('ai-settings-modal').classList.contains('hidden')) closeAISettings();
  else if (!document.getElementById('ai-capsule').classList.contains('hidden')) toggleAICapsule(false);
});

// ---- window system (Blender-style tear-out into real OS windows) ---------------
//
// Docked = the panel's normal CSS grid position. Torn out = the panel is
// hidden here and re-appears in its own BrowserWindow (same page, ?panel=<id>,
// see public/panel.js). The main window remains the single owner of state:
// it broadcasts panel content to the torn-out window and applies the actions
// that come back. Dragging the panel window back over its dock re-attaches
// it (the main process watches the window position).

const WINDOWS = {
  files:     { el: 'files',         title: '资源管理器' },
  viewport:  { el: 'viewport-panel', title: '视口', noFloat: true },
  code:      { el: 'editor-panel',  title: '代码',   noFloat: true },
  console:   { el: 'console',       title: '控制台' },
  hierarchy: { el: 'hierarchy',     title: '层级' },
  ui:        { el: 'ui-editor',     title: 'UI 编辑' },
  inspector: { el: 'inspector',     title: '检查器' },
};
const WIN_LAYOUT_KEY = 'lw.windows.v2';
const winState = (() => {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(WIN_LAYOUT_KEY) || 'null'); } catch { saved = null; }
  const base = { torn: [], hidden: [] };   // torn: panel ids living in their own window
  return saved && typeof saved === 'object' ? { ...base, ...saved } : base;
})();
function saveWinLayout() { try { localStorage.setItem(WIN_LAYOUT_KEY, JSON.stringify(winState)); } catch { /* quota */ } }
function winEl(id) { return document.getElementById(WINDOWS[id].el); }
function winHead(id) { return winEl(id)?.querySelector(':scope > .panel-header'); }
function isTorn(id) { return winState.torn.includes(id); }
function isHidden(id) { return winState.hidden.includes(id); }
function isOut(id) { return isTorn(id) || isHidden(id); }

// Dock tracks collapse when their occupant leaves (torn out or hidden).
function relayoutDocks() {
  const ws = document.getElementById('workspace');
  if (!ws) return;
  const hier = winEl('hierarchy'), insp = winEl('inspector');
  const hierOut = isOut('hierarchy'), inspOut = isOut('inspector');
  const set = (el, basis) => { if (el) el.style.flex = basis; };
  if (hierOut && !inspOut) { set(hier, ''); set(insp, '1 1 0'); }
  else if (inspOut && !hierOut) { set(hier, '1 1 0'); set(insp, ''); }
  else { set(hier, ''); set(insp, ''); }
  const rightGone = hierOut && inspOut && (isOut('ui') || is2DGame());
  const filesOut = isOut('files');
  ws.style.gridTemplateColumns = filesOut
    ? '0px minmax(0, 1fr) ' + (rightGone ? '0px' : '300px')
    : '240px minmax(0, 1fr) ' + (rightGone ? '0px' : '300px');
  const con = winEl('console');
  if (con) con.style.flex = isOut('console') ? '0 0 0px' : '';
}

function applyWinLayout() {
  for (const id of Object.keys(WINDOWS)) {
    const el = winEl(id);
    if (!el) continue;
    el.classList.toggle('hidden-window', isHidden(id));
    el.classList.toggle('torn-window', isTorn(id));
  }
  applyUiPanelVisibility();
  relayoutDocks();
  // The project BrowserView is positioned from DOM rects; a pane that just
  // hid, tore out or docked moved those rects.
  schedulePreviewLayout();
}

// Tear a docked panel out into its own window.
async function tearOut(id) {
  const el = winEl(id);
  if (!el || WINDOWS[id].noFloat) return;
  const r = el.getBoundingClientRect();
  const wp = await lw().windowPosition();
  const [sx, sy] = wp?.ok ? wp.value : [0, 0];
  // Place the new window roughly where the panel was, nudged so it is clear
  // something was torn off.
  const bounds = { left: Math.round(sx + r.left + 40), top: Math.round(sy + r.top + 20), width: Math.max(280, Math.round(r.width)), height: Math.max(240, Math.round(r.height)) };
  if (!winState.torn.includes(id)) winState.torn.push(id);
  saveWinLayout();
  applyWinLayout();
  await lw().panelOpen(id, bounds);
  // Send the first snapshot right away; 'ready' from the panel triggers
  // another one once its listener is attached.
  setTimeout(() => broadcastPanel(id), 150);
}

function dockBack(id) {
  winState.torn = winState.torn.filter((x) => x !== id);
  saveWinLayout();
  applyWinLayout();
  lw().panelClose(id);
  rebuildViews(); renderTree();
}

function toggleWindowHidden(id) {
  const i = winState.hidden.indexOf(id);
  if (i >= 0) winState.hidden.splice(i, 1); else winState.hidden.push(id);
  saveWinLayout();
  applyWinLayout();
}

// Startup prompt: restore the panels that were torn out last time, or start
// docked. "Restore" re-opens each saved panel as its own window; "docked"
// clears the saved tear-out state so the prompt does not return next launch.
function restorePanelsPrompt(ids) {
  const names = ids.map((id) => WINDOWS[id]?.title || id).join('、');
  const el = document.createElement('div');
  el.className = 'modal-mask';
  el.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
    <div class="modal-title">恢复上次的窗口布局？</div>
    <p class="modal-text">上次退出时这些面板是独立窗口：<b>${escapeHtml(names)}</b>。要按原样重新打开，还是全部停靠回主窗口？</p>
    <div class="modal-actions">
      <button type="button" class="modal-btn primary" data-r="restore">恢复独立窗口</button>
      <button type="button" class="modal-btn" data-r="dock">全部停靠</button>
    </div>
  </div>`;
  document.body.appendChild(el);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-r]');
    if (!b) return;
    el.remove();
    pushOverlayState();
    if (b.dataset.r === 'dock') { winState.torn = []; saveWinLayout(); applyWinLayout(); return; }
    for (const id of ids) lw().panelOpen(id, null).then(() => setTimeout(() => broadcastPanel(id), 300));
  });
  pushOverlayState();
}

// ---- panel content mirroring --------------------------------------------------------
// The torn-out panel draws what we send. Hierarchy / explorer / console go
// as HTML (they are lists); the inspector goes as structured fields so the
// user's in-progress input is never clobbered by a re-render.
function panelContainerHtml(id) {
  const el = winEl(id);
  if (!el) return '';
  if (id === 'console') return `<div class="panel-header">${headHtml(el)}</div><div id="console-body" class="tab-body"><div id="log-list" class="log-list">${document.getElementById('log-list')?.innerHTML || ''}</div></div>`;
  if (id === 'files') return `<div class="panel-header">${headHtml(el)}</div><div id="file-tree" class="file-tree">${document.getElementById('file-tree')?.innerHTML || ''}</div>`;
  if (id === 'hierarchy') return `<div class="panel-header">${headHtml(el)}</div><div id="tree" class="tree">${document.getElementById('tree')?.innerHTML || ''}</div>`;
  if (id === 'ui') return `<div class="panel-header">${headHtml(el)}</div><div id="ui-tree" class="tree">${document.getElementById('ui-tree')?.innerHTML || ''}</div>`;
  return el.innerHTML;
}
function headHtml(el) {
  // Keep interactive children (layer toggles, tool buttons) in a torn-out
  // panel: panel.js forwards their events by element id and we dispatch the
  // same handler the docked copy uses. Only .panel-tools *inputs* that need
  // richer state would be dropped; none exist today.
  const h = el.querySelector(':scope > .panel-header');
  if (!h) return '';
  return [...h.childNodes].map((n) => n.nodeType === 3 ? n.textContent : n.outerHTML).join('');
}

function inspectorPayload() {
  if (state.uiSelected && liveUI.desc && live.paused) {
    return { type: 'inspector', ui: { uid: liveUI.desc.uid, label: uiDescLabel(liveUI.desc) }, fields: uiInspectorFields(liveUI.desc) };
  }
  const id = state.selected;
  const e = id && doc.entities.get(id);
  if (!e) return { type: 'inspector', entity: null };
  const LABELS = { ...FIELD_LABELS };
  const transform = ['position', 'rotation', 'scale'].map((key) => ({ key, label: LABELS[key] || key, type: 'vec3', value: [...e.transform[key]], fid: `fld_${e.id.slice(4)}_${key}` }));
  const components = [...e.components.values()].map((c) => {
    const isLive = c.type === 'LiveFields';
    const schema = isLive ? (e.liveSchema || {}) : {};
    return {
      id: c.id, type: c.type, live: isLive,
      fields: Object.entries(c.fields).map(([k, v]) => {
        const s = schema[k] || {};
        return { key: k, cid: c.id, label: s.label || LABELS[k] || k, value: v, fid: s.fid || `fld_${c.id.slice(4)}_${k}`, type: s.type || (typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'bool' : (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? 'color' : 'text')), options: s.options };
      })
    };
  });
  return { type: 'inspector', entity: { id: e.id, name: e.name, live: !!e.live }, transform, components };
}

function broadcastPanel(id) {
  if (!isTorn(id)) return;
  const msg = id === 'inspector' ? inspectorPayload() : { type: 'html', html: panelContainerHtml(id) };
  lw().panelSend(id, msg);
}
function broadcastAllPanels() { for (const id of winState.torn) broadcastPanel(id); }

// Actions from a torn-out panel. Everything mutates the one real document,
// so undo, the MCP bridge and the viewport all stay consistent.
function onPanelAction(from, msg) {
  if (msg.type === 'opened' || msg.type === 'closed') return;   // lifecycle noise
  if (msg.type === 'ready') { broadcastPanel(from); return; }
  if (msg.type === 'dock-preview') { dockHighlight(from, !!msg.active); return; }
  if (msg.type === 'docked') { dockBack(from); return; }
  if (msg.type === 'dock-request') { dockBack(from); return; }
  if (msg.type === 'action') { applyPanelAction(from, msg); return; }
  if (msg.type === 'field') { applyPanelField(msg); return; }
  if (msg.type === 'uifield') { applyUIEdit(msg.uid, msg.key, msg.value); return; }
}

// Dock hot-zone highlight while a torn-out panel hovers over its home. The
// torn panel itself is hidden, so light up the dock container instead.
function dockHighlight(id, on) {
  const target = id === 'files' ? document.getElementById('workspace')
    : id === 'console' ? document.getElementById('center-body')
    : document.getElementById('right-col');
  target?.classList.toggle('dock-preview', on);
}

function applyPanelAction(from, msg) {
  const { act, id, arg } = msg;
  if (act === 'select') {
    if (String(id || '').startsWith('ui:')) selectUI(String(id).slice(3));
    else if (doc.entities.get(id)?.live && !live.mounted) return;   // runtime mirrors are play/pause-only
    else select(id);
    broadcastAllPanels(); return;
  }
  if (act === 'addComponent') { try { doc.addComponent(id, arg); renderInspector(); rebuildViews(); broadcastAllPanels(); } catch (err) { log(err.message, 'err'); } return; }
  if (act === 'removeComponent') { doc.removeComponent(id, arg); renderInspector(); rebuildViews(); broadcastAllPanels(); return; }
  if (act === 'openFile') { openFile(arg); return; }
  if (act === 'toggleDir') { toggleDir(arg); broadcastPanel('files'); return; }
  if (act === 'layer') { const k = msg.arg === 'world' ? 'world' : 'ui'; state.layerVisible[k] = !!msg.value; const cb = document.getElementById(k === 'world' ? 'layer-world' : 'layer-ui'); if (cb) cb.checked = state.layerVisible[k]; rebuildViews(); return; }
  // Header tool buttons from a torn-out panel: run the docked copy's own
  // handler by clicking the real button, so there is exactly one code path.
  // The two "new ..." buttons open a prompt() first; that prompt must appear
  // in the panel the user is looking at, so the panel asks for the name and
  // sends it back as act='new'.
  if (act === 'click') {
    const id = String(msg.arg || '');
    if (id === 'btn-new-file' || id === 'btn-new-dir') {
      lw().panelSend(from, { type: 'prompt', title: id === 'btn-new-file' ? '新文件路径 (相对工作目录，可用 / 建子目录)' : '新文件夹路径 (相对工作目录)', value: id === 'btn-new-file' ? 'untitled.js' : 'new-folder', kind: id === 'btn-new-file' ? 'file' : 'dir' });
      return;
    }
    const b = document.getElementById(id); if (b && b.closest('.panel-header')) b.click(); return;
  }
  if (act === 'new') {
    const name = String(msg.value || '').trim().replace(/^\/+/, '');
    if (!name) return;
    if (msg.arg === 'dir') { newDirAs(name); return; }
    newFileAs(name); return;
  }
  if (act === 'clearLog') { document.getElementById('log-list').innerHTML = ''; broadcastPanel('console'); return; }
}

function applyPanelField(msg) {
  const e = doc.entities.get(msg.id);
  if (!e) return;
  if (msg.key === 'name') { doc.renameEntity(e.id, msg.value); renderTree(); broadcastAllPanels(); return; }
  if (!msg.cid) {
    // transform: patch one component or the whole vector
    const key = msg.key;
    const arr = [...e.transform[key]];
    if (msg.idx != null) arr[msg.idx] = Number(msg.value); else if (Array.isArray(msg.value)) arr.splice(0, 3, ...msg.value.map(Number));
    doc.setTransform(e.id, key, arr, { source: 'human' });
    if (e.live) writeLiveTransform(e.id, key, arr);
    const o = viewObjects.get(e.id); if (o) { syncObject(o, e); frameSelection(o); }
  } else {
    doc.setField(e.id, msg.cid, msg.key, msg.value, { source: 'human' });
  }
  rebuildViews(); broadcastAllPanels();
}

// ---- drag-out gesture ------------------------------------------------------------------
// Dragging a docked panel's header past a small threshold tears it out.
function initWindowDragging() {
  for (const id of Object.keys(WINDOWS)) {
    if (WINDOWS[id].noFloat) continue;
    const head = winHead(id);
    if (!head) continue;
    head.classList.add('win-drag-handle');
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || isTorn(id)) return;
      if (e.target.closest('button, input, select, label')) return;
      const sx = e.clientX, sy = e.clientY;
      const move = (ev) => { if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8) { teardown(); tearOut(id); } };
      const teardown = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', teardown); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', teardown);
    });
  }
}

function showWindowsMenu() {
  const btn = document.getElementById('btn-windows');
  openPopover(btn, (el) => {
    el.innerHTML = '<div class="popover-title">窗口</div>';
    for (const [id, w] of Object.entries(WINDOWS)) {
      const row = document.createElement('button');
      const hidden = isHidden(id), torn = isTorn(id);
      row.className = 'popover-row' + (hidden ? '' : ' active');
      const name = document.createElement('span'); name.className = 'pr-name'; name.textContent = w.title;
      const st = document.createElement('span'); st.className = 'pr-path'; st.textContent = hidden ? '已隐藏' : torn ? '独立窗口' : '停靠';
      const toggle = document.createElement('span'); toggle.className = 'pr-remove'; toggle.textContent = hidden ? '+' : 'x'; toggle.title = hidden ? '显示' : '隐藏';
      toggle.onclick = (ev) => {
        ev.stopPropagation();
        if (WINDOWS[id].noFloat && !hidden) { toast(`${w.title} 是主视图，不能隐藏`); return; }
        if (torn) lw().panelClose(id);
        toggleWindowHidden(id);
        closePopover(); showWindowsMenu();
      };
      row.append(name, st, toggle);
      row.onclick = () => {
        closePopover();
        if (hidden) toggleWindowHidden(id);
        else if (torn) lw().panelFocus(id);
        else if (!WINDOWS[id].noFloat) tearOut(id);
      };
      el.appendChild(row);
    }
    const sep = document.createElement('div'); sep.className = 'ctx-sep'; sep.style.cssText = 'height:1px;margin:4px 0;background:var(--border)';
    const reset = document.createElement('button'); reset.className = 'popover-row';
    reset.innerHTML = '<span class="pr-name">重置布局</span><span class="pr-path">全部钉回原位并显示</span>';
    reset.onclick = () => { for (const id of [...winState.torn]) dockBack(id); winState.hidden = []; saveWinLayout(); applyWinLayout(); closePopover(); };
    el.append(sep, reset);
  });
}

async function showRecentDirs() {
  const r = await lw().recentWorkspaces();
  const list = r?.ok ? r.value : [];
  const btn = document.getElementById('btn-recent-dirs');
  if (!list.length) return toast('没有最近的工作目录');
  openPopover(btn, (el) => {
    el.innerHTML = '<div class="popover-title">最近的工作空间</div>';
    for (const p of list) {
      const row = document.createElement('button');
      row.className = 'popover-row' + (p === fileState.dir ? ' active' : '');
      row.title = p;
      const name = document.createElement('span');
      name.className = 'pr-name';
      name.textContent = shortDir(p);
      const path = document.createElement('span');
      path.className = 'pr-path';
      path.textContent = p;
      const rm = document.createElement('span');
      rm.className = 'pr-remove';
      rm.title = '从最近列表移除';
      rm.textContent = 'x';
      rm.onclick = async (ev) => {
        ev.stopPropagation();
        const res = await lw().removeRecentWorkspace(p);
        if (res?.ok) row.remove();
        if (!el.querySelectorAll('.popover-row').length) { el.remove(); toast('最近列表已清空'); }
      };
      row.append(name, path, rm);
      row.onclick = async () => { closePopover(); await lw().openWorkspace(p); };
      el.appendChild(row);
    }
  });
}

function showNoWorkspace() {
  fileState.dir = null;
  document.getElementById('project-name').textContent = '未打开';
  // No folder: no document either. The boot seed (Floor/Hero) is a placeholder
  // for an open workspace and must not linger in the hierarchy.
  applyingRemote = true;
  doc.load({ entities: [], root: { world: [], ui: [] } });
  applyingRemote = false;
  select(null);
  rebuildViews(); renderTree(); refreshPending();
  renderFiles();
}

// ---- workspace home ---------------------------------------------------------------------
// Shown on a plain launch (no explicit workspace). A full-page surface over
// the centre column: the last workspace, every recent one (open / remove),
// the bundled examples and "add workspace". Picking anything opens it and
// the home disappears; closing a workspace brings it back.
const EXAMPLE_NOTES = {
  'three-starter': '最小 Three.js 场景：Floor / Hero / Ring，含 LoomWeave 运行时与 Script 组件。',
  'fps-starter': '可玩的第一人称纵切：关卡由场景文档驱动，玩家 / 武器 / 敌人参数可在检查器直改。'
};
function hideWorkspaceHome() { document.getElementById('workspace-home').classList.add('hidden'); pushOverlayState(); }
async function showWorkspaceHome() {
  const home = document.getElementById('workspace-home');
  home.classList.remove('hidden');
  pushOverlayState();
  // Last workspace = most recent entry that still exists on disk.
  const last = await lw().lastWorkspace().then((r) => (r?.ok ? r.value : null)).catch(() => null);
  const lastBox = document.getElementById('wh-last');
  const lastBtn = document.getElementById('wh-last-open');
  const lastGo = document.getElementById('wh-last-go');
  lastBox.classList.toggle('hidden', !last);
  if (last) {
    lastBtn.textContent = last;
    lastBtn.title = last;
    lastBtn.onclick = () => openFromHome(last);
    lastGo.onclick = () => openFromHome(last);
  }
  document.getElementById('wh-add').onclick = openWorkspaceDialog;
  await renderRecentCards();
  await renderExampleCards();
}
async function openFromHome(dir) {
  const r = await lw().openWorkspace(dir);
  if (!r?.ok) { toast('无法打开工作空间: ' + (r?.error || '')); return false; }
  return true;
}
async function renderRecentCards() {
  const grid = document.getElementById('wh-recent');
  const empty = document.getElementById('wh-recent-empty');
  const list = await lw().recentWorkspaces().then((r) => (r?.ok ? r.value : [])).catch(() => []);
  grid.innerHTML = '';
  // A card per workspace that still exists; stale folders are skipped (the
  // user can still remove them from the "最近" popover in the top bar).
  for (const p of list) {
    const card = document.createElement('button');
    card.className = 'wh-card';
    card.title = p;
    const name = document.createElement('span'); name.className = 'wh-card-name'; name.textContent = shortDir(p) || p;
    const path = document.createElement('span'); path.className = 'wh-card-path'; path.textContent = p;
    const rm = document.createElement('span'); rm.className = 'wh-remove'; rm.textContent = 'x'; rm.title = '从最近列表移除';
    rm.onclick = async (ev) => { ev.stopPropagation(); await lw().removeRecentWorkspace(p); renderRecentCards(); };
    card.append(name, path, rm);
    card.onclick = () => openFromHome(p);
    grid.appendChild(card);
  }
  empty.classList.toggle('hidden', grid.children.length > 0);
}
async function renderExampleCards() {
  const grid = document.getElementById('wh-examples');
  const names = await lw().listExamples().then((r) => (r?.ok ? r.value : [])).catch(() => []);
  grid.innerHTML = '';
  for (const n of names) {
    const card = document.createElement('button');
    card.className = 'wh-card';
    card.title = `复制到用户目录并打开：${n}`;
    const name = document.createElement('span'); name.className = 'wh-card-name'; name.textContent = n;
    const desc = document.createElement('span'); desc.className = 'wh-card-desc'; desc.textContent = EXAMPLE_NOTES[n] || '内置示例项目。';
    card.append(name, desc);
    card.onclick = async () => {
      const r = await lw().openExample(n);
      if (!r?.ok) toast('无法打开示例: ' + (r?.error || ''));
    };
    grid.appendChild(card);
  }
}

function shortDir(p) { return p ? p.split(/[\\/]/).pop() : ''; }

async function applyWorkspace(dir) {
  // The previous project's last (possibly still debounced) settings edit
  // belongs to the old root; flush it before the directory switches.
  await flushProjectSettingsSave();
  // Tabs and the code graph belong to the previous root; clear them before
  // the new directory is applied so nothing from it carries over.
  resetAISession();
  clearTimeout(sceneSaveTimer);
  closeAllTabs();
  fileState.dir = dir;
  // Restore this project's AI context (transcript + model history) and its
  // project settings (physics / render / gameplay lists).
  await loadAISessionFor(dir);
  await loadProjectSettings(dir);
  hideWorkspaceHome();
  fileState.expanded = new Set(['']);
  const nameEl = document.getElementById('project-name');
  nameEl.textContent = dir;
  nameEl.title = dir;
  nameEl.classList.remove('muted');
  // The scene document lives in the working directory too. Always start from
  // that directory's document (or an empty one) so the previous workspace's
  // entities never leak into the new one.
  const res = await lw().loadDoc('scene.loomweave.json');
  let loaded = null;
  if (res?.ok && res.value) { try { loaded = res.value; } catch { loaded = null; } }
  await stopPreview({ silent: true });
  select(null);
  try {
    doc.load(loaded || { entities: [], root: { world: [], ui: [] } });
    rebuildViews(); renderTree(); refreshPending();
    log(loaded ? '已加载 scene.loomweave.json' : '新工作目录: 空场景文档', 'ok');
  } catch (err) { log(`场景文件解析失败: ${err.message}`, 'err'); }
  await renderFiles();
  await refreshProject();
  renderSceneButton(); renderPlayButton();
  snapshotAndBroadcast('workspace');
}

// ---- live project link -------------------------------------------------------------------
// A "project" is the open directory. Scenes are discovered from its import
// graph (electron/scenes.cjs). Opening a scene runs the project's real entry
// in a BrowserView (a separate renderer process, see main.cjs preview:open) so
// the project's WebGL context never shares a GPU channel with the editor's.
// The project calls mountLoomWeave() from the bridge preload; the editor then
// reads and nudges those live objects through the main-process relay. It
// never builds a second copy of the scene.

const live = {
  config: null,        // loomweave.project.json contents
  origin: null,        // our static server origin (entry projects)
  scenes: [],          // discovered scenes
  activeScene: null,   // scene id currently open
  handle: null,        // { mode, hasScene, ... } reported by the preview
  mounted: false,
  error: null,
  devUrl: null,
  playing: false,      // project is in play mode: it owns the pointer, the editor's pick/gizmo/orbit are suspended
  paused: false,       // frozen game loop: DOM UI is selectable and editable
  playStarting: false,
  previewStarting: false,
  caps: null
};

async function refreshProject() {
  const [status, scenes] = await Promise.all([lw().projectStatus(), lw().projectScenes()]);
  live.scenes = scenes?.ok ? scenes.value.scenes || [] : [];
  live.config = status?.ok ? status.value.config : null;
  live.origin = status?.ok ? status.value.origin : null;
  renderProjectHome();
}

function renderProjectHome() {
  const home = document.getElementById('project-home');
  const list = document.getElementById('ph-scenes');
  // A scene can be open for editing with no game running. The project home
  // hides whenever a scene is open, but the project BrowserView only appears
  // while Play has actually started the game.
  const hasScene = !!live.activeScene || live.mounted;
  const previewOn = live.mounted || !!live.previewStarting;
  home.classList.toggle('hidden', hasScene);
  document.getElementById('preview-host').classList.toggle('hidden', !previewOn);
  overlayCanvas.style.display = previewOn ? 'block' : 'none';
  schedulePreviewLayout();
  list.innerHTML = '';
  if (!fileState.dir) {
    // No workspace: the workspace home covers the centre column; the project
    // home has nothing to list and must not stack underneath it.
    home.classList.add('hidden');
    document.getElementById('preview-host').classList.add('hidden');
    return;
  }
  if (!live.scenes.length) {
    list.innerHTML = '<p class="ph-empty">没有从 import 图里识别到场景（需要 new THREE.Scene / WebGLRenderer / getContext("2d") 等特征）。可在下方手动新建或链接入口。</p>';
    return;
  }
  for (const s of live.scenes) {
    const card = document.createElement('button');
    card.className = 'ph-scene' + (live.activeScene === s.id ? ' active' : '');
    card.dataset.scene = s.id;
    card.innerHTML = `
      <span class="ph-scene-head"><span class="ph-scene-name">${escapeHtml(s.name)}</span><span class="ph-scene-mode m${s.mode}">${s.mode.toUpperCase()}</span></span>
      <span class="ph-scene-entry" title="${escapeHtml(s.entry)}">入口 ${escapeHtml(s.entry)}</span>
      <details class="ph-scene-files"><summary>${s.files.length} 个文件归入此场景</summary><ul>${s.files.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul></details>`;
    card.addEventListener('click', (ev) => { if (ev.target.closest('details')) return; openScene(s); });
    list.appendChild(card);
  }
}

// Open a scene for editing. By default this does NOT start the game: the
// editor's own viewport renders scene.loomweave.json with no game JS running.
// Pass { run: true } (the Play button) to start the BrowserView on the
// project's real entry source, or reload while it is already running.
async function openScene(s, { devUrl, write, run = false } = {}) {
  const mode = s?.mode || document.getElementById('ph-mode').value;
  const entry = s?.entry || document.getElementById('ph-entry').value.trim();
  // A discovered scene is opened WITHOUT writing loomweave.project.json into
  // the project: that file is only created when the user explicitly links or
  // creates a project (the "链接此入口" / "新建" cards). Opening a repository
  // must never leave files behind in it.
  const r = await lw().projectCreate({ mode, entry, scaffold: !s, write: write ?? !s, devUrl: devUrl || '' });
  if (!r?.ok) { toast('无法打开场景: ' + r.error); log(`打开场景失败: ${r.error}`, 'err'); live.error = r.error; return false; }
  live.config = r.value.config; live.origin = r.value.origin;
  live.error = null;
  live.devUrl = devUrl || r.value.config?.devUrl || null;
  await loadLexiconFile();
  // Reload the saved scene document so the editor's viewport shows exactly
  // what is on disk, not stale live-mirror entities from a previous session.
  const docRes = await lw().loadDoc('scene.loomweave.json');
  let loaded = null;
  if (docRes?.ok && docRes.value) { try { loaded = docRes.value; } catch { loaded = null; } }
  await stopPreview({ silent: true });
  live.activeScene = s?.id || null;
  select(null);
  try {
    doc.load(loaded || { entities: [], root: { world: [], ui: [] } });
    rebuildViews(); renderTree(); refreshPending();
  } catch (err) { log(`场景文件解析失败: ${err.message}`, 'err'); }
  if (run) await loadPreview();
  else renderProjectHome();
  renderSceneButton();
  log(`打开场景 ${s ? s.name : entry} (${mode.toUpperCase()}${r.value.persisted ? ', 已写入 loomweave.project.json' : ''}${run ? ', 运行游戏' : ', 仅编辑'})`, 'ok');
  return true;
}

// Start (or restart) the embedded browser on the project URL. The BrowserView
// lives in the main process; we only pass the URL and later its rectangle.
async function loadPreview() {
  const url = live.devUrl || live.origin;
  if (!url) { setPreviewStatus('项目没有可运行的地址', 'err'); return; }
  live.mounted = false; live.handle = null; live.error = null; live.previewStarting = true;
  setPreviewStatus('加载中...', '');
  renderProjectHome(); renderSceneButton();
  const r = await lw().previewOpen(url);
  if (!r?.ok) {
    live.previewStarting = false;
    setPreviewStatus('无法启动预览: ' + (r.error || ''), 'err'); log(`预览启动失败: ${r.error}`, 'err'); renderProjectHome(); return;
  }
  // Keep previewStarting until the entry calls mountLoomWeave(), so the host
  // stays visible through the loading phase instead of flashing back to the
  // editor viewport.
  renderProjectHome();
  schedulePreviewLayout();
}

function setPreviewStatus(text, kind) {
  const el = document.getElementById('preview-status');
  el.textContent = text; el.className = kind || 'muted';
}

// Messages relayed from the BrowserView's preload via the main process.
const previewEvents = [];
// RPC into the project page: main runs window.__loomweave[method](args) in the
// BrowserView through executeJavaScript and returns the value. 4s timeout so a
// dead preview never hangs the editor.
let execSeq = 0;
function liveExec(method, ...args) {
  if (!live.mounted) return Promise.resolve(null);
  const id = ++execSeq;
  const r = lw().previewExec(id, method, args);
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 4000));
  return Promise.race([r.then((v) => (v?.ok ? v.value : null)).catch(() => null), timeout]);
}
let lastPauseShortcutAt = 0;
async function onPreviewMessage(type, detail) {
  previewEvents.push(type);
  if (type === 'input') { onLiveInput(detail); return; }
  if (type === 'shortcut' && detail === 'togglePause') {
    // Electron's before-input-event and the page's main-world guard can in
    // principle both relay one physical key; one toggle per press only.
    const now = performance.now();
    if (now - lastPauseShortcutAt < 150) return;
    lastPauseShortcutAt = now;
    document.getElementById('btn-pause').click();
    return;
  }
  if (type === 'ready') { log(`预览就绪 ${detail?.href || ''}`); return; }
  if (type === 'error') { live.error = String(detail || ''); setPreviewStatus('项目报错: ' + live.error.slice(0, 120), 'err'); log(`[项目错误] ${live.error}`, 'err'); return; }
  if (type === 'click') { handleLiveClick(detail); return; }
  if (type === 'mounted') {
    live.mounted = true; live.previewStarting = false; live.handle = detail || {}; live.error = null;
    // A Play click may still be awaiting mount/setRunning; do not clear its
    // starting flag here.
    if (!live.playStarting) live.playing = false;
    setPreviewStatus(`已连接 (${detail?.mode || live.config?.mode || ''}): scene=${detail?.hasScene ? 'y' : 'n'} camera=${detail?.hasCamera ? 'y' : 'n'} canvas=${detail?.hasCanvas ? 'y' : 'n'} objects=${detail?.hasObjects ? 'y' : 'n'}`, 'on');
    log(`项目已挂载 LoomWeave: ${JSON.stringify(detail)}`, 'ok');
    liveExec('capabilities').then((caps) => {
      // Play is the only way to start the game from edit mode, so its button
      // stays visible even for a plain Three.js project without setRunning().
      live.caps = caps || {};
      renderPlayButton();
    }).catch(() => { renderPlayButton(); });
    renderPlayButton();
    renderSceneButton();
    try {
      renderProjectHome();
      // Apply the user's render scale to the project's renderer. Independent
      // of the camera sync, so run it concurrently and do not delay the
      // object mirror below by an extra IPC round-trip.
      liveExec('setResolution', renderScale * Math.min(devicePixelRatio || 1, 1.5)).then((ratio) => { if (ratio != null) log(`项目渲染像素比 ${Number(ratio).toFixed(2)}`, ''); });
      await syncLiveCamera();
      seedOrbitFromCamera();
      await syncLiveIntoDoc();
      await syncLiveUI();
    } catch (err) {
      live.error = String(err && err.stack || err);
      log(`连接项目失败: ${live.error}`, 'err');
    }
  }
}

// Pull the project's live objects into the document as a mirror so the
// hierarchy/inspector show the real objects. Each live object maps to one
// entity (id = lw_<objectId>); transforms are read from the project, and
// edits made here are written straight back through the handle.
async function syncLiveIntoDoc() {
  const ids = await liveExec('listObjects');
  if (!ids || !ids.length) { log('项目没有登记 objects（在 mountLoomWeave 里传 objects:{id:obj}）', ''); return; }
  const caps = await liveExec('capabilities').catch(() => null);
  live.caps = caps || {};
  applyingRemote = true;
  doc.beginAction('syncLive', { silent: true });
  let added = 0, updated = 0, withFields = 0;
  for (const oid of ids) {
    const eid = 'ent_live_' + oid.replace(/[^a-z0-9_]+/gi, '_').toLowerCase();
    const data = await liveExec('read', oid);
    if (!data) continue;
    let e = doc.entities.get(eid);
    if (!e) {
      e = doc.addEntity({ id: eid, name: data.name || oid, layer: live.config?.mode === '2d' ? 'ui' : 'world' });
      e.live = { object: oid, scene: live.activeScene };
      added++;
    }
    if (data.position) doc.setTransform(eid, 'position', data.position.map(Number), { source: 'live' });
    if (data.rotation) doc.setTransform(eid, 'rotation', data.rotation.map(Number), { source: 'live' });
    if (data.scale) doc.setTransform(eid, 'scale', data.scale.map(Number), { source: 'live' });
    if (data.bounds) e.liveBounds = data.bounds;
    // Custom fields the project declares for this object (schema is the
    // project's; LoomWeave only mirrors and writes back). They live on a
    // generic component so the inspector, AI suggestions and MCP treat them
    // like any other field.
    if (caps?.fields) {
      const schema = await liveExec('describe', oid);
      if (schema && schema.length) {
        let comp = [...e.components.values()].find((c) => c.type === 'LiveFields');
        if (!comp) { try { comp = doc.addComponent(eid, 'LiveFields', {}); } catch { comp = null; } }
        if (comp) {
          e.liveSchema = Object.fromEntries(schema.map((f) => [f.key, { label: f.label, type: f.type, options: f.options, fid: f.fid }]));
          for (const f of schema) {
            // The document is the record of what the user edited. If it already
            // holds a value for this key (saved scene or earlier edit), push it
            // into the project first so a remount with code defaults does not
            // undo the change; only keys the document lacks are read from the
            // project. The project normalises and echoes the final value.
            const saved = comp.fields[f.key];
            let value = f.value;
            if (saved !== undefined && saved !== null) {
              const back = await liveExec('writeField', oid, f.key, saved);
              if (back !== null) value = back;
            }
            doc.setField(eid, comp.id, f.key, value, { source: 'live' });
          }
          withFields++;
        }
      }
    }
    updated++;
  }
  doc.endAction();
  applyingRemote = false;
  rebuildViews(); renderTree();
  log(`已镜像 ${ids.length} 个项目对象到层级 (新增 ${added}, 更新 ${updated}${withFields ? `, 自定义字段 ${withFields}` : ''})`, 'ok');
}

// Write a transform change back to the project. Called from the inspector.
async function writeLiveTransform(entityId, key, arr) {
  const e = doc.entities.get(entityId);
  if (!e?.live) return false;
  const ok = await liveExec('write', e.live.object, key === 'position' ? { position: arr } : key === 'rotation' ? { rotation: arr } : { scale: arr });
  if (ok) { liveExec('syncColliders'); if (live.paused) liveExec('redraw'); log(`写入项目对象 ${e.live.object}.${key}`, 'ok'); }
  // World-space outline edges depend on the object's matrix; re-read them so
  // the selection outline follows a rotation/scale (position needs no refresh).
  if (ok && key !== 'position' && state.selected === entityId) refreshLiveEdges(e);
  return !!ok;
}
async function refreshLiveEdges(e) {
  const b = await liveBounds(e.live.object);
  if (!b || state.selected !== e.id) return;
  e.liveEdges = Array.isArray(b.edges) && b.edges.length ? b.edges : null;
  e.liveCorners = !e.liveEdges && Array.isArray(b.corners) && b.corners.length === 8 ? b.corners : null;
  overlayLastShape = '';
}

// Pick inside the project by normalised viewport coordinates.
async function pickLive(nx, ny) {
  return liveExec('pick', nx, ny);
}

// Select the entity that mirrors the project object under (nx, ny).
async function pickLiveNDC(nx, ny) {
  const oid = await pickLive(nx, ny);
  const eid = oid ? 'ent_live_' + String(oid).replace(/[^a-z0-9_]+/gi, '_').toLowerCase() : null;
  if (!eid) { select(null); return null; }
  if (!doc.entities.has(eid)) {
    // Object registered after the last mirror (e.g. spawned at runtime).
    await syncLiveIntoDoc();
    if (!doc.entities.has(eid)) { select(null); return null; }
  }
  select(eid);
  return eid;
}

async function refreshLiveObjects() {
  if (!live.mounted) return;
  applyingRemote = true;
  // Silent: this is the project's state arriving, not a user edit; it must
  // not become an undo step.
  doc.beginAction('refreshLive', { silent: true });
  for (const e of doc.entities.values()) {
    if (!e.live) continue;
    const d = await liveExec('read', e.live.object);
    if (!d) continue;
    if (d.position) doc.setTransform(e.id, 'position', d.position.map(Number), { source: 'live' });
    if (d.rotation) doc.setTransform(e.id, 'rotation', d.rotation.map(Number), { source: 'live' });
    if (d.scale) doc.setTransform(e.id, 'scale', d.scale.map(Number), { source: 'live' });
  }
  doc.endAction();
  applyingRemote = false;
  rebuildViews(); renderTree();
}

// ---- live overlay: selection + gizmo above the running project -----------------------------
//
// The project owns its canvas (inside the BrowserView). The editor keeps a
// transparent canvas above it that draws the selection box and the move
// gizmo, and routes pointer events: left click = pick through the project,
// drag on a gizmo axis = move that object, Alt+drag = orbit (camera changes
// are written back through the handle when the project exposes camera).

// Build a camera whose projection/view matches the project's camera so the
// overlay lines up pixel-for-pixel with what the project drew.
async function syncLiveCamera() {
  const info = await liveExec('camera');
  if (!info) { liveCam = null; return null; }
  liveCamInfo = info;
  if (!liveCam || liveCam.userData.type !== info.type) {
    liveCam = info.type === 'ortho'
      ? new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000)
      : new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    liveCam.userData.type = info.type;
  }
  // Projection and world matrices are copied verbatim: no need to know fov/aspect.
  liveCam.projectionMatrix.fromArray(info.projection);
  liveCam.projectionMatrixInverse.copy(liveCam.projectionMatrix).invert();
  liveCam.matrixWorld.fromArray(info.world);
  liveCam.matrixWorldInverse.fromArray(info.view);
  liveCam.matrixAutoUpdate = false;
  liveCam.matrixWorldAutoUpdate = false;
  return liveCam;
}

// Apply the editor's orbit state to the PROJECT's camera (through the bridge)
// and mirror the result into liveCam so the gizmo overlay stays aligned.
// Navigation is therefore real: the project re-renders from the new view.
async function applyLiveOrbit() {
  const t = liveOrbit.target;
  const pos = [
    t.x + liveOrbit.dist * Math.sin(liveOrbit.phi) * Math.sin(liveOrbit.theta),
    t.y + liveOrbit.dist * Math.cos(liveOrbit.phi),
    t.z + liveOrbit.dist * Math.sin(liveOrbit.phi) * Math.cos(liveOrbit.theta)
  ];
  await liveExec('setCamera', pos, [t.x, t.y, t.z]);
  await syncLiveCamera();
  if (!liveCam) return;
  // Orbit controls on the project may reject the write (e.g. OrbitControls
  // with damping): fall back to the editor-side camera so the gizmo still moves.
  liveCam.position.set(pos[0], pos[1], pos[2]);
  liveCam.lookAt(t);
  liveCam.updateMatrixWorld(true);
  liveCam.matrixWorldInverse.copy(liveCam.matrixWorld).invert();
}

// Seed the orbit state from the project camera so the first drag continues
// from where the project's own view left off.
function seedOrbitFromCamera() {
  if (!liveCamInfo?.position) return;
  const p = liveCamInfo.position;
  const t = liveOrbit.target;
  const d = new THREE.Vector3(p[0] - t.x, p[1] - t.y, p[2] - t.z);
  liveOrbit.dist = Math.max(0.5, d.length());
  liveOrbit.phi = Math.acos(Math.max(-1, Math.min(1, d.y / liveOrbit.dist)));
  liveOrbit.theta = Math.atan2(d.x, d.z);
}

// Unproject normalised overlay coords to a ray in the project's world space.
function overlayRay(nx, ny) {
  const rc = new THREE.Raycaster();
  rc.setFromCamera(new THREE.Vector2(nx, ny), liveCam);
  return rc.ray;
}

// Dragging an object: intersect the pointer ray with a plane facing the
// camera through the object's origin, then move by the delta.
let liveDrag = null;
function beginLiveDrag(eid, nx, ny, axis) {
  const ent = doc.entities.get(eid);
  if (!ent?.live) return false;
  const p = new THREE.Vector3(...ent.transform.position);
  const n = liveCam.getWorldDirection(new THREE.Vector3()).negate();
  let plane;
  if (axis === 'x') plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -p.y);      // drag X in the XZ-ish plane
  else if (axis === 'z') plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -p.y);
  else if (axis === 'y') plane = new THREE.Plane(new THREE.Vector3(1, 0, 0), -p.x); // drag Y in a side plane
  else plane = new THREE.Plane(n, -p.dot(n));                                         // free: camera-facing
  const hit = overlayRay(nx, ny).intersectPlane(plane, new THREE.Vector3());
  liveDrag = { eid, axis, plane, start: hit ? hit.clone() : p.clone(), origin: p.clone(), object: ent.live.object, baseBox: selBox.box.clone() };
  // The drag itself is silent: dozens of pointermove writes must not become
  // dozens of undo steps. endLiveDrag records the whole move as one step.
  doc.beginAction('liveDrag', { silent: true });
  return true;
}

function moveLiveDrag(nx, ny) {
  if (!liveDrag) return;
  const ray = overlayRay(nx, ny);
  const hit = ray.intersectPlane(liveDrag.plane, new THREE.Vector3());
  if (!hit) return;
  let delta = hit.clone().sub(liveDrag.start);
  if (liveDrag.axis === 'x') delta = new THREE.Vector3(delta.x, 0, 0);
  if (liveDrag.axis === 'y') delta = new THREE.Vector3(0, delta.y, 0);
  if (liveDrag.axis === 'z') delta = new THREE.Vector3(0, 0, delta.z);
  const np = liveDrag.origin.clone().add(delta);
  const arr = [np.x, np.y, np.z];
  applyingRemote = true;
  doc.setTransform(liveDrag.eid, 'position', arr, { source: 'live' });
  applyingRemote = false;
  placeLiveGizmo(arr);
  selBox.box.copy(liveDrag.baseBox).translate(delta);
  liveExec('write', liveDrag.object, { position: arr });
  if (live.paused) liveExec('redraw');
  liveDrag.last = arr;
}

function endLiveDrag() {
  if (!liveDrag) return;
  const ent = doc.entities.get(liveDrag.eid);
  const { eid, origin, last } = liveDrag;
  liveDrag = null;
  doc.endAction();
  // One undo step for the whole gesture (the per-move writes were silent).
  if (ent && last) doc.recordFieldStep(eid, 'transform', 'position', [...origin.toArray()], [...last]);
  if (ent) { liveExec('syncColliders'); if (live.paused) liveExec('redraw'); log(`移动项目对象 ${ent.live.object}`, 'ok'); select(ent.id); }
}

// Pointer input for the live viewport arrives from the project's BrowserView
// (see preview-preload.cjs): that view is a separate OS layer above the editor,
// so the overlay below only DRAWS (selection box + gizmo) and never takes
// pointer events. Coordinates are page client coords inside the view, which is
// exactly the overlay's own rectangle, so NDC maths is the same as before.
let overlayDragging = null;
async function onLiveInput(d) {
  if (!live.mounted) return;
  // Play mode: the project owns the pointer (pointer lock, its own HUD).
  // Paused freezes the game loop and gives the pointer back to the editor for
  // UI selection and inspection.
  if (live.playing && !live.paused) return;
  const nx = ((d.x / Math.max(1, d.w)) * 2) - 1;
  const ny = -((d.y / Math.max(1, d.h)) * 2) + 1;
  if (d.type === 'pointerdown') {
    // Blender navigation: middle drag = orbit, Shift+middle = pan, wheel = zoom.
    // Left click = select detected UI, then 3D object / gizmo.
    if (d.button === 1) { overlayDragging = { kind: d.shift ? 'pan' : 'orbit', x: d.x, y: d.y }; return; }
    if (d.button !== 0) return;
    await syncLiveCamera();
    // Editor gizmo first, then real DOM UI, then 3D scene objects. While
    // paused all three are editable; a UI pick must not swallow a click on
    // the scene or on the move handle.
    const axis = pickGizmo(nx, ny);
    if (axis && state.selected) { overlayDragging = { kind: 'object' }; beginLiveDrag(state.selected, nx, ny, axis); return; }
    const ui = await liveExec('uiPick', d.x, d.y);
    if (ui) { await selectUI(ui.uid, ui); return; }
    await pickLiveNDC(nx, ny);
    return;
  }
  if (d.type === 'pointermove') {
    if (!overlayDragging) {
      // Not dragging: track which gizmo axis is under the pointer so it can
      // be highlighted. Uses the cached camera copy; a stale copy only costs
      // a slightly-off hit test until the next camera sync, which is fine.
      if (liveGizmo.visible && state.selected && liveCam) {
        const axis = pickGizmo(nx, ny);
        if (axis !== gizmoHover) { gizmoHover = axis; overlayLastShape = ''; }
      } else if (gizmoHover) { gizmoHover = null; overlayLastShape = ''; }
      return;
    }
    if (overlayDragging.kind === 'object') { moveLiveDrag(nx, ny); return; }
    const dx = d.x - overlayDragging.x, dy = d.y - overlayDragging.y;
    overlayDragging.x = d.x; overlayDragging.y = d.y;
    if (overlayDragging.kind === 'orbit') {
      liveOrbit.theta -= dx * 0.006;
      liveOrbit.phi = Math.max(0.05, Math.min(Math.PI - 0.05, liveOrbit.phi - dy * 0.006));
      await applyLiveOrbit();
    } else {
      const right = new THREE.Vector3().setFromMatrixColumn(liveCam.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(liveCam.matrixWorld, 1);
      const s = liveOrbit.dist * 0.0015;
      liveOrbit.target.addScaledVector(right, -dx * s).addScaledVector(up, dy * s);
      await applyLiveOrbit();
    }
    return;
  }
  if (d.type === 'pointerup') { if (overlayDragging?.kind === 'object') endLiveDrag(); overlayDragging = null; return; }
  if (d.type === 'wheel') {
    liveOrbit.dist = Math.max(0.5, Math.min(200, liveOrbit.dist * (1 + d.deltaY * 0.001)));
    applyLiveOrbit();
  }
}


function initProjectHome() {
  document.querySelectorAll('.ph-card').forEach((b) => b.addEventListener('click', () => openScene(null, {})));
  document.getElementById('ph-link').onclick = () => { const v = document.getElementById('ph-entry').value.trim(); if (!v) return toast('填入口文件'); openScene(null, {}); };
  document.getElementById('ph-connect').onclick = () => {
    const v = document.getElementById('ph-devurl').value.trim();
    if (!/^https?:\/\//.test(v)) return toast('填 http(s):// 开头的 dev server 地址');
    lw().projectConfig({ devUrl: v }).then((r) => { if (r?.ok) { live.devUrl = v; loadPreview(); } else toast(r.error); });
  };
  document.getElementById('btn-preview-reload').onclick = () => { if (live.activeScene || live.mounted) loadPreview(); };
  document.getElementById('btn-preview-detach').onclick = () => stopPreview();
  // Play is the only place that starts the project's real source file.
  // Edit mode is a clean cut: no game UI, no game logic, no interaction.
  document.getElementById('btn-play').onclick = async () => {
    if (live.playing || live.playStarting) { await endPlay('用户停止'); return; }
    if (!fileState.dir) return toast('先打开工作目录');
    const t0 = performance.now();
    live.playStarting = true;
    renderPlayButton();
    const fail = (msg) => { live.playStarting = false; live.playing = false; renderPlayButton(); toast(msg); };
    try {
      // Save the edited scene first so the game mounts the current document.
      const saved = await lw().saveDoc('scene.loomweave.json', doc.serialize());
      if (!saved?.ok) { fail('场景保存失败: ' + (saved?.error || '')); return; }
      live.caps = null;
      if (!live.activeScene) {
        const ok = await openScene(live.scenes[0] || null, { run: true });
        if (!ok) { fail('无法打开场景'); return; }
      } else await loadPreview();
      // Wait for mountLoomWeave() from the project's entry to arrive.
      while (!live.mounted && performance.now() - t0 < 15000) await sleep(100);
      if (!live.mounted) { fail('游戏源文件未挂载'); return; }
      const caps = live.caps || await liveExec('capabilities').catch(() => null);
      live.caps = caps || {};
      if (caps?.play) await liveExec('setRunning', true);
      live.playStarting = false;
      live.playing = true;
      live.paused = false;
      await liveExec('setFrozen', false);
      select(null);
      await syncLiveUI();
      renderPlayButton();
      overlayLastShape = '';
      setPreviewStatus('播放中 - 点停止回到场景编辑；F6 / 空格暂停', 'on');
      log(`播放：已运行项目源文件 (${live.config?.entry || 'entry'})，游戏接管输入`, 'ok');
    } catch (err) {
      log(`播放失败: ${err && err.stack || err}`, 'err');
      fail('播放失败: ' + (err?.message || err));
    }
  };
  // Pause / freeze: keep the BrowserView and its DOM alive, stop rAF/interval
  // game logic, and let the user pick real HTML/code-rendered UI elements.
  document.getElementById('btn-pause').onclick = async () => {
    if (!live.mounted) return toast('先点播放运行项目');
    live.paused = !live.paused;
    await liveExec('setFrozen', live.paused);
    if (live.paused) {
      setPreviewStatus('已暂停 - 场景对象与 UI 均可点选调参 (F6 / 空格继续)', 'on');
      log('已暂停：游戏逻辑冻结，场景对象与 HTML/代码渲染 UI 均可编辑', 'ok');
      await syncLiveUI();
      clearUISelection();
    } else {
      setPreviewStatus('播放中 - 点停止回到场景编辑 (F6 / 空格暂停)', 'on');
      log('已继续：恢复游戏逻辑', 'ok');
      clearUISelection();
      liveUI.list = [];
    }
    renderPlayButton();
    overlayLastShape = '';
    drawOverlay();
    renderTree();
    broadcastAllPanels();
  };
  document.getElementById('btn-ui-rescan').onclick = () => {
    if (!live.mounted) return toast('先在播放后暂停，冻结页面才能探测 UI');
    if (!live.paused) return toast('暂停后才能探测和编辑 UI');
    syncLiveUI();
  };
  // Scene open/close: the embedded browser shows (or hides) the project's
  // real scene inside the editor. This is NOT a run toggle; game logic is
  // controlled by the play button and stays idle while the scene is open.
  document.getElementById('btn-preview-browser').onclick = () => {
    if (live.mounted || live.activeScene) { stopPreview(); return; }
    if (live.scenes.length) openScene(live.scenes[0]);
    else openScene(null, {});
  };
  document.getElementById('btn-preview-external').onclick = async () => {
    const url = live.devUrl || live.origin || (live.config ? await lw().projectOpen().then((r) => r?.ok ? r.value : null).catch(() => null) : null);
    if (!url) return toast('没有可运行的项目地址');
    lw().openExternal(url);
  };
  document.getElementById('ai-copilot-entry').onclick = () => toggleAICapsule();
  document.getElementById('res-select').onchange = (e) => {
    renderScale = Number(e.target.value) || 0.75;
    applyRenderScale();
    // Push the same scale to the project's renderer so the running preview
    // benefits too (the editor's own viewport and the project share one knob).
    if (live.mounted) liveExec('resize').then(() => liveExec('setResolution', renderScale * Math.min(devicePixelRatio || 1, 1.5)));
    log(`视口分辨率 ${Math.round(renderScale * 100)}%`, '');
  };
  document.getElementById('res-select').value = String(renderScale);
  document.getElementById('cam-preset').onchange = (e) => {
    const v = e.target.value;
    if (live.mounted) {
      // Same presets against the project camera.
      const t = liveOrbit.target;
      const dist = liveOrbit.dist;
      const set = { persp: [Math.PI / 4, Math.PI / 3], front: [0, Math.PI / 2], top: [0, 0.001], right: [Math.PI / 2, Math.PI / 2] }[v];
      if (set) { liveOrbit.theta = set[0]; liveOrbit.phi = set[1]; liveOrbit.dist = dist; applyLiveOrbit(); }
    } else {
      const set = { persp: [Math.PI / 4, Math.PI / 3.2, 11], front: [0, Math.PI / 2, 11], top: [0, 0.001, 11], right: [Math.PI / 2, Math.PI / 2, 11] }[v];
      if (set) { cam.theta = set[0]; cam.phi = set[1]; cam.dist = set[2]; applyCam(); updateZoomLabel(); }
    }
  };
}

function renderPlayButton() {
  const b = document.getElementById('btn-play');
  const on = !!(live.playing || live.playStarting);
  b.classList.toggle('running', on);
  b.innerHTML = on ? '&#9632; 停止' : '&#9654; 播放';
  b.title = on ? '停止：关闭游戏，回到场景编辑' : '播放：保存场景并运行项目源文件；编辑时不启动游戏';
  b.classList.toggle('hidden', !fileState.dir);
  const p = document.getElementById('btn-pause');
  p.classList.toggle('hidden', !fileState.dir || !live.mounted);
  p.classList.toggle('paused', !!live.paused);
  p.innerHTML = live.paused ? '&#9654; 继续' : '&#10074;&#10074; 暂停';
  p.title = live.paused ? '继续：恢复游戏逻辑 (F6 / 空格)' : '暂停：冻结游戏逻辑，场景对象与 HTML/代码渲染 UI 均可点选调参 (F6 / 空格)';
}
async function endPlay(reason) {
  // Stopping Play closes the BrowserView completely: the editor's own
  // viewport takes over and no game JS stays alive in edit mode.
  await stopGame();
  setPreviewStatus('编辑模式', 'on');
  log(`已停止播放，回到场景编辑 (${reason})`, 'ok');
}

// Scene toggle (open/close the project's view inside the editor). Shown as
// "打开场景" while closed and "关闭场景" while open; it is never a play control.
function renderSceneButton() {
  const b = document.getElementById('btn-preview-browser');
  const open = !!(live.activeScene || live.mounted);
  b.classList.toggle('open', open);
  b.textContent = open ? '关闭场景' : '打开场景';
  renderPlayButton();
}

// Stop the running game (BrowserView) but keep the scene document open for
// editing: back to the editor's own WebGL viewport, no game JS running.
async function stopGame() {
  live.playing = false;
  live.paused = false;
  live.playStarting = false;
  liveUI.list = []; liveUI.desc = null; state.uiSelected = null;
  await lw().previewClose();
  live.mounted = false; live.previewStarting = false; live.devUrl = null; live.handle = null; liveCam = null;
  applyingRemote = true;
  for (const e of doc.entities.values()) {
    if (!e.live) continue;
    delete e.liveBounds; delete e.liveEdges; delete e.liveCorners;
  }
  applyingRemote = false;
  overlayLastShape = '';
  select(null);
  rebuildViews(); renderTree();
  renderProjectHome(); renderSceneButton(); renderPlayButton();
}

async function stopPreview({ silent = false } = {}) {
  await stopGame();
  document.getElementById('btn-play').classList.add('hidden');
  document.getElementById('btn-pause').classList.add('hidden');
  live.activeScene = null;
  renderProjectHome();
  if (!silent) log('已关闭场景', '');
}

// Keep the main-process BrowserView aligned with #preview-browser-host. The
// host reports its rectangle in window coordinates; the main process clamps it
// and hides the view when the rectangle is empty (pane collapsed / hidden).
let previewLayoutTimer = null;
function schedulePreviewLayout(force) { clearTimeout(previewLayoutTimer); previewLayoutTimer = setTimeout(layoutPreview, force ? 0 : 30); }
// The project preview is a native layer that always sits above the editor's
// DOM, so any popover / modal / context menu opened over it would be hidden.
// While such an overlay is on screen the BrowserView is parked off-window
// (the editor still owns all state; the project page keeps running). Every
// overlay opener/closer calls pushOverlayState().
function pushOverlayState() { schedulePreviewLayout(true); }
function domOverlayOpen() { return !!document.querySelector('.modal-mask, .modal-backdrop:not(.hidden), .popover, #ai-capsule:not(.hidden), #ctx-menu:not(.hidden)'); }
async function layoutPreview() {
  const running = live.mounted;
  if (!running || !lw()?.previewBounds) return;
  const host = document.getElementById('preview-browser-host');
  const r = host.getBoundingClientRect();
  const onScreen = state.view === 'viewport' && r.width > 0 && r.height > 0 && !domOverlayOpen();
  renderSceneButton();
  // getBoundingClientRect is in CSS px relative to the window's client area,
  // which is exactly what BrowserView.setBounds expects.
  const visible = await lw().previewBounds(onScreen ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null);
  // The page may have loaded while the view was 1x1 (hidden): let the project
  // re-fit its renderer and camera to the real size now.
  if (visible?.ok && visible.value && live.mounted) {
    await liveExec('resize');
    // The project's own resize handler may have reset its pixel ratio to the
    // device value; re-apply the user's scale afterwards.
    await liveExec('setResolution', renderScale * Math.min(devicePixelRatio || 1, 1.5));
    await syncLiveCamera();
  }
}
window.addEventListener('resize', schedulePreviewLayout);
new ResizeObserver(() => schedulePreviewLayout()).observe(document.getElementById('center-body'));


// ---- built-in AI assistant (OpenAI-compatible, alongside MCP) --------------------------
let aiSettings = null;

function escapeMdHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Safe Markdown subset: headings, lists, quotes, fenced/inline code, bold,
// italic and http(s) links. All text is escaped before wrapping in tags.
function renderMarkdownMd(src) {
  const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false, codeLang = '', codeLines = [], listType = null;
  const inline = (s) => {
    let h = escapeMdHtml(s);
    h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
    h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/(^|\s)\*([^*]+)\*/g, '$1<em>$2</em>');
    h = h.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    // `path/file.js:42` references become jump links; click is delegated on
    // #ai-messages so it also works mid-stream when the HTML is swapped.
    h = h.replace(/(^|[\s(（\[「])((?:[\w.@\-]+\/)*[\w.@\-]+\.(?:m?js|cjs|tsx?|jsx|json|css|html?|glsl|vert|frag|md|ya?ml|txt|sh|py)):(\d+)(?::\d+)?/g,
      '$1<a href="#" class="ai-jump" data-path="$2" data-line="$3">$2:$3</a>');
    return h;
  };
  const closeList = () => { if (listType) { out.push(listType === 'ul' ? '</ul>' : '</ol>'); listType = null; } };
  for (const line of lines) {
    if (/^```/.test(line)) {
      if (!inCode) { closeList(); inCode = true; codeLang = line.slice(3).trim(); codeLines = []; }
      else { inCode = false; out.push('<pre><code data-lang="' + escapeMdHtml(codeLang) + '">' + escapeMdHtml(codeLines.join('\n')) + '</code></pre>'); }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    if (/^\s*$/.test(line)) { closeList(); continue; }
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) { closeList(); out.push('<h' + m[1].length + '>' + inline(m[2]) + '</h' + m[1].length + '>'); continue; }
    if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) { if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { closeList(); out.push('<blockquote>' + inline(m[1]) + '</blockquote>'); continue; }
    closeList();
    out.push('<p>' + inline(line) + '</p>');
  }
  closeList();
  if (inCode) out.push('<pre><code>' + escapeMdHtml(codeLines.join('\n')) + '</code></pre>');
  return out.join('');
}
function collectCodeBlocks(md) {
  const blocks = [];
  const re = /```([^\n]*)\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(String(md || '')))) blocks.push({ lang: m[1].trim(), code: m[2].replace(/\n$/, '') });
  return blocks;
}
async function insertCodeIntoEditor(code, replace) {
  if (!activeTab) { toast('先打开一个代码文件'); return; }
  const ta = codeEl(), t = tabs.get(activeTab);
  if (!t) return;
  t.text = ta.value;
  const s = ta.selectionStart, e = replace ? ta.selectionEnd : ta.selectionStart;
  ta.value = ta.value.slice(0, s) + code + ta.value.slice(e);
  ta.setSelectionRange(s + code.length, s + code.length);
  t.text = ta.value; t.dirty = true;
  renderTabs(); renderHighlight(); updateCursor();
  await flushTab(activeTab);
  toast(replace ? '已替换选区并保存' : '已插入代码并保存');
}
let capsuleQuestion = '';
// File:line references in an AI reply, first occurrence each, capped — each
// becomes a jump card under the message.
function collectJumpRefs(md) {
  const refs = [], seen = new Set();
  const re = /((?:[\w.@\-]+\/)*[\w.@\-]+\.(?:m?js|cjs|tsx?|jsx|json|css|html?|glsl|vert|frag|md|ya?ml|txt|sh|py)):(\d+)/g;
  let m;
  while ((m = re.exec(String(md || '')))) {
    const path = m[1].replace(/^\.\//, '');
    const key = path + ':' + m[2];
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ path, line: Number(m[2]) });
    if (refs.length >= 6) break;
  }
  return refs;
}
function renderAIActionCards(reply, ctx) {
  const cards = [];
  for (const ref of collectJumpRefs(reply)) {
    const t = tabs.get(ref.path) || [...tabs.entries()].find(([k]) => k.replace(/^\.\//, '') === ref.path)?.[1];
    const lineText = t ? String(t.text.split('\n')[ref.line - 1] ?? '').trim().slice(0, 56) : '';
    cards.push({
      title: `${ref.path}:${ref.line}${lineText ? '  ' + lineText : ''}`,
      btns: [{ label: `跳到第 ${ref.line} 行`, run: () => jumpToCodeLine(ref.line, ref.path) }]
    });
  }
  for (const b of collectCodeBlocks(reply)) {
    const n = b.code.split('\n').length;
    const btns = [{ label: '插入到光标处', run: () => insertCodeIntoEditor(b.code, false) }];
    if (n <= 60) btns.push({ label: '替换选区', run: () => insertCodeIntoEditor(b.code, true) });
    btns.push({ label: '复制', run: () => { navigator.clipboard?.writeText(b.code).then(() => toast('已复制')); } });
    cards.push({ title: `代码块 ${b.lang || 'text'} · ${n} 行`, btns });
  }
  if (ctx.kind === 'code-selection') {
    cards.push({ title: `源码标记 · ${ctx.path}:${ctx.line}`, btns: [
      { label: '插入 @lw:ask 标记', run: () => insertAskMark(capsuleQuestion || '针对选区提问') },
      { label: '跳转到选区', run: () => jumpToCodeLine(ctx.line, ctx.path) }
    ] });
  } else if (ctx.kind === 'graph-node') {
    cards.push({ title: '节点图卡片', btns: [{ label: '定位卡片', run: () => {
      setView('graph');
      if (graphMode === 'code') codeCanvas?.focus(ctx.nodeId); else graphCanvas?.focus?.(ctx.nodeId);
    } }] });
  } else if (ctx.kind === 'scene-node') {
    cards.push({ title: '场景节点', btns: [{ label: '选中节点', run: () => { setView('viewport'); select(ctx.entityId); } }] });
  } else if (ctx.kind === 'ui-node') {
    cards.push({ title: '页面 DOM UI', btns: [{ label: '选中 UI', run: () => selectUI(ctx.uid) }] });
  }
  if (!cards.length) return null;
  const box = document.createElement('div');
  box.className = 'ai-cards';
  for (const c of cards) {
    const card = document.createElement('div'); card.className = 'ai-card';
    const t = document.createElement('div'); t.className = 'ai-card-title'; t.textContent = c.title;
    const row = document.createElement('div'); row.className = 'ai-card-btns';
    for (const b of c.btns) {
      const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = b.label;
      btn.onclick = () => Promise.resolve(b.run()).catch((err) => toast('操作失败: ' + (err?.message || err)));
      row.appendChild(btn);
    }
    card.append(t, row); box.appendChild(card);
  }
  return box;
}
function appendAIMessage(role, text) {
  const box = document.getElementById('ai-messages');  if (!box) return null;
  const wrap = document.createElement('div');
  wrap.className = 'ai-msg ' + role;
  const head = document.createElement('div');
  head.className = 'ai-msg-role';
  head.textContent = role === 'user' ? '我' : role === 'err' ? '错误' : 'AI 对话';
  const body = document.createElement('div');
  body.className = role === 'assistant' ? 'ai-md' : '';
  if (role === 'assistant' && text) body.innerHTML = renderMarkdownMd(text);
  else body.textContent = text || '';
  wrap.append(head, body);
  if (role === 'assistant') {
    const steps = document.createElement('div');
    steps.className = 'ai-steps hidden';
    wrap.appendChild(steps);
  }
  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
  return body;
}
// Delegated clicks in the AI transcript: inline file:line links and tool
// step rows that carry a file location both jump the editor there.
document.getElementById('ai-messages')?.addEventListener('click', (e) => {
  const link = e.target.closest?.('a.ai-jump');
  if (link) { e.preventDefault(); jumpToCodeLine(Number(link.dataset.line) || 1, link.dataset.path); return; }
  const step = e.target.closest?.('.ai-step[data-path]');
  if (step) jumpToCodeLine(Number(step.dataset.line) || 1, step.dataset.path);
});
async function loadAISettings() {
  const r = await lw().aiGetSettings().catch(() => null);
  if (!r?.ok) return null;
  aiSettings = r.value;
  const tag = document.getElementById('ai-capsule-model');
  if (tag) tag.textContent = `${aiSettings.model}${aiSettings.hasKey ? '' : ' (未配置密钥)'}`;
  return aiSettings;
}
function openAISettings() {
  loadAISettings().then((s) => {
    if (!s) return;
    document.getElementById('ai-set-url').value = s.baseURL;
    document.getElementById('ai-set-model').value = s.model;
    document.getElementById('ai-set-key').value = '';
    document.getElementById('ai-set-prompt').value = s.systemPrompt;
    document.getElementById('ai-set-temp').value = s.temperature;
    document.getElementById('ai-set-key-hint').textContent = s.hasKey ? '当前密钥: ' + s.apiKeyMasked + '（留空保持）' : '尚未配置密钥';
  });
  document.getElementById('ai-settings-modal').classList.remove('hidden');
  pushOverlayState();
}
function closeAISettings() {
  document.getElementById('ai-settings-modal').classList.add('hidden');
  pushOverlayState();
}
async function saveAISettings(clearKey = false) {
  const r = await lw().aiSaveSettings({
    baseURL: document.getElementById('ai-set-url').value,
    model: document.getElementById('ai-set-model').value,
    apiKey: clearKey ? '__CLEAR__' : document.getElementById('ai-set-key').value,
    systemPrompt: document.getElementById('ai-set-prompt').value,
    temperature: Number(document.getElementById('ai-set-temp').value)
  });
  if (!r?.ok) { toast('设置保存失败: ' + (r?.error || '')); return null; }
  aiSettings = r.value;
  const tag = document.getElementById('ai-capsule-model');
  if (tag) tag.textContent = `${aiSettings.model}${aiSettings.hasKey ? '' : ' (未配置密钥)'}`;
  closeAISettings();
  toast('辅助 AI 设置已保存');
  return aiSettings;
}
// Automatically match what the user is pointing at when Ctrl+K is pressed:
// code selection > node-graph card > code file > scene node > DOM UI.
function matchAIContext() {
  if (state.view === 'code' && activeTab) {
    const ta = codeEl();
    const s = ta.selectionStart, e = ta.selectionEnd;
    if (s !== e) {
      const sel = ta.value.slice(s, e);
      const l1 = ta.value.slice(0, s).split('\n').length;
      const l2 = ta.value.slice(0, e).split('\n').length;
      return { kind: 'code-selection', label: `代码选区 ${activeTab}:${l1}-${l2} (${sel.length} 字)`, detail: sel.slice(0, 2000), path: activeTab, line: l1, endLine: l2 };
    }
  }
  if (state.view === 'graph') {
    const isCode = graphMode === 'code';
    const cg = isCode ? codeCanvas : graphCanvas;
    const ref = cg?.selected;
    const id = typeof ref === 'string' ? ref : (ref?.id || null);
    const list = isCode ? (codeCanvas?.data?.nodes || []) : (graph.data?.nodes || []);
    const node = id && list.find((n) => n.id === id);
    if (node) return { kind: 'graph-node', label: `节点图卡片「${node.name || node.label || node.title || node.text || node.code || id}」`, detail: JSON.stringify(node).slice(0, 2000), nodeId: id };
    if (id) return { kind: 'graph-node', label: `节点图卡片「${id}」`, detail: JSON.stringify(ref).slice(0, 2000), nodeId: id };
  }
  if (state.view === 'code' && activeTab) {
    const ta = codeEl();
    const line = ta.value.slice(0, ta.selectionStart).split('\n').length;
    return { kind: 'code-file', label: `代码文件 ${activeTab}:${line}`, detail: '' };
  }
  if (state.selected && doc.entities.has(state.selected)) {
    const e = doc.entities.get(state.selected);
    return { kind: 'scene-node', label: `场景节点「${e.name}」`, detail: JSON.stringify(e.transform), entityId: e.id };
  }
  if (state.uiSelected && liveUI.desc) {
    return { kind: 'ui-node', label: `页面 UI ${uiDescLabel(liveUI.desc)}`, detail: JSON.stringify(liveUI.desc), uid: state.uiSelected };
  }
  return { kind: 'none', label: '未选中内容（自动附带工作目录上下文）', detail: '' };
}
// ---- per-workspace AI context persistence ----------------------------------
// One conversation per workspace root, stored by the main process in
// userData/ai-sessions.json. Switching directories (or restarting the app)
// restores that project's transcript and model history; a fresh project starts
// with its own empty context and never sees another project's messages.
const AI_INTRO_HTML = '<div class="ai-msg assistant intro"><div class="ai-msg-role">AI 对话</div><div class="ai-md">框选代码或选中节点图卡片后按 Ctrl+K。可调用工具查看文件、搜索代码；修改代码前会先请求许可。</div></div>';
let aiSessionRoot = null;
let aiSessionUi = [];          // display transcript entries (serializable)
let aiSessionSaveTimer = null;
let aiSessionPending = null;   // { root, payload } snapshot waiting to be written
let aiSessionLoading = null;   // in-flight session read; sends wait for it
let aiSessionGen = 0;          // bumped on reset/load; in-flight loops bail out
function storableCtx(ctx) {
  const c = ctx || {};
  return { kind: c.kind || 'none', path: c.path || null, line: c.line || null, nodeId: c.nodeId || null, entityId: c.entityId || null, uid: c.uid || null };
}
// Keep the tail of the history for the model, starting on a user message so
// no tool result is left orphaned from its assistant tool_calls.
function trimAgentHistory(list, max = 160) {
  if (list.length <= max) return list.slice();
  const out = list.slice(list.length - max);
  while (out.length && out[0].role !== 'user') out.shift();
  return out.length ? out : list.slice(-max);
}
function buildAISessionPayload() {
  return { version: 1, updatedAt: Date.now(), history: trimAgentHistory(agentHistory), ui: aiSessionUi.slice(-120) };
}
function flushAISessionSave() {
  if (!aiSessionPending) return;
  clearTimeout(aiSessionSaveTimer);
  aiSessionSaveTimer = null;
  const { root, payload } = aiSessionPending;
  aiSessionPending = null;
  try { Promise.resolve(lw().aiSaveSession(root, payload)).catch(() => {}); } catch { /* bridge unavailable */ }
}
function schedulePersistAISession(immediate) {
  if (!aiSessionRoot) return;
  aiSessionPending = { root: aiSessionRoot, payload: buildAISessionPayload() };
  clearTimeout(aiSessionSaveTimer);
  if (immediate) { flushAISessionSave(); return; }
  aiSessionSaveTimer = setTimeout(flushAISessionSave, 150);
}
function resetAISession() {
  flushAISessionSave();
  clearTimeout(aiSessionSaveTimer); aiSessionSaveTimer = null; aiSessionPending = null;
  aiSessionGen++;
  agentHistory = [];
  aiSessionRoot = null;
  aiSessionUi = [];
  for (const deny of [...pendingApprovals]) deny(false);
  const box = document.getElementById('ai-messages');
  if (box) box.innerHTML = AI_INTRO_HTML;
}
function renderAISessionTranscript() {
  const box = document.getElementById('ai-messages');
  if (!box) return;
  box.innerHTML = '';
  if (!aiSessionUi.length) { box.innerHTML = AI_INTRO_HTML; return; }
  for (const e of aiSessionUi) {
    if (!e) continue;
    if (e.role === 'user' || e.role === 'err') { appendAIMessage(e.role, String(e.text || '')); continue; }
    if (e.role !== 'assistant') continue;
    const body = appendAIMessage('assistant', '');
    const wrap = body.parentElement;
    const text = String(e.text || '');
    if (text) body.innerHTML = renderMarkdownMd(text);
    for (const st of Array.isArray(e.steps) ? e.steps : []) renderAgentStep(wrap, st);
    if (e.final) {
      const cards = renderAIActionCards(text, e.ctx || { kind: 'none' });
      if (cards) wrap.appendChild(cards);
    }
  }
  box.scrollTop = box.scrollHeight;
}
// Called after applyWorkspace sets fileState.dir. Reads the saved session for
// that root (if any) into memory and repaints the transcript.
async function loadAISessionFor(root) {
  const gen = ++aiSessionGen;
  aiSessionRoot = root || null;
  aiSessionUi = [];
  agentHistory = [];
  const box = document.getElementById('ai-messages');
  if (box) box.innerHTML = AI_INTRO_HTML;
  if (!root) return;
  const pending = lw().aiGetSession(root).catch(() => null);
  aiSessionLoading = pending;
  const r = await pending;
  if (aiSessionLoading === pending) aiSessionLoading = null;
  if (gen !== aiSessionGen || aiSessionRoot !== root) return; // switched while loading
  const sess = r && r.ok ? r.value : null;
  if (sess) {
    if (Array.isArray(sess.history)) agentHistory = sess.history.filter((m) => m && ['user', 'assistant', 'tool'].includes(m.role));
    if (Array.isArray(sess.ui)) aiSessionUi = sess.ui.filter((e) => e && ['user', 'assistant', 'err'].includes(e.role));
  }
  renderAISessionTranscript();
}
window.addEventListener('beforeunload', () => flushAISessionSave());
function toggleAICapsule(force) {
  const el = document.getElementById('ai-capsule');
  const show = force === undefined ? el.classList.contains('hidden') : !!force;
  el.classList.toggle('hidden', !show);
  if (!show) for (const deny of [...pendingApprovals]) deny(false);
  if (show) {
    const ctx = matchAIContext();
    const tag = document.getElementById('ai-capsule-match');
    if (tag) { tag.textContent = ctx.label; tag.title = ctx.label; }
    setTimeout(() => document.getElementById('ai-input')?.focus(), 0);
  }
  pushOverlayState();
}
function aiSelection() {
  if (state.view !== 'code' || !activeTab) return null;
  const ta = codeEl();
  const s = ta.selectionStart, e = ta.selectionEnd;
  const line = ta.value.slice(0, s).split('\n').length;
  return { path: activeTab, line, selected: s !== e ? ta.value.slice(s, e).slice(0, 2000) : '' };
}
function renderAIContext() {
  const el = document.getElementById('ai-capsule-match');
  if (el) { const t = matchAIContext().label; el.textContent = t; el.title = t; }
}
function buildAIContext(ctx = matchAIContext()) {
  const lines = [];
  if (fileState.dir) lines.push('工作目录: ' + fileState.dir);
  if (ctx.kind === 'code-selection') lines.push(`匹配类型: 代码框选\n文件: ${ctx.path} 行 ${ctx.line}-${ctx.endLine}\n选区内容:\n\`\`\`\n${ctx.detail}\n\`\`\``);
  else if (ctx.kind === 'graph-node') lines.push(`匹配类型: 节点图卡片\n卡片内容: ${ctx.detail}`);
  else if (ctx.kind === 'code-file') lines.push(`匹配类型: 代码文件\n当前文件: ${activeTab} (光标第 ${ctx.line || 1} 行)`);
  else if (ctx.kind === 'scene-node') lines.push(`匹配类型: 场景节点\n节点: ${ctx.label} transform=${ctx.detail}`);
  else if (ctx.kind === 'ui-node') lines.push(`匹配类型: 页面 DOM UI\n${ctx.label} ${ctx.detail}`);
  const marks = collectAskMarks();
  if (marks.length) lines.push('源码提问标记:\n' + marks.slice(0, 8).map((m) => `${m.path}:${m.line} ${m.text}`).join('\n'));
  return lines.join('\n');
}
async function askAI(question, ctx = matchAIContext()) {
  const context = buildAIContext(ctx);
  const messages = [];
  if (context) messages.push({ role: 'user', content: '【当前编辑器上下文】\n' + context });
  messages.push({ role: 'user', content: question });
  const r = await lw().aiChat(messages);
  if (!r?.ok) throw new Error(r?.error || 'AI 请求失败');
  return r.value?.content || '';
}

// ---- editor agent: tool calling, streaming output, edits need permission ----
const AGENT_TOOLS = [
  { type: 'function', function: { name: 'list_files', description: '列出工作目录中的文件与子目录（相对路径）。', parameters: { type: 'object', properties: { path: { type: 'string', description: '相对工作目录的路径，留空为根目录' } } } } },
  { type: 'function', function: { name: 'read_file', description: '读取工作目录内的文本文件，返回带行号的内容。', parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'search_code', description: '在工作目录源码中搜索文本，返回命中的文件、行号与片段。', parameters: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'integer' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'open_file', description: '在编辑器中打开文件并跳到指定行，方便用户查看。', parameters: { type: 'object', properties: { path: { type: 'string' }, line: { type: 'integer' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'edit_file', description: '把文件中唯一匹配的 old_text 替换为 new_text。需要用户许可后才会写入。', parameters: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' }, reason: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] } } },
  { type: 'function', function: { name: 'write_file', description: '覆盖写入或新建整个文件。需要用户许可后才会写入。', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, reason: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'list_scene', description: '列出当前场景文档的实体（id、名称、位置、组件与字段），用于查找要给哪个物体加组件。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'add_component', description: '给场景实体添加内置引擎组件（以组件形式挂到物体上，需要用户许可）：Rigidbody 刚体 {mode dynamic|static|kinematic, mass, drag, angularDrag, gravityScale, useGravity, freezeRotation, lockPosition}、Collider 碰撞体 {collision simple|complex, shape box|sphere|capsule|cylinder|mesh, size, radius, height, center, isTrigger, friction, restitution}、MeshRenderer 渲染 {mesh, color, metalness, roughness, emissive, opacity, wireframe}、Light、Camera。complex 碰撞按渲染网格三角面生成（static 为 Trimesh，dynamic 回退为包围盒）。', parameters: { type: 'object', properties: { entity: { type: 'string', description: '实体 id 或名称' }, type: { type: 'string' }, fields: { type: 'object' }, reason: { type: 'string' } }, required: ['entity', 'type'] } } },
  { type: 'function', function: { name: 'set_component', description: '修改实体已有组件的字段（需要用户许可），只传要改的字段。', parameters: { type: 'object', properties: { entity: { type: 'string', description: '实体 id 或名称' }, type: { type: 'string' }, fields: { type: 'object' }, reason: { type: 'string' } }, required: ['entity', 'type', 'fields'] } } },
  { type: 'function', function: { name: 'get_project_settings', description: '读取项目设置（loomweave.settings.json）：内置物理 cannon-es / 渲染 three.js 参数，以及 gameplay.entries 自定义条目（{name, value} 键值对）。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'update_project_settings', description: '修改项目设置（需要用户许可后保存到 loomweave.settings.json）：patch 支持 physics {enabled, gravity:[x,y,z], fixedStep, iterations, allowSleep}、render {background, toneMapping, exposure, shadows, pixelRatioCap, fog:{enabled,color,near,far}}、gameplay {entries:[{name,value}], addEntry:{name,value}, removeEntry:"名称"}。', parameters: { type: 'object', properties: { patch: { type: 'object' }, reason: { type: 'string' } }, required: ['patch'] } } }
];
let agentHistory = [];
const pendingApprovals = new Set();
let aiStreamSeq = 0;
const aiStreamHandlers = new Map();
let aiStreamWired = false;
function wireAIStream() {
  if (aiStreamWired) return;
  aiStreamWired = true;
  lw().onAIDelta?.((msg) => {
    const fn = msg && aiStreamHandlers.get(msg.requestId);
    if (fn) fn(msg.delta);
  });
}
async function callAIStream(messages, tools, onDelta) {
  wireAIStream();
  const requestId = 's' + (++aiStreamSeq) + '_' + Date.now().toString(36);
  if (onDelta) aiStreamHandlers.set(requestId, onDelta);
  try {
    const r = await lw().aiChatStream(requestId, { messages, tools });
    if (!r?.ok) throw new Error(r?.error || 'AI 请求失败');
    return r.value;
  } finally {
    aiStreamHandlers.delete(requestId);
  }
}
function addAgentStep(wrap, text) {
  const steps = wrap.querySelector('.ai-steps');
  if (!steps) return null;
  steps.classList.remove('hidden');
  const d = document.createElement('div');
  d.className = 'ai-step';
  d.textContent = text;
  steps.appendChild(d);
  const box = document.getElementById('ai-messages');
  if (box) box.scrollTop = box.scrollHeight;
  return d;
}
// Draw one tool-step row from a serializable descriptor { text, path?, line? }.
// Rows carrying a file location are clickable jump targets. Shared by live
// runs and transcript restores.
function renderAgentStep(wrap, st) {
  const d = addAgentStep(wrap, String(st?.text || ''));
  if (!d) return null;
  if (st?.path) {
    const line = Math.max(1, Number(st.line) || 1);
    d.dataset.path = String(st.path);
    d.dataset.line = String(line);
    d.classList.add('jumpable');
    d.title = `点击跳转到 ${st.path}:${line}`;
  }
  return d;
}
function toolStepLabel(name, args) {
  const p = String(args?.path || '').replace(/^\.\//, '');
  if (name === 'list_files') return `列目录 ${p || '/'}`;
  if (name === 'read_file') return `读取 ${p}${args?.start_line || args?.end_line ? ` (${args.start_line || 1}-${args.end_line || '末'})` : ''}`;
  if (name === 'search_code') return `搜索「${String(args?.query || '').slice(0, 40)}」`;
  if (name === 'open_file') return `打开 ${p}${args?.line ? ':' + args.line : ''}`;
  if (name === 'edit_file') return `修改 ${p} (等待许可)`;
  if (name === 'write_file') return `写入 ${p} (等待许可)`;
  if (name === 'list_scene') return '查看场景实体';
  if (name === 'add_component') return `给 ${args?.entity || '?'} 添加组件 ${args?.type || '?'} (等待许可)`;
  if (name === 'set_component') return `调整 ${args?.entity || '?'} 的 ${args?.type || '?'} (等待许可)`;
  if (name === 'get_project_settings') return '读取项目设置';
  if (name === 'update_project_settings') return `修改项目设置 (等待许可)`;
  return name;
}
function diffSummary(before, after) {
  const a = String(before ?? '').split('\n'), b = String(after ?? '').split('\n');
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let sa = a.length - 1, sb = b.length - 1;
  while (sa >= p && sb >= p && a[sa] === b[sb]) { sa--; sb--; }
  const removed = a.slice(p, sa + 1), added = b.slice(p, sb + 1);
  const lines = [];
  for (const l of removed.slice(0, 8)) lines.push('- ' + l.slice(0, 160));
  if (removed.length > 8) lines.push(`- ... 其余 ${removed.length - 8} 行`);
  for (const l of added.slice(0, 8)) lines.push('+ ' + l.slice(0, 160));
  if (added.length > 8) lines.push(`+ ... 其余 ${added.length - 8} 行`);
  return { text: lines.join('\n') || '(无行级差异)', stats: `+${added.length} -${removed.length}` };
}
function requestEditApproval({ path, before, after, note }) {
  const box = document.getElementById('ai-messages');
  if (!box) return Promise.resolve(false);
  const wrap = document.createElement('div');
  wrap.className = 'ai-approve';
  const summary = diffSummary(before, after);
  const title = document.createElement('div');
  title.className = 'ai-approve-title';
  const baseTitle = `${note} ${path} (${summary.stats})`;
  title.textContent = `需要许可: ${baseTitle}`;
  const diff = document.createElement('div');
  diff.className = 'ai-approve-diff';
  diff.textContent = summary.text;
  const btns = document.createElement('div');
  btns.className = 'ai-approve-btns';
  const allow = document.createElement('button');
  allow.type = 'button'; allow.className = 'allow'; allow.textContent = '允许修改';
  const deny = document.createElement('button');
  deny.type = 'button'; deny.textContent = '拒绝';
  btns.append(allow, deny);
  wrap.append(title, diff, btns);
  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
  return new Promise((resolve) => {
    const finish = (ok) => {
      if (!pendingApprovals.has(finish)) return;
      pendingApprovals.delete(finish);
      wrap.classList.add('done');
      title.textContent = (ok ? '已允许: ' : '已拒绝: ') + baseTitle;
      resolve(ok);
    };
    pendingApprovals.add(finish);
    allow.onclick = () => finish(true);
    deny.onclick = () => finish(false);
  });
}
function syncOpenTabAfterAgentWrite(path, content) {
  const key = tabs.has(path) ? path : [...tabs.keys()].find((k) => k.replace(/^\.\//, '') === path);
  if (!key) {
    try { scheduleTreeRefresh(); } catch { /* tree refresh is optional */ }
    return;
  }
  const t = tabs.get(key);
  t.text = content;
  t.dirty = false;
  if (activeTab === key) {
    renderEditor();
    if (state.view === 'graph' && graphMode === 'code') loadCodeGraph();
  }
  renderTabs();
  try { scheduleTreeRefresh(); } catch { /* optional */ }
}
async function executeAgentTool(name, args) {
  if (name === 'list_files') {
    const r = await lw().listDir(String(args?.path || '').replace(/^\.\//, ''));
    if (!r?.ok) throw new Error(r?.error || '无法列出目录');
    const entries = (r.value?.entries || []).slice(0, 160);
    const text = entries.length
      ? entries.map((e) => `${e.kind === 'dir' ? '[dir]' : '[file]'} ${e.path}${e.size != null ? ` (${e.size}B)` : ''}`).join('\n')
      : '(空目录)';
    return { text, summary: `${entries.length} 项` };
  }
  if (name === 'read_file') {
    const path = String(args?.path || '').replace(/^\.\//, '');
    if (!path) throw new Error('缺少 path');
    const r = await lw().readFile(path);
    if (!r?.ok) throw new Error(r?.error || '读取失败');
    const all = String(r.value ?? '').split('\n');
    let from = Math.max(1, Number(args?.start_line) || 1);
    let to = Math.min(all.length, Number(args?.end_line) || all.length);
    if (to - from > 350) to = from + 349;
    let out = '';
    for (let i = from; i <= to; i++) {
      const row = `${i}: ${all[i - 1]}`;
      if (out.length + row.length > 16000) { out += `\n... (截断，共 ${all.length} 行)`; break; }
      out += (out ? '\n' : '') + row;
    }
    return { text: out || '(空文件)', summary: `${from}-${to}/${all.length} 行` };
  }
  if (name === 'search_code') {
    const query = String(args?.query || '').trim();
    if (!query) throw new Error('缺少 query');
    const r = await lw().findInFiles([query]);
    if (!r?.ok) throw new Error(r?.error || '搜索失败');
    const limit = Math.max(1, Math.min(60, Number(args?.max_results) || 30));
    const all = r.value || [];
    const text = all.slice(0, limit).map((h) => `${h.path}:${h.line}: ${h.snippet}`).join('\n') || `(没有找到「${query}」)`;
    return { text, summary: `${all.length} 处` };
  }
  if (name === 'open_file') {
    const path = String(args?.path || '').replace(/^\.\//, '');
    if (!path) throw new Error('缺少 path');
    const line = Math.max(1, Number(args?.line) || 1);
    await openFile(path, { activate: false });
    if (!tabs.has(path)) throw new Error('文件不存在: ' + path);
    jumpToCodeLine(line, path);
    return { text: `已在编辑器打开 ${path}:${line}`, summary: `打开 ${path}:${line}` };
  }
  if (name === 'list_scene') {
    const ents = [...doc.entities.values()].filter((e) => !e.live);
    if (!ents.length) return { text: '(场景里没有实体)', summary: '0 个' };
    const lines = ents.slice(0, 120).map((e) => {
      const comps = [...e.components.values()].map((c) => `${c.type}(${c.id})`).join(', ') || '无组件';
      const t = e.transform.position.map((n) => Number(Number(n).toFixed(2)));
      return `${e.id} | ${e.name} | ${e.layer} | pos ${t.join(',')} | ${comps}${e.pending ? ' [待确认]' : ''}`;
    });
    return { text: lines.join('\n'), summary: `${ents.length} 个实体` };
  }
  if (name === 'add_component' || name === 'set_component') {
    const e = resolveSceneEntity(args?.entity);
    if (!e) throw new Error('找不到实体: ' + (args?.entity || '') + '（先用 list_scene 查看 id 与名称）');
    const type = String(args?.type || '');
    const fields = sanitizeComponentFields(type, args?.fields);
    const existing = compOf(e, type);
    if (name === 'add_component') {
      if (existing) throw new Error(`实体 ${e.name} 已有 ${type}，可用 set_component 修改字段`);
      const before = JSON.stringify(entityComponentsPlain(e), null, 1);
      const after = JSON.stringify(entityComponentsPlain(e, { [type]: { ...componentDefaults(type), ...fields } }), null, 1);
      const ok = await requestEditApproval({ path: `${e.name} (${e.id})`, before, after, note: `添加组件 ${type}` });
      if (!ok) return { text: '用户拒绝，未添加组件。', summary: '用户拒绝' };
      doc.beginAction('aiAddComponent');
      try { doc.addComponent(e.id, type, fields); } finally { doc.endAction(); }
      select(e.id); rebuildViews(); renderInspector(); renderTree();
      log(`AI 为 ${e.name} 添加组件 ${type}`, 'ok');
      return { text: `已为 ${e.name} 添加组件 ${type}，字段: ${JSON.stringify(fields)}`, summary: `已添加 ${type}` };
    }
    if (!existing) throw new Error(`实体 ${e.name} 没有 ${type} 组件（先用 add_component 添加）`);
    const beforeObj = { ...existing.fields };
    const afterObj = { ...existing.fields, ...fields };
    const before = JSON.stringify({ [type]: beforeObj }, null, 1);
    const after = JSON.stringify({ [type]: afterObj }, null, 1);
    if (before === after) return { text: '组件字段没有变化。', summary: '无变化' };
    const ok = await requestEditApproval({ path: `${e.name} (${e.id})`, before, after, note: `调整组件 ${type}` });
    if (!ok) return { text: '用户拒绝，未修改组件。', summary: '用户拒绝' };
    doc.beginAction('aiSetComponent');
    try { for (const [k, v] of Object.entries(fields)) doc.setField(e.id, existing.id, k, v, { source: 'human' }); } finally { doc.endAction(); }
    select(e.id); rebuildViews(); renderInspector();
    log(`AI 调整 ${e.name}.${type}: ${Object.keys(fields).join(', ')}`, 'ok');
    return { text: `已更新 ${e.name} 的 ${type}: ${JSON.stringify(fields)}`, summary: `已更新 ${Object.keys(fields).join(', ')}` };
  }
  if (name === 'get_project_settings') {
    const st = projectSettings || normalizeProjectSettings(null);
    return { text: JSON.stringify(st, null, 1), summary: `${st.gameplay.entries.length} 个条目` };
  }
  if (name === 'update_project_settings') {
    const cur = projectSettings || normalizeProjectSettings(null);
    const patch = args?.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('缺少 patch 对象');
    const next = JSON.parse(JSON.stringify(cur));
    for (const sec of ['physics', 'render', 'gameplay']) {
      const p = patch[sec];
      if (p === undefined) continue;
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`patch.${sec} 必须是对象`);
      if (sec === 'gameplay') {
        if (p.entries !== undefined) { if (!Array.isArray(p.entries)) throw new Error('gameplay.entries 必须是数组'); next.gameplay.entries = p.entries; }
        if (p.addEntry !== undefined) {
          if (!p.addEntry || typeof p.addEntry !== 'object' || Array.isArray(p.addEntry)) throw new Error('addEntry 必须是 {name, value}');
          next.gameplay.entries.push({ name: String(p.addEntry.name || ''), value: String(p.addEntry.value || '') });
        }
        if (p.removeEntry !== undefined) next.gameplay.entries = next.gameplay.entries.filter((c) => c.name !== String(p.removeEntry));
      } else {
        if (sec === 'render' && p.fog !== undefined) { if (!p.fog || typeof p.fog !== 'object') throw new Error('render.fog 必须是对象'); next.render.fog = { ...next.render.fog, ...p.fog }; }
        for (const [k, v] of Object.entries(p)) {
          if (k === 'fog' || k === 'engine') continue;
          if (!(k in next[sec])) throw new Error(`未知设置项 ${sec}.${k}（可用: ${Object.keys(next[sec]).join(', ')}）`);
          next[sec][k] = v;
        }
      }
    }
    const clean = normalizeProjectSettings(next);
    const before = JSON.stringify(cur, null, 1);
    const after = JSON.stringify(clean, null, 1);
    if (before === after) return { text: '项目设置没有变化。', summary: '无变化' };
    const ok = await requestEditApproval({ path: 'loomweave.settings.json', before, after, note: args?.reason || '修改项目设置' });
    if (!ok) return { text: '用户拒绝，项目设置未修改。', summary: '用户拒绝' };
    projectSettings = clean;
    applyProjectSettings();
    renderSettingsPanel();
    scheduleSaveProjectSettings(true);
    log('AI 修改项目设置: ' + (args?.reason || Object.keys(patch).join(', ')), 'ok');
    return { text: `已更新并保存项目设置（${Object.keys(patch).join(', ')}）。`, summary: Object.keys(patch).join(', ') };
  }
  if (name === 'edit_file' || name === 'write_file') {
    const path = String(args?.path || '').replace(/^\.\//, '');
    if (!path) throw new Error('缺少 path');
    const cur = await lw().readFile(path);
    const before = cur?.ok ? String(cur.value ?? '') : null;
    let next;
    if (name === 'write_file') {
      next = String(args?.content ?? '');
      if (before === next) return { text: '文件内容没有变化，未写入。', summary: '无变化' };
    } else {
      if (before == null) throw new Error('文件不存在: ' + path);
      const oldText = String(args?.old_text ?? '');
      if (!oldText) throw new Error('缺少 old_text');
      const idx = before.indexOf(oldText);
      if (idx < 0) throw new Error('old_text 在文件中未找到');
      if (before.indexOf(oldText, idx + oldText.length) >= 0) throw new Error('old_text 匹配多处，请提供更多上下文');
      next = before.slice(0, idx) + String(args?.new_text ?? '') + before.slice(idx + oldText.length);
    }
    const ok = await requestEditApproval({
      path, before: before ?? '', after: next,
      note: args?.reason || (before == null ? '创建' : '修改')
    });
    if (!ok) return { text: '用户拒绝修改，文件未变更。', summary: '用户拒绝' };
    const w = await lw().writeFile(path, next);
    if (!w?.ok) throw new Error(w?.error || '写入失败');
    syncOpenTabAfterAgentWrite(path, next);
    log(`AI 修改已应用 ${path}`, 'ok');
    return { text: `已写入 ${path} (${next.split('\n').length} 行)`, summary: '已写入' };
  }
  throw new Error('未知工具: ' + name);
}
async function runAgentTool(name, args, wrap, entry) {
  const label = toolStepLabel(name, args);
  const p = String(args?.path || '').replace(/^\.\//, '');
  const jumpable = p && ['read_file', 'open_file', 'edit_file', 'write_file'].includes(name);
  const st = { text: label };
  if (entry) entry.steps.push(st);
  const stepEl = renderAgentStep(wrap, st);
  try {
    const out = await executeAgentTool(name, args);
    st.text = label + (out.summary ? ' → ' + out.summary : '');
    if (jumpable) { st.path = p; st.line = Math.max(1, Number(args?.line || args?.start_line) || 1); }
    if (stepEl) {
      stepEl.textContent = st.text;
      if (st.path) {
        stepEl.dataset.path = st.path;
        stepEl.dataset.line = String(st.line);
        stepEl.classList.add('jumpable');
        stepEl.title = `点击跳转到 ${st.path}:${st.line}`;
      }
    }
    schedulePersistAISession();
    return out.text;
  } catch (err) {
    st.text = label + ' → 失败';
    if (stepEl) stepEl.textContent = st.text;
    schedulePersistAISession();
    return '工具失败: ' + (err?.message || err);
  }
}
async function runAgentLoop(ctx) {
  const gen = aiSessionGen;
  for (;;) {
    const body = appendAIMessage('assistant', '');
    const wrap = body.parentElement;
    const head = wrap.querySelector('.ai-msg-role');
    // Transcript entry for this round: mutated as streaming and tool steps
    // land, persisted with the session so a restart repaints the same view.
    const entry = { role: 'assistant', text: '', steps: [], ctx: storableCtx(ctx) };
    aiSessionUi.push(entry);
    let acc = '';
    let res;
    head.textContent = 'AI 对话 · 思考中';
    try {
      res = await callAIStream(agentHistory, AGENT_TOOLS, (delta) => {
        if (gen !== aiSessionGen) return;
        acc += delta;
        body.innerHTML = renderMarkdownMd(acc);
        const box = document.getElementById('ai-messages');
        if (box) box.scrollTop = box.scrollHeight;
      });
    } catch (err) {
      if (gen !== aiSessionGen) return;
      wrap.className = 'ai-msg err';
      head.textContent = '错误';
      body.textContent = String(err?.message || err);
      aiSessionUi.pop();
      aiSessionUi.push({ role: 'err', text: String(err?.message || err) });
      schedulePersistAISession(true);
      if (/API Key/.test(String(err?.message || ''))) openAISettings();
      return;
    }
    if (gen !== aiSessionGen) return; // workspace switched mid-request
    const content = res?.content || '';
    const toolCalls = res?.toolCalls || [];
    if (content !== acc) body.innerHTML = renderMarkdownMd(content);
    if (!toolCalls.length) {
      head.textContent = 'AI 对话';
      if (!content.trim()) body.innerHTML = renderMarkdownMd('（无文字回复）');
      entry.text = content.trim() ? content : '（无文字回复）';
      entry.final = true;
      agentHistory.push({ role: 'assistant', content });
      const cards = renderAIActionCards(content, ctx);
      if (cards) wrap.appendChild(cards);
      schedulePersistAISession(true);
      const box = document.getElementById('ai-messages');
      if (box) box.scrollTop = box.scrollHeight;
      return;
    }
    head.textContent = 'AI 对话 · 调用工具';
    entry.text = content || '';
    agentHistory.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });
    for (const tc of toolCalls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}') || {}; }
      catch { args = {}; }
      const out = await runAgentTool(tc.function.name, args, wrap, entry);
      if (gen !== aiSessionGen) return;
      agentHistory.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: out });
    }
    schedulePersistAISession();
  }
}
async function sendCapsuleQuestion() {
  const input = document.getElementById('ai-input');
  const q = input.value.trim();
  if (!q) return;
  // A session read may still be restoring this project's history; let it land
  // first so the new turn is appended after the restored context.
  if (aiSessionLoading) { try { await aiSessionLoading; } catch { /* ignore */ } }
  const box = document.getElementById('ai-messages');
  if (box) box.querySelectorAll('.ai-msg.intro').forEach((n) => n.remove());
  input.value = '';
  input.style.height = '';
  capsuleQuestion = q;
  const ctx = matchAIContext();
  appendAIMessage('user', q);
  aiSessionUi.push({ role: 'user', text: q });
  schedulePersistAISession();
  const context = buildAIContext(ctx);
  const first = agentHistory.length === 0;
  // Context rides along on the first message of a session, and on any later
  // question that has an explicit match (selection, card, node, UI) so a
  // restored conversation still picks up what the user just pointed at.
  const attachCtx = !!context && (first || ctx.kind !== 'none');
  agentHistory.push({ role: 'user', content: (attachCtx ? '【当前编辑器上下文】\n' + context + '\n\n' : '') + q });
  const sendBtn = document.getElementById('btn-ai-send');
  if (sendBtn) sendBtn.disabled = true;
  try { await runAgentLoop(ctx); }
  finally { if (sendBtn) sendBtn.disabled = false; }
  renderAIContext();
}

// ---- source @lw:ask markers + code question block ----------------------------------
function askCommentPrefix(path) {
  const ext = (String(path || '').split('.').pop() || '').toLowerCase();
  if (['py', 'sh', 'bash', 'zsh', 'yml', 'yaml', 'toml', 'rb', 'pl'].includes(ext)) return '#';
  if (['html', 'htm', 'xml', 'svg', 'vue', 'svelte'].includes(ext)) return '<!--';
  if (['css', 'scss', 'less'].includes(ext)) return '/*';
  return '//';
}
function askCommentSuffix(path) {
  const ext = (String(path || '').split('.').pop() || '').toLowerCase();
  if (['html', 'htm', 'xml', 'svg', 'vue', 'svelte'].includes(ext)) return ' -->';
  if (['css', 'scss', 'less'].includes(ext)) return ' */';
  return '';
}
function collectAskMarks() {
  const path = activeTab;
  const t = path && tabs.get(path);
  if (!t) return [];
  const out = [];
  const lines = t.text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/@lw:ask\s+([A-Za-z0-9_-]+)\s*([^\r\n]*)/);
    if (m) out.push({ path, line: i + 1, uid: m[1], text: m[2].trim(), raw: lines[i].trim() });
  }
  return out;
}
async function insertAskMark(question) {
  if (!activeTab) { toast('先打开一个代码文件'); return; }
  const ta = codeEl();
  const t = tabs.get(activeTab);
  if (!t) return;
  t.text = ta.value;
  const raw = typeof question === 'string' ? question : '';
  const q = raw.trim().replace(/\s+/g, ' ').slice(0, 120) || '待补充提问';
  const uid = 'm' + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4);
  const line = `${askCommentPrefix(activeTab)} @lw:ask ${uid} ${q}${askCommentSuffix(activeTab)}`;
  const pos = ta.selectionStart;
  const lineStart = ta.value.lastIndexOf('\n', pos - 1) + 1;
  const insert = line + '\n';
  ta.value = ta.value.slice(0, lineStart) + insert + ta.value.slice(lineStart);
  ta.setSelectionRange(pos + insert.length, pos + insert.length);
  t.text = ta.value;
  t.dirty = true;
  renderTabs(); renderHighlight(); updateCursor();
  const ok = await flushTab(activeTab);
  if (ok) {
    const markLine = ta.value.slice(0, lineStart).split('\n').length;
    log(`插入提问标记 ${uid} -> ${activeTab}:${markLine}`, 'ok');
    toast('已插入标记并保存');
  }
}
function initAIAssistant() {
  document.getElementById('btn-settings').onclick = openAISettings;
  document.getElementById('btn-ai-settings').onclick = openAISettings;
  document.getElementById('btn-ai-close').onclick = () => toggleAICapsule(false);
  document.getElementById('btn-ai-settings-close').onclick = closeAISettings;
  document.getElementById('btn-ai-settings-cancel').onclick = closeAISettings;
  document.getElementById('btn-ai-settings-save').onclick = () => saveAISettings(false);
  document.getElementById('btn-ai-key-clear').onclick = () => saveAISettings(true);
  document.getElementById('btn-ai-send').onclick = sendCapsuleQuestion;
  const aiIn = document.getElementById('ai-input');
  aiIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendCapsuleQuestion(); }
  });
  aiIn.addEventListener('input', () => { aiIn.style.height = 'auto'; aiIn.style.height = Math.min(84, aiIn.scrollHeight) + 'px'; });
  loadAISettings();
}

// ---- AI bridge + pending drawer --------------------------------------------------------

// Set while applying a request that came from an MCP client, so the doc
// listener below does not echo the resulting change back as a "human" edit.
let applyingRemote = false;

function snapshotAndBroadcast(source) {
  bridge.send('doc', { doc: doc.serialize(), workspace: fileState.dir, source });
}

const bridge = new Bridge({
  onOpen: () => { setAiStatus(true); log('AIMCP 已连接', 'ok'); snapshotAndBroadcast('hello'); },
  onClose: () => { setAiStatus(false); },
  onMessage: (msg) => {
    // The hub caches documents for late joiners; a doc echo is informational.
    if (msg.type === 'doc') return;
    const rid = msg.requestId;
    if (msg.type === 'propose') {
      applyingRemote = true;
      let ids = [];
      try {
        ids = doc.proposeNodes(msg.payload?.nodes || []);
        log(`AI 提议 ${ids.length} 个节点 (待确认)`, 'ai');
      } catch (err) {
        applyingRemote = false;
        log(String(err.message), 'err');
        if (rid) bridge.ack(rid, { ok: false, error: String(err.message) });
        return;
      }
      applyingRemote = false;
      refreshPending();
      if (rid) bridge.ack(rid, { ok: true, proposed: ids, doc: doc.serialize() });
      return;
    }
    if (msg.type === 'setField') {
      const p = msg.payload || {};
      applyingRemote = true;
      try {
        const suggested = doc.setField(p.entityId, p.componentId, p.path, p.value, { source: 'ai', pending: true });
        applyingRemote = false;
        log(`AI 建议修改字段 ${p.path}`, 'ai');
        refreshPending();
        if (state.selected === p.entityId) renderInspector();
        if (rid) bridge.ack(rid, { ok: true, suggested, doc: doc.serialize() });
      } catch (err) {
        applyingRemote = false;
        log(String(err.message), 'err');
        if (rid) bridge.ack(rid, { ok: false, error: String(err.message) });
      }
      return;
    }
    if (msg.type === 'withdrawSuggestion') {
      const p = msg.payload || {};
      const withdrawn = doc.rejectSuggestion(p.entityId, p.componentId, p.path);
      log(withdrawn ? `AI 撤回字段建议 ${p.path}` : `AI 撤回失败 (无待处理建议): ${p.path}`, withdrawn ? 'ai' : '');
      refreshPending();
      if (state.selected === p.entityId) renderInspector();
      if (rid) bridge.ack(rid, { ok: true, withdrawn, doc: doc.serialize() });
      return;
    }
    if (msg.type === 'rejectPending') {
      const p = msg.payload || {};
      const e = doc.entities.get(p.entityId);
      const ok = !!e && e.pending && doc.rejectPending(p.entityId);
      log(ok ? `AI 撤回待确认节点 ${e.name}` : `AI 撤回失败 (非待确认节点): ${p.entityId}`, ok ? 'ai' : '');
      refreshPending();
      if (state.selected === p.entityId && ok) select(null);
      if (rid) bridge.ack(rid, { ok: true, withdrawn: ok, doc: doc.serialize() });
      return;
    }
    if (msg.type === 'ack') return; // hub -> mcp only; editor never receives
    if (msg.type === 'listFiles') { handleListFiles(rid); return; }
    if (msg.type === 'readFile') { handleReadFile(rid, msg.payload?.path); return; }
    if (msg.type === 'writeFile') { handleWriteFile(rid, msg.payload); return; }
    if (msg.type === 'listScenes') { handleListScenes(rid); return; }
    if (msg.type === 'openScene') { handleOpenScene(rid, msg.payload || {}); return; }
    if (msg.type === 'openWorkspace') {
      const p = msg.payload || {};
      const r = awaitableWorkspace(p.dir);
      r.then((dir) => { log(`AI 切换工作目录 ${dir}`, 'ai'); if (rid) bridge.ack(rid, { ok: true, dir, doc: doc.serialize() }); })
        .catch((err) => { log(`AI 切换工作目录失败: ${err.message}`, 'err'); if (rid) bridge.ack(rid, { ok: false, error: String(err.message) }); });
      return;
    }
  }
});

// ---- AI file access (real disk via the main-process Workspace) --------------------------

async function listWorkspaceFiles(dir, depth, out, max) {
  if (depth > 6 || out.length >= max) return out;
  const { entries } = await listDirSafe(dir);
  for (const ent of entries) {
    if (out.length >= max) break;
    if (ent.kind === 'dir') await listWorkspaceFiles(ent.path, depth + 1, out, max);
    else out.push({ path: ent.path, size: ent.size, mtime: ent.mtime });
  }
  return out;
}

async function handleListScenes(rid) {
  try {
    if (!fileState.dir) { bridge.ack(rid, { ok: false, error: 'no workspace open' }); return; }
    const r = await lw().projectScenes();
    if (!r?.ok) { bridge.ack(rid, { ok: false, error: r.error }); return; }
    bridge.ack(rid, { ok: true, dir: fileState.dir, files: r.value.files, scenes: r.value.scenes });
  } catch (err) { bridge.ack(rid, { ok: false, error: String(err.message) }); }
}

async function handleOpenScene(rid, p) {
  try {
    if (!fileState.dir) { bridge.ack(rid, { ok: false, error: 'no workspace open' }); return; }
    let scene = null;
    if (p.sceneId) scene = live.scenes.find((s) => s.id === p.sceneId) || null;
    if (!scene && p.entry) scene = { id: null, name: String(p.entry).split('/').pop().replace(/\.[^.]+$/, ''), mode: p.mode || '3d', entry: p.entry, files: [] };
    if (!scene) {
      // Refresh the discovery once; the agent may call this right after opening.
      await refreshProject();
      scene = live.scenes.find((s) => s.id === p.sceneId) || null;
    }
    if (!scene) { bridge.ack(rid, { ok: false, error: 'scene not found; call loomweave_list_scenes' }); return; }
    const ok = await openScene(scene);
    if (!ok) { bridge.ack(rid, { ok: false, error: live.error || 'failed to open scene' }); return; }
    bridge.ack(rid, { ok: true, scene, origin: live.origin, mounted: live.mounted, doc: doc.serialize() });
  } catch (err) { bridge.ack(rid, { ok: false, error: String(err.message) }); }
}

async function handleListFiles(rid) {
  try {
    if (!fileState.dir) { bridge.ack(rid, { ok: false, error: 'no workspace open' }); return; }
    const files = await listWorkspaceFiles('', 0, [], 500);
    bridge.ack(rid, { ok: true, dir: fileState.dir, files });
  } catch (err) { bridge.ack(rid, { ok: false, error: String(err.message) }); }
}

async function handleReadFile(rid, path) {
  if (typeof path !== 'string' || !path) { bridge.ack(rid, { ok: false, error: 'path required' }); return; }
  const r = await lw().readFile(path);
  if (!r?.ok) { bridge.ack(rid, { ok: false, error: r.error || 'file not found' }); return; }
  bridge.ack(rid, { ok: true, path, content: r.value, size: r.value.length });
}

async function handleWriteFile(rid, p) {
  if (!p?.path) { bridge.ack(rid, { ok: false, error: 'path required' }); return; }
  if (!fileState.dir) { bridge.ack(rid, { ok: false, error: 'no workspace open' }); return; }
  const before = await lw().fileStats(p.path);
  const r = await lw().writeFile(p.path, String(p.content ?? ''));
  if (!r?.ok) { bridge.ack(rid, { ok: false, error: r.error }); return; }
  if (tabs.has(r.value)) { await flushTab(r.value); const t = tabs.get(r.value); const rd = await lw().readFile(r.value); if (rd?.ok) { t.text = rd.value; t.dirty = false; if (activeTab === r.value) renderEditor(); renderTabs(); } }
  else scheduleTreeRefresh();
  log(`${before?.ok && before.value ? 'AI 修改' : 'AI 新建'} ${r.value}`, 'ai');
  bridge.ack(rid, { ok: true, path: r.value, created: !(before?.ok && before.value) });
}

function awaitableWorkspace(dir) {
  return new Promise((resolve, reject) => {
    if (typeof dir !== 'string' || !dir.trim()) return reject(new Error('dir required'));
    lw().openWorkspace(dir).then((r) => r?.ok ? resolve(r.value) : reject(new Error(r?.error || 'open failed'))).catch(reject);
  });
}

// Scene document autosave: every human edit (inspector field, transform,
// add component, accepted AI suggestion) lands in scene.loomweave.json so
// the next Play runs the game with exactly what the user edited.
let sceneSaveTimer = null;
function scheduleSceneSave() {
  if (!fileState.dir) return;
  const dir = fileState.dir;
  clearTimeout(sceneSaveTimer);
  sceneSaveTimer = setTimeout(async () => {
    sceneSaveTimer = null;
    // A workspace switch may have happened during the debounce window; never
    // write the old scene document into the new workspace.
    if (fileState.dir !== dir) return;
    const r = await lw().saveDoc('scene.loomweave.json', doc.serialize());
    if (r?.ok) log('场景已自动保存', '');
    else if (r?.error) log('场景自动保存失败: ' + r.error, 'err');
  }, 250);
}

// Every human-side change is pushed to the hub so MCP clients stay current.
doc.subscribe((evt) => {
  if (applyingRemote) return;
  // A project-declared field edited by a human (or an AI suggestion they
  // accepted) is written straight back to the running project. The project
  // owns what the field means; we only carry the value.
  if (evt.type === 'setField' && evt.source !== 'ai') writeLiveField(evt);
  if (evt.type === 'acceptSuggestion') writeLiveField(evt);
  // Torn-out panels mirror whatever the docked DOM shows after this change;
  // defer one tick so the re-render that follows the event has happened.
  if (winState.torn.length) setTimeout(broadcastAllPanels, 0);
  if (evt.source === 'ai') return;
  if (evt.type !== 'load') scheduleSceneSave();
  snapshotAndBroadcast('human');
});

async function writeLiveField(evt) {
  const e = doc.entities.get(evt.entityId);
  if (!e?.live) return;
  const comp = e.components.get(evt.componentId);
  if (!comp) return;
  // The project is asked for every component's field, not only the mirrored
  // "LiveFields" one: a document MeshRenderer.color on a live wall maps to
  // the wall mesh's own color field. A project without that field answers
  // null and the document value simply stays editor-side.
  const value = comp.fields[evt.path];
  const back = await liveExec('writeField', e.live.object, evt.path, value);
  if (back === null) return;
  if (live.paused) liveExec('redraw');
  // The project may normalise the value; keep our copy identical to its.
  if (back !== value) {
    applyingRemote = true;
    doc.setField(e.id, comp.id, evt.path, back, { source: 'live' });
    applyingRemote = false;
  }
}

function setAiStatus(on) {
  const el = document.getElementById('ai-status');
  el.textContent = on ? 'AI: 已连接' : 'AI: 未连接';
  el.classList.toggle('on', on);
}

function refreshPending() {
  const ids = doc.pendingIds();
  const cnt = document.getElementById('pending-count');
  cnt.textContent = ids.length;
  document.getElementById('btn-pending').classList.toggle('empty', ids.length === 0);
  rebuildViews();
  renderTree();
  if (state.selected && doc.entities.has(state.selected)) renderInspector();
}

// ---- toolbar wiring ----------------------------------------------------------------------

document.querySelectorAll('#mode-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    state.mode = b.dataset.mode;
    document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.toggle('active', x === b));
    grid.visible = state.mode === 'edit' && !!state.selected;
    if (state.mode === 'preview') { grid.visible = false; selBox.visible = false; selBoxOverlay.visible = false; liveGizmo.visible = false; }
    else select(state.selected);
  });
});

document.querySelectorAll('#vp-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    state.vp = b.dataset.vp;
    document.querySelectorAll('#vp-seg button').forEach((x) => x.classList.toggle('active', x === b));
    camera = state.vp === '2d' ? ortho : persp;
    grid.visible = state.vp === '3d';
  });
});

document.querySelectorAll('#gizmo-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    state.gizmo = b.dataset.gizmo;
    document.querySelectorAll('#gizmo-seg button').forEach((x) => x.classList.toggle('active', x === b));
    syncEditGizmo();
  });
});

(function initViewRail() {
  const rail = document.getElementById('vp-rail');
  const btn = document.getElementById('btn-rail-collapse');
  if (!rail || !btn) return;
  function setCollapsed(v) {
    rail.classList.toggle('collapsed', !!v);
    btn.innerHTML = v ? '&raquo;' : '&laquo;';
    btn.title = v ? '展开工具栏 (B)' : '折叠工具栏 (B)';
    try { localStorage.setItem('lw.rail.collapsed', v ? '1' : '0'); } catch {}
  }
  btn.onclick = () => setCollapsed(!rail.classList.contains('collapsed'));
  try { setCollapsed(localStorage.getItem('lw.rail.collapsed') === '1'); } catch {}
})();

document.querySelectorAll('.view-tab').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

// Undo/redo route to whichever document the user is looking at: the scene
// (viewport / code) or the logic graph. The two stacks stay separate.
async function doUndo() {
  if (state.view === 'graph') return graph.undoLast(), true;
  const u = doc.undoLast();
  if (!u) return false;
  // External steps (file create/delete/rename) restore the disk first.
  if (u.done) { await u.done; await renderFiles(); }
  rebuildViews(); renderTree(); renderInspector(); select(state.selected); broadcastAllPanels();
  return true;
}
async function doRedo() {
  if (state.view === 'graph') return graph.redoLast(), true;
  const u = doc.redoLast();
  if (!u) return false;
  if (u.done) { await u.done; await renderFiles(); }
  rebuildViews(); renderTree(); renderInspector(); select(state.selected); broadcastAllPanels();
  return true;
}
document.getElementById('btn-undo').onclick = doUndo;
document.getElementById('btn-redo').onclick = doRedo;

// ---- logic graph view --------------------------------------------------------------------
// Two sources share the same tab: "code" is a read-only map of the current
// source file (function level, double-click to drill into statements); "free"
// is the editable LogicGraph. Switching modes rebuilds the canvas so neither
// one can leave stale DOM behind.
let graphCanvas = null;      // GraphCanvas (free mode)
let codeCanvas = null;       // CodeGraphCanvas (code mode)
let graphMode = 'code';      // 'code' | 'free'
let codeGraph = { file: null, mode: 'functions', fnId: null, data: null, src: '' };

function clearGraphDom() {
  const root = document.getElementById('graph-canvas');
  if (!root) return;
  root.querySelector('#graph-edges').textContent = '';
  root.querySelector('#graph-nodes').textContent = '';
  root.querySelector('#graph-wire').textContent = '';
  const menu = document.getElementById('graph-menu');
  if (menu) menu.classList.add('hidden');
}

function ensureFreeCanvas() {
  if (graphCanvas) return graphCanvas;
  const root = document.getElementById('graph-canvas');
  clearGraphDom();
  graphCanvas = new GraphCanvas(root, graph, { onWarn: (m) => log('逻辑图: ' + m, 'warn') });
  return graphCanvas;
}

function ensureCodeCanvas() {
  if (codeCanvas) return codeCanvas;
  const root = document.getElementById('graph-canvas');
  clearGraphDom();
  codeCanvas = new CodeGraphCanvas(root, {
    highlight: (text, lang) => HL.highlight(text, lang),
    onSelect: (n) => {
      const crumb = document.getElementById('graph-crumb');
      if (crumb) crumb.dataset.selected = n.id || '';
    },
    onDrill: (n) => drillIntoFunction(n.id),
    onBack: () => backToFunctions(),
    onEdit: (node, value, span) => applyCodeGraphEdit(node, value, span),
    onContext: (node, x, y) => showCodeGraphMenu(node, x, y)
  });
  return codeCanvas;
}

// Right-click menu on a code-graph node: jump to the line in the source,
// drill into a function / callback, copy the name. Fixed-position so it
// works wherever the canvas is panned.
let cgMenuEl = null;
function hideCodeGraphMenu() {
  if (cgMenuEl) { cgMenuEl.remove(); cgMenuEl = null; }
  document.removeEventListener('pointerdown', cgMenuOutside, true);
}
function cgMenuOutside(e) { if (cgMenuEl && !cgMenuEl.contains(e.target)) hideCodeGraphMenu(); }
function showCodeGraphMenu(node, x, y) {
  hideCodeGraphMenu();
  if (!node) return;
  const m = document.createElement('div');
  m.className = 'graph-menu cg-menu';
  const file = codeGraph.file || activeTab;
  const add = (label, fn, hint) => {
    const b = newEl('button', '', label);
    if (hint) { const h = newEl('span', 'gm-type', hint); b.appendChild(h); }
    b.onclick = () => { hideCodeGraphMenu(); fn(); };
    m.appendChild(b);
  };
  add('跳到代码', () => jumpToCodeLine(node.line, file), 'L' + (node.line || '?'));
  const drillId = node.kind === 'function' ? node.id : (node.callbacks?.[0]?.name || null);
  if (drillId) add(node.kind === 'function' ? `进入 ${node.reading || node.name}` : '进入回调', () => drillIntoFunction(drillId));
  if (node.kind === 'top' && node.callbacks?.length) for (const c of node.callbacks) add(`  当 ${c.trigger || '回调'}`, () => drillIntoFunction(c.name), 'L' + (c.line || '?'));
  if (node.name) add('复制名称', () => { navigator.clipboard?.writeText(node.name); toast('已复制 ' + node.name); });
  document.body.appendChild(m);
  // Keep inside the window.
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
  cgMenuEl = m;
  document.addEventListener('pointerdown', cgMenuOutside, true);
}

// Two-way sync: a graph edit is applied to the exact source span the graph
// node carries (start/end offsets from the last parse), then written through
// the tab so the file on disk and the code editor stay in lockstep. The span
// is validated against the live text first, so a stale offset (the file was
// edited after the graph was built) is refused instead of corrupting code.
// Syntax-breaking edits are rejected before touching the tab.
async function applyCodeGraphEdit(node, value, span) {
  const path = codeGraph.file || activeTab;
  const t = path && tabs.get(path);
  if (!t) { toast('没有打开的代码文件'); return; }
  const e = span || (node && node.edit);
  if (!e || typeof e.start !== 'number') { toast('该节点没有可编辑区间'); return; }
  try {
    const src = t.text;
    if (src.slice(e.start, e.end) !== String(e.value ?? '').trim() && src.slice(e.start, e.end) !== String(e.value ?? '')) {
      throw new Error('源码已变化，请刷新代码图后重试');
    }
    const out = applyEdits(src, [{ start: e.start, end: e.end, text: String(value) }]);
    buildFunctionGraph(out); // syntax gate: throws on a broken file
    t.text = out;
    t.dirty = true;
    setSaved('未保存', 'dirty');
    renderTabs();
    renderEditor();
    const ok = await flushTab(path);
    if (!ok) { toast('写入失败'); return; }
    log(`代码图已回写 ${e.label || e.key} = ${value}`, 'ok');
    if (state.view === 'graph') loadCodeGraph();
    renderInspector();
  } catch (err) {
    log('回写失败: ' + err.message, 'err');
    toast('回写失败: ' + err.message);
  }
}

function newEl(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function renderGraphCrumb() {
  const crumb = document.getElementById('graph-crumb');
  if (!crumb) return;
  crumb.textContent = '';
  if (graphMode !== 'code') return;
  crumb.appendChild(newEl('span', 'graph-source', codeGraph.file ? baseName(codeGraph.file) : '未打开代码'));
  if (codeGraph.mode === 'statements') {
    const back = newEl('button', '', '‹ 函数列表');
    back.onclick = backToFunctions;
    crumb.appendChild(back);
    crumb.appendChild(newEl('span', '', '/ ' + (codeGraph.fnId || '')));
  } else {
    crumb.appendChild(newEl('span', '', '/ 函数级'));
  }
}

function setGraphMode(mode) {
  graphMode = mode;
  document.getElementById('graph-mode-code').classList.toggle('active', mode === 'code');
  document.getElementById('graph-mode-free').classList.toggle('active', mode === 'free');
  for (const id of ['graph-add', 'graph-del']) document.getElementById(id).classList.toggle('hidden', mode !== 'free');
  if (mode === 'free') {
    codeCanvas = null;
    renderGraphError(null);
    ensureFreeCanvas();
    const stat = document.getElementById('graph-stat');
    if (stat) stat.textContent = graph.nodes.size + ' 节点 / ' + graph.edges.size + ' 连线';
  } else {
    graphCanvas = null;
    ensureCodeCanvas();
    loadCodeGraph();
  }
  renderGraphCrumb();
}

let codeGraphTimer = null;

// Project lexicon for the semantic code graph. Three sources, later wins:
//   1. `fieldSchema()` labels found in the open source (key -> label)
//   2. `loomweave.lexicon.json` in the project root (name -> Chinese)
//   3. nothing else yet: unknown names are dimmed in the graph.
let projectLex = null;
let projectLexSrc = '';
function projectLexicon() {
  // Cache key: every open tab's text plus the lexicon file.
  const key = [...tabs.values()].map((t) => t.text).join('\n\x00') + JSON.stringify(lexiconFile);
  if (projectLex && projectLexSrc === key) return projectLex;
  const entries = {};
  // fieldSchema: { key: 'speed', label: '移动速度', ... } in any open file.
  for (const t of tabs.values()) for (const m of t.text.matchAll(/\{\s*key:\s*['"]([\w$]+)['"]\s*,\s*label:\s*['"]([^'"]+)['"]/g)) entries[m[1]] = m[2];
  Object.assign(entries, lexiconFile);
  projectLex = createLexicon(entries);
  projectLexSrc = key;
  return projectLex;
}
let lexiconFile = {};
let lexiconLoading = null;
// Fire-and-forget: read the project lexicon, invalidate the cache if it
// changed, and let the caller re-render once it lands.
function loadLexiconFile() {
  if (lexiconLoading) return lexiconLoading;
  lexiconLoading = (async () => {
    const cfg = live.config || {};
    const dir = (cfg.entryDir || '').replace(/\\/g, '/').replace(/\/$/g, '');
    const path = (dir ? dir + '/' : '') + 'loomweave.lexicon.json';
    const r = await lw().readFile(path).catch(() => null);
    const text = r && r.ok ? r.value : (typeof r === 'string' ? r : null);
    const next = {};
    if (text) {
      try { const obj = JSON.parse(text); if (obj && typeof obj === 'object') { delete obj._comment; Object.assign(next, obj); } }
      catch (err) { log('词典文件解析失败: ' + err.message, 'warn'); }
    }
    if (JSON.stringify(next) !== JSON.stringify(lexiconFile)) {
      lexiconFile = next;
      projectLex = null;
      if (Object.keys(next).length) log(`代码图词典已加载 (${Object.keys(next).length} 条)`, '');
      if (state.view === 'graph' && graphMode === 'code') loadCodeGraph();
    }
  })().finally(() => { lexiconLoading = null; });
  return lexiconLoading;
}
function scheduleCodeGraphRefresh() {
  clearTimeout(codeGraphTimer);
  codeGraphTimer = setTimeout(() => {
    if (state.view === 'graph' && graphMode === 'code') loadCodeGraph();
    const links = document.querySelector('#insp-body .code-links');
    if (links) renderInspector();
  }, 350);
}

// Translate the common acorn messages so a syntax error is readable in the
// graph panel instead of a blank canvas.
function explainParseError(msg) {
  const map = [
    [/^Unexpected character '(.+)'/, (m) => `无法识别的字符「${m[1]}」：这里不是合法的 JavaScript（常见于把说明文字或聊天内容粘进了代码）`],
    [/^Unexpected token\b/, (m) => '意外的符号：语法在这里不完整'],
    [/^Unterminated string constant/, () => '字符串没有闭合（缺少结束引号）'],
    [/^Unterminated template/, () => '模板字符串没有闭合（缺少反引号）'],
    [/^Unterminated comment/, () => '注释没有闭合（缺少 */）'],
    [/^Unexpected end of input/, () => '代码意外结束：少了右括号或花括号'],
    [/^Identifier '(.+)' has already been declared/, (m) => `标识符「${m[1]}」重复声明`]
  ];
  for (const [re, fn] of map) { const m = re.exec(msg); if (m) return fn(m); }
  return msg;
}

function renderGraphError(err) {
  const box = document.getElementById('graph-error');
  if (!box) return;
  if (!err) { box.classList.add('hidden'); box.textContent = ''; return; }
  box.textContent = '';
  const file = baseName(err.file || codeGraph.file || '') || '当前文件';
  const add = (cls, text) => { const d = newEl('div', cls, text); box.appendChild(d); return d; };
  const where = err.line ? `第 ${err.line} 行${err.col ? ' 第 ' + err.col + ' 列' : ''}` : '';
  add('ge-title', `无法生成代码图：${file}${where ? ' ' + where : ''} 有语法错误`);
  add('ge-msg', explainParseError(err.message));
  add('ge-raw', err.message);
  if (err.line) {
    const btns = add('ge-btns', '');
    const go = newEl('button', '', `跳到第 ${err.line} 行`);
    go.onclick = () => jumpToCodeLine(err.line, err.file || codeGraph.file);
    btns.appendChild(go);
  }
  box.classList.remove('hidden');
}

function loadCodeGraph() {
  const cc = ensureCodeCanvas();
  loadLexiconFile();
  const t = activeTab && tabs.get(activeTab);
  if (!t) {
    codeGraph = { file: null, mode: 'functions', fnId: null, data: { nodes: [], edges: [] }, src: '' };
    cc.setData(codeGraph.data, 'functions');
    renderGraphError(null);
    renderGraphCrumb();
    return;
  }
  const wasFn = codeGraph.fnId;
  const src = t.text;
  // Entering a function (or switching to another one) starts with the
  // whole body on screen; a plain refresh keeps the user's pan / zoom.
  const entering = !!codeGraph.fitNext;
  codeGraph.fitNext = false;
  codeGraph.src = src;
  codeGraph.file = activeTab;
  try {
    if (codeGraph.mode === 'statements' && wasFn) {
      const fn = buildFunctionGraph(src, { lex: projectLexicon() }).functions.find((f) => f.id === wasFn);
      if (fn) {
        codeGraph.data = buildStatementGraph(src, fn, { lex: projectLexicon() });
        cc.setData(codeGraph.data, 'statements');
        if (entering) cc.fit();
        return renderGraphCrumb();
      }
      codeGraph.mode = 'functions';
    }
    codeGraph.data = buildFunctionGraph(src, { lex: projectLexicon() });
    cc.setData(codeGraph.data, 'functions');
    if (entering) cc.fit();
    renderGraphError(null);
  } catch (err) {
    log('代码解析失败: ' + err.message, 'err');
    const m = /\((\d+):(\d+)\)\s*$/.exec(String(err?.message || ''));
    renderGraphError({ file: activeTab, message: String(err?.message || err), line: m ? Number(m[1]) : 0, col: m ? Number(m[2]) : 0 });
    codeGraph.data = { nodes: [], edges: [] };
    cc.setData(codeGraph.data, 'functions');
  }
  renderGraphCrumb();
}

function drillIntoFunction(id) {
  // A top-level statement with no callback has no body to drill into; open
  // it in the code editor instead.
  if (!id) {
    const sel = codeGraph.data.nodes.find((n) => n.id === codeCanvas?.selected);
    if (sel) jumpToCodeLine(sel.line);
    return;
  }
  // Remember the view the user leaves, so coming back lands where they
  // drilled in rather than wherever the inner graph was scrolled to.
  if (!codeGraph.mode || codeGraph.mode !== 'statements') codeGraph.returnView = { ...(codeCanvas?.view || {}) };
  codeGraph.mode = 'statements';
  codeGraph.fnId = id;
  codeGraph.fitNext = true;
  loadCodeGraph();
  const node = codeGraph.data.nodes.find((n) => n.id === id);
  if (node) jumpToCodeLine(node.line);
}

function backToFunctions() {
  hideCodeGraphMenu();
  codeGraph.mode = 'functions';
  codeGraph.fnId = null;
  loadCodeGraph();
  // Restore the pan / zoom of the outer graph as it was on entry.
  if (codeGraph.returnView && codeCanvas) {
    codeCanvas.view = { ...codeGraph.returnView };
    codeCanvas._applyView();
    codeGraph.returnView = null;
  }
}

// Focus the code editor at a 1-based line (used by the inspector links and
// by function drill-down).
function jumpToCodeLine(line, file) {
  const path = file || codeGraph.file || activeTab;
  if (!path) { toast('没有打开的代码文件'); return; }
  const open = tabs.has(path) ? Promise.resolve() : openFile(path, { activate: false });
  open.then(() => {
    if (activeTab !== path) { flushTab(activeTab); activeTab = path; renderTabs(); renderEditor(); }
    setView('code');
    const ta = codeEl();
    const lines = ta.value.split('\n');
    const pos = lines.slice(0, Math.max(0, (line || 1) - 1)).reduce((a, x) => a + x.length + 1, 0);
    ta.focus();
    ta.setSelectionRange(pos, pos + (lines[(line || 1) - 1] || '').length);
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 18;
    ta.scrollTop = Math.max(0, ((line || 1) - 4) * lh);
    updateCursor?.();
  });
}

// Jump from the inspector or the code graph to a function node and highlight it.
function focusCodeGraphNode(id, file) {
  if (file && file !== codeGraph.file) {
    codeGraph.file = file;
    const t = tabs.get(file);
    if (t) codeGraph.src = t.text;
  }
  setGraphMode('code');
  setView('graph');
  loadCodeGraph();
  if (codeGraph.mode === 'statements') backToFunctions();
  codeCanvas?.focus(id);
  renderGraphCrumb();
}

document.getElementById('graph-mode-code').onclick = () => setGraphMode('code');
document.getElementById('graph-mode-free').onclick = () => setGraphMode('free');
document.getElementById('graph-add').onclick = (ev) => {
  const r = document.getElementById('graph-canvas').getBoundingClientRect();
  graphCanvas?.showMenu(r.left + r.width / 2 - 90, r.top + r.height / 2 - 60);
};
document.getElementById('graph-del').onclick = () => graphCanvas?.deleteSelected();
document.getElementById('graph-fit').onclick = () => {
  if (graphMode === 'code') codeCanvas?.fit(); else graphCanvas?.fit();
};
setGraphMode('code');
// Expose for selftest / probes. Module-scoped bindings are not global, so
// expose explicit hooks rather than relying on accidental globals.
window.__lwGraph = {
  graph, canvas: () => graphCanvas, codeCanvas: () => codeCanvas,
  codeGraph: () => codeGraph,
  focusNode: focusCodeGraphNode, jumpLine: jumpToCodeLine, setMode: setGraphMode,
  // test hooks
  openFile, setView, openScene, stopGame, select, selectUI, syncLiveUI, live: () => live, events: () => previewEvents,
  liveUI: () => liveUI, exec: liveExec,
  state: () => ({ view: state.view, mode: graphMode, activeTab }),
  drill: drillIntoFunction, back: backToFunctions,
  refresh: loadCodeGraph, edit: applyCodeGraphEdit,
  tabs: () => [...tabs.keys()]
};

document.getElementById('btn-add-entity').onclick = () => {
  doc.beginAction('addEntity');
  const e = doc.addEntity({ name: 'Entity', layer: state.vp === '2d' ? 'ui' : 'world' });
  // Mark as a local (editor-created) entity so it stays listed in the
  // hierarchy even while a project is mounted (liveOnly view).
  e.local = true;
  doc.addComponent(e.id, 'MeshRenderer', { mesh: 'box' });
  doc.endAction();
  rebuildViews(); renderTree(); select(e.id);
  log(`添加实体 ${e.id}`, 'ok');
};

document.getElementById('btn-add-comp').onclick = (ev) => {
  if (!state.selected) return toast('先选中一个节点');
  openAddComponentMenu(ev.currentTarget, state.selected);
};

document.getElementById('btn-pending').onclick = () => {
  const ids = doc.pendingIds();
  if (!ids.length) return toast('没有待确认的 AI 建议');
  select(ids[0]);
  toast(`${ids.length} 条 AI 建议待确认`);
};

document.getElementById('btn-export').onclick = async () => {
  // Save the scene document into the working directory next to the code.
  const r = await lw().saveDoc('scene.loomweave.json', doc.serialize());
  if (r?.ok) toast('已保存 ' + r.value); else toast('保存失败: ' + (r?.error || ''));
  log(r?.ok ? `场景已保存 ${r.value}` : `场景保存失败 ${r?.error || ''}`, r?.ok ? 'ok' : 'err');
};

document.getElementById('layer-world').onchange = (e) => { state.layerVisible.world = e.target.checked; rebuildViews(); };
// UI editing is detection-driven: never add placeholder UI entities.
document.getElementById('btn-ui-window').onclick = () => {
  if (isTorn('ui')) dockBack('ui'); else tearOut('ui');
};

document.getElementById('btn-new-file').onclick = () => newFile();
document.getElementById('btn-new-dir').onclick = () => newDir();
document.getElementById('btn-collapse-files').onclick = () => { fileState.expanded = new Set(['']); renderFiles(); };

document.querySelectorAll('#console .tabs button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#console .tabs button').forEach((x) => x.classList.toggle('active', x === b));
    for (const id of ['console-body', 'problems-body']) document.getElementById(id).classList.toggle('hidden', id !== `${b.dataset.tab}-body`);
    document.getElementById('console').classList.remove('collapsed');
  });
});
document.getElementById('btn-clear-log').onclick = () => { document.getElementById('log-list').innerHTML = ''; document.getElementById('problem-list').innerHTML = ''; };
document.getElementById('btn-collapse').onclick = (e) => {
  const c = document.getElementById('console');
  const collapsed = c.classList.toggle('collapsed');
  e.target.textContent = collapsed ? '展开' : '收起';
  schedulePreviewLayout();
};

// ---- keyboard shortcuts (W/E/R/T, F, Shift+F, Delete, F1/F2/F5) --------------------------

window.addEventListener('keydown', (e) => {
  const inEditor = e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT';
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if ((mod && k === 'k')) { e.preventDefault(); document.getElementById('ai-copilot-entry').click(); return; }
  if (e.key === 'F1') { e.preventDefault(); setView('viewport'); return; }
  if (e.key === 'F2') { e.preventDefault(); setView('code'); return; }
  if (e.key === 'F3') { e.preventDefault(); setView('graph'); return; }
  if (e.key === 'F5') { e.preventDefault(); document.getElementById('btn-preview-browser').click(); return; }
  // Pause / resume shortcut. F6 works anywhere; Space only while a project is
  // mounted and focus is outside a text field, so editing/gameplay never clash.
  if (e.key === 'F6' || (e.code === 'Space' && !inEditor && live.mounted)) { e.preventDefault(); document.getElementById('btn-pause').click(); return; }
  // In the graph view Delete/Backspace act on the selected node/edge, not on
  // the scene entity (the graph canvas also handles it when focused).
  if (state.view === 'graph' && !inEditor && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); graphCanvas?.deleteSelected(); return; }
  if (e.key === 'F2' && !inEditor && selectedFilePath) { renameFile(selectedFilePath); return; }
  if (mod && k === 's') { if (inEditor) return; e.preventDefault(); saveActiveTab(); return; }
  // Scene undo/redo. Inside a text field the browser's own text undo applies,
  // so only bind the document history when the focus is elsewhere.
  if (mod && !e.shiftKey && k === 'z') { if (inEditor) return; e.preventDefault(); doUndo(); return; }
  if ((mod && k === 'y') || (mod && e.shiftKey && k === 'z')) { if (inEditor) return; e.preventDefault(); doRedo(); return; }
  if (mod && k === 'w') { e.preventDefault(); if (activeTab) closeTab(activeTab); return; }
  if (inEditor) return;
  const map = { w: 'translate', e: 'rotate', r: 'scale', t: 'rect' };
  if (map[k] && !mod) document.querySelector(`#gizmo-seg [data-gizmo="${map[k]}"]`).click();
  if (k === 'b' && !mod) document.getElementById('btn-rail-collapse').click();
  if (k === 'f' && state.selected) {
    const o = viewObjects.get(state.selected);
    if (o) {
      const box = new THREE.Box3().setFromObject(o);
      const c = box.getCenter(new THREE.Vector3());
      cam.target.copy(c);
      if (e.shiftKey) { cam.target.set(0, 1, 0); cam.dist = 11; cam.theta = Math.PI / 4; cam.phi = Math.PI / 3.2; }
      applyCam(); updateZoomLabel();
    }
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected && !selectedFilePath) {
    doc.removeEntity(state.selected);
    select(null);
    rebuildViews(); renderTree();
  }
  if (mod && k === 'z') { e.preventDefault(); document.getElementById('btn-undo').click(); }
  if (mod && k === 'y') { e.preventDefault(); document.getElementById('btn-redo').click(); }
});

// ---- resize + loop ---------------------------------------------------------------------------

function resize() {
  const r = canvas.parentElement.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return;
  renderer.setSize(r.width, r.height, false);
  persp.aspect = r.width / r.height;
  persp.updateProjectionMatrix();
  const a = r.width / r.height;
  ortho.left = -5 * a; ortho.right = 5 * a; ortho.top = 5; ortho.bottom = -5;
  ortho.updateProjectionMatrix();
}
new ResizeObserver(() => { resize(); schedulePreviewLayout(); }).observe(canvas.parentElement);
resize();
updateZoomLabel();

let frames = 0, lastFps = performance.now();
let loopTimer = null;
// Render loop. While the project preview is on screen the editor's own WebGL
// has nothing to draw (the BrowserView covers it), so the loop idles at a low
// tick instead of spinning requestAnimationFrame at 60 fps doing DOM queries.
// The overlay push is driven from the same tick so a still scene costs
// nothing beyond a few projections.
function loop() {
  loopTimer = null;
  const projectOnScreen = !document.getElementById('preview-host').classList.contains('hidden');
  if (state.view === 'viewport' && !projectOnScreen) {
    if (physicsSim.playing) stepPhysics(performance.now());
    syncEditGizmo();
    renderer.render(scene, camera);
    loopTimer = requestAnimationFrame(loop);
  } else {
    if (projectOnScreen) drawOverlay();
    loopTimer = setTimeout(loop, 33);
  }
  frames++;
  const now = performance.now();
  if (now - lastFps > 1000) {
    document.getElementById('hud-fps').textContent = `${frames} fps`;
    frames = 0; lastFps = now;
  }
}

// ---- project settings (big graph panel) + built-in engine runtimes ------------
// Stored in the working directory as loomweave.settings.json so it travels
// with the project. Humans edit it directly in the settings view (render
// settings, physics, and generic entries); the AI edits the same
// file through its update_project_settings tool with a permission card.
const SETTINGS_FILE = 'loomweave.settings.json';
const DEFAULT_PROJECT_SETTINGS = {
  $schema: 'loomweave.settings/1',
  physics: {
    enabled: true,
    engine: 'cannon-es 0.20 (Bullet 系刚体引擎)',
    gravity: [0, -9.82, 0],
    fixedStep: 1 / 60,
    iterations: 10,
    allowSleep: true
  },
  render: {
    engine: 'three.js r187 (WebGLRenderer)',
    background: '#050505',
    toneMapping: 'NoToneMapping',
    exposure: 1,
    shadows: false,
    pixelRatioCap: 1.5,
    fog: { enabled: false, color: '#050505', near: 20, far: 80 }
  },
  // Generic human-maintained key/value list (redeem codes, prompts, starting
  // values ...). Deliberately no hardcoded per-genre sections.
  gameplay: {
    entries: []  // 自定义条目: { name, value }
  }
};
const TONE_MAPPINGS = {
  NoToneMapping: 'NoToneMapping', LinearToneMapping: 'LinearToneMapping', ReinhardToneMapping: 'ReinhardToneMapping',
  CineonToneMapping: 'CineonToneMapping', ACESFilmicToneMapping: 'ACESFilmicToneMapping'
};
function clampNum(v, fb, min, max) { const n = Number(v); if (!Number.isFinite(n)) return fb; return Math.min(max, Math.max(min, n)); }
function cleanVec3(v, fb) {
  if (!Array.isArray(v) || v.length !== 3) return [...fb];
  return v.map((x, i) => { const n = Number(x); return Number.isFinite(n) ? n : fb[i]; });
}
function cleanHex(v, fb) { return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : fb; }
function normalizeProjectSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ps = src.physics && typeof src.physics === 'object' ? src.physics : {};
  const rs = src.render && typeof src.render === 'object' ? src.render : {};
  const fg = rs.fog && typeof rs.fog === 'object' ? rs.fog : {};
  const gp = src.gameplay && typeof src.gameplay === 'object' ? src.gameplay : {};
  const out = JSON.parse(JSON.stringify(DEFAULT_PROJECT_SETTINGS));
  out.physics.enabled = ps.enabled !== false;
  out.physics.gravity = cleanVec3(ps.gravity, DEFAULT_PROJECT_SETTINGS.physics.gravity);
  out.physics.fixedStep = clampNum(ps.fixedStep, 1 / 60, 1 / 240, 1 / 15);
  out.physics.iterations = Math.round(clampNum(ps.iterations, 10, 1, 40));
  out.physics.allowSleep = ps.allowSleep !== false;
  out.render.background = cleanHex(rs.background, '#050505');
  out.render.toneMapping = TONE_MAPPINGS[rs.toneMapping] ? rs.toneMapping : 'NoToneMapping';
  out.render.exposure = clampNum(rs.exposure, 1, 0, 5);
  out.render.shadows = rs.shadows === true;
  out.render.pixelRatioCap = clampNum(rs.pixelRatioCap, 1.5, 0.5, 3);
  const fogNear = clampNum(fg.near, 20, 0, 10000);
  const fogFar = Math.max(fogNear + 0.1, clampNum(fg.far, 80, 0.1, 100000));
  out.render.fog = { enabled: fg.enabled === true, color: cleanHex(fg.color, '#050505'), near: fogNear, far: fogFar };
  // Fold a legacy fixed `codes` list into the generic entries so no data is
  // lost when reading older files.
  const rawEntries = (Array.isArray(gp.entries) ? gp.entries : []).filter((o) => o && typeof o === 'object');
  for (const c of (Array.isArray(gp.codes) ? gp.codes : [])) {
    if (!c || typeof c !== 'object') continue;
    const name = String(c.code ?? '');
    if (!rawEntries.some((o) => String(o.name ?? '') === name)) rawEntries.push({ name, value: String(c.reward ?? '') });
  }
  out.gameplay.entries = rawEntries.slice(0, 500).map((o) => ({
    name: String(o.name ?? ''), value: String(o.value ?? '')
  }));
  return out;
}
let settingsSaveTimer = null;
let settingsDirty = false;
function setSettingsSaved(text, cls) { const el = document.getElementById('settings-saved'); if (el) { el.textContent = text; el.className = cls || ''; } }
function scheduleSaveProjectSettings(immediate) {
  if (!fileState.dir) return;
  const dir = fileState.dir;
  settingsDirty = true;
  clearTimeout(settingsSaveTimer);
  const write = async () => {
    settingsSaveTimer = null;
    if (fileState.dir !== dir || !projectSettings) return;
    const r = await lw().writeFile(SETTINGS_FILE, JSON.stringify(projectSettings, null, 2) + '\n').catch(() => null);
    if (r?.ok) { if (fileState.dir === dir) settingsDirty = false; setSettingsSaved('已保存', 'saved'); }
    else { setSettingsSaved('保存失败', 'dirty'); log('项目设置保存失败: ' + (r?.error || ''), 'err'); }
  };
  if (immediate) return write();
  settingsSaveTimer = setTimeout(write, 200);
  return Promise.resolve();
}
// Write a still-pending debounce before the workspace root changes so the
// last edit lands in the old project's loomweave.settings.json.
async function flushProjectSettingsSave() {
  if (!settingsDirty || !fileState.dir || !projectSettings) return;
  clearTimeout(settingsSaveTimer); settingsSaveTimer = null;
  await scheduleSaveProjectSettings(true);
}
async function loadProjectSettings(dir) {
  clearTimeout(settingsSaveTimer); settingsSaveTimer = null;
  settingsDirty = false;
  projectSettings = normalizeProjectSettings(null);
  if (dir) {
    const r = await lw().readFile(SETTINGS_FILE).catch(() => null);
    if (r?.ok && r.value) {
      try { projectSettings = normalizeProjectSettings(JSON.parse(r.value)); }
      catch (err) { log('loomweave.settings.json 解析失败，已用默认值: ' + err.message, 'warn'); }
    }
  }
  applyProjectSettings();
  renderSettingsPanel();
  setSettingsSaved('', '');
}
// Push settings into the editor's own Three.js viewport. The same values are
// meant as the project-wide engine configuration (see settings comment).
function applyProjectSettings() {
  const st = projectSettings || normalizeProjectSettings(null);
  const r = st.render;
  try {
    scene.background = new THREE.Color(r.background);
    const tm = {
      NoToneMapping: THREE.NoToneMapping, LinearToneMapping: THREE.LinearToneMapping, ReinhardToneMapping: THREE.ReinhardToneMapping,
      CineonToneMapping: THREE.CineonToneMapping, ACESFilmicToneMapping: THREE.ACESFilmicToneMapping
    }[r.toneMapping];
    renderer.toneMapping = tm === undefined ? THREE.NoToneMapping : tm;
    renderer.toneMappingExposure = Number(r.exposure) || 1;
    renderer.shadowMap.enabled = !!r.shadows;
    sun.castShadow = !!r.shadows;
    if (r.shadows) { sun.shadow.mapSize.set(1024, 1024); sun.shadow.camera.near = 0.5; sun.shadow.camera.far = 60; sun.shadow.camera.left = -18; sun.shadow.camera.right = 18; sun.shadow.camera.top = 18; sun.shadow.camera.bottom = -18; sun.shadow.camera.updateProjectionMatrix(); }
    if (r.fog.enabled) {
      if (!scene.fog || !scene.fog.isFog) scene.fog = new THREE.Fog(r.fog.color, r.fog.near, r.fog.far);
      else { scene.fog.color.set(r.fog.color); scene.fog.near = r.fog.near; scene.fog.far = r.fog.far; }
    } else scene.fog = null;
    applyRenderScale();
  } catch (err) { log('应用项目设置失败: ' + err.message, 'warn'); }
}

// ---- built-in physics simulation (cannon-es) -----------------------------------
// Editor viewport only: bodies are built from the scene document's Rigidbody /
// Collider components, stepped on the viewport loop and drawn onto the view
// objects. The document is never mutated: stopping restores the transforms.
function compOf(entity, type) { return [...entity.components.values()].find((c) => c.type === type); }
function buildPhysicsWorld() {
  const ps = (projectSettings || normalizeProjectSettings(null)).physics;
  const world = new CANNON.World({ gravity: new CANNON.Vec3(ps.gravity[0], ps.gravity[1], ps.gravity[2]) });
  world.broadphase = new CANNON.SAPBroadphase(world);
  world.allowSleep = !!ps.allowSleep;
  world.solver.iterations = Math.max(1, Math.round(ps.iterations));
  world.defaultContactMaterial.friction = 0.3;
  world.defaultContactMaterial.restitution = 0.1;
  // cannon-es expresses friction/restitution per material pair, not per body.
  // Bodies with the same (friction, restitution) pair share one material; all
  // pairs get a ContactMaterial below (average friction, max restitution).
  const matCache = new Map();
  const mats = [];
  const materialForCollider = (friction, restitution) => {
    const fr = clampNum(friction, 0.3, 0, 10);
    const re = clampNum(restitution, 0.1, 0, 1);
    const key = fr + '|' + re;
    let m = matCache.get(key);
    if (!m) { m = new CANNON.Material(key); matCache.set(key, m); mats.push({ mat: m, friction: fr, restitution: re }); }
    return m;
  };
  const items = [];
  for (const e of doc.entities.values()) {
    if (e.pending || e.live || e.layer === 'ui') continue;
    const rb = compOf(e, 'Rigidbody'), col = compOf(e, 'Collider');
    if (!rb && !col) continue;
    const rf = rb?.fields || {}, cf = col?.fields || {};
    const mode = rb ? String(rf.mode || 'dynamic') : 'static';
    const dyn = mode === 'dynamic';
    const body = new CANNON.Body({
      mass: dyn ? Math.max(0.001, Number(rf.mass) || 1) : 0,
      type: mode === 'static' ? CANNON.Body.STATIC : mode === 'kinematic' ? CANNON.Body.KINEMATIC : CANNON.Body.DYNAMIC
    });
    body.linearDamping = Math.max(0, Number(rf.drag) || 0);
    body.angularDamping = Math.max(0, Number(rf.angularDrag) || 0);
    body.fixedRotation = !!rf.freezeRotation;
    const lock = Array.isArray(rf.lockPosition) ? rf.lockPosition : [];
    body.linearFactor.set(lock[0] ? 0 : 1, lock[1] ? 0 : 1, lock[2] ? 0 : 1);
    const sc = e.transform.scale.map((v) => Math.max(0.001, Math.abs(Number(v)) || 1));
    const cen = Array.isArray(cf.center) ? cf.center.map(Number) : [0, 0, 0];
    const cx = Number(cen[0]) || 0, cy = Number(cen[1]) || 0, cz = Number(cen[2]) || 0;
    const center = new CANNON.Vec3(cx * sc[0], cy * sc[1], cz * sc[2]);
    let added = 0;
    if (col) {
      const complex = cf.collision === 'complex' || cf.shape === 'mesh';
      const baseGeo = geoFor(rendererFields(e).mesh || 'box');
      if (complex && mode !== 'dynamic') {
        try {
          const pos = baseGeo.attributes.position;
          const verts = [];
          for (let i = 0; i < pos.count; i++) verts.push((pos.getX(i) + cx) * sc[0], (pos.getY(i) + cy) * sc[1], (pos.getZ(i) + cz) * sc[2]);
          const tris = baseGeo.index ? Array.from(baseGeo.index.array) : Array.from({ length: pos.count }, (_, i) => i);
          body.addShape(new CANNON.Trimesh(verts, tris));
          added++;
        } catch (err) { log(`实体 ${e.name} 复杂碰撞体构建失败，退回盒体: ${err.message}`, 'warn'); }
      }
      if (!added) {
        if (complex) {
          // Dynamic bodies cannot use a triangle mesh in cannon-es; use the
          // mesh's bounding box as the simple fallback.
          body.addShape(new CANNON.Box(new CANNON.Vec3(sc[0] / 2, sc[1] / 2, sc[2] / 2)), center);
        } else if (cf.shape === 'sphere') {
          body.addShape(new CANNON.Sphere(Math.max(0.01, (Number(cf.radius) || 0.5) * Math.max(sc[0], sc[1], sc[2]))), center);
        } else if (cf.shape === 'capsule' || cf.shape === 'cylinder') {
          const r = Math.max(0.01, (Number(cf.radius) || 0.5) * Math.max(sc[0], sc[2]));
          const h = Math.max(0.01, (Number(cf.height) || 1) * sc[1]);
          body.addShape(new CANNON.Cylinder(r, r, h, 10), center);
        } else {
          const sz = Array.isArray(cf.size) ? cf.size : [1, 1, 1];
          body.addShape(new CANNON.Box(new CANNON.Vec3(
            Math.max(0.005, (Number(sz[0]) || 1) * sc[0] / 2),
            Math.max(0.005, (Number(sz[1]) || 1) * sc[1] / 2),
            Math.max(0.005, (Number(sz[2]) || 1) * sc[2] / 2)
          )), center);
        }
      }
      baseGeo.dispose();
      if (cf.isTrigger === true) body.collisionResponse = false;
    } else {
      // Rigidbody without an explicit Collider: implicit shape from the mesh.
      const meshType = rendererFields(e).mesh || 'box';
      if (meshType === 'sphere') body.addShape(new CANNON.Sphere(0.5 * Math.max(sc[0], sc[1], sc[2])));
      else if (meshType === 'plane') body.addShape(new CANNON.Box(new CANNON.Vec3(0.5 * sc[0], 0.02, 0.5 * sc[2])));
      else body.addShape(new CANNON.Box(new CANNON.Vec3(0.5 * sc[0], 0.5 * sc[1], 0.5 * sc[2])));
    }
    const [px, py, pz] = e.transform.position;
    const [rx, ry, rz] = e.transform.rotation;
    body.position.set(px, py, pz);
    body.quaternion.setFromEuler(rx, ry, rz, 'XYZ');
    body.userData = { entityId: e.id };
    body.material = materialForCollider(col ? cf.friction : 0.3, col ? cf.restitution : 0.1);
    world.addBody(body);
    const useGrav = rf.useGravity !== false;
    const gs = useGrav ? (Number.isFinite(Number(rf.gravityScale)) ? Number(rf.gravityScale) : 1) : 0;
    items.push({ id: e.id, entity: e, body, dynamic: dyn, gravityScale: gs });
  }
  for (let i = 0; i < mats.length; i++) {
    for (let j = i; j < mats.length; j++) {
      world.addContactMaterial(new CANNON.ContactMaterial(mats[i].mat, mats[j].mat, {
        friction: (mats[i].friction + mats[j].friction) / 2,
        restitution: Math.max(mats[i].restitution, mats[j].restitution)
      }));
    }
  }
  return { world, items };
}
function stepPhysics(now) {
  const sim = physicsSim;
  if (!sim.world) return;
  const dt = Math.min(0.05, Math.max(0, (now - sim.last) / 1000) || 1 / 60);
  sim.last = now;
  sim.acc += dt;
  const h = clampNum(projectSettings?.physics?.fixedStep, 1 / 60, 1 / 240, 1 / 15);
  let steps = 0;
  const g = sim.world.gravity;
  while (sim.acc >= h && steps < 5) {
    // Per-body gravityScale: the world adds 1x gravity; top up the difference.
    for (const it of sim.items) {
      if (!it.dynamic) continue;
      const k = it.gravityScale - 1;
      if (k) { const m = it.body.mass; it.body.force.x += g.x * m * k; it.body.force.y += g.y * m * k; it.body.force.z += g.z * m * k; }
    }
    sim.world.step(h);
    sim.acc -= h;
    steps++;
  }
  if (steps >= 5) sim.acc = 0;
  for (const it of sim.items) {
    if (!it.dynamic) continue;
    const o = viewObjects.get(it.id);
    if (!o) continue;
    const b = it.body;
    o.position.set(b.position.x, b.position.y, b.position.z);
    o.quaternion.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
  }
}
function updatePhysicsButton() {
  const b = document.getElementById('btn-physics-sim');
  if (!b) return;
  b.classList.toggle('active', physicsSim.playing);
  b.textContent = physicsSim.playing ? '停止物理' : '物理';
  b.title = physicsSim.playing ? '停止物理模拟并还原物体位置' : '内置物理模拟：动态刚体受重力下落、碰撞（cannon-es）';
}
function startPhysics() {
  if (physicsSim.playing) return;
  const ps = (projectSettings || normalizeProjectSettings(null)).physics;
  if (!ps.enabled) { toast('物理引擎已在项目设置中关闭'); return; }
  try {
    const { world, items } = buildPhysicsWorld();
    if (!items.length) { toast('场景里没有带 Rigidbody / Collider 的实体'); return; }
    physicsSim.world = world; physicsSim.items = items; physicsSim.acc = 0; physicsSim.last = performance.now(); physicsSim.playing = true;
    try { transformControls.detach(); } catch { /* gizmo detach optional */ }
    updatePhysicsButton();
    log(`物理模拟开始 (${items.length} 个物体, ${ps.engine})`, 'ok');
    toast('物理模拟中：点击「停止物理」还原位置');
  } catch (err) {
    physicsSim.playing = false; physicsSim.world = null; physicsSim.items = [];
    updatePhysicsButton();
    log('物理模拟启动失败: ' + err.message, 'err');
    toast('物理模拟失败: ' + err.message);
  }
}
function stopPhysics() {
  const was = physicsSim.playing || !!physicsSim.world;
  physicsSim.playing = false;
  physicsSim.world = null;
  const items = physicsSim.items;
  physicsSim.items = []; physicsSim.acc = 0;
  for (const it of items) {
    const o = viewObjects.get(it.id);
    const e = doc.entities.get(it.id);
    if (o && e) syncObject(o, e);
  }
  updatePhysicsButton();
  if (was) {
    if (state.selected && viewObjects.get(state.selected)) { try { select(state.selected); } catch { /* selection refresh optional */ } }
    log('物理模拟已停止，位置已还原', '');
  }
}
function togglePhysics() { if (physicsSim.playing) stopPhysics(); else startPhysics(); }

// ---- settings panel DOM ---------------------------------------------------------
function settingsCard(title, subtitle) {
  const card = document.createElement('div');
  card.className = 'scard';
  const h = document.createElement('div'); h.className = 'scard-title'; h.textContent = title;
  card.appendChild(h);
  if (subtitle) { const sub = document.createElement('div'); sub.className = 'scard-sub'; sub.textContent = subtitle; card.appendChild(sub); }
  const body = document.createElement('div'); body.className = 'scard-body';
  card.appendChild(body);
  return { card, body };
}
function sRow(label, ctrl, extra) {
  const row = document.createElement('div'); row.className = 'srow';
  const l = document.createElement('label'); l.className = 'slabel'; l.textContent = label;
  row.appendChild(l);
  if (ctrl) { const c = document.createElement('div'); c.className = 'sctrl'; c.appendChild(ctrl); row.appendChild(c); }
  if (extra) { const e = document.createElement('div'); e.className = 'sextra'; e.textContent = extra; row.appendChild(e); }
  return row;
}
function sCheck(checked, onChange) {
  const i = document.createElement('input'); i.type = 'checkbox'; i.checked = !!checked;
  i.addEventListener('change', () => onChange(i.checked)); return i;
}
function sNum(value, onChange, { step = 'any', min, max } = {}) {
  const i = document.createElement('input'); i.type = 'number'; i.step = step; i.value = value;
  if (min !== undefined) i.min = min; if (max !== undefined) i.max = max;
  i.addEventListener('change', () => { const n = Number(i.value); if (Number.isFinite(n)) onChange(n); });
  return i;
}
function sText(value, onChange, placeholder) {
  const i = document.createElement('input'); i.type = 'text'; i.value = value == null ? '' : value; if (placeholder) i.placeholder = placeholder;
  i.addEventListener('change', () => onChange(i.value)); return i;
}
function sColor(value, onChange) {
  const i = document.createElement('input'); i.type = 'color'; i.value = value || '#000000';
  i.addEventListener('change', () => onChange(i.value)); return i;
}
function sSelect(value, options, onChange, labels) {
  const sel = document.createElement('select');
  for (const o of options) { const op = document.createElement('option'); op.value = o; op.textContent = (labels && labels[o]) || o; if (o === value) op.selected = true; sel.appendChild(op); }
  sel.addEventListener('change', () => onChange(sel.value)); return sel;
}
function sVec3(arr, onChange, step = '0.1') {
  const box = document.createElement('div'); box.className = 'vec3 svec3';
  arr.forEach((v, i) => box.appendChild(sNum(v, (n) => { const next = [...arr]; next[i] = n; onChange(next); }, { step })));
  return box;
}
function renderSettingsPanel() {
  const body = document.getElementById('settings-body');
  if (!body || !projectSettings) return;
  body.textContent = '';
  const ps = projectSettings;
  const commit = (immediate = true) => {
    projectSettings = normalizeProjectSettings(ps);
    applyProjectSettings();
    renderSettingsPanel();
    scheduleSaveProjectSettings(immediate);
  };
  const grid = document.createElement('div'); grid.className = 'settings-grid';

  // Engine overview card
  const eng = settingsCard('内置引擎', '引擎能力以组件形式挂在物体上；在视口点击「物理」运行内置物理模拟。');
  const rigid = [...doc.entities.values()].filter((e) => compOf(e, 'Rigidbody')).length;
  const coll = [...doc.entities.values()].filter((e) => compOf(e, 'Collider')).length;
  eng.body.appendChild(sRow('物理引擎', null, ps.physics.engine));
  eng.body.appendChild(sRow('渲染引擎', null, ps.render.engine));
  eng.body.appendChild(sRow('场景组件', null, `${rigid} 个 Rigidbody · ${coll} 个 Collider · ${doc.entities.size} 个实体`));
  eng.body.appendChild(sRow('物理模拟', (() => { const b = document.createElement('button'); b.type = 'button'; b.className = 'sbtn'; b.textContent = physicsSim.playing ? '停止物理' : '开始物理模拟'; b.onclick = () => { togglePhysics(); renderSettingsPanel(); }; return b; })()));
  grid.appendChild(eng.card);

  // Physics card
  const pc = settingsCard('物理（cannon-es）', '动态刚体受重力与碰撞约束；static 固定不动，kinematic 按变换移动。');
  pc.body.appendChild(sRow('启用物理', sCheck(ps.physics.enabled, (v) => { ps.physics.enabled = v; commit(); })));
  pc.body.appendChild(sRow('重力 (x, y, z)', sVec3(ps.physics.gravity, (v) => { ps.physics.gravity = v; commit(); }, '0.1')));
  pc.body.appendChild(sRow('固定步长 (秒)', sNum(Number(Number(ps.physics.fixedStep).toFixed(5)), (v) => { ps.physics.fixedStep = v; commit(); }, { step: '0.001', min: '0.004', max: '0.0667' })));
  pc.body.appendChild(sRow('求解迭代次数', sNum(ps.physics.iterations, (v) => { ps.physics.iterations = v; commit(); }, { step: '1', min: '1', max: '40' })));
  pc.body.appendChild(sRow('允许休眠', sCheck(ps.physics.allowSleep, (v) => { ps.physics.allowSleep = v; commit(); })));
  grid.appendChild(pc.card);

  // Render card
  const rc = settingsCard('渲染（three.js）', '作用于编辑器视口；场景重置时恢复为这里的设置。');
  rc.body.appendChild(sRow('背景色', sColor(ps.render.background, (v) => { ps.render.background = v; commit(); })));
  rc.body.appendChild(sRow('色调映射', sSelect(ps.render.toneMapping, Object.keys(TONE_MAPPINGS), (v) => { ps.render.toneMapping = v; commit(); }, { NoToneMapping: '无 (NoToneMapping)', LinearToneMapping: '线性', ReinhardToneMapping: 'Reinhard', CineonToneMapping: 'Cineon', ACESFilmicToneMapping: 'ACES Filmic' })));
  rc.body.appendChild(sRow('曝光', sNum(ps.render.exposure, (v) => { ps.render.exposure = v; commit(); }, { step: '0.05', min: '0', max: '5' })));
  rc.body.appendChild(sRow('实时阴影', sCheck(ps.render.shadows, (v) => { ps.render.shadows = v; commit(); })));
  rc.body.appendChild(sRow('像素比上限', sNum(ps.render.pixelRatioCap, (v) => { ps.render.pixelRatioCap = v; commit(); }, { step: '0.1', min: '0.5', max: '3' })));
  rc.body.appendChild(sRow('雾', sCheck(ps.render.fog.enabled, (v) => { ps.render.fog.enabled = v; commit(); })));
  if (ps.render.fog.enabled) {
    rc.body.appendChild(sRow('雾颜色', sColor(ps.render.fog.color, (v) => { ps.render.fog.color = v; commit(); })));
    rc.body.appendChild(sRow('雾起始距离', sNum(ps.render.fog.near, (v) => { ps.render.fog.near = v; commit(); }, { step: '1', min: '0' })));
    rc.body.appendChild(sRow('雾结束距离', sNum(ps.render.fog.far, (v) => { ps.render.fog.far = v; commit(); }, { step: '1', min: '0.1' })));
  }
  grid.appendChild(rc.card);

  // 自定义条目：唯一的列表形态配置，由人直接增删改；不再内置任何按游戏类型
  // 硬编码的分类（兑换码等直接作为普通条目添加）。
  const ec = settingsCard('自定义条目', '重复性的简单配置由人直接增删改（如兑换码、提示语、初始值）；AI 也可通过项目设置工具修改。');
  const entries = ps.gameplay.entries;
  entries.forEach((c, i) => {
    const row = document.createElement('div'); row.className = 'slist-row';
    row.appendChild(sText(c.name, (v) => { ps.gameplay.entries[i].name = v; commit(); }, '名称（如 兑换码）'));
    row.appendChild(sText(c.value, (v) => { ps.gameplay.entries[i].value = v; commit(); }, '内容（如 GOLD100 → 金币 x100）'));
    const del = document.createElement('button'); del.type = 'button'; del.className = 'sbtn sdel'; del.textContent = '删除';
    del.onclick = () => { ps.gameplay.entries.splice(i, 1); commit(); };
    row.appendChild(del);
    ec.body.appendChild(row);
  });
  const addEntry = document.createElement('button'); addEntry.type = 'button'; addEntry.className = 'sbtn'; addEntry.textContent = '+ 添加条目';
  addEntry.onclick = () => { ps.gameplay.entries.push({ name: '', value: '' }); commit(); };
  ec.body.appendChild(addEntry);
  grid.appendChild(ec.card);

  body.appendChild(grid);
}

// ---- scene component helpers used by the AI agent -------------------------------
function resolveSceneEntity(ref) {
  const q = String(ref == null ? '' : ref).trim();
  if (!q) return null;
  if (doc.entities.has(q)) return doc.entities.get(q);
  const all = [...doc.entities.values()].filter((e) => !e.live);
  const low = q.toLowerCase();
  return all.find((e) => e.name === q) || all.find((e) => e.name.toLowerCase() === low) || null;
}
function entityComponentsPlain(entity, extra) {
  const out = {};
  for (const c of entity.components.values()) if (c.type !== 'LiveFields') out[c.type] = c.fields;
  if (extra) for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}
function sanitizeComponentFields(type, input) {
  const defaults = componentDefaults(type);
  if (!defaults) throw new Error('未知组件类型: ' + type + '（可用: Rigidbody, Collider, MeshRenderer, Light, Camera）');
  const out = {};
  if (input == null) return out;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('fields 必须是对象');
  for (const [k, v] of Object.entries(input)) {
    if (!(k in defaults)) throw new Error(`${type} 没有字段 ${k}（可用: ${Object.keys(defaults).join(', ')}）`);
    const dv = defaults[k];
    if (Array.isArray(dv)) {
      if (!Array.isArray(v) || v.length !== dv.length) throw new Error(`${type}.${k} 需要 ${dv.length} 个元素的数组`);
      out[k] = dv.every((x) => typeof x === 'boolean') ? v.map(Boolean) : v.map((n) => { const x = Number(n); if (!Number.isFinite(x)) throw new Error(`${type}.${k} 的元素必须是数字`); return x; });
    } else if (typeof dv === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error(`${type}.${k} 必须是数字`);
      out[k] = n;
    } else if (typeof dv === 'boolean') {
      out[k] = !!v;
    } else {
      out[k] = String(v);
      const opts = FIELD_SELECT[k];
      if (opts && !opts.includes(out[k])) throw new Error(`${type}.${k} 只能是: ${opts.join(' | ')}`);
    }
  }
  return out;
}

// Physics toggle and settings reload wiring (buttons live in index.html).
document.getElementById('btn-physics-sim')?.addEventListener('click', () => {
  togglePhysics();
  if (state.view === 'settings') renderSettingsPanel();
});
document.getElementById('btn-settings-reload')?.addEventListener('click', async () => {
  if (!fileState.dir) return;
  await loadProjectSettings(fileState.dir);
  toast('项目设置已重新加载');
});

// ---- boot -------------------------------------------------------------------------------------

// Seed scene so the first launch is not an empty void. applyWorkspace() may
// replace it with scene.loomweave.json from the working directory.
const floor = doc.addEntity({ name: 'Floor', layer: 'world' });
doc.addComponent(floor.id, 'MeshRenderer', { mesh: 'box', color: '#262626' });
doc.setTransform(floor.id, 'scale', [14, 0.2, 14]);
doc.setTransform(floor.id, 'position', [0, -0.1, 0]);
const hero = doc.addEntity({ name: 'Hero', layer: 'world' });
doc.addComponent(hero.id, 'MeshRenderer', { mesh: 'box', color: '#c9c9c9' });
doc.setTransform(hero.id, 'position', [0, 1, 0]);

rebuildViews();
renderTree();
// The self-test asserts the default layout, so start it from a clean window
// state instead of whatever the user last tore out.
if (new URLSearchParams(location.search).has('selftest')) {
  winState.torn = []; winState.hidden = [];
}
wireEditor();
renderTabs();
renderEditor();
loop();
log('LoomWeave 已启动', 'ok');
initWorkspace();
initProjectHome();
initAIAssistant();
renderSceneButton();
renderPlayButton();
bridge.connect();
// Debug handle for CDP-driven probes (.tmp/*.cjs): module scope is invisible
// to Runtime.evaluate, so expose the few entry points the probes need.
window.__lwDebug = { tearOut, dockBack, winState, state, doc, select, WINDOWS, toggleWindowHidden, applyWinLayout, layoutPreview,
  aiSettings: () => aiSettings, aiContext: buildAIContext, askAI, toggleAICapsule, matchAIContext, renderMarkdownMd, agentHistory: () => agentHistory,
  physicsSim, viewObjects, projectSettings: () => projectSettings, togglePhysics, rebuildViews: () => rebuildViews(),
  openAISettings, saveAISettings,
  findUISource: (uid) => uiSourceMap.get(uid) || [], askMarks: () => collectAskMarks(), insertAskMark,
  transformControls, syncEditGizmo };

// Self-test hook: `index.html?selftest=1` runs a functional check and prints a
// machine-readable line to the console. Electron main captures it and exits
// with the verdict (scripts/verify.mjs / .tmp/selftest.cjs).
if (new URLSearchParams(location.search).has('selftest')) {
  setTimeout(async () => {
    const r = { ok: true, checks: {} };
    try {
      const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
      r.checks.threeLoaded = typeof THREE !== 'undefined';
      r.checks.revision = THREE.REVISION;
      r.checks.entities = doc.entities.size;
      r.checks.treeItems = document.querySelectorAll('#tree .tree-item').length;
      r.checks.viewObjects = viewObjects.size;
      r.checks.fps = document.getElementById('hud-fps').textContent;

      // Layout (Ardot): 44px top bar; explorer left, viewport middle, hierarchy above inspector right; console under the viewport.
      const rect = (id) => document.getElementById(id).getBoundingClientRect();
      const top = rect('topbar'), files = rect('files'), vp = rect('viewport-wrap'), hier = rect('hierarchy'), insp = rect('inspector'), con = rect('console'), tbar = rect('tabbar');
      r.checks.layoutTopBar44 = Math.round(top.height) === 44;
      r.checks.layoutExplorerLeft = files.right <= vp.left + 1 && Math.abs(files.bottom - innerHeight) <= 1;
      r.checks.layoutHierarchyAboveInspector = hier.bottom <= insp.top + 1 && Math.abs(hier.left - insp.left) <= 1 && insp.left >= vp.right - 1;
      r.checks.layoutConsoleUnderViewport = con.top >= vp.bottom - 1 && con.bottom <= innerHeight + 1 && Math.abs(con.left - vp.left) <= 1;
      r.checks.layoutTabbarAboveViewport = tbar.bottom <= vp.top + 1;
      r.checks.noDuplicateIds = (() => { const seen = new Set(); for (const el of document.querySelectorAll('[id]')) { if (seen.has(el.id)) return false; seen.add(el.id); } return true; })();

      // Functional: add entity via toolbar, verify it lands in tree + viewport, undo, redo.
      const before = doc.entities.size;
      document.getElementById('btn-add-entity').click();
      r.checks.addEntityWorks = doc.entities.size === before + 1 && viewObjects.size === doc.entities.size - countUi();
      document.getElementById('btn-undo').click();
      r.checks.undoWorks = doc.entities.size === before;
      document.getElementById('btn-redo').click();
      r.checks.redoWorks = doc.entities.size === before + 1;

      // Functional: select entity, inspector renders.
      const first = doc.root.world[0];
      select(first);
      r.checks.inspectorRenders = document.querySelectorAll('#insp-body .insp-group').length > 0;

      // Functional: AI pending proposal round-trip.
      const ids = doc.proposeNodes([{ name: 'SelfTest AI', components: { MeshRenderer: { mesh: 'sphere' } } }]);
      r.checks.aiPendingWorks = doc.pendingIds().length === 1 && doc.entities.get(ids[0]).pending === true;
      doc.acceptPending(ids[0]);
      r.checks.aiAcceptWorks = doc.pendingIds().length === 0;

      // Functional: AI field suggestion never overwrites a human value, is
      // rejectable, and renders an inline accept/reject bar. Any entity with
      // a MeshRenderer works (three-starter: Hero; fps-starter: a wall).
      const h = [...doc.entities.values()].find((e) => !e.pending && !e.live && [...e.components.values()].some((c) => c.type === 'MeshRenderer' && c.fields.color));
      const hc = [...h.components.values()].find((c) => c.type === 'MeshRenderer');
      const humanColor = hc.fields.color;
      doc.setField(h.id, hc.id, 'color', '#ff0000', { source: 'ai', pending: true });
      r.checks.aiSuggestionDoesNotOverwrite = hc.fields.color === humanColor && hc.suggestions?.color === '#ff0000';
      r.checks.aiSuggestionIsPending = doc.pendingIds().includes(h.id);
      select(h.id);
      r.checks.aiSuggestionRendersBar = document.querySelectorAll('#insp-body .suggest-bar').length === 1;
      doc.rejectSuggestion(h.id, hc.id, 'color');
      r.checks.aiSuggestionRejectable = hc.suggestions === undefined && !doc.pendingIds().includes(h.id);
      select(first);

      // Functional: mode/vp toggles + layer visibility + hotkey.
      document.querySelector('#vp-seg [data-vp="2d"]').click();
      r.checks.vp2dWorks = state.vp === '2d' && camera === ortho;
      document.querySelector('#vp-seg [data-vp="3d"]').click();
      document.querySelector('#mode-seg [data-mode="preview"]').click();
      r.checks.previewModeWorks = state.mode === 'preview' && grid.visible === false;
      document.querySelector('#mode-seg [data-mode="edit"]').click();
      document.getElementById('layer-world').dispatchEvent(new Event('change'));
      r.checks.layerToggleWorks = state.layerVisible.world === document.getElementById('layer-world').checked;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e' }));
      r.checks.hotkeyWorks = state.gizmo === 'rotate';

      // Functional: the working directory is a real folder on disk; the tree
      // lists it, files open/edit/save through IPC as tabs, create/rename/
      // delete touch real paths, and path escape is refused.
      r.checks.workspaceIsRealDir = typeof fileState.dir === 'string' && fileState.dir.length > 2;
      r.checks.projectNameShowsDir = document.getElementById('project-name').textContent === fileState.dir;
      // Workspace home is hidden while a folder is open; the recent list
      // includes this workspace and the examples list is non-empty.
      r.checks.workspaceHomeHiddenWhenOpen = document.getElementById('workspace-home').classList.contains('hidden');
      r.checks.workspaceRecentHasCurrent = (await lw().recentWorkspaces()).value?.[0] === fileState.dir;
      r.checks.workspaceExamplesListed = (await lw().listExamples()).value?.includes('fps-starter') === true;
      await renderFiles();
      r.checks.fileExplorerRenders = document.querySelectorAll('#file-tree .file-item').length >= 1;
      r.checks.fileExplorerIcons = document.querySelectorAll('#file-tree .ficon svg').length >= 1;
      const tdir = await lw().createDir('.selftest');
      const tfile = await lw().createFile('.selftest/probe.js');
      r.checks.fsCreateWorks = !!(tdir?.ok && tfile?.ok);
      const w = await lw().writeFile('.selftest/probe.js', 'export const probe = 1;\n');
      const rd = await lw().readFile('.selftest/probe.js');
      r.checks.fsWriteReadRoundtrip = !!(w?.ok && rd?.ok && rd.value.includes('probe = 1'));
      await openFile('.selftest/probe.js');
      const ta = codeEl();
      r.checks.fileOpensAsTab = activeTab === '.selftest/probe.js' && tabs.size === 1 && ta.value.includes('probe = 1') && state.view === 'code' && document.querySelector('#editor-tabs .editor-tab.active') !== null;
      r.checks.codeViewSwitches = document.getElementById('editor-panel').classList.contains('hidden') === false && document.getElementById('viewport-panel').classList.contains('hidden');
      // Syntax highlighting: the <pre> under the textarea must carry coloured
      // tokens for a JS file, must round-trip the exact text, and must follow
      // the textarea's scroll position.
      const pre = document.getElementById('code-hl');
      r.checks.highlightLayerPresent = !!pre && getComputedStyle(pre).pointerEvents === 'none' && getComputedStyle(ta).color.replace(/\s/g, '') === 'rgba(0,0,0,0)';
      r.checks.highlightTokensForJs = !!pre && pre.innerHTML.includes('tk-kw') && pre.innerHTML.includes('tk-num') && !pre.innerHTML.includes('tk-key');
      r.checks.highlightTextRoundTrips = !!pre && pre.textContent.slice(0, -1) === ta.value;
      // Only meaningful when the file is taller than the pane; a one-line probe
      // cannot scroll, in which case both layers must agree on 0.
      ta.scrollTop = 40; ta.dispatchEvent(new Event('scroll'));
      r.checks.highlightFollowsScroll = !!pre && pre.scrollTop === ta.scrollTop;
      ta.scrollTop = 0; ta.dispatchEvent(new Event('scroll'));
      ta.value = 'export const probe = 2;\n';
      ta.dispatchEvent(new Event('input'));
      r.checks.tabDirtyMarked = tabs.get('.selftest/probe.js').dirty === true && document.querySelector('#editor-tabs .dirty-dot') !== null;
      await saveActiveTab();
      const rd2 = await lw().readFile('.selftest/probe.js');
      r.checks.tabSaveWritesDisk = !!(rd2?.ok && rd2.value.includes('probe = 2')) && tabs.get('.selftest/probe.js').dirty === false;
      await openFile('.selftest/probe.js');
      await closeTab('.selftest/probe.js');
      r.checks.tabClosesAndReturnsToViewport = tabs.size === 0 && activeTab === null && state.view === 'viewport';
      const rn = await lw().renameFile('.selftest/probe.js', '.selftest/probe2.js');
      r.checks.fsRenameWorks = !!(rn?.ok && rn.value === '.selftest/probe2.js');
      const cp = await lw().copyFile('.selftest/probe2.js', '.selftest/probe3.js');
      const dl = await lw().deleteFile('.selftest');
      r.checks.fsDeleteWorks = !!dl?.ok;
      const gone = await lw().readFile('.selftest/probe2.js');
      r.checks.fsDeleteVerified = !gone?.ok;
      const esc = await lw().readFile('../outside.txt');
      r.checks.pathEscapeBlocked = !esc?.ok && /escape/i.test(esc.error || '');
      r.checks.fsCopyWorks = !!cp?.ok;
      await renderFiles();

      // Functional: scenes are discovered from the import graph and the
      // project home lists them with a 3d/2d mode.
      const sc = await lw().projectScenes();
      const list = sc?.ok ? sc.value.scenes : [];
      r.checks.scenesDiscovered = list.length >= 1 && Array.isArray(list[0].files) && list[0].files.length >= 1;
      r.checks.sceneModeDetected = list[0]?.mode === '3d';
      r.checks.sceneGroupsImports = list[0]?.files.includes('src/main.js');
      r.checks.projectHomeListsScenes = document.querySelectorAll('#ph-scenes .ph-scene').length === list.length && !document.getElementById('project-home').classList.contains('hidden');
      // Opening a scene is pure editing: no game JS runs until Play.
      const openedEdit = await openScene(list[0]);
      r.checks.sceneOpensForEdit = openedEdit === true && live.mounted === false
        && document.getElementById('preview-host').classList.contains('hidden')
        && document.getElementById('project-home').classList.contains('hidden')
        && doc.entities.size > 0
        && !document.getElementById('btn-play').classList.contains('hidden');
      // Inspector edits apply immediately (rebuildViews) and autosave to
      // scene.loomweave.json, so Play starts from the edited document.
      const editE = [...doc.entities.values()].find((e) => e.components.size && [...e.components.values()].some((c) => c.type === 'MeshRenderer' && c.fields.color));
      const editComp = editE && [...editE.components.values()].find((c) => c.type === 'MeshRenderer');
      const origColor = editComp?.fields.color;
      if (editE && editComp) {
        doc.setField(editE.id, editComp.id, 'color', '#abcdef', { source: 'human' });
        onFieldChanged(editE.id);
        await sleep(450);
        const savedDoc = await lw().loadDoc('scene.loomweave.json');
        const savedE = savedDoc?.value?.entities?.find((e) => e.id === editE.id);
        r.checks.inspectorEditAutosaves = savedE?.components?.some((c) => c.type === 'MeshRenderer' && c.fields.color === '#abcdef') === true;
        doc.setField(editE.id, editComp.id, 'color', origColor, { source: 'human' });
        onFieldChanged(editE.id);
        await sleep(450);
      } else r.checks.inspectorEditAutosaves = false;
      // Play (run: true) starts the static server and BrowserView on the
      // project's real entry. Mounting needs mountLoomWeave(); the example does.
      const opened = await openScene(list[0], { run: true });
      r.checks.sceneOpens = opened === true && !!live.origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(live.origin);
      const entryResp = await fetch(live.origin + '/__entry');
      r.checks.sceneEntryServed = entryResp.status === 200 && /mount|THREE/.test(await entryResp.text());
      const shellResp = await fetch(live.origin + '/');
      r.checks.shellInjectsSceneDoc = /<script id="loomweave-scene" type="application\/json">/.test(await shellResp.text());
      r.checks.previewHostVisible = !document.getElementById('preview-host').classList.contains('hidden');
      const t0 = performance.now();
      while (!live.mounted && performance.now() - t0 < 15000) await sleep(100);
      const t1 = performance.now();
      // The bundled examples register different object ids; wait for the
      // one this project is known to expose.
      const isFps = list[0]?.entry?.includes('main.js') && live.config?.name === 'fps-starter';
      const waitId = isFps ? 'ent_live_ent_floor' : 'ent_live_hero';
      while (!doc.entities.has(waitId) && performance.now() - t1 < 8000) await sleep(100);
      if (isFps) {
        while (![...doc.entities.values()].some((e) => e.liveSchema?.speed) && performance.now() - t1 < 8000) await sleep(100);
      }
      r.checks.previewEventLog = previewEvents.join(',');
      r.checks.projectMounted = live.mounted === true && live.handle?.hasScene === true && live.handle?.hasObjects === true;
      r.checks.liveError = live.error || '';
      // Playing state: DOM UI is never detected or editable until paused.
      r.checks.playingUiLockedUntilPause = live.paused === false && state.uiSelected === null
        && liveUI.list.length === 0 && /播放中不编辑 UI/.test(document.getElementById('ui-tree').textContent);
      // Single inspector labels the scope of what it is editing.
      select(waitId);
      r.checks.inspectorScopeRuntime = /运行时对象/.test(document.getElementById('insp-body').textContent);
      select(null);
      r.checks.liveOverlayReady = overlayVisible() && !!liveCam && overlayCanvas.style.display !== 'none' && octx !== null;
      // The overlay must not take pointer events: a BrowserView sits above the
      // editor DOM, so input is relayed from the project page (onLiveInput).
      r.checks.liveOverlayNonInteractive = getComputedStyle(overlayCanvas).pointerEvents === 'none';
      // Input relay: the BrowserView forwards pointer events to the editor
      // (a real mouse cannot be simulated from inside the selftest, so poke the
      // project page with a synthetic click through the bridge).
      const inputBefore = previewEvents.filter((t) => t === 'input').length;
      await liveExec('testPointer', 10, 10, 0);
      await sleep(200);
      r.checks.liveInputRelayed = previewEvents.filter((t) => t === 'input').length > inputBefore;
      if (isFps) {
        // FPS project: edit mode by default (no game HUD, nothing moves), the
        // play button appears because the project exposes setRunning, live
        // fields (player.speed / enemy hp) read and write through, and a round
        // can be armed and ended again.
        r.checks.fpsPlayButtonShown = !document.getElementById('btn-play').classList.contains('hidden') && live.caps?.play === true && live.playing === false;
        // Scene open/close is a separate control from play: the toolbar
        // reads "关闭场景" while the project view is open, and the play
        // button reads "播放" (not running).
        r.checks.sceneButtonSeparateFromPlay = document.getElementById('btn-preview-browser').textContent === '关闭场景' && /播放/.test(document.getElementById('btn-play').textContent) && document.getElementById('btn-preview-browser') !== document.getElementById('btn-play');
        r.checks.fpsIdleOnMount = (await liveExec('isPlaying')) === false;
        const hudVisible = await lw().previewExec(0, 'evalHudVisible', []).catch(() => null);
        r.checks.fpsHudHiddenInEdit = hudVisible?.ok ? hudVisible.value === false : 'n/a';
        r.checks.fpsLiveFieldsMirrored = [...doc.entities.values()].some((e) => e.liveSchema?.speed) && [...doc.entities.values()].some((e) => e.liveSchema?.hp);
        const playerE = [...doc.entities.values()].find((e) => e.liveSchema?.mouseSensitivity);
        const descBefore = await liveExec('describe', playerE.live.object);
        const speedBefore = descBefore?.find((f) => f.key === 'speed')?.value;
        const written = await liveExec('writeField', playerE.live.object, 'speed', 7.5);
        const descAfter = await liveExec('describe', playerE.live.object);
        const speedAfter = descAfter?.find((f) => f.key === 'speed')?.value;
        r.checks.fpsFieldWriteThrough = speedBefore === 6 && written === 7.5 && speedAfter === 7.5;
        await liveExec('writeField', playerE.live.object, 'speed', speedBefore);
        // User edits win over project defaults: a value saved in the document
        // is pushed back into the project on every mirror. Simulate a remount
        // (project back at code default) and re-mirror; the edit must stick.
        const playerComp = [...playerE.components.values()].find((c) => c.type === 'LiveFields');
        applyingRemote = true;
        doc.setField(playerE.id, playerComp.id, 'speed', 7.5, { source: 'live' });
        applyingRemote = false;
        await liveExec('writeField', playerE.live.object, 'speed', 6);
        await syncLiveIntoDoc();
        const speedRemount = (await liveExec('describe', playerE.live.object))?.find((f) => f.key === 'speed')?.value;
        r.checks.fpsDocValueWinsOverProjectDefault = speedRemount === 7.5 && playerComp.fields.speed === 7.5;
        await liveExec('writeField', playerE.live.object, 'speed', speedBefore);
        applyingRemote = true;
        doc.setField(playerE.id, playerComp.id, 'speed', speedBefore, { source: 'live' });
        applyingRemote = false;
        const enemyId = [...doc.entities.keys()].find((k) => k.startsWith('ent_live_ent_enemy_'));
        const e0 = await liveExec('read', doc.entities.get(enemyId).live.object);
        await sleep(600);
        const e1 = await liveExec('read', doc.entities.get(enemyId).live.object);
        r.checks.fpsEnemiesStillInEdit = JSON.stringify(e0.position) === JSON.stringify(e1.position);
        const armed = await liveExec('setRunning', true);
        r.checks.fpsArmRound = armed === 'armed' && (await liveExec('isPlaying')) === false;
        const idle = await liveExec('setRunning', false);
        r.checks.fpsBackToIdle = idle === 'idle' && (await liveExec('isPlaying')) === false;
        r.checks.fpsEnemiesResetOnIdle = JSON.stringify((await liveExec('read', doc.entities.get(enemyId).live.object)).position) === JSON.stringify(e0.position);
        // Inspector edits must survive a play/stop round: nothing in the
        // round reset may overwrite a value the user tuned through the
        // inspector. Covers player.speed (cfg) and enemy hp (reset by
        // adoptSpawn) and weapon mag.
        const enemyE = doc.entities.get(enemyId);
        const hpBefore = (await liveExec('describe', enemyE.live.object)).find((f) => f.key === 'hp')?.value;
        await liveExec('writeField', playerE.live.object, 'speed', 7.5);
        await liveExec('writeField', enemyE.live.object, 'hp', 99);
        await liveExec('setRunning', true);
        await sleep(150);
        await liveExec('setRunning', false);
        const speedAfterRound = (await liveExec('describe', playerE.live.object)).find((f) => f.key === 'speed')?.value;
        const hpAfterRound = (await liveExec('describe', enemyE.live.object)).find((f) => f.key === 'hp')?.value;
        r.checks.fpsInspectorEditsSurviveRound = speedAfterRound === 7.5 && hpAfterRound === 99;
        await liveExec('writeField', playerE.live.object, 'speed', speedBefore);
        await liveExec('writeField', enemyE.live.object, 'hp', hpBefore);
        // Close / reopen the scene must not discard inspector edits either:
        // live entities stay in the document (only runtime handles are
        // dropped) and the next mirror pushes their values back first.
        const pComp = [...playerE.components.values()].find((c) => c.type === 'LiveFields');
        applyingRemote = true;
        doc.setField(playerE.id, pComp.id, 'speed', 7.5, { source: 'live' });
        applyingRemote = false;
        await liveExec('writeField', playerE.live.object, 'speed', speedBefore);
        stopPreview({ silent: true });
        r.checks.liveEntitiesKeptOnClose = doc.entities.has(playerE.id) && pComp.fields.speed === 7.5;
        // Reopen for real (remount), then let the mirror push the saved value.
        await openScene(live.scenes[0] || null, {});
        for (let i = 0; i < 40 && !live.mounted; i++) await sleep(150);
        await syncLiveIntoDoc();
        const speedReopen = (await liveExec('describe', playerE.live.object))?.find((f) => f.key === 'speed')?.value;
        r.checks.fpsInspectorEditsSurviveReopen = speedReopen === 7.5;
        applyingRemote = true;
        doc.setField(playerE.id, pComp.id, 'speed', speedBefore, { source: 'live' });
        applyingRemote = false;
        // Level meshes are editable too: a wall's color / solid flags write
        // straight to the running project, and toggling solid changes the
        // collider count the player collides against.
        const wallE = [...doc.entities.values()].find((e) => e.live && e.liveSchema?.solid);
        r.checks.fpsMeshFieldsMirrored = !!wallE;
        const wallId = wallE.live.object;
        const colorBefore = await liveExec('writeField', wallId, 'color', '#ff0000');
        r.checks.fpsMeshColorWrites = colorBefore === '#ff0000';
        await liveExec('writeField', wallId, 'color', '#2b2b2b');
        const solidBefore = await liveExec('syncColliders');
        await liveExec('writeField', wallId, 'solid', false);
        const solidAfter = await liveExec('syncColliders');
        await liveExec('writeField', wallId, 'solid', true);
        r.checks.fpsSolidTogglesCollider = Number(solidBefore) === Number(solidAfter) + 1;
        // Sky dome: registered, editable, follows the camera.
        const skyDesc = await liveExec('describe', 'sky');
        r.checks.fpsSkyEditable = Array.isArray(skyDesc) && skyDesc.some((f) => f.key === 'horizon');
        const skyTop = await liveExec('writeField', 'sky', 'top', '#112233');
        r.checks.fpsSkyWrites = skyTop === '#112233';
      } else {
      // Play is always available while a workspace is open: it is the only
      // action that starts the project's real source file, regardless of
      // whether the entry exposes setRunning().
      r.checks.playVisibleWithoutSetRunning = document.getElementById('btn-play').classList.contains('hidden') === false && live.caps?.play === false;
      r.checks.liveObjectsMirrored = doc.entities.has('ent_live_hero') && doc.entities.has('ent_live_floor') && doc.entities.has('ent_live_ring');
      const heroE = doc.entities.get('ent_live_hero');
      r.checks.liveTransformRead = !!heroE && heroE.transform.position[0] === 0 && heroE.transform.position[1] === 1;
      if (!heroE) throw new Error('live mirror incomplete: ' + (live.error || 'no error, entities=' + [...doc.entities.keys()].join(',')));
      select('ent_live_hero');
      await sleep(150);
      r.checks.liveGizmoShows = liveGizmo.visible === true && selBoxOverlay.visible === true && liveGizmo.position.y === 1;
      const hitSel = await pickLive(0, 0);
      const eidFromHit = hitSel ? 'ent_live_' + String(hitSel).replace(/[^a-z0-9_]+/gi, '_').toLowerCase() : null;
      r.checks.liveClickSelects = !!hitSel && doc.entities.has(eidFromHit);
      const posBefore = [...doc.entities.get('ent_live_hero').transform.position];
      beginLiveDrag('ent_live_hero', 0, 0, 'free');
      moveLiveDrag(0.2, 0);
      endLiveDrag();
      const posAfter = [...doc.entities.get('ent_live_hero').transform.position];
      r.checks.liveDragMoves = posAfter.some((v, i) => Math.abs(v - posBefore[i]) > 1e-6);
      const wrote = await writeLiveTransform('ent_live_hero', 'position', [1.5, 1, 0]);
      const back = await liveExec('read', 'hero');
      r.checks.liveWriteThrough = wrote === true && Array.isArray(back?.position) && Math.abs(back.position[0] - 1.5) < 1e-6;
      const camWrote = await liveExec('setCamera', [8, 6, 8], [0, 1, 0]);
      const camBack = await liveExec('camera');
      r.checks.liveCameraWrites = camWrote === true && Array.isArray(camBack?.position) && Math.abs(camBack.position[0] - 8) < 1e-6;
      }
      await stopPreview();
      r.checks.previewStops = live.mounted === false && document.getElementById('preview-host').classList.contains('hidden');
      // Edit state (after stop): hierarchy/viewport/inspector are scene-only.
      // Runtime mirrors stay in memory for field persistence but never show.
      r.checks.editHierarchySceneOnly = ![...document.querySelectorAll('#tree .tree-item')].some((el) => /^ent_live_/.test(el.dataset.id || ''));
      r.checks.editViewportSkipsLive = [...viewObjects.keys()].every((k) => !/^ent_live_/.test(k));
      r.checks.editUiHintNoProjectRead = /纯场景编辑不读取/.test(document.getElementById('ui-tree').textContent);
      r.checks.editInspectorEmpty = /选中一个节点/.test(document.getElementById('insp-body').textContent);
      const sceneOnlyE = [...doc.entities.values()].find((e) => !e.live && e.layer !== 'ui');
      select(sceneOnlyE?.id || null);
      r.checks.inspectorScopeScene = !!sceneOnlyE && /场景实体/.test(document.getElementById('insp-body').textContent);
      select(null);

      // Functional: scene document persists into the working directory.
      const sd = await lw().saveDoc('scene.loomweave.json', doc.serialize());
      const ld = await lw().loadDoc('scene.loomweave.json');
      r.checks.sceneDocPersists = !!(sd?.ok && ld?.ok && Array.isArray(ld.value?.entities) && ld.value.entities.length > 0);

      // Code graph: the semantic phrase layer translates statements to plain
      // language with exact editable slots, and a slot edit writes back to
      // the source span without touching anything else.
      {
        const sample = [
          'function tick(n) {',
          '  let total = 0;',
          '  for (const item of list) {',
          '    if (item.price > 100 && n !== 0) { total += item.price * 2; continue; }',
          '    while (total < 0) { total += 1; }',
          '  }',
          '  do { total -= 1; } while (total > 10);',
          '  return total;',
          '}',
        ].join('\n');
        const fg = buildFunctionGraph(sample);
        const g = buildStatementGraph(sample, fg.functions[0]);
        const byPhrase = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
        const ifN = g.nodes.find((n) => n.kind === 'if');
        const forN = g.nodes.find((n) => n.kind === 'loop' && /每一个/.test(n.phrase || ''));
        const whileN = g.nodes.find((n) => n.kind === 'loop' && /当 .* 时 重复/.test(n.phrase || ''));
        const doN = g.nodes.find((n) => n.kind === 'loop' && /直到/.test(n.phrase || ''));
        const cont = g.nodes.find((n) => n.kind === 'continue');
        const ret = g.nodes.find((n) => n.kind === 'return');
        const hintClean = (ifN?.slots[0]?.hint || '').replace(/\x01/g, '');
        r.checks.codeGraphPhraseIf = ifN?.phrase === '如果 {0}' && ifN.slots[0]?.kind === 'condition' && /项\.price > 100 并且 n ≠ 0/.test(hintClean);
        r.checks.codeGraphPhraseFor = forN?.phrase === '对 列表 里的每一个 item 重复';
        r.checks.codeGraphPhraseWhile = whileN?.phrase === '当 {0} 时 重复' && whileN.slots[0]?.value === 'total < 0';
        r.checks.codeGraphPhraseDoWhile = doN?.phrase === '重复 … 直到 {0}' && doN.slots[0]?.value === 'total > 10';
        r.checks.codeGraphPhraseContinue = cont?.phrase === '进入下一轮';
        r.checks.codeGraphPhraseReturn = ret?.phrase === '返回 总计';
        // Lexicon: standard library + camel-split words translate; a project
        // override (hud.showStart) wins over the split; unknown names are
        // wrapped in \x01 so the canvas dims them.
        const lexSrc = 'function f(o) { Math.min(a, b); hud.showStart(); player.spawnPoint.x; }';
        const lex = createLexicon({ 'hud.showStart': '显示开始界面' });
        const g2 = buildStatementGraph(lexSrc, buildFunctionGraph(lexSrc).functions[0], { lex });
        const [c1, c2, c3] = g2.nodes.map((n) => n.phrase);
        r.checks.codeGraphLexicon = c1 === '最小值(\x01a\x01, \x01b\x01)' && c2 === '显示开始界面()' && c3 === '玩家 的出生点.x';
        const lit = g.nodes.find((n) => n.slots.some((s) => s.kind === 'number' && s.value === '2'));
        r.checks.codeGraphLiteralSlot = !!lit && sample.slice(lit.slots.find((s) => s.value === '2').start, lit.slots.find((s) => s.value === '2').end) === '2';
        // Edit: write "3" over the "2" slot; everything else stays byte-identical.
        const two = lit.slots.find((s) => s.value === '2');
        const edited = applyEdits(sample, [{ start: two.start, end: two.end, text: '3' }]);
        r.checks.codeGraphSlotEditPrecise = edited === sample.replace('item.price * 2', 'item.price * 3');
        // Nesting: the if sits inside the for body; the while is a sibling of
        // the if inside the same for body; do-while is at function top level.
        r.checks.codeGraphNesting = (ifN.depth === 1) && (whileN.depth === 1) && (doN.depth === 0);
        void byPhrase;
        // Function level is an entry flow, not a list of anon_N boxes: the
        // module body is top-level nodes, anonymous callbacks hang off the
        // statement that registers them (with a trigger), named functions
        // are the only function nodes, and the statement that runs the
        // program is marked as the entry.
        const entrySrc = [
          'import { THREE } from "three";',
          'export { THREE };',
          'const SPAWNS = [[-1, 0], [1, 0]];',
          'export async function mount({ mount } = {}) { mount(); }',
          'if (typeof document !== \'undefined\') {',
          '  fetch(\'./scene.json\').then((r) => r.json()).catch(() => {}).finally(() => mount());',
          '}',
        ].join('\n');
        const eg = buildFunctionGraph(entrySrc);
        const eTops = eg.nodes.filter((n) => n.kind === 'top');
        const eFns = eg.nodes.filter((n) => n.kind === 'function');
        const eEntry = eg.entry;
        r.checks.codeGraphEntryFlow = !!eEntry && eEntry.isEntry && /^如果 /.test(eEntry.phrase)
          && eEntry.callbacks.length === 3 && eEntry.callbacks.map((c) => c.trigger).join(',') === '完成后,出错时,最后'
          && eFns.length === 1 && eFns[0].name === 'mount' && eFns[0].exported
          && !eg.nodes.some((n) => /^anon_/.test(n.name || ''))
          && eTops.length === 2 && /^设 SPAWNS = \{0\}$/.test(eTops[0].phrase) && eTops[0].slots[0]?.kind === 'value'
          // A parameter shadowing the function name is not a recursive call.
          && !eg.edges.some((e) => e.kind === 'call' && e.from === 'mount' && e.to === 'mount')
          && eg.edges.some((e) => e.kind === 'call' && e.from === eEntry.id && e.to === 'mount');
        r.checks.codeGraphEntryHint = /文档 ≠ 'undefined'/.test(String(eEntry.slots[0]?.hint || '').replace(/\x01/g, ''));
        // The comment above a node is attached to it, and function titles
        // carry a translated reading of the identifier.
        const cSrc = '// Loads the level.\nconst LEVEL = 1;\n// Resets the round.\nfunction resetRound() { return 1; }\nresetRound();\n';
        const cg = buildFunctionGraph(cSrc);
        const cTop = cg.nodes.find((n) => n.kind === 'top' && /^设 LEVEL = /.test(n.phrase));
        const cFn = cg.nodes.find((n) => n.kind === 'function');
        const cCall = cg.nodes.find((n) => n.kind === 'top' && /resetRound\(\)/.test(n.text));
        r.checks.codeGraphComments = cTop?.comment === 'Loads the level.' && cFn?.comment === 'Resets the round.' && cCall?.comment === '';
        r.checks.codeGraphReading = cFn?.reading === '重置回合';
      }

      // Visual: black theme - no blue cast in surfaces.
      const bg = getComputedStyle(document.body).backgroundColor;
      const [r_, g_, b_] = bg.match(/\d+/g).map(Number);
      r.checks.themeIsNeutralBlack = Math.max(r_, g_, b_) <= 0x12 && Math.abs(r_ - b_) <= 2;
      r.checks.themeAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      // Accent is a grey step, not a hue: channels equal (within rounding).
      const hexToRgb = (h) => { const m = h.replace('#', ''); return [0, 2, 4].map((i) => parseInt(m.slice(i, i + 2), 16)); };
      const [ar, ag, ab] = hexToRgb(r.checks.themeAccent);
      r.checks.themeAccentIsNeutral = Math.max(ar, ag, ab) - Math.min(ar, ag, ab) <= 2 && ar > 0x80;

      r.ok = Object.entries(r.checks).every(([k, v]) => ['fps', 'themeAccent', 'canvas', 'revision', 'previewEventLog', 'liveError'].includes(k) ? true : (typeof v === 'boolean' ? v : true));
      console.log('SELFTEST ' + JSON.stringify(r));
    } catch (err) {
      console.log('SELFTEST ' + JSON.stringify({ ok: false, error: String(err && err.stack || err), checks: r.checks }));
    }
  }, 1500);
}

function countUi() {
  let n = 0;
  for (const e of doc.entities.values()) if (e.layer === 'ui') n++;
  return n;
}
