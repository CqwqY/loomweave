// LoomWeave editor entry: wires document -> Three.js viewport -> panels -> AI bridge.

import { SceneDocument, isUIComponent, newEntityId } from '../src/doc.js';
import { Bridge } from '../src/bridge.js';

const doc = new SceneDocument();

// ---- state ------------------------------------------------------------------

const state = {
  mode: 'edit',            // edit | preview
  vp: '3d',                // 3d | 2d
  gizmo: 'translate',      // translate | rotate | scale | rect
  workspace: 'scene',      // scene | ui | assets
  selected: null,
  openFile: null,
  layerVisible: { world: true, ui: true },
  aiPermission: 'pending'  // readonly | write | pending
};

// ---- viewport (Three.js) ------------------------------------------------------

const canvas = document.getElementById('viewport');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050505);
const grid = new THREE.GridHelper(40, 40, 0x2a2a2a, 0x1a1a1a);
scene.add(grid);
const axes = new THREE.AxesHelper(2);
scene.add(axes);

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

// Orbit-ish controls (Alt+drag orbit, middle pan, wheel zoom) per spec 2.7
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
  if (e.button === 1 || (e.button === 0 && e.altKey)) {
    dragging = { kind: e.button === 1 ? 'pan' : 'orbit', x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
  } else if (e.button === 0 && !e.altKey) {
    pick(e);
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
}, { passive: false });

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
function pick(e) {
  const r = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - r.left) / r.width) * 2 - 1;
  pointer.y = -((e.clientY - r.top) / r.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(viewObjects, false);
  if (hits.length) select(hits[0].object.userData.entityId);
  else select(null);
}

// ---- entity -> Three.js object sync --------------------------------------------

const viewObjects = new Map(); // entityId -> Object3D

function geoFor(kind) {
  switch (kind) {
    case 'sphere': return new THREE.SphereGeometry(0.5, 32, 16);
    case 'plane': return new THREE.PlaneGeometry(1, 1);
    case 'cylinder': return new THREE.CylinderGeometry(0.5, 0.5, 1, 24);
    default: return new THREE.BoxGeometry(1, 1, 1);
  }
}

function materialFor(entity) {
  const c = [...entity.components.values()].find((x) => x.type === 'MeshRenderer');
  const color = c?.fields?.color || '#c9c9c9';
  return new THREE.MeshStandardMaterial({ color, transparent: true, opacity: entity.pending ? 0.45 : 1 });
}

function buildObject(entity) {
  const mesh = [...entity.components.values()].find((x) => x.type === 'MeshRenderer');
  const light = [...entity.components.values()].find((x) => x.type === 'Light');
  let obj;
  if (mesh) {
    obj = new THREE.Mesh(geoFor(mesh.fields.mesh), materialFor(entity));
    obj.castShadow = !!mesh.fields.castShadow;
  } else if (light) {
    obj = new THREE.DirectionalLight(light.fields.color, Number(light.fields.intensity) || 1);
  } else {
    obj = new THREE.Object3D();
    const helper = new THREE.AxesHelper(0.4);
    obj.add(helper);
  }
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
  if (obj.isMesh) {
    obj.material.opacity = entity.pending ? 0.45 : 1;
    obj.material.color.set([...entity.components.values()].find((x) => x.type === 'MeshRenderer')?.fields?.color || '#c9c9c9');
  }
}

function rebuildViews() {
  for (const o of viewObjects.values()) scene.remove(o);
  viewObjects.clear();
  for (const e of doc.entities.values()) {
    if (e.layer === 'ui') continue; // UI layer renders in the 2D canvas
    const o = buildObject(e);
    syncObject(o, e);
    scene.add(o);
    viewObjects.set(e.id, o);
  }
}

// ---- selection + gizmo ---------------------------------------------------------

const selBox = new THREE.Box3Helper(new THREE.Box3(), 0xe8b04a);
selBox.visible = false;
scene.add(selBox);

// Box3Helper has no setFromObject; the Box3 it wraps does.
function frameSelection(obj) {
  if (!obj) { selBox.visible = false; return; }
  selBox.box.setFromObject(obj);
  selBox.visible = true;
}

