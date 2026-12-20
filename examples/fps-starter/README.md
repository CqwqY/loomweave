# fps-starter

A playable first-person slice that runs inside LoomWeave.

- `src/main.js` - renderer, camera, loop; mounts LoomWeave with the live objects
- `src/arena.js` - level layout used to generate `scene.loomweave.json`
- `src/loomweave-runtime.js` - builds `scene.loomweave.json` into real meshes; claims spawner entities
- `src/player.js` - pointer-lock FPS controller (WASD / jump / sprint / AABB collision)
- `src/weapon.js` - hitscan rifle: ray, tracer, decals, recoil, reload
- `src/enemy.js` - drone: patrol, chase, touch attack, hit / death
- `src/hud.js` - DOM HUD (crosshair, ammo, health, score) fed by CustomEvents
- `scripts/spawner.js` - Script marker for enemy spawner entities in the document
- `scene.loomweave.json` - the level: floor, walls, pillars, cover, spawners

Controls: click to start, WASD move, mouse aim, left click fire, R reload, Shift sprint, Space jump, Esc release mouse.

Live editing in LoomWeave: every mesh is registered under its entity id. Select a spawner or enemy in the hierarchy and the inspector shows `hp / speed / damage / attackInterval`; the player exposes `speed / sprint / jump / mouseSensitivity / health`, the weapon `damage / fireInterval / spread / recoil / range`. Edits apply immediately through the `fields()` protocol.

Run standalone: `npm install && npm run dev`.
