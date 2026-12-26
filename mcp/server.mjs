#!/usr/bin/env node
// LoomWeave MCP server (stdio).
//
// LoomWeave is a human-AI co-creation editor for Three.js (3D) and 2D web
// projects. This server exposes the open editor to an AI agent. It is designed
// for *any* Three.js or 2D canvas/DOM project, not one template: the agent
// works on real files in the user's working directory and on a scene document
// that serialises to plain Three.js code.
//
// Contract (do not bypass):
//   1. Scene changes are PROPOSALS. loomweave_propose_nodes / loomweave_set_field
//      never overwrite what the human has. They land as "pending" and the human
//      accepts or rejects them in the editor. Poll loomweave_list_pending.
//   2. File changes are REAL. loomweave_write_file writes to disk inside the
//      working directory, immediately. Read before you write. Never write
//      outside the working directory; paths are relative and confined.
//   3. The editor is the authority. Every scene tool is forwarded to the
//      running LoomWeave editor and answered with its fresh document.

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

// Reuse the same document model as the editor so IDs and semantics match.
function pathToFileUrl(p) { return new URL('file://' + p.replace(/\\/g, '/')); }
const docModule = await import(pathToFileUrl(path.join(here, '..', 'src', 'doc.js')));
const { SceneDocument, isUIComponent } = docModule;
const { exportSceneJs } = await import(pathToFileUrl(path.join(here, 'exporter.mjs')));

const EDITOR_WS = process.env.LOOMWEAVE_EDITOR_WS || `ws://127.0.0.1:${process.env.LOOMWEAVE_PORT || 47831}`;
let doc = new SceneDocument();
let ws = null;
let seq = 0;
const pendingReplies = new Map();
let editorReady = false;
let workspaceDir = null;

// --- editor link (via the in-app Hub) ---------------------------------------
// The editor owns the live document. This process keeps a mirror that is
// refreshed from every snapshot the hub pushes, and routes each tool call to
// the editor, waiting for its ack before answering the AI agent.

function connectEditor() {
  const globalWs = globalThis.WebSocket;
  if (!globalWs) return;
  let sock;
  try {
    sock = new globalWs(EDITOR_WS);
  } catch { return; }
  ws = sock;
  sock.addEventListener('open', () => {
    try { sock.send(JSON.stringify({ type: 'hello', payload: { role: 'mcp' } })); } catch {}
  });
  sock.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'doc' && msg.payload?.doc) { doc.load(msg.payload.doc); editorReady = true; if (msg.payload.workspace) workspaceDir = msg.payload.workspace; }
    if (msg.type === 'ack') {
      const cb = pendingReplies.get(msg.requestId);
      if (cb) { pendingReplies.delete(msg.requestId); cb(msg.payload || {}); }
    }
  });
  sock.addEventListener('close', () => { ws = null; editorReady = false; setTimeout(connectEditor, 1500); });
  sock.addEventListener('error', () => { /* close follows */ });
}

function sendToEditor(type, payload) {
  return new Promise((resolve) => {
    const start = () => {
      if (!ws || ws.readyState !== 1) return resolve({ ok: false, error: 'editor not connected (open the LoomWeave app)' });
      const requestId = `req_${++seq}`;
      pendingReplies.set(requestId, resolve);
      ws.send(JSON.stringify({ type, payload, requestId }));
      setTimeout(() => {
        if (pendingReplies.has(requestId)) { pendingReplies.delete(requestId); resolve({ ok: false, error: 'editor timeout' }); }
      }, 8000).unref?.();
    };
    // Give the hub link a brief moment to finish opening so the first tool
    // call right after startup does not fail on a half-open socket.
    if (ws && ws.readyState === 0) {
      const t = setTimeout(() => start(), 400);
      t.unref?.();
      ws.addEventListener('open', () => { clearTimeout(t); start(); }, { once: true });
      return;
    }
    start();
  });
}

const EDITOR_DOWN = 'Open the LoomWeave editor app so AI proposals can be reviewed.';

// Relative project paths only. The main process re-checks this against the
// working directory root; this is the fast fail with a clear message.
function isSafeProjectPath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\')) return false;
  if (p.split(/[\\/]/).some((seg) => seg === '..')) return false;
  if (/[\0]/.test(p)) return false;
  return true;
}

function listComponents() {
  // Keep in sync with COMPONENT_DEFAULTS in src/doc.js.
  const d = new SceneDocument();
  const out = {};
  for (const type of ['MeshRenderer', 'Light', 'Camera', 'Rigidbody', 'Collider', 'Script',
    'Image', 'Button', 'Text', 'InputField', 'Slider', 'Toggle', 'ScrollView']) {
    const tmp = d.addEntity({ name: '__tmp' });
    try {
      const c = d.addComponent(tmp.id, type);
      out[type] = { fields: c.fields, layer: isUIComponent(type) ? 'ui' : 'world' };
    } catch { /* skip */ }
  }
  return out;
}

