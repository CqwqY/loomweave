// fps-starter entry, linked to LoomWeave.
//
// A playable first-person slice: the level is a LoomWeave scene document
// (scene.loomweave.json) built into real meshes by loomweave-runtime.js, and
// the game systems (player / weapon / enemies / HUD) run on top of it. Every
// gameplay object is registered with mount() so the editor can select it,
// nudge it and read/write its declared fields live.
import * as THREE from 'three';
import { buildWorld, registerSystem, worldAabb } from './loomweave-runtime.js';
import { Player } from './player.js';
import { Weapon } from './weapon.js';
import { Enemy } from './enemy.js';
import { createHud, removeHud } from './hud.js';
import { createSky } from './sky.js';

export { THREE };

const ENEMY_SPAWNS = [
  [-15, -15], [15, -15], [-15, 15], [15, 15], [0, -17], [0, 17], [-17, 0], [17, 0]
];

export async function mount({ mount, THREE: T_FROM_HOST } = {}) {
  const T = T_FROM_HOST || THREE;
  let renderer;
  try {
    renderer = new T.WebGLRenderer({ antialias: false, powerPreference: 'low-power' });
  } catch (err) {
    document.body.innerHTML = '<p style="color:#c9c9c9;font-family:monospace;padding:24px">WebGL 不可用: ' + String(err?.message || err) + '</p>';
    throw err;
  }
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  document.body.appendChild(renderer.domElement);

  const scene = new T.Scene();
  // The sky dome provides the background; a flat scene.background / fog would
  // fight it, so both are cleared by createSky().
  const camera = new T.PerspectiveCamera(72, innerWidth / innerHeight, 0.05, 500);

  scene.add(new T.HemisphereLight(0x8a8a8a, 0x1a1a1a, 0.55));
  const sun = new T.DirectionalLight(0xfff1d6, 1.1);
  sun.position.set(12, 20, 8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.left = -26; sun.shadow.camera.right = 26;
  sun.shadow.camera.top = 26; sun.shadow.camera.bottom = -26;
  sun.shadow.camera.far = 60;
  scene.add(sun);

  // Objects the editor may see, keyed by stable ids.
  const objects = {};
  const liveFields = new Map();    // id -> { get(key), set(key,v), fieldSchema() }
  const register = (id, obj) => { obj.name = id; scene.add(obj); objects[id] = obj; return obj; };

  // ---- level from the scene document --------------------------------------
  const sceneEl = document.getElementById('loomweave-scene');
  let doc = null;
  if (sceneEl) { try { doc = JSON.parse(sceneEl.textContent); } catch (err) { console.warn('[loomweave] scene document skipped', err); } }
  doc = doc || fallbackDocument();

  const enemies = [];
  const spawnPoints = [];

  // Script systems: entities carrying { Script: { script: 'scripts/enemy.js' } }
  // are claimed here instead of becoming plain meshes.
  registerSystem('scripts/enemy.js', (e) => { spawnPoints.push(e); return e; });
  registerSystem('scripts/spawner.js', (e) => { spawnPoints.push(e); return e; });

  const built = buildWorld(doc, { THREE: T, scene, register });
  // Collider list is shared by reference with the runtime so toggling a
  // mesh's "solid" field adds/removes it live.
  const solids = built.solids;

  // Enemies come from spawner entities in the document when present, else
  // from the built-in layout so the game is playable without a document.
  const spawners = spawnPoints.length ? spawnPoints : ENEMY_SPAWNS.map(([x, z], i) => ({ id: `ent_spawn_${i}`, name: `Spawn ${i + 1}`, transform: { position: [x, 0.9, z] } }));
  const droneGeo = new T.IcosahedronGeometry(0.55, 1);
  const droneMat = new T.MeshStandardMaterial({ color: 0x8a2f2f, emissive: 0x000000, flatShading: true, roughness: 0.5 });
  for (const sp of spawners) {
    const [x, y, z] = sp.transform.position;
    const mesh = new T.Mesh(droneGeo, droneMat.clone());
    mesh.castShadow = true;
    mesh.position.set(x, Math.max(y || 0, 0.9), z);
    const id = `ent_enemy_${String(enemies.length + 1).padStart(2, '0')}`;
    const en = new Enemy({ THREE: T, scene, mesh, register, id, config: enemyConfigFrom(sp) });
    enemies.push(en);
  }

  function enemyConfigFrom(sp) {
    const sc = (sp.components || []).find((c) => c.type === 'Script');
    let vars = {};
    try { vars = JSON.parse(sc?.fields?.vars || '{}'); } catch { /* ignore */ }
    return vars;
  }

  // ---- systems --------------------------------------------------------------
  const sky = createSky({ THREE: T, scene });
  const hud = createHud(document);
  const player = new Player({ THREE: T, camera, scene, solids, dom: renderer.domElement });
  player.spawn(0, 14);
  const weapon = new Weapon({ THREE: T, camera, scene, solids, targets: () => enemies, dom: renderer.domElement, locked: () => player.locked });
  weapon.onRecoil = (d) => { player.pitch = Math.min(Math.PI / 2 - 0.01, player.pitch + d); };
  let kills = 0;
  weapon.onShot = (r) => { if (r.kind === 'enemy') hud.message('命中', 0.5); };
  for (const en of enemies) {
    en.onDeath = () => { kills++; hud.setScore(kills, kills, enemies.filter((x) => x.alive).length); hud.message(`击毁 ${en.id}`, 1.2); };
    en.onAttack = () => { hud.damageFlash(); };
  }
  player.emit = () => hud.setHealth(player.health, player.dead);
  weapon.emit = () => hud.setAmmo(weapon.ammoState);
  hud.onstart = () => { startRun(); };

  // Game state.
  //   idle    - edit mode inside LoomWeave: no HUD, nothing moves, the editor
  //             owns the camera and the pointer (select / gizmo / orbit).
  //   armed   - level reset and waiting for the player to click "start"
  //             (standalone launch, or after Esc / a finished round).
  //   running - the round is in progress; the project owns pointer lock.
  // The editor switches idle <-> armed/running through setRunning().
  const linked = typeof mount === 'function';
  let state = 'idle';
  function setState(next) {
    state = next;
    player.enabled = next === 'running';
    weapon.enabled = next === 'running';
    hud.setVisible(next !== 'idle');
    if (next === 'idle') { hud.showStart(false); document.exitPointerLock?.(); }
  }
  function resetRound() {
    kills = 0;
    for (const en of enemies) {
      en.alive = true; en.hp = en.cfg.hp; en.deathT = 0; en.attackCd = 0;
      en.position.copy(en.spawnPoint); en.mesh.scale.setScalar(1); en.mesh.material.color.setHex(0x8a2f2f);
      en.mesh.rotation.set(0, 0, 0);
    }
    weapon.ammo = weapon.mag; weapon.reloading = 0; weapon.cooldown = 0; weapon.firing = false; weapon.recoilPitch = 0;
    player.spawn(0, 14);
    hud.setScore(0, 0, enemies.length);
    player.emit(); weapon.emit();
  }
  function startRun() {
    if (state === 'running') return;
    // Only a fresh (idle / finished) round resets; resuming after Esc keeps
    // the enemies where they were.
    if (state !== 'armed' || hud.el.start.dataset.fresh === '1') resetRound();
    hud.el.start.dataset.fresh = '0';
    setState('running');
    hud.showStart(false);
    player.requestLock();
    hud.message('消灭所有无人机', 2);
  }
  function pauseRun(reason) {
    if (state !== 'running') return;
    setState('armed');
    hud.showStart(true);
    const ended = reason === 'won' || reason === 'dead';
    hud.el.start.querySelector('div').textContent = ended
      ? (reason === 'won' ? '关卡完成 - 点击再来一局' : '你被击倒了 - 点击重新开始')
      : '已暂停 - 点击继续';
    // A finished round restarts from scratch; a pause resumes in place.
    hud.el.start.dataset.fresh = ended ? '1' : '0';
  }
  document.addEventListener('pointerlockchange', () => {
    if (state === 'running' && document.pointerLockElement !== renderer.domElement) pauseRun('esc');
  });
  // Editor entry point: true = arm the round (HUD + "start" card), false =
  // back to idle so the editor's viewport is clean for selecting and moving.
  function setRunning(on) {
    if (on) {
      // Positions edited in the editor (drones dragged through the live
      // handle) become the round's spawn points.
      for (const en of enemies) en.adoptSpawn();
      resetRound();
      setState('armed');
      hud.showStart(true);
      hud.el.start.dataset.fresh = '1';
      hud.el.start.querySelector('div').textContent = '点击开始';
    } else { setState('idle'); resetRound(); }
    return state;
  }
  function isPlaying() { return state === 'running'; }
  setState(linked ? 'idle' : 'armed');
  if (!linked) { hud.showStart(true); resetRound(); }
  player.attach();
  weapon.attach();

  // Live-field protocol for LoomWeave. Each registered object decides what
  // is editable: gameplay objects (player / weapon / enemies / sky) through
  // their own fieldSchema(), level meshes through the protocol the runtime
  // attached in userData. The inspector and AI suggestions write through.
  function fieldOwner(id) {
    if (id === 'sky') return sky;
    if (id.startsWith('ent_enemy_')) return enemies.find((en) => en.id === id);
    if (id === 'player') return player;
    if (id === 'weapon') return weapon;
    const o = objects[id];
    return o?.userData?.fields || null;
  }
  const fields = (id) => fieldOwner(id)?.fieldSchema() || [];
  const getField = (id, key) => { const o = fieldOwner(id); return o ? o.get(key) : undefined; };
  const setField = (id, key, value) => { const o = fieldOwner(id); return o ? o.set(key, value) !== false : false; };
  // After the editor moves a level mesh through the handle, its collider must
  // follow. Recompute every solid's AABB from the live mesh transform.
  function syncColliders() {
    for (const s of solids) if (s.box) s.box = worldAabb(T, s.mesh);
    return solids.length;
  }

  // Register the player, weapon and sky as objects too (invisible handles)
  // so the hierarchy lists them with their editable fields.
  const playerHandle = new T.Object3D();
  const weaponHandle = new T.Object3D();
  register('player', playerHandle);
  register('weapon', weaponHandle);
  register('sky', sky.mesh);

  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  });

  const clock = new T.Clock();
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.05);
    if (state === 'running') {
      player.update(dt);
      weapon.update(dt);
      for (const en of enemies) en.update(dt, player, solids);
      // Enemy-enemy separation so they do not stack on the same spot.
      for (let i = 0; i < enemies.length; i++) {
        const a = enemies[i];
        if (!a.alive) continue;
        for (let j = i + 1; j < enemies.length; j++) {
          const b = enemies[j];
          if (!b.alive) continue;
          const dx = b.position.x - a.position.x, dz = b.position.z - a.position.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < 1.2 * 1.2 && d2 > 1e-4) {
            const d = Math.sqrt(d2), push = (1.2 - d) * 0.5;
            const nx = dx / d, nz = dz / d;
            a.position.x -= nx * push; a.position.z -= nz * push;
            b.position.x += nx * push; b.position.z += nz * push;
          }
        }
      }
      if (player.dead) pauseRun('dead');
      else if (enemies.every((en) => !en.alive)) { pauseRun('won'); hud.message(`全部击毁 - 击杀 ${kills}`, 0); }
    } else {
      // Edit / armed: the player still applies its camera so the editor's
      // orbit writes (setCamera) and the player's spawn pose agree.
      if (state === 'armed') player.applyCamera();
    }
    playerHandle.position.copy(camera.position);
    sky.update(camera);
    hud.tick(dt);
    renderer.render(scene, camera);
  });

  // The hand-off. Everything the editor does goes through these references.
  const handle = { mode: '3d', scene, camera, renderer, objects, raycast, THREE: T, fields, getField, setField, setRunning, isPlaying, syncColliders };
  if (linked) mount(handle);
  return handle;

  function raycast(nx, ny) {
    const rc = new T.Raycaster();
    rc.setFromCamera(new T.Vector2(nx, ny), camera);
    const list = Object.values(objects).filter((o) => o.isMesh);
    const hit = rc.intersectObjects(list, false)[0];
    return hit ? hit.object.name : null;
  }
}

// Minimal playable level when no scene document is present (standalone run
// without scene.loomweave.json). Mirrors the arena definition.
function fallbackDocument() {
  return { entities: [
    { id: 'ent_floor', name: 'Floor', layer: 'world', transform: { position: [0, -0.2, 0], rotation: [0, 0, 0], scale: [46, 0.4, 46] }, components: [{ type: 'MeshRenderer', fields: { mesh: 'box', color: '#1d1d1d', solid: true, receiveShadow: true } }] }
  ] };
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
    .catch(() => { /* no scene file: fallback level */ })
    .finally(() => mount());
}