function select(id) {
  state.selected = id;
  const hud = document.getElementById('hud-sel');
  if (id && doc.entities.has(id)) {
    const e = doc.entities.get(id);
    hud.textContent = `${e.name} (${e.id})`;
    frameSelection(viewObjects.get(id));
  } else {
    hud.textContent = '未选中';
    selBox.visible = false;
  }
  renderInspector();
  renderTree();
}

// ---- hierarchy tree -------------------------------------------------------------

function renderTree() {
  const tree = document.getElementById('tree');
  tree.innerHTML = '';
  const mk = (e, depth) => {
    const div = document.createElement('div');
    div.className = 'tree-item' + (e.id === state.selected ? ' selected' : '') + (e.pending ? ' pending-node' : '') + (depth > 0 ? ' child' : '');
    div.textContent = e.name;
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
  for (const [key, label] of [['world', '世界层'], ['ui', 'UI 层']]) {
    const g = document.createElement('div');
    g.className = 'tree-group';
    g.textContent = label;
    tree.appendChild(g);
    for (const id of doc.root[key]) if (doc.entities.has(id)) mk(doc.entities.get(id), 0);
  }
}

// ---- inspector -------------------------------------------------------------------

const FIELD_LABELS = {
  position: '位置', rotation: '旋转', scale: '缩放',
  mesh: '网格', material: '材质', castShadow: '投射阴影', receiveShadow: '接收阴影',
  type: '类型', color: '颜色', intensity: '强度', range: '范围', shadow: '阴影',
  projection: '投影', fov: 'FOV', near: '近裁面', far: '远裁面', clearColor: '背景色',
  mass: '质量', drag: '阻力', gravity: '重力', isKinematic: '运动学',
  shape: '形状', size: '尺寸', isTrigger: '触发器',
  script: '脚本', vars: '变量',
  sprite: '图片', raycastTarget: '射线目标',
  interactable: '可交互', transition: '过渡', onClick: 'OnClick',
  text: '文本', fontSize: '字号', alignment: '对齐', font: '字体',
  placeholder: '占位符', content: '内容', contentType: '内容类型', onSubmit: 'OnSubmit',
  minValue: '最小值', maxValue: '最大值', value: '值', onValueChanged: 'OnValueChanged',
  isOn: '开启', movementType: '移动类型', horizontal: '水平', vertical: '垂直'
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

function numberInput(val, onChange) {
  const i = document.createElement('input');
  i.type = 'number';
  i.step = '0.1';
  i.value = val;
  i.addEventListener('change', () => onChange(parseFloat(i.value) || 0));
  return i;
}

function renderInspector() {
  const body = document.getElementById('insp-body');
  body.innerHTML = '';
  const id = state.selected;
  if (!id || !doc.entities.has(id)) {
    body.innerHTML = '<p class="empty">选中一个节点以编辑属性</p>';
    return;
  }
  const e = doc.entities.get(id);

  if (e.pending) {
    const bar = document.createElement('div');
    bar.className = 'accept-bar';
    bar.innerHTML = '<span>AI 建议 - 待确认</span>';
    const acc = document.createElement('button');
    acc.className = 'accept';
    acc.textContent = '接受';
    acc.onclick = () => { doc.acceptPending(id); toast('已接受 AI 建议'); };
    const rej = document.createElement('button');
    rej.textContent = '拒绝';
    rej.onclick = () => { doc.rejectPending(id); select(null); toast('已拒绝'); };
    bar.appendChild(acc); bar.appendChild(rej);
    body.appendChild(bar);
  }

  const title = document.createElement('div');
  title.className = 'insp-title';
  const name = document.createElement('input');
  name.type = 'text';
  name.value = e.name;
  name.addEventListener('change', () => { e.name = name.value; renderTree(); });
  const eid = document.createElement('span');
  eid.className = 'insp-id';
  eid.textContent = e.id;
  title.appendChild(name); title.appendChild(eid);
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
      v.appendChild(numberInput(val, (nv) => {
        const arr = [...e.transform[key]];
        arr[i] = nv;
        doc.setTransform(id, key, arr, { source: 'human' });
        const o = viewObjects.get(id);
        if (o) { syncObject(o, e); frameSelection(o); }
        pushCode();
      }));
    });
    row.appendChild(v);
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
    g.innerHTML = `<summary>${c.type}</summary>`;
    const fields = document.createElement('div');
    fields.className = 'fields';
    for (const [k, val] of Object.entries(c.fields)) {
      let input;
      if (typeof val === 'number') input = numberInput(val, (nv) => { doc.setField(id, c.id, k, nv, { source: 'human' }); onFieldChanged(id); });
      else if (typeof val === 'boolean') {
        input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = val;
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.checked, { source: 'human' }); onFieldChanged(id); });
      } else if (typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val)) {
        input = document.createElement('input');
        input.type = 'color';
        input.value = val;
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.value, { source: 'human' }); onFieldChanged(id); });
      } else {
        input = document.createElement('input');
        input.type = 'text';
        input.value = val == null ? '' : String(val);
        input.addEventListener('change', () => { doc.setField(id, c.id, k, input.value, { source: 'human' }); onFieldChanged(id); });
      }
      fields.appendChild(fieldRow(FIELD_LABELS[k] || k, input, `fld_${c.id.slice(4)}_${k}`, c.pending));
    }
    const actions = document.createElement('div');
    actions.className = 'comp-actions';
    const rm = document.createElement('button');
    rm.textContent = '移除组件';
    rm.onclick = () => { e.components.delete(c.id); renderInspector(); rebuildViews(); pushCode(); };
    actions.appendChild(rm);
    fields.appendChild(actions);
    g.appendChild(fields);
    body.appendChild(g);
  }
}

