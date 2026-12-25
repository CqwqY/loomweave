// Panel window entry (Blender-style tear-out). Loaded instead of editor.js
// when the page carries ?panel=<id>. A panel window owns no state: it draws
// what the main window broadcasts and forwards user actions back. Keeping
// this file free of Three.js and the document model means a torn-out panel
// costs no WebGL context and no duplicate editor.
import { COMPONENT_CATALOG } from '../src/doc.js';

const lw = window.loomweave;
const PANEL = lw?.panelRole;
if (!PANEL) {
  // Not a panel window (someone opened the URL directly): bounce to editor.
  location.replace(location.pathname);
} else {
  start();
}

function start() {
  document.body.classList.add('panel-mode', 'panel-' + PANEL);
  document.getElementById('topbar').innerHTML = `<div class="tb-left"><span class="logo"><svg class="logo-mark" viewBox="-12 -8 24 16" aria-hidden="true"><path d="M-10 -4 L-2.5 -4 L2.5 4 L10 4" /><path class="under" d="M-10 4 L-2.5 4 L2.5 -4 L10 -4" /></svg>${title()}</span></div><div class="tb-right"><button id="panel-dock" title="拖回主窗口的停靠区，或点此钉回">钉回</button></div>`;
  document.getElementById('panel-dock').onclick = () => lw.panelSend('main', { type: 'dock-request' });
  // Hide everything except our own panel; the stylesheet (`.panel-mode`)
  // lays the one visible panel out under the title strip.
  for (const id of ['files', 'center', 'right-col']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; }
  const el = panelEl();
  if (el) {
    el.style.display = 'flex';
    // Inspector/hierarchy live inside #right-col and the console inside
    // #center; both parents are hidden, so re-parent under #workspace.
    if (el.parentElement.id !== 'workspace') { el.classList.add('panel-reparented'); document.getElementById('workspace').appendChild(el); }
  }
  // The title strip drags the OS window natively (webkit-app-region in CSS);
  // buttons inside it stay clickable because they opt out of the drag region.
  // Actions inside the panel body are forwarded by data attribute.
  el?.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    lw.panelSend('main', { type: 'action', act: t.dataset.act, id: t.dataset.id, arg: t.dataset.arg });
  });
  // Header tool buttons (new file / new dir / collapse / clear log...) carry
  // only an id; forward by id so the main window runs its own handler.
  el?.addEventListener('click', (e) => {
    const b = e.target.closest('.panel-header button[id]');
    if (!b) return;
    lw.panelSend('main', { type: 'action', act: 'click', arg: b.id });
  });
  el?.addEventListener('change', (e) => {
    const u = e.target.closest('[data-uifield]');
    if (u) {
      const v = u.type === 'checkbox' ? u.checked : u.type === 'number' ? Number(u.value) : u.value;
      lw.panelSend('main', { type: 'uifield', uid: u.dataset.uid, key: u.dataset.uifield, value: v });
      return;
    }
    const t = e.target.closest('[data-field]');
    // vec3 inputs are handled by the capture-phase listener below (needs index).
    if (!t || t.dataset.idx != null) return;
    const v = t.type === 'checkbox' ? t.checked : t.type === 'number' ? Number(t.value) : t.value;
    lw.panelSend('main', { type: 'field', id: t.dataset.id, cid: t.dataset.cid, key: t.dataset.field, value: v });
  });
  // Layer visibility toggles live in the hierarchy header (no data-field).
  el?.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id !== 'layer-world' && t.id !== 'layer-ui') return;
    lw.panelSend('main', { type: 'action', act: 'layer', arg: t.id === 'layer-world' ? 'world' : 'ui', value: t.checked });
  });
  lw.onPanelMsg((from, msg) => { if (from === 'main') onMain(msg); });
  lw.panelSend('main', { type: 'ready' });
}

function title() {
  return { files: '资源管理器', console: '控制台', hierarchy: '层级', ui: 'UI 编辑', inspector: '检查器' }[PANEL] || PANEL;
}
function panelEl() {
  return { files: document.getElementById('files'), console: document.getElementById('console'), hierarchy: document.getElementById('hierarchy'), ui: document.getElementById('ui-editor'), inspector: document.getElementById('inspector') }[PANEL];
}

function onMain(msg) {
  const el = panelEl();
  if (!el) return;
  if (msg.type === 'html') { el.innerHTML = msg.html; return; }
  if (msg.type === 'inspector') { renderInspector(el, msg); return; }
  if (msg.type === 'prompt') { askText(msg.title, msg.value, (v) => lw.panelSend('main', { type: 'action', act: 'new', arg: msg.kind, value: v })); return; }
}