// --- tool definitions --------------------------------------------------------

const ID_NOTE = 'Entity ids look like ent_xxx, component ids cmp_xxx. Get them from loomweave_get_scene. The transform is addressed with componentId "transform" and path "position" | "rotation" | "scale" (arrays [x,y,z], rotation in radians).';

const TOOLS = [
  {
    name: 'loomweave_get_scene',
    description: 'Get the scene document of the open LoomWeave editor: every entity (name, layer world|ui, parent, transform), its components and field values, pending (unconfirmed AI) nodes and field suggestions, and the working directory. Start here to discover entity ids before proposing changes.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_list_components',
    description: 'List component types the editor supports and their default fields: physics Rigidbody (mode dynamic|static|kinematic, mass, drag, angularDrag, gravityScale, useGravity, freezeRotation, lockPosition) and Collider (collision simple|complex, shape box|sphere|capsule|cylinder|mesh, size, radius, height, center, isTrigger, friction, restitution); rendering MeshRenderer (mesh box|sphere|plane|cylinder, color, metalness, roughness, emissive, opacity, wireframe, castShadow, receiveShadow), Light, Camera; Script; and UI components (Image, Button, Text, InputField, Slider, Toggle, ScrollView). Call once before proposing nodes so field names are exact.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_propose_nodes',
    description: 'Propose new entities. They are created in a PENDING state for the human to accept or reject; nothing is committed until then. Supports any 3D object (layer "world") or 2D UI node (layer "ui"). Use "parent" to nest under an existing entity. ' + ID_NOTE,
    inputSchema: {
      type: 'object',
      required: ['nodes'],
      properties: {
        nodes: {
          type: 'array',
          description: 'Nodes to propose. Each becomes one pending entity.',
          items: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', description: 'Human-readable name shown in the hierarchy.' },
              layer: { type: 'string', enum: ['world', 'ui'], description: '"world" for 3D scene objects, "ui" for 2D interface nodes. Default "world".' },
              parent: { type: 'string', description: 'Parent entity id (ent_...) to nest under. Omit for a root node.' },
              transform: { type: 'object', description: 'Optional { position:[x,y,z], rotation:[x,y,z] radians, scale:[x,y,z] }.', properties: { position: { type: 'array', items: { type: 'number' } }, rotation: { type: 'array', items: { type: 'number' } }, scale: { type: 'array', items: { type: 'number' } } } },
              components: { type: 'object', description: 'Map componentType -> fields, e.g. {"MeshRenderer":{"mesh":"sphere","color":"#ff8800"},"Script":{"script":"scripts/orbit.js"}}. Use loomweave_list_components for exact field names.' }
            }
          }
        }
      }
    }
  },
  {
    name: 'loomweave_set_field',
    description: 'Propose changing one field on an existing entity. Stored as a PENDING suggestion beside the field; the live value is untouched until the human accepts it. If the human edits that field first, the suggestion is discarded. ' + ID_NOTE,
    inputSchema: {
      type: 'object',
      required: ['entityId', 'componentId', 'path', 'value'],
      properties: {
        entityId: { type: 'string', description: 'ent_... id from loomweave_get_scene.' },
        componentId: { type: 'string', description: 'cmp_... id, or "transform" for position/rotation/scale.' },
        path: { type: 'string', description: 'Field name, e.g. "color", "intensity", "position".' },
        value: { description: 'New value; type must match the field (number, boolean, string, or [x,y,z] for transforms).' }
      }
    }
  },
  {
    name: 'loomweave_withdraw_suggestion',
    description: 'Withdraw a field suggestion or pending node this agent proposed earlier, before the human has decided. Pass entityId; for a field suggestion also pass componentId and path.',
    inputSchema: {
      type: 'object',
      required: ['entityId'],
      properties: { entityId: { type: 'string' }, componentId: { type: 'string' }, path: { type: 'string' } }
    }
  },
  {
    name: 'loomweave_list_pending',
    description: 'List entity ids (with names) still waiting for the human to accept or reject. Poll this after proposing to learn the outcome; accepted nodes are no longer pending and appear normally in loomweave_get_scene.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_export_code',
    description: 'Export the human-confirmed scene as plain Three.js source (import * as THREE from "three"). Pending nodes are skipped and counted in a header comment. Use it to see exactly what the scene compiles to, or to copy into a project file.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_list_scenes',
    description: 'Discover scenes in the working directory from its import graph. Every file that constitutes a scene (new THREE.Scene / WebGLRenderer / getContext("2d") / *World|*Stage|*Level) is a scene root; the transitive closure of what it imports belongs to the same scene. Returns [{ id, name, mode: "3d"|"2d", entry, files:[...] }]. Use it on any Three.js or Canvas 2D project, including Vite + TypeScript.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_open_scene',
    description: 'Open a discovered scene in the editor viewport so the project\'s real code runs inside LoomWeave (TypeScript stripped on the fly, three served from the project\'s node_modules). Pass a scene id from loomweave_list_scenes, or an entry path to link a file directly. The project may call window.mountLoomWeave({ scene, camera, renderer, objects, raycast }) (2D: { canvas, objects, draw, pick }) to let the editor read and move its live objects.',
    inputSchema: {
      type: 'object',
      properties: {
        sceneId: { type: 'string', description: 'Scene id from loomweave_list_scenes.' },
        entry: { type: 'string', description: 'Or: a relative entry file path to link directly.' },
        mode: { type: 'string', enum: ['3d', '2d'], description: 'Only needed with "entry" when the file does not exist yet (scaffolded).' }
      }
    }
  },
  {
    name: 'loomweave_open_workspace',
    description: 'Switch the editor to a different working directory (an absolute path to a real folder). The file explorer, loomweave_*_file tools and scene.loomweave.json all operate inside this directory afterwards.',
    inputSchema: { type: 'object', required: ['dir'], properties: { dir: { type: 'string', description: 'Absolute path to the project folder.' } } }
  },
  {
    name: 'loomweave_list_files',
    description: 'List files in the working directory recursively (dependency and build folders like node_modules, dist, .git are skipped). Returns { dir, files:[{path,size,mtime}] }. Paths are relative to the working directory.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_read_file',
    description: 'Read a text file from the working directory by relative path (e.g. "src/main.js", "index.html"). Refuses binary-sized files and paths outside the directory.',
    inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } }
  },
  {
    name: 'loomweave_write_file',
    description: 'Create or overwrite a file in the working directory. Takes effect on disk IMMEDIATELY (not pending). Always loomweave_read_file first if the file exists; parent folders are created automatically; ".." and absolute paths are rejected.',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: { path: { type: 'string' }, content: { type: 'string' } }
    }
  }
];