function onFieldChanged(id) {
  const e = doc.entities.get(id);
  const o = viewObjects.get(id);
  if (o && e) { rebuildViews(); select(id); }
  pushCode();
}

// ---- code panel -------------------------------------------------------------------

let codeTimer = null;
function pushCode() {
  clearTimeout(codeTimer);
  codeTimer = setTimeout(() => {
    const view = document.getElementById('code-view');
    if (!view) return;
    // A script opened from the file explorer owns the code view; the scene
    // export only takes over when no script is open.
    if (fileState.open) return;
    view.dataset.editing = '';
    view.textContent = exportSceneJs();
  }, 250);
}

function exportSceneJs() {
  const lines = [];
  lines.push("// LoomWeave generated - human-confirmed scene");
  lines.push("import * as THREE from 'three';");
  lines.push('');
  const world = [...doc.entities.values()].filter((e) => e.layer !== 'ui' && !e.pending);
  let n = 0;
  for (const e of world) {
    const mesh = [...e.components.values()].find((c) => c.type === 'MeshRenderer');
    const light = [...e.components.values()].find((c) => c.type === 'Light');
    const v = `n${n++}`;
    if (mesh) {
      const geo = { box: 'BoxGeometry(1,1,1)', sphere: 'SphereGeometry(0.5,32,16)', plane: 'PlaneGeometry(1,1)', cylinder: 'CylinderGeometry(0.5,0.5,1,24)' }[mesh.fields.mesh] || 'BoxGeometry(1,1,1)';
      lines.push(`// ${e.name} (${e.id})`);
      lines.push(`const ${v} = new THREE.Mesh(new THREE.${geo}, new THREE.MeshStandardMaterial({ color: '${mesh.fields.color || '#c9c9c9'}' }));`);
    } else if (light) {
      lines.push(`// ${e.name} (${e.id})`);
      lines.push(`const ${v} = new THREE.DirectionalLight('${light.fields.color}', ${Number(light.fields.intensity) || 1});`);
    } else {
      lines.push(`// ${e.name} (${e.id})`);
      lines.push(`const ${v} = new THREE.Object3D();`);
    }
    lines.push(`${v}.position.set(${e.transform.position.join(', ')});`);
    lines.push(`${v}.rotation.set(${e.transform.rotation.join(', ')});`);
    lines.push(`${v}.scale.set(${e.transform.scale.join(', ')});`);
    lines.push(`scene.add(${v});`);
    lines.push('');
  }
  return lines.join('\n');
}

// ---- console / toast -----------------------------------------------------------------

