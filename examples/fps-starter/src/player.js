// Player: first-person controller. Pointer lock + WASD + jump + gravity,
// capsule-vs-AABB collision against the arena's solid list, no head-bob
// (motion sickness) and a fall guard that resets to spawn instead of dying.
const EYE = 1.65;          // eye height in world units
const RADIUS = 0.4;
const HEIGHT = 1.8;

export class Player {
  constructor({ THREE, camera, scene, solids, dom, config }) {
    this.T = THREE;
    this.camera = camera;
    this.solids = solids;
    this.dom = dom;
    this.cfg = { speed: 6, sprint: 9, jump: 7.5, mouseSensitivity: 0.0022, ...config };
    this.pos = new THREE.Vector3(0, 0, 14);
    this.vel = new THREE.Vector3();
    this.yaw = 0;
    this.pitch = 0;
    this.onGround = false;
    this.locked = false;
    this.enabled = false;
    this.keys = new Set();
    this.health = 100;
    this.maxHealth = 100;
    this.dead = false;
  }

  // Exposed through LoomWeave's fields() protocol as editable parameters.
  fieldSchema() {
    return [
      { key: 'speed', label: '移动速度', type: 'number' },
      { key: 'sprint', label: '疾跑速度', type: 'number' },
      { key: 'jump', label: '跳跃力度', type: 'number' },
      { key: 'mouseSensitivity', label: '鼠标灵敏度', type: 'number' },
      { key: 'health', label: '生命值', type: 'number' }
    ];
  }

  get(key) {
    if (key === 'health') return this.health;
    return this.cfg[key];
  }

  set(key, value) {
    if (key === 'health') {
      this.health = Math.max(0, Math.min(this.maxHealth, Number(value) || 0));
      this.dead = this.health <= 0;
      this.emit();
      return true;
    }
    if (!(key in this.cfg)) return false;
    this.cfg[key] = Number(value);
    return true;
  }

  hurt(amount) {
    this.health = Math.max(0, this.health - amount);
    if (this.health <= 0) this.dead = true;
    this.emit();
  }

  emit() { this.dom?.dispatchEvent?.(new CustomEvent('fps:hud', { detail: this.snapshot() })); }

  snapshot() { return { health: this.health, dead: this.dead }; }

  spawn(x, z) {
    this.pos.set(x, 0, z);
    this.vel.set(0, 0, 0);
    this.health = this.maxHealth;
    this.dead = false;
    this.yaw = Math.atan2(-x, -z);
    this.pitch = 0;
    this.emit();
  }

  attach() {
    // Keys are bound on window, not on the canvas: a <canvas> is not focusable
    // without tabindex, so inside LoomWeave the focus stays on whatever was
    // last clicked and a canvas-scoped listener would never see WASD.
    this._onKeyDown = (e) => {
      if (!this.enabled || !this.locked) return;
      // Never let the page scroll / quick-find react to game keys.
      if (e.code === 'Space' || e.code === 'Tab') e.preventDefault();
      this.keys.add(e.code);
    };
    this._onKeyUp = (e) => this.keys.delete(e.code);
    this._onBlur = () => this.keys.clear();
    this._onLockChange = () => {
      this.locked = document.pointerLockElement === this.dom;
      if (!this.locked) this.keys.clear();
    };
    this._onMouseMove = (e) => {
      if (!this.locked || !this.enabled) return;
      this.yaw -= e.movementX * this.cfg.mouseSensitivity;
      this.pitch -= e.movementY * this.cfg.mouseSensitivity;
      const lim = Math.PI / 2 - 0.01;
      this.pitch = Math.max(-lim, Math.min(lim, this.pitch));
    };
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    document.addEventListener('pointerlockchange', this._onLockChange);
    document.addEventListener('mousemove', this._onMouseMove);
  }

  detach() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    document.removeEventListener('pointerlockchange', this._onLockChange);
    document.removeEventListener('mousemove', this._onMouseMove);
  }

  // Chromium refuses a lock request within ~1s after the user pressed Esc
  // ("exited the lock"), and returns a rejected promise instead of throwing.
  // Treat a refusal as "still armed": the player clicks again.
  requestLock() {
    if (this.locked) return;
    try {
      const p = this.dom.requestPointerLock?.({ unadjustedMovement: false });
      if (p && typeof p.catch === 'function') p.catch(() => { this.locked = false; });
    } catch { this.locked = false; }
  }

  update(dt) {
    if (!this.enabled) return;
    if (this.dead) { this.applyCamera(); return; }
    const k = this.keys;
    const forward = (k.has('KeyW') ? 1 : 0) - (k.has('KeyS') ? 1 : 0);
    const strafe = (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0);
    const sprint = k.has('ShiftLeft') || k.has('ShiftRight');
    const speed = sprint ? this.cfg.sprint : this.cfg.speed;
    // Movement is relative to yaw only, so pitch never tilts the walk vector.
    const sin = Math.sin(this.yaw), cos = Math.cos(this.yaw);
    const wishX = (-sin * forward + cos * strafe);
    const wishZ = (-cos * forward - sin * strafe);
    const len = Math.hypot(wishX, wishZ) || 1;
    this.vel.x = (wishX / len) * speed;
    this.vel.z = (wishZ / len) * speed;
    if (k.has('Space') && this.onGround) {
      this.vel.y = this.cfg.jump;
      this.onGround = false;
    }
    this.vel.y -= 20 * dt;
    this.moveAxis(this.vel.x * dt, 0, 0);
    this.moveAxis(0, this.vel.y * dt, 0);
    this.moveAxis(0, 0, this.vel.z * dt);
    this.applyCamera();
  }

  // Move along one axis and slide against any solid whose AABB overlaps the
  // player capsule (approximated as an axis-aligned box of RADIUS x HEIGHT).
  moveAxis(dx, dy, dz) {
    const p = this.pos;
    p.x += dx; p.y += dy; p.z += dz;
    for (const s of this.solids) {
      const b = s.box;
      if (p.x + RADIUS > b.min.x && p.x - RADIUS < b.max.x &&
          p.z + RADIUS > b.min.z && p.z - RADIUS < b.max.z &&
          p.y + HEIGHT > b.min.y && p.y < b.max.y) {
        if (dy < 0) { p.y = b.max.y; this.vel.y = 0; this.onGround = true; }
        else if (dy > 0) { p.y = b.min.y - HEIGHT; this.vel.y = 0; }
        else if (dx > 0) p.x = b.min.x - RADIUS;
        else if (dx < 0) p.x = b.max.x + RADIUS;
        else if (dz > 0) p.z = b.min.z - RADIUS;
        else if (dz < 0) p.z = b.max.z + RADIUS;
      }
    }
    if (p.y < -20) this.spawn(0, 14);
    if (p.y <= 0 && this.vel.y <= 0) { p.y = 0; this.vel.y = 0; this.onGround = true; }
  }

  applyCamera() {
    const c = this.camera;
    c.position.set(this.pos.x, this.pos.y + EYE, this.pos.z);
    c.rotation.set(0, 0, 0, 'YXZ');
    c.rotation.order = 'YXZ';
    c.rotation.y = this.yaw;
    c.rotation.x = this.pitch;
  }
}
