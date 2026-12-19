// Attach to an entity via a Script component (script: "scripts/orbit.js").
// Runs every frame with { entity, THREE, scene, dt }.
export default function orbit({ entity, dt }) {
  entity.rotation.y += dt * 0.8;
}