function log(msg, kind = '') {
  const list = document.getElementById('log-list');
  const div = document.createElement('div');
  div.className = 'log-item ' + kind;
  const t = new Date().toLocaleTimeString();
  div.innerHTML = `<span class="t">${t}</span>${escapeHtml(msg)}`;
  list.prepend(div);
  if (list.children.length > 200) list.lastChild.remove();
}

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
// The left column is a project file explorer. Scripts live in doc.files and
// are editable in the code tab; scene/ui/assets are virtual entries that map
// to workspaces.

const FILE_KIND = {
  scene: { icon: 'S', label: '场景', ws: 'scene' },
  ui: { icon: 'U', label: 'UI', ws: 'ui' },
  assets: { icon: 'A', label: '资源', ws: 'assets' },
  script: { icon: 'J', label: '脚本', ws: 'assets' }
};

const defaultFiles = [
  { path: 'scene/main.scene', kind: 'scene' },
  { path: 'ui/hud.ui', kind: 'ui' },
  { path: 'assets/', kind: 'assets' }
];

function ensureFiles() {
  if (!doc.files) doc.files = new Map();
  if (doc.files.size === 0) {
    for (const f of defaultFiles) doc.files.set(f.path, { path: f.path, kind: f.kind, content: '' });
    // A starter script so the explorer is not empty on first launch.
    doc.files.set('scripts/player.js', { path: 'scripts/player.js', kind: 'script', content: starterScript() });
  }
  if (!state.openFile) state.openFile = 'scripts/player.js';
}

function starterScript() {
  return [
    '// LoomWeave script. Attach to an entity via a Script component.',
    '// The editor exports this file as-is; it runs in the browser.',
    '',
    'export default function player({ entity, THREE, scene, dt }) {',
    '  // Called every frame while previewing. Mutate the Three.js object:',
    '  // obj.rotation.y += dt;',
    '}',
    ''
  ].join('\n');
}

const fileState = { open: null };

function fileKindOf(path) {
  const f = doc.files?.get(path);
  if (f?.kind) return f.kind;
  if (/\.(scene)$/i.test(path)) return 'scene';
  if (/\.(ui)$/i.test(path)) return 'ui';
  if (/\.(js|mjs|ts)$/i.test(path)) return 'script';
  return 'assets';
}

function renderFiles() {
  ensureFiles();
  const root = document.getElementById('file-tree');
  root.innerHTML = '';
  const groups = new Map(); // top folder -> entries
  for (const f of doc.files.values()) {
    const top = f.path.includes('/') ? f.path.split('/')[0] : '/';
    if (!groups.has(top)) groups.set(top, []);
    groups.get(top).push(f);
  }
  for (const [top, list] of [...groups.entries()].sort()) {
    const g = document.createElement('div');
    g.className = 'file-group';
    g.textContent = top === '/' ? '项目' : top;
    root.appendChild(g);
    for (const f of list.sort((a, b) => a.path.localeCompare(b.path))) {
      const kind = fileKindOf(f.path);
      const meta = FILE_KIND[kind] || FILE_KIND.assets;
      const div = document.createElement('div');
      div.className = 'file-item' + (fileState.open === f.path ? ' selected' : '');
      div.dataset.path = f.path;
      div.innerHTML = `<span class="ficon">${meta.icon}</span><span class="fname" title="${escapeHtml(f.path)}">${escapeHtml(f.path.split('/').pop() || f.path)}</span>`;
      if (kind === 'script') {
        const del = document.createElement('button');
        del.className = 'fdel';
        del.title = '删除文件';
        del.textContent = 'x';
        del.addEventListener('click', (ev) => { ev.stopPropagation(); removeFile(f.path); });
        div.appendChild(del);
        div.addEventListener('click', () => openFile(f.path));
      } else {
        div.addEventListener('click', () => switchWorkspace(meta.ws, { fromFile: true }));
      }
      root.appendChild(div);
    }
  }
}

function openFile(path) {
  const f = doc.files?.get(path);
  if (!f) return;
  fileState.open = path;
  document.querySelector('[data-tab="code"]').click();
  const view = document.getElementById('code-view');
  view.textContent = f.content || '';
  view.dataset.editing = path;
  renderFiles();
  log(`打开 ${path}`, 'ok');
}

