// Enemy: a drone that patrols between waypoints, chases the player when in
// sight, deals touch damage, and dies after enough hits. Its body is a
// LoomWeave-registered object so the editor can move/inspect it live.
const TOUCH_RANGE = 1.1;
const SIGHT = 18;

export class Enemy {
  constructor({ THREE, scene, mesh, register, config, id, spawn }) {
    this.T = THREE;
    this.scene = scene;
    this.id = id;
    this.mesh = mesh;
    this.cfg = { hp: 75, speed: 3.2, damage: 12, attackInterval: 0.9, ...config };
    this.hp = this.cfg.hp;
    this.alive = true;
    this.position = mesh.position;
    this.spawnPoint = spawn ? spawn.clone() : mesh.position.clone();
    this.state = 'patrol';
    this.waypoint = this.pickWaypoint();
    this.attackCd = 0;
    this.deathT = 0;
    this._v = new THREE.Vector3();
    this._hitFlash = 0;
    this.onAttack = null;
    this.onDeath = null;
    register?.(id, mesh);
    mesh.userData.enemy = this;
  }

  fieldSchema() {
    return [
      { key: 'hp', label: '生命值', type: 'number' },
      { key: 'speed', label: '移动速度', type: 'number' },
      { key: 'damage', label: '接触伤害', type: 'number' },
      { key: 'attackInterval', label: '攻击间隔 (秒)', type: 'number' }
    ];
  }

  get(key) { return this.cfg[key]; }

  set(key, value) {
    if (!(key in this.cfg)) return false;
    this.cfg[key] = Number(value);
    if (key === 'hp') this.hp = Math.min(this.hp, this.cfg.hp);
    return true;
  }

  // Edit mode: the editor may drag this drone's mesh through the live
  // handle. Adopt the new position as the spawn point so the next round
  // starts where the level designer put it.
  adoptSpawn() {
    this.spawnPoint.copy(this.position);
    this.hp = this.cfg.hp;
  }

  pickWaypoint() {
    const a = Math.random() * Math.PI * 2;
    const r = 6 + Math.random() * 12;
    return new this.T.Vector3(Math.cos(a) * r, this.position.y, Math.sin(a) * r);
  }

  hit(damage, dir) {
    if (!this.alive) return;
    this.hp -= damage;
    this._hitFlash = 0.12;
    if (this.hp <= 0) {
      this.alive = false;
      this.deathT = 0.6;
      this.mesh.material.color.setHex(0x222222);
      this.onDeath?.(this);
    } else {
      // Knock-back along the shot direction, horizontal only.
      this._v.copy(dir).setY(0).normalize().multiplyScalar(0.35);
      this.position.add(this._v);
    }
  }

  update(dt, player, solids) {
    const m = this.mesh;
    if (this._hitFlash > 0) {
      this._hitFlash -= dt;
      m.material.emissive?.setHex(this._hitFlash > 0 ? 0x883333 : 0x000000);
    }
    if (!this.alive) {
      // Death: sink into the floor and shrink, then stay as a dark husk.
      this.deathT -= dt;
      const k = Math.max(0, this.deathT / 0.6);
      m.scale.setScalar(0.6 + k * 0.4);
      m.position.y = this.spawnPoint.y - (1 - k) * 0.6;
      return;
    }
    const toPlayer = this._v.copy(player.pos).sub(this.position).setY(0);
    const dist = toPlayer.length();
    this.state = dist < SIGHT ? 'chase' : 'patrol';
    const target = this.state === 'chase' ? player.pos : this.waypoint;
    const dir = this._v.copy(target).sub(this.position).setY(0);
    const d = dir.length();
    if (this.state === 'patrol' && d < 0.8) this.waypoint = this.pickWaypoint();
    if (d > 0.05) {
      dir.divideScalar(d);
      const step = this.cfg.speed * dt;
      this.position.addScaledVector(dir, step);
      // Face movement direction (the mesh's forward is +Z).
      m.rotation.y = Math.atan2(dir.x, dir.z);
    }
    // Separation from other enemies is handled by the game loop, which owns
    // the list; here we just avoid walking into solids by reverting the move.
    for (const s of solids) {
      const b = s.box;
      const p = this.position;
      if (p.x > b.min.x - 0.5 && p.x < b.max.x + 0.5 && p.z > b.min.z - 0.5 && p.z < b.max.z + 0.5 && b.max.y > 0.6) {
        this.position.addScaledVector(dir, -step);
        if (this.state === 'patrol') this.waypoint = this.pickWaypoint();
        break;
      }
    }
    // Touch attack.
    this.attackCd -= dt;
    if (dist < TOUCH_RANGE && this.attackCd <= 0) {
      this.attackCd = this.cfg.attackInterval;
      player.hurt(this.cfg.damage);
      this.onAttack?.(this);
    }
    // Hover bob so the drone reads as alive even when standing still.
    m.position.y = this.spawnPoint.y + Math.sin(performance.now() * 0.003 + this.id.length) * 0.08;
  }
}
