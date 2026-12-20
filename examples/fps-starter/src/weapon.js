// Weapon: hitscan rifle. Fire is a ray from the camera; hit resolution goes
// through the game's colliders (enemies + world) and leaves a decal plus a
// short tracer. Recoil kicks the camera pitch up and recovers over time.
const MAG = 30;
const RELOAD = 1.6;

export class Weapon {
  constructor({ THREE, camera, scene, solids, targets, dom, config, locked }) {
    this.T = THREE;
    this.camera = camera;
    this.scene = scene;
    this.solids = solids;
    this.targets = targets;     // () => array of live enemies
    this.dom = dom;
    this.locked = locked || (() => true);   // pointer is locked (game owns it)
    this.cfg = { damage: 25, fireInterval: 0.11, spread: 0.012, recoil: 0.018, range: 120, ...config };
    this.ammo = MAG;
    this.mag = MAG;
    this.reloading = 0;
    this.cooldown = 0;
    this.recoilPitch = 0;
    this.ray = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this.onShot = null;
    this.decals = [];
    this.decalGeo = new THREE.CircleGeometry(0.06, 8);
    this.decalMat = new THREE.MeshBasicMaterial({ color: 0x111111, transparent: true, opacity: 0.85, depthWrite: false });
    this.tracers = [];
    this.tracerMat = new THREE.LineBasicMaterial({ color: 0xe8b04a, transparent: true, opacity: 0.9 });
    this._v = new THREE.Vector3();
    this._flash = 0;
  }

  fieldSchema() {
    return [
      { key: 'damage', label: '伤害', type: 'number' },
      { key: 'fireInterval', label: '射击间隔 (秒)', type: 'number' },
      { key: 'spread', label: '散布', type: 'number' },
      { key: 'recoil', label: '后坐力', type: 'number' },
      { key: 'range', label: '射程', type: 'number' }
    ];
  }

  get(key) { return this.cfg[key]; }

  set(key, value) {
    if (!(key in this.cfg)) return false;
    this.cfg[key] = Number(value);
    return true;
  }

  get ammoState() { return { ammo: this.ammo, mag: this.mag, reloading: this.reloading > 0 }; }

  attach() {
    this._onDown = (e) => {
      if (!this.enabled || !this.locked()) return;
      if (e.button !== 0) return;
      this.firing = true;
      this.tryFire();
    };
    this._onUp = () => { this.firing = false; };
    this._onKey = (e) => {
      if (!this.enabled || !this.locked()) return;
      if (e.code === 'KeyR') { e.preventDefault(); this.reload(); }
    };
    this.dom.addEventListener('pointerdown', this._onDown);
    this.dom.addEventListener('pointerup', this._onUp);
    window.addEventListener('keydown', this._onKey);
  }

  detach() {
    this.dom.removeEventListener('pointerdown', this._onDown);
    this.dom.removeEventListener('pointerup', this._onUp);
    window.removeEventListener('keydown', this._onKey);
  }

  reload() {
    if (this.reloading > 0 || this.ammo === this.mag) return;
    this.reloading = RELOAD;
    this.emit();
  }