function newFile() {
  ensureFiles();
  let n = 1;
  let path;
  do { path = `scripts/untitled-${n++}.js`; } while (doc.files.has(path));
  doc.files.set(path, { path, kind: 'script', content: starterScript() });
  doc.revision++;
  renderFiles();
  openFile(path);
  log(`新建 ${path}`, 'ok');
}

function removeFile(path) {
  if (!doc.files.has(path)) return;
  doc.files.delete(path);
  if (fileState.open === path) fileState.open = null;
  doc.revision++;
  renderFiles();
  log(`删除 ${path}`);
}

// Code tab: make the export view editable when a script is open, and save on
// Ctrl+S / blur back into doc.files.
function wireCodeEditing() {
  const view = document.getElementById('code-view');
  view.setAttribute('contenteditable', 'true');
  view.setAttribute('spellcheck', 'false');
  view.addEventListener('blur', () => saveOpenFile(view));
  view.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveOpenFile(view); }
  });
}

function saveOpenFile(view) {
  const path = view.dataset.editing;
  if (!path || !doc.files?.has(path)) return;
  doc.files.get(path).content = view.innerText;
  log(`已保存 ${path}`, 'ok');
}

// ---- workspaces -----------------------------------------------------------------------
// scene: world + ui editing (the viewport). ui: 2D UI designer. assets: files.

function switchWorkspace(ws, { fromFile = false } = {}) {
  if (!['scene', 'ui', 'assets'].includes(ws)) return false;
  state.workspace = ws;
  document.querySelectorAll('#workspace-seg button').forEach((b) => b.classList.toggle('active', b.dataset.ws === ws));
  if (ws === 'ui') {
    if (state.vp !== '2d') document.querySelector('#vp-seg [data-vp="2d"]').click();
    if (state.layerVisible.ui === false) { state.layerVisible.ui = true; document.getElementById('layer-ui').checked = true; rebuildViews(); }
  } else if (ws === 'scene') {
    if (state.vp !== '3d') document.querySelector('#vp-seg [data-vp="3d"]').click();
  } else if (ws === 'assets') {
    // Assets workspace = open the file explorer's first script in the code tab.
    const first = [...(doc.files?.values() || [])].find((f) => f.kind === 'script');
    if (first) openFile(first.path);
    else if (!fromFile) toast('没有脚本文件');
  }
  log(`工作空间: ${ws}`, 'ok');
  return true;
}

// ---- AI bridge + pending drawer --------------------------------------------------------

// Set while applying a request that came from an MCP client, so the doc
// listener below does not echo the resulting change back as a "human" edit.
let applyingRemote = false;

function snapshotAndBroadcast(source) {
  bridge.send('doc', { doc: doc.serialize(), source });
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
        const changed = doc.setField(p.entityId, p.componentId, p.path, p.value, { source: 'ai', pending: true });
        applyingRemote = false;
        log(`AI 建议修改字段 ${p.path}`, 'ai');
        refreshPending();
        if (rid) bridge.ack(rid, { ok: true, changed, doc: doc.serialize() });
      } catch (err) {
        applyingRemote = false;
        log(String(err.message), 'err');
        if (rid) bridge.ack(rid, { ok: false, error: String(err.message) });
      }
      return;
    }
    if (msg.type === 'ack') return; // hub -> mcp only; editor never receives
    if (msg.type === 'switchWorkspace') {
      const ok = switchWorkspace(msg.payload?.workspace);
      if (rid) bridge.ack(rid, { ok, workspace: state.workspace, doc: doc.serialize() });
      return;
    }
    if (msg.type === 'listFiles') {
      ensureFiles();
      const files = [...doc.files.values()].map((f) => ({ path: f.path, kind: f.kind }));
      if (rid) bridge.ack(rid, { ok: true, files });
      return;
    }
    if (msg.type === 'readFile') {
      const f = doc.files?.get(msg.payload?.path);
      if (rid) bridge.ack(rid, f ? { ok: true, path: f.path, content: f.content } : { ok: false, error: 'file not found' });
      return;
    }
    if (msg.type === 'writeFile') {
      const p = msg.payload || {};
      if (!p?.path) { if (rid) bridge.ack(rid, { ok: false, error: 'path required' }); return; }
      ensureFiles();
      const existed = doc.files.has(p.path);
      doc.files.set(p.path, { path: p.path, kind: fileKindOf(p.path), content: String(p.content ?? '') });
      doc.revision++;
      renderFiles();
      if (fileState.open === p.path) openFile(p.path);
      log(`${existed ? 'AI 修改' : 'AI 新建'} ${p.path}`, 'ai');
      if (rid) bridge.ack(rid, { ok: true, path: p.path, created: !existed });
      return;
    }
  }
});

