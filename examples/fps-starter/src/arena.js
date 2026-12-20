// Arena: level geometry, lighting and the collision list the player and
// enemies move against. Everything visible is a LoomWeave document entity, so
// the level can be edited inside LoomWeave and this file only owns gameplay.

// Level layout in world units. Each entry: [name, x, z, w, d, h, color, tag]
// tag "cover" marks low obstacles the player can shoot over but not through.
const LAYOUT = [
  ['Floor', 0, 0, 46, 46, 0.4, '#1d1d1d', 'floor'],
  ['Wall North', 0, -23, 46, 1, 5, '#2b2b2b', 'wall'],
  ['Wall South', 0, 23, 46, 1, 5, '#2b2b2b', 'wall'],
  ['Wall West', -23, 0, 1, 46, 5, '#2b2b2b', 'wall'],
  ['Wall East', 23, 0, 1, 46, 5, '#2b2b2b', 'wall'],
  ['Pillar A', -9, -9, 2.4, 2.4, 5, '#3a3a3a', 'pillar'],
  ['Pillar B', 9, -9, 2.4, 2.4, 5, '#3a3a3a', 'pillar'],
  ['Pillar C', -9, 9, 2.4, 2.4, 5, '#3a3a3a', 'pillar'],
  ['Pillar D', 9, 9, 2.4, 2.4, 5, '#3a3a3a', 'pillar'],
  ['Cover North', 0, -6, 6, 1, 1.2, '#4a4034', 'cover'],
  ['Cover South', 0, 6, 6, 1, 1.2, '#4a4034', 'cover'],
  ['Cover West', -14, 0, 1, 6, 1.2, '#4a4034', 'cover'],
  ['Cover East', 14, 0, 1, 6, 1.2, '#4a4034', 'cover'],
  ['Block A', 4, -15, 3, 3, 2.2, '#333333', 'block'],
  ['Block B', -4, 15, 3, 3, 2.2, '#333333', 'block']
];

export function arenaDefinition() {
  return LAYOUT.map(([name, x, z, w, d, h, color, tag]) => ({
    name, layer: 'world',
    transform: { position: [x, tag === 'floor' ? -h / 2 : h / 2, z], rotation: [0, 0, 0], scale: [w, h, d] },
    components: [{ type: 'MeshRenderer', fields: { mesh: 'box', color, castShadow: tag !== 'floor', receiveShadow: true, solid: true, tag } }]
  }));
}
