// HUD: DOM overlay driven by CustomEvents from the game systems. LoomWeave
// draws its selection/gizmo on top of the project page, so the HUD is plain
// DOM with a high z-index but stays below the editor's overlay (which is at
// the max z-index). Pointer events pass through except on the start/restart
// buttons.
let root = null;

export function createHud(doc = document) {
  root = doc.createElement('div');
  root.id = 'fps-hud';
  root.style.cssText = [
    'position:fixed', 'inset:0', 'pointer-events:none', 'z-index:1000',
    'font-family:Consolas,"Courier New",monospace', 'color:#e6e6e6',
    'user-select:none', 'letter-spacing:0.04em'
  ].join(';');
  root.innerHTML = [
    '<div id="fps-crosshair" style="position:absolute;left:50%;top:50%;width:18px;height:18px;transform:translate(-50%,-50%);">',
    '  <span style="position:absolute;left:8px;top:0;width:2px;height:5px;background:#e8b04a"></span>',
    '  <span style="position:absolute;left:8px;bottom:0;width:2px;height:5px;background:#e8b04a"></span>',
    '  <span style="position:absolute;top:8px;left:0;height:2px;width:5px;background:#e8b04a"></span>',
    '  <span style="position:absolute;top:8px;right:0;height:2px;width:5px;background:#e8b04a"></span>',
    '</div>',
    '<div id="fps-top" style="position:absolute;left:16px;top:14px;font-size:13px;line-height:1.7;text-shadow:0 1px 2px #000"></div>',
    '<div id="fps-bottom" style="position:absolute;right:18px;bottom:16px;text-align:right;text-shadow:0 1px 2px #000">',
    '  <div id="fps-ammo" style="font-size:30px;font-weight:bold;color:#e8b04a">30 <span style="font-size:14px;color:#9a9a9a">/ 30</span></div>',
    '  <div id="fps-health" style="font-size:13px;color:#c9c9c9;margin-top:2px"></div>',
    '</div>',
    '<div id="fps-msg" style="position:absolute;left:50%;top:60%;transform:translateX(-50%);font-size:14px;color:#c9c9c9;text-shadow:0 1px 2px #000;white-space:nowrap"></div>',
    '<div id="fps-start" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;background:rgba(5,5,5,0.72);pointer-events:auto;cursor:pointer">',
    '  <div style="font-size:26px;color:#e8b04a">FPS STARTER</div>',
    '  <div style="font-size:13px;color:#c9c9c9">点击开始 - WASD 移动 / 鼠标 瞄准 / 左键 射击 / R 换弹 / Shift 疾跑 / Space 跳跃 / Esc 释放鼠标</div>',
    '</div>'
  ].join('');
  doc.body.appendChild(root);

  const el = {
    top: root.querySelector('#fps-top'),
    ammo: root.querySelector('#fps-ammo'),
    health: root.querySelector('#fps-health'),
    msg: root.querySelector('#fps-msg'),
    start: root.querySelector('#fps-start')
  };
  let msgTimer = 0;
  let flash = 0;

  const hud = {
    el,
    onstart: null,
    // Edit mode (inside LoomWeave) hides the whole HUD so the editor's
    // selection / gizmo are not covered by game chrome.
    setVisible(v) { root.style.display = v ? '' : 'none'; },
    showStart(show) { el.start.style.display = show ? 'flex' : 'none'; },
    setAmmo(a) {
      el.ammo.innerHTML = `${a.ammo} <span style="font-size:14px;color:#9a9a9a">/ ${a.mag}</span>${a.reloading ? ' <span style="font-size:13px;color:#b48ad6">换弹中</span>' : ''}`;
    },
    setHealth(h, dead) {
      const pct = Math.max(0, Math.round(h));
      const color = pct > 50 ? '#c9c9c9' : pct > 25 ? '#e8b04a' : '#d04a4a';
      el.health.innerHTML = `生命 <span style="display:inline-block;width:120px;height:8px;background:#262626;vertical-align:middle;margin-left:6px"><span style="display:block;height:100%;width:${pct}%;background:${color}"></span></span> ${pct}`;
    },
    setScore(score, kills, remaining) {
      el.top.innerHTML = `击杀 <span style="color:#e8b04a">${kills}</span> &nbsp; 剩余敌人 <span style="color:#e8b04a">${remaining}</span>`;
    },
    message(text, seconds = 1.6) {
      el.msg.textContent = text;
      msgTimer = seconds;
    },
    damageFlash() { flash = 0.35; },
    tick(dt) {
      if (msgTimer > 0) { msgTimer -= dt; if (msgTimer <= 0) el.msg.textContent = ''; }
      if (flash > 0) {
        flash -= dt;
        const a = Math.max(0, flash / 0.35) * 0.35;
        root.style.background = flash > 0 ? `radial-gradient(ellipse at center, rgba(0,0,0,0) 55%, rgba(190,40,40,${a}) 100%)` : '';
      } else if (root.style.background) root.style.background = '';
    }
  };
  el.start.addEventListener('click', () => hud.onstart?.());
  return hud;
}

export function removeHud() {
  if (root) { root.remove(); root = null; }
}