// Every human-side change is pushed to the hub so MCP clients stay current.
doc.subscribe((evt) => {
  if (applyingRemote) return;
  if (evt.source === 'ai') return;
  snapshotAndBroadcast('human');
});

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
  const overlay = document.getElementById('ai-overlay');
  overlay.classList.toggle('hidden', ids.length === 0);
  rebuildViews();
  renderTree();
  if (state.selected && doc.entities.has(state.selected)) renderInspector();
}

// ---- toolbar wiring ----------------------------------------------------------------------

document.querySelectorAll('#mode-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    state.mode = b.dataset.mode;
    document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.toggle('active', x === b));
    grid.visible = axes.visible = selBox.visible = state.mode === 'edit' && !!state.selected;
    if (state.mode === 'preview') { grid.visible = false; axes.visible = false; selBox.visible = false; }
  });
});

document.querySelectorAll('#vp-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    state.vp = b.dataset.vp;
    document.querySelectorAll('#vp-seg button').forEach((x) => x.classList.toggle('active', x === b));
    camera = state.vp === '2d' ? ortho : persp;
    grid.visible = state.vp === '3d';
    axes.visible = state.vp === '3d' && state.mode === 'edit';
  });
});

document.querySelectorAll('#gizmo-seg button').forEach((b) => {
  b.addEventListener('click', () => {
    state.gizmo = b.dataset.gizmo;
    document.querySelectorAll('#gizmo-seg button').forEach((x) => x.classList.toggle('active', x === b));
  });
});

document.getElementById('btn-undo').onclick = () => { const u = doc.undoLast(); if (u) { rebuildViews(); renderTree(); select(state.selected); pushCode(); } };
document.getElementById('btn-redo').onclick = () => { const u = doc.redoLast(); if (u) { rebuildViews(); renderTree(); select(state.selected); pushCode(); } };
document.getElementById('btn-play').onclick = () => { state.mode = state.mode === 'preview' ? 'edit' : 'preview'; log(state.mode === 'preview' ? '预览模式' : '编辑模式'); };

document.getElementById('btn-add-entity').onclick = () => {
  doc.beginAction('addEntity');
  const e = doc.addEntity({ name: 'Entity', layer: state.vp === '2d' ? 'ui' : 'world' });
  doc.addComponent(e.id, 'MeshRenderer', { mesh: 'box' });
  doc.endAction();
  rebuildViews(); renderTree(); select(e.id); pushCode();
  log(`添加实体 ${e.id}`, 'ok');
};

document.getElementById('btn-add-comp').onclick = () => {
  if (!state.selected) return toast('先选中一个节点');
  const e = doc.entities.get(state.selected);
  const type = e.layer === 'ui' ? 'Text' : 'Light';
  try {
    doc.addComponent(state.selected, type);
    renderInspector(); rebuildViews(); pushCode();
    log(`添加组件 ${type}`, 'ok');
  } catch (err) { log(err.message, 'err'); }
};

document.getElementById('btn-pending').onclick = () => {
  const ids = doc.pendingIds();
  if (!ids.length) return toast('没有待确认的 AI 建议');
  select(ids[0]);
  toast(`${ids.length} 条 AI 建议待确认`);
};

document.getElementById('btn-export').onclick = () => {
  document.querySelector('[data-tab="code"]').click();
  pushCode();
  toast('代码已生成到代码页签');
};

document.getElementById('layer-world').onchange = (e) => { state.layerVisible.world = e.target.checked; rebuildViews(); };
document.getElementById('layer-ui').onchange = (e) => { state.layerVisible.ui = e.target.checked; rebuildViews(); };

document.querySelectorAll('#workspace-seg button').forEach((b) => {
  b.addEventListener('click', () => switchWorkspace(b.dataset.ws));
});
document.getElementById('btn-new-file').onclick = () => newFile();