const INSTRUCTIONS = [
  'LoomWeave: human-AI co-creation for Three.js / 2D web projects.',
  'Workflow: 1) loomweave_list_files + loomweave_read_file to understand the project. 2) loomweave_get_scene for entity ids and current values.',
  '3) Scene changes via loomweave_propose_nodes / loomweave_set_field - these are proposals the human accepts in the editor; poll loomweave_list_pending.',
  '4) Code/assets via loomweave_write_file - real files in the working directory, written immediately, so read first and keep edits minimal.',
  'Real projects: loomweave_list_scenes finds every scene in the project from its import graph; loomweave_open_scene runs that scene inside the editor so edits are visible live. Works for Three.js and Canvas 2D, with or without a bundler.',
  'Never overwrite a file you have not read. Keep generated code framework-agnostic Three.js (ES modules) unless the project clearly uses something else.'
].join('\n');

// --- MCP stdio protocol ----------------------------------------------------

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function err(id, message, code = -32000) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function textResult(id, obj) {
  reply(id, { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
}

async function handle(msg) {
  if (msg.method === 'initialize') {
    return reply(msg.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      serverInfo: { name: 'loomweave-mcp', version: '0.2.0' }
    });
  }
  if (msg.method === 'notifications/initialized' || msg.method === 'initialized') return;
  if (msg.method === 'tools/list') return reply(msg.id, { tools: TOOLS });
  if (msg.method === 'ping') return reply(msg.id, {});
  if (msg.method === 'resources/list') return reply(msg.id, { resources: [] });
  if (msg.method === 'prompts/list') return reply(msg.id, { prompts: [] });
  if (msg.method === 'tools/call') {
    const id = msg.id;
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    try {
      switch (name) {
        case 'loomweave_get_scene': {
          const scene = doc.serialize();
          const liveEntities = scene.entities.filter((e) => e.live).map((e) => ({ entityId: e.id, object: e.live.object, scene: e.live.scene }));
          textResult(id, { workspace: workspaceDir, ...(liveEntities.length ? { liveProject: { mounted: true, objects: liveEntities } } : {}), ...scene });
          break;
        }
        case 'loomweave_list_components': textResult(id, listComponents()); break;
        case 'loomweave_list_pending': {
          const pending = doc.pendingIds().map((id_) => ({ entityId: id_, name: doc.entities.get(id_)?.name }));
          textResult(id, { pending });
          break;
        }
        case 'loomweave_export_code': textResult(id, exportSceneJs(doc)); break;
        case 'loomweave_propose_nodes': {
          const r = await sendToEditor('propose', { nodes: args.nodes || [] });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) return textResult(id, { ok: false, error: r.error, note: EDITOR_DOWN });
          textResult(id, { ok: true, proposed: r.proposed || [], pending: doc.pendingIds(), note: 'Landed as pending. The human must accept it in the editor. Poll loomweave_list_pending.' });
          break;
        }
        case 'loomweave_set_field': {
          const r = await sendToEditor('setField', { entityId: args.entityId, componentId: args.componentId, path: args.path, value: args.value });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) return textResult(id, { ok: false, error: r.error });
          textResult(id, { ok: true, suggested: r.suggested !== false, note: 'Stored as a pending suggestion. Live value unchanged until the human accepts.' });
          break;
        }
        case 'loomweave_withdraw_suggestion': {
          // A pending node: reject it. A field suggestion: reject that field.
          const r = args.componentId && args.path
            ? await sendToEditor('withdrawSuggestion', { entityId: args.entityId, componentId: args.componentId, path: args.path })
            : await sendToEditor('rejectPending', { entityId: args.entityId });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) return textResult(id, { ok: false, error: r.error });
          textResult(id, { ok: true, withdrawn: r.withdrawn !== false });
          break;
        }
        case 'loomweave_list_scenes': {
          const r = await sendToEditor('listScenes', {});
          if (!r.ok) return textResult(id, { ok: false, error: r.error || 'no working directory open' });
          textResult(id, { dir: r.dir, files: r.files, scenes: r.scenes });
          break;
        }
        case 'loomweave_open_scene': {
          if (!args.sceneId && !args.entry) return textResult(id, { ok: false, error: 'sceneId or entry required' });
          const r = await sendToEditor('openScene', { sceneId: args.sceneId, entry: args.entry, mode: args.mode });
          if (!r.ok) return textResult(id, { ok: false, error: r.error });
          textResult(id, { ok: true, scene: r.scene, origin: r.origin, note: r.mounted ? 'Project mounted; live objects are mirrored.' : 'Scene opened. If the project does not call mountLoomWeave(), add the one-line hand-off described in loomweave_open_scene.' });
          break;
        }
        case 'loomweave_open_workspace': {
          if (typeof args.dir !== 'string' || !path.isAbsolute(args.dir)) {
            return textResult(id, { ok: false, error: 'dir must be an absolute path to an existing folder' });
          }
          const r = await sendToEditor('openWorkspace', { dir: args.dir });
          if (!r.ok) return textResult(id, { ok: false, error: r.error });
          workspaceDir = r.dir;
          textResult(id, { ok: true, dir: r.dir, files: 'use loomweave_list_files' });
          break;
        }
        case 'loomweave_list_files': {
          const r = await sendToEditor('listFiles', {});
          if (!r.ok) return textResult(id, { ok: false, error: r.error || 'no working directory open' });
          workspaceDir = r.dir || workspaceDir;
          textResult(id, { dir: r.dir, files: r.files });
          break;
        }
        case 'loomweave_read_file': {
          if (!isSafeProjectPath(args.path)) return textResult(id, { ok: false, error: 'path must be relative to the working directory (no "..", no absolute paths)' });
          const r = await sendToEditor('readFile', { path: args.path });
          if (!r.ok) return textResult(id, { ok: false, error: r.error || 'file not found' });
          textResult(id, { ok: true, path: r.path, size: r.size, content: r.content });
          break;
        }
        case 'loomweave_write_file': {
          if (!isSafeProjectPath(args.path)) return textResult(id, { ok: false, error: 'path must be relative to the working directory (no "..", no absolute paths)' });
          if (typeof args.content !== 'string') return textResult(id, { ok: false, error: 'content must be a string' });
          const r = await sendToEditor('writeFile', { path: args.path, content: args.content });
          if (!r.ok) return textResult(id, { ok: false, error: r.error });
          textResult(id, { ok: true, path: r.path, created: !!r.created });
          break;
        }
        default:
          return err(id, `Unknown tool: ${name}`, -32601);
      }
    } catch (e) {
      const m = String(e?.message || e);
      // Tool execution errors go in-band (isError) so the agent can recover.
      reply(id, { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: m }) }], isError: true });
    }
    return;
  }
  if (msg.id !== undefined) return err(msg.id, `Method not found: ${msg.method}`, -32601);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

connectEditor();
