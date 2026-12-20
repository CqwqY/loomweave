// Sky: a procedural gradient dome (no texture). A large inverted sphere with
// a vertical gradient shader: zenith colour, horizon colour and a ground
// colour below the horizon. Cheap enough for a GT 640 (one draw call, no
// lighting) and compatible with the editor: the dome is NOT registered as an
// editable object, so the editor's camera sync / overlay projection are
// untouched, and the gradient parameters are exposed as fields on the
// "sky" handle so the inspector and AI suggestions can change them live.
export function createSky({ THREE: T, scene }) {
  const uniforms = {
    top: { value: new T.Color(0x141a26) },
    horizon: { value: new T.Color(0x6b5a44) },
    bottom: { value: new T.Color(0x0a0a0a) },
    offset: { value: 0.0 },      // raise (>0) / lower (<0) the horizon line
    exponent: { value: 1.4 }     // gradient falloff
  };
  const geo = new T.SphereGeometry(400, 32, 16);
  const mat = new T.ShaderMaterial({
    uniforms,
    side: T.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: [
      'varying vec3 vWorld;',
      'void main() {',
      '  vec4 w = modelMatrix * vec4(position, 1.0);',
      '  vWorld = w.xyz;',
      '  gl_Position = projectionMatrix * viewMatrix * w;',
      '}'
    ].join('\n'),
    fragmentShader: [
      'uniform vec3 top; uniform vec3 horizon; uniform vec3 bottom;',
      'uniform float offset; uniform float exponent;',
      'varying vec3 vWorld;',
      'void main() {',
      '  float h = normalize(vWorld).y - offset;',
      '  vec3 c = h >= 0.0',
      '    ? mix(horizon, top, pow(clamp(h, 0.0, 1.0), exponent))',
      '    : mix(horizon, bottom, pow(clamp(-h, 0.0, 1.0), exponent));',
      '  gl_FragColor = vec4(c, 1.0);',
      '}'
    ].join('\n')
  });
  const mesh = new T.Mesh(geo, mat);
  mesh.name = 'sky';
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  scene.add(mesh);
  scene.background = null;        // the dome replaces the flat colour
  scene.fog = null;               // fog would tint the dome; keep it clean

  const sky = {
    mesh,
    uniforms,
    fieldSchema() {
      return [
        { key: 'top', label: '天顶色', type: 'color' },
        { key: 'horizon', label: '地平线色', type: 'color' },
        { key: 'bottom', label: '地面色', type: 'color' },
        { key: 'offset', label: '地平线高度', type: 'number' },
        { key: 'exponent', label: '渐变指数', type: 'number' }
      ];
    },
    get(key) {
      const u = uniforms[key];
      if (!u) return undefined;
      return u.value && u.value.isColor ? '#' + u.value.getHexString() : u.value;
    },
    set(key, value) {
      const u = uniforms[key];
      if (!u) return false;
      if (u.value && u.value.isColor) {
        try { u.value.set(String(value)); } catch { return false; }
      } else {
        const n = Number(value);
        if (!Number.isFinite(n)) return false;
        u.value = n;
      }
      return true;
    },
    // Follow the camera so the dome never shows its edge.
    update(camera) { mesh.position.copy(camera.position); }
  };
  return sky;
}