document.querySelectorAll('.tabs button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    for (const id of ['console-body', 'assets-body', 'code-body']) {
      document.getElementById(id).classList.toggle('hidden', id !== `${b.dataset.tab}-body`);
    }
  });
});

document.getElementById('btn-collapse').onclick = (e) => {
  const app = document.getElementById('app');
  const collapsed = app.dataset.collapsed === '1';
  app.dataset.collapsed = collapsed ? '0' : '1';
  app.style.gridTemplateRows = collapsed ? '40px 1fr 180px' : '40px 1fr 32px';
  e.target.textContent = collapsed ? '收起' : '展开';
};

// ---- keyboard shortcuts (W/E/R/T, F, Shift+F, Delete) ------------------------------------------

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const map = { w: 'translate', e: 'rotate', r: 'scale', t: 'rect' };
  const k = e.key.toLowerCase();
  if (map[k]) document.querySelector(`#gizmo-seg [data-gizmo="${map[k]}"]`).click();
  if (k === 'f' && state.selected) {
    const o = viewObjects.get(state.selected);
    if (o) {
      const box = new THREE.Box3().setFromObject(o);
      const c = box.getCenter(new THREE.Vector3());
      cam.target.copy(c);
      if (e.shiftKey) { cam.target.set(0, 1, 0); cam.dist = 11; cam.theta = Math.PI / 4; cam.phi = Math.PI / 3.2; }
      applyCam();
    }
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
    doc.removeEntity(state.selected);
    select(null);
    rebuildViews(); renderTree(); pushCode();
  }
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); document.getElementById('btn-undo').click(); }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); document.getElementById('btn-redo').click(); }
});

// ---- resize + loop ---------------------------------------------------------------------------