  tryFire() {
    if (this.cooldown > 0 || this.reloading > 0) return;
    if (this.ammo <= 0) { this.reload(); return; }
    this.ammo--;
    this.cooldown = this.cfg.fireInterval;
    const T = this.T;
    this.ndc.set((Math.random() - 0.5) * this.cfg.spread, (Math.random() - 0.5) * this.cfg.spread);
    this.ray.setFromCamera(this.ndc, this.camera);
    const dir = this.ray.ray.direction;
    const origin = this.ray.ray.origin;
    // Nearest hit among enemies and world solids.
    let best = null, bestDist = this.cfg.range;
    const sphere = new T.Sphere();
    const hitPoint = new T.Vector3();
    for (const en of this.targets()) {
      if (!en.alive) continue;
      sphere.center.copy(en.position).setY(en.position.y + ENEMY_CENTRE_Y);
      sphere.radius = ENEMY_RADIUS;
      if (this.ray.ray.intersectSphere(sphere, hitPoint)) {
        const d = origin.distanceTo(hitPoint);
        if (d < bestDist) { bestDist = d; best = { kind: 'enemy', enemy: en, point: hitPoint.clone() }; }
      }
    }
    const box = new T.Box3();
    for (const s of this.solids) {
      box.min.set(...s.box.min); box.max.set(...s.box.max);
      if (this.ray.ray.intersectBox(box, hitPoint)) {
        const d = origin.distanceTo(hitPoint);
        if (d < bestDist) { bestDist = d; best = { kind: 'world', solid: s, point: hitPoint.clone() }; }
      }
    }
    if (best?.kind === 'enemy') {
      best.enemy.hit(this.cfg.damage, dir);
      this.spawnTracer(origin, best.point);
      this.onShot?.({ kind: 'enemy', enemy: best.enemy });
    } else if (best?.kind === 'world') {
      this.spawnTracer(origin, best.point);
      this.spawnDecal(best.point, best.solid);
      this.onShot?.({ kind: 'world' });
    } else {
      this.spawnTracer(origin, origin.clone().addScaledVector(dir, this.cfg.range));
      this.onShot?.({ kind: 'air' });
    }
    this.recoilPitch += this.cfg.recoil * (0.7 + Math.random() * 0.6);
    this._flash = 0.05;
    this.emit();
  }

  spawnTracer(from, to) {
    const g = new this.T.BufferGeometry().setFromPoints([from, to]);
    const line = new this.T.Line(g, this.tracerMat);
    this.scene.add(line);
    this.tracers.push({ line, life: 0.06 });
  }

  spawnDecal(point, solid) {
    const d = new this.T.Mesh(this.decalGeo, this.decalMat);
    d.position.copy(point);
    // Orient the disc to face the hit box's nearest face normal.
    const n = nearestFaceNormal(point, solid);
    d.lookAt(point.clone().add(n));
    d.position.addScaledVector(n, 0.01);
    this.scene.add(d);
    this.decals.push(d);
    if (this.decals.length > 40) { const old = this.decals.shift(); this.scene.remove(old); }
  }

  update(dt) {
    if (this.cooldown > 0) this.cooldown -= dt;
    if (this.reloading > 0) {
      this.reloading -= dt;
      if (this.reloading <= 0) { this.reloading = 0; this.ammo = this.mag; this.emit(); }
    }
    if (this.firing && this.enabled) this.tryFire();
    // Recoil recovery: the kick is applied to the player's pitch through the
    // onRecoil callback so the controller stays the single owner of pitch.
    if (this.recoilPitch > 0) {
      const step = Math.min(this.recoilPitch, this.cfg.recoil * 6 * dt + 0.001);
      this.recoilPitch -= step;
      this.onRecoil?.(-step);
    }
    if (this._flash > 0) this._flash -= dt;
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.life -= dt;
      if (t.life <= 0) { this.scene.remove(t.line); t.line.geometry.dispose(); this.tracers.splice(i, 1); }
    }
  }

  emit() { this.dom?.dispatchEvent?.(new CustomEvent('fps:ammo', { detail: this.ammoState })); }
}

const ENEMY_RADIUS = 0.55;
const ENEMY_CENTRE_Y = 1.0;

// The solid's world AABB: pick the face the hit point is closest to.
function nearestFaceNormal(point, solid) {
  const b = solid.box;
  const dx = Math.min(Math.abs(point.x - b.min.x), Math.abs(point.x - b.max.x));
  const dy = Math.min(Math.abs(point.y - b.min.y), Math.abs(point.y - b.max.y));
  const dz = Math.min(Math.abs(point.z - b.min.z), Math.abs(point.z - b.max.z));
  if (dx <= dy && dx <= dz) return new point.constructor(point.x - b.min.x < b.max.x - point.x ? -1 : 1, 0, 0);
  if (dy <= dz) return new point.constructor(0, point.y - b.min.y < b.max.y - point.y ? -1 : 1, 0);
  return new point.constructor(0, 0, point.z - b.min.z < b.max.z - point.z ? -1 : 1);
}