// In-app text prompt (window.prompt is unavailable in Electron). Resolves
// null on cancel / Escape.
function askText(title, value, done) {
  const el = document.createElement('div');
  el.className = 'modal-mask';
  el.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
    <div class="modal-title">${esc(title)}</div>
    <input type="text" class="modal-input" value="${esc(value || '')}" spellcheck="false" />
    <div class="modal-actions">
      <button type="button" class="modal-btn primary" data-r="ok">确定</button>
      <button type="button" class="modal-btn" data-r="cancel">取消</button>
    </div>
  </div>`;
  document.body.appendChild(el);
  const input = el.querySelector('input');
  const finish = (v) => { el.remove(); window.removeEventListener('keydown', onKey, true); done(v); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(null); } else if (e.key === 'Enter') { e.stopPropagation(); finish(input.value.trim()); } };
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-r]'); if (!b) return; finish(b.dataset.r === 'ok' ? input.value.trim() : null); });
  window.addEventListener('keydown', onKey, true);
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

// Inspector form built from structured data so typing into a field never
// rebuilds the control the user is in.
let lastInspector = null;
function renderInspector(el, msg) {
  lastInspector = msg;
  if (msg.ui) {
    const rows = msg.fields.map((f) => {
      const attrs = `data-uifield="${esc(f.key)}" data-uid="${esc(msg.ui.uid)}"`;
      const label = `<label>${esc(f.label)}</label>`;
      if (f.type === 'bool') return `<div class="field">${label}<input type="checkbox" ${f.value ? 'checked' : ''} ${attrs}></div>`;
      if (f.type === 'color') return `<div class="field">${label}<input type="color" value="${esc(f.value)}" ${attrs}></div>`;
      if (f.type === 'number') return `<div class="field">${label}<input type="number" step="0.1" value="${esc(f.value)}" ${attrs}></div>`;
      if (f.type === 'select') return `<div class="field">${label}<select ${attrs}>${f.options.map((o) => `<option value="${esc(o)}" ${o === f.value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></div>`;
      return `<div class="field">${label}<input type="text" value="${esc(f.value)}" ${attrs}></div>`;
    }).join('');
    el.innerHTML = `<div class="panel-header"><span>检查器</span><span class="insp-id">UI ${esc(msg.ui.label)}</span></div><div id="insp-body" class="insp-body"><details class="insp-group" open><summary>UI 属性</summary><div class="fields">${rows}</div></details></div>`;
    return;
  }
  const sel = msg.entity;
  if (!sel) { el.innerHTML = '<div class="panel-header"><span>检查器</span></div><div id="insp-body" class="insp-body"><p class="empty">选中一个节点以编辑属性</p></div>'; return; }
  if (el.dataset.renderedFor === sel.id && el.querySelector('form')) {
    // Same entity: patch values only.
    for (const f of msg.fields) {
      const input = el.querySelector(`[data-field="${f.key}"][data-cid="${f.cid}"]`);
      if (input && document.activeElement !== input) { if (input.type === 'checkbox') input.checked = f.value; else input.value = f.value; }
    }
    return;
  }
  el.dataset.renderedFor = sel.id;
  const groups = [];
  groups.push(group('Transform', msg.transform.map((f) => field(f, null, sel.id))));
  for (const c of msg.components) {
    const rows = c.fields.map((f) => field(f, c.id, sel.id)).join('');
    groups.push(group(c.type, rows + `<div class="comp-actions"><button type="button" data-act="removeComponent" data-id="${sel.id}" data-arg="${c.id}">移除组件</button></div>`));
  }
  groups.push(group('添加组件', COMPONENT_CATALOG.map((g) => `<div class="popover-title" style="padding:6px 0 2px">${g.group}</div>` + g.types.map((t) => `<button type="button" class="popover-row" data-act="addComponent" data-id="${sel.id}" data-arg="${t}"><span class="pr-name">${t}</span></button>`).join('')).join('')));
  el.innerHTML = `<div class="panel-header"><span>检查器</span><span class="insp-id">${sel.id}</span></div><div id="insp-body" class="insp-body"><form onsubmit="return false">
    <div class="insp-title"><input type="text" value="${esc(sel.name)}" data-field="name" data-id="${sel.id}" /></div>
    ${groups.join('')}
  </form></div>`;
}

function group(title, inner) { return `<details class="insp-group" open><summary>${esc(title)}</summary><div class="fields">${inner}</div></details>`; }
function field(f, cid, eid) {
  const attrs = `data-field="${esc(f.key)}" data-cid="${cid || ''}" data-id="${eid}"`;
  const label = `<label>${esc(f.label)}</label>`;
  const fid = `<span class="fid">${esc(f.fid || '')}</span>`;
  if (f.type === 'vec3') {
    return `<div class="field">${label}<div class="vec3">${f.value.map((v, i) => `<input type="number" step="0.01" value="${v}" ${attrs} data-idx="${i}">`).join('')}</div>${fid}</div>`;
  }
  if (f.type === 'bool') return `<div class="field">${label}<input type="checkbox" ${f.value ? 'checked' : ''} ${attrs}>${fid}</div>`;
  if (f.type === 'color') return `<div class="field">${label}<input type="color" value="${esc(f.value)}" ${attrs}>${fid}</div>`;
  if (f.type === 'number') return `<div class="field">${label}<input type="number" step="0.01" value="${f.value}" ${attrs}>${fid}</div>`;
  return `<div class="field">${label}<input type="text" value="${esc(f.value)}" ${attrs}>${fid}</div>`;
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// vec3 inputs carry the component index; forward it with the change.
document.addEventListener('change', (e) => {
  const t = e.target.closest('[data-idx]');
  if (!t) return;
  // The generic handler in start() already sent without the index; resend
  // with it so the main window can patch one component.
  const v = Number(t.value);
  lw.panelSend('main', { type: 'field', id: t.dataset.id, cid: t.dataset.cid, key: t.dataset.field, value: v, idx: Number(t.dataset.idx) });
}, true);