function resize() {
  const r = canvas.parentElement.getBoundingClientRect();
  renderer.setSize(r.width, r.height, false);
  persp.aspect = r.width / r.height;
  persp.updateProjectionMatrix();
  const a = r.width / r.height;
  ortho.left = -5 * a; ortho.right = 5 * a; ortho.top = 5; ortho.bottom = -5;
  ortho.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(canvas.parentElement);
resize();

let frames = 0, lastFps = performance.now();
function loop() {
  requestAnimationFrame(loop);
  renderer.render(scene, camera);
  frames++;
  const now = performance.now();
  if (now - lastFps > 1000) {
    document.getElementById('hud-fps').textContent = `${frames} fps`;
    frames = 0; lastFps = now;
  }
}

// ---- boot -------------------------------------------------------------------------------------

// Seed scene so the first launch is not an empty void.
const floor = doc.addEntity({ name: 'Floor', layer: 'world' });
doc.addComponent(floor.id, 'MeshRenderer', { mesh: 'box', color: '#262626' });
doc.setTransform(floor.id, 'scale', [14, 0.2, 14]);
doc.setTransform(floor.id, 'position', [0, -0.1, 0]);
const hero = doc.addEntity({ name: 'Hero', layer: 'world' });
doc.addComponent(hero.id, 'MeshRenderer', { mesh: 'box', color: '#c9c9c9' });
doc.setTransform(hero.id, 'position', [0, 1, 0]);

rebuildViews();
renderTree();
renderFiles();
wireCodeEditing();
pushCode();
loop();
log('LoomWeave 已启动', 'ok');
bridge.connect();

// Self-test hook: `index.html?selftest=1` runs a functional check and prints a
// machine-readable line to the console. Electron main captures it via
// ELECTRON_ENABLE_LOGGING; used by scripts/verify.mjs.
if (new URLSearchParams(location.search).has('selftest')) {
  setTimeout(() => {
    try {
      const r = { ok: true, checks: {} };
      r.checks.threeLoaded = typeof THREE !== 'undefined';
      r.checks.webglRenderer = typeof THREE.WebGLRenderer === 'function';
      r.checks.revision = THREE.REVISION;
      r.checks.canvas = [canvas.width, canvas.height];
      r.checks.entities = doc.entities.size;
      r.checks.treeItems = document.querySelectorAll('#tree .tree-item').length;
      r.checks.viewObjects = viewObjects.size;
      r.checks.fps = document.getElementById('hud-fps').textContent;

      // Functional: add entity via toolbar, verify it lands in tree + viewport.
      const before = doc.entities.size;
      document.getElementById('btn-add-entity').click();
      r.checks.addEntityWorks = doc.entities.size === before + 1 && viewObjects.size === doc.entities.size - countUi();

      // Functional: undo removes it.
      document.getElementById('btn-undo').click();
      r.checks.undoWorks = doc.entities.size === before;

      // Functional: redo restores it.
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

      // Functional: code export contains a Mesh.
      r.checks.codeExportWorks = /new THREE\.Mesh/.test(exportSceneJs());

      // Functional: mode/vp toggles.
      document.querySelector('#vp-seg [data-vp="2d"]').click();
      r.checks.vp2dWorks = state.vp === '2d' && camera === ortho;
      document.querySelector('#vp-seg [data-vp="3d"]').click();
      document.querySelector('#mode-seg [data-mode="preview"]').click();
      r.checks.previewModeWorks = state.mode === 'preview' && grid.visible === false;
      document.querySelector('#mode-seg [data-mode="edit"]').click();

      // Functional: layer visibility toggle.
      document.getElementById('layer-world').dispatchEvent(new Event('change'));
      r.checks.layerToggleWorks = state.layerVisible.world === document.getElementById('layer-world').checked;

      // Functional: keyboard shortcut switches gizmo.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e' }));
      r.checks.hotkeyWorks = state.gizmo === 'rotate';

      // Functional: layout - hierarchy sits in the right column above the
      // inspector; file explorer is the left column.
      const hier = document.getElementById('hierarchy').getBoundingClientRect();
      const insp = document.getElementById('inspector').getBoundingClientRect();
      const files = document.getElementById('files').getBoundingClientRect();
      const vp = document.getElementById('viewport-wrap').getBoundingClientRect();
      r.checks.layoutHierarchyAboveInspector = hier.bottom <= insp.top + 1 && hier.left === insp.left;
      r.checks.layoutFilesLeftOfViewport = files.right <= vp.left + 1;

      // Functional: file explorer lists files and a script opens in the code tab.
      r.checks.fileExplorerRenders = document.querySelectorAll('#file-tree .file-item').length >= 2;
      const firstScript = [...doc.files.values()].find((f) => f.kind === 'script');
      openFile(firstScript.path);
      r.checks.fileOpenWorks = document.getElementById('code-view').dataset.editing === firstScript.path
        && document.getElementById('code-view').textContent.includes('export default');
      const filesBefore = doc.files.size;
      newFile();
      r.checks.fileCreateWorks = doc.files.size === filesBefore + 1 && document.querySelector(`.file-item[data-path="${fileState.open}"]`) !== null;
      removeFile(fileState.open);
      r.checks.fileDeleteWorks = doc.files.size === filesBefore;

      // Functional: workspace switcher (AI-controllable) drives viewport mode.
      switchWorkspace('ui');
      r.checks.workspaceUiSwitchesTo2d = state.workspace === 'ui' && state.vp === '2d';
      switchWorkspace('scene');
      r.checks.workspaceSceneSwitchesTo3d = state.workspace === 'scene' && state.vp === '3d'
        && document.querySelector('#workspace-seg [data-ws="scene"]').classList.contains('active');

      // Visual: black theme - no blue cast in surfaces.
      const bg = getComputedStyle(document.body).backgroundColor;
      const [r_, g_, b_] = bg.match(/\d+/g).map(Number);
      r.checks.themeIsNeutralBlack = Math.max(r_, g_, b_) <= 0x12 && Math.abs(r_ - b_) <= 2;
      r.checks.themeAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();

      r.ok = Object.entries(r.checks).every(([k, v]) => ['fps', 'themeAccent', 'canvas'].includes(k) ? true : (typeof v === 'boolean' ? v : true));
      console.log('SELFTEST ' + JSON.stringify(r));
    } catch (err) {
      console.log('SELFTEST ' + JSON.stringify({ ok: false, error: String(err && err.stack || err) }));
    }
  }, 1500);
}

function countUi() {
  let n = 0;
  for (const e of doc.entities.values()) if (e.layer === 'ui') n++;
  return n;
}
