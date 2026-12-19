#!/usr/bin/env node
// LoomWeave MCP server (stdio). Exposes the open editor document to AI agents.
// Tools follow the AIMCP contract from the design spec:
//   - agents locate nodes by Entity/Component/Field ID
//   - everything an agent creates lands as "pending" until a human accepts it
//   - human edits always win over agent suggestions on the same field

import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

// Reuse the same document model as the editor so IDs and semantics match.
const docModule = await import(pathToFileUrl(path.join(here, '..', 'src', 'doc.js')));
const { SceneDocument, isUIComponent } = docModule;
const { exportSceneJs } = await import(pathToFileUrl(path.join(here, 'exporter.mjs')));

function pathToFileUrl(p) { return new URL('file://' + p.replace(/\\/g, '/')); }

const EDITOR_WS = process.env.LOOMWEAVE_EDITOR_WS || `ws://127.0.0.1:${process.env.LOOMWEAVE_PORT || 47831}`;
let doc = new SceneDocument();
let ws = null;
let seq = 0;
const pendingReplies = new Map();
let editorReady = false;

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
    if (msg.type === 'doc' && msg.payload?.doc) { doc.load(msg.payload.doc); editorReady = true; }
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
      }, 6000).unref?.();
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

// --- MCP stdio protocol ----------------------------------------------------

const TOOLS = [
  {
    name: 'loomweave_get_scene',
    description: 'Get the full scene document: all entities, components, transforms, pending (unconfirmed AI) nodes and asset references.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_propose_nodes',
    description: 'Propose new nodes (ND list). They are created in a pending state; a human must accept them in the editor before they are committed. Use layer "ui" for UI-layer nodes.',
    inputSchema: {
      type: 'object',
      required: ['nodes'],
      properties: {
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              layer: { type: 'string', enum: ['world', 'ui'] },
              parent: { type: 'string', description: 'Parent entity id (ent_...), optional.' },
              transform: { type: 'object', description: 'position/rotation/scale arrays [x,y,z].' },
              components: { type: 'object', description: 'Map of component type -> field values, e.g. {"MeshRenderer":{"mesh":"box"}}.' }
            }
          }
        }
      }
    }
  },
  {
    name: 'loomweave_set_field',
    description: 'Propose a field change on an entity (componentId "transform" for transform fields). Lands as a pending AI suggestion; the human accepts or rejects it.',
    inputSchema: {
      type: 'object',
      required: ['entityId', 'componentId', 'path', 'value'],
      properties: {
        entityId: { type: 'string' },
        componentId: { type: 'string' },
        path: { type: 'string' },
        value: {}
      }
    }
  },
  {
    name: 'loomweave_list_components',
    description: 'List the component types this editor supports, with their default fields.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_list_pending',
    description: 'List entity ids that are waiting for human acceptance.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_export_code',
    description: 'Export the current scene as a runnable Three.js project (HTML + JS). Returns the generated source.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_switch_workspace',
    description: 'Switch the editor workspace: "scene" (3D world editing), "ui" (2D UI designer) or "assets" (project files / scripts).',
    inputSchema: {
      type: 'object',
      required: ['workspace'],
      properties: { workspace: { type: 'string', enum: ['scene', 'ui', 'assets'] } }
    }
  },
  {
    name: 'loomweave_list_files',
    description: 'List project files in the editor file explorer (scripts, scene, ui, assets).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'loomweave_read_file',
    description: 'Read a project file by path (e.g. scripts/player.js).',
    inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } }
  },
  {
    name: 'loomweave_write_file',
    description: 'Create or overwrite a project file. Scripts are editable by the human in the code tab. Lands immediately (not pending).',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: { path: { type: 'string' }, content: { type: 'string' } }
    }
  }
];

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

function exportCode() {
  return exportSceneJs(doc);
}

function reply(id, result) {
  const msg = { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  if (msg.method === 'initialize') {
    return reply(msg.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'loomweave-mcp', version: '0.1.0' }
    });
  }
  if (msg.method === 'tools/list') return reply(msg.id, { tools: TOOLS });
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    let text = '';
    let isError = false;
    try {
      switch (name) {
        case 'loomweave_get_scene': text = JSON.stringify(doc.serialize(), null, 2); break;
        case 'loomweave_propose_nodes': {
          // Authoritative path: the editor applies the proposal and returns
          // its fresh document. We only mirror what the editor confirmed.
          const r = await sendToEditor('propose', { nodes: args.nodes || [] });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) {
            isError = true;
            text = JSON.stringify({ ok: false, error: r.error, note: 'Open the LoomWeave editor so AI proposals can be reviewed.' }, null, 2);
          } else {
            text = JSON.stringify({ proposed: r.proposed || [], pending: doc.pendingIds(), note: 'Landed in the editor as pending; a human must accept it.' }, null, 2);
          }
          break;
        }
        case 'loomweave_set_field': {
          const r = await sendToEditor('setField', {
            entityId: args.entityId, componentId: args.componentId, path: args.path, value: args.value
          });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) {
            isError = true;
            text = JSON.stringify({ ok: false, error: r.error }, null, 2);
          } else {
            text = JSON.stringify({ ok: true, changed: r.changed !== false, note: 'Pending human acceptance.' }, null, 2);
          }
          break;
        }
        case 'loomweave_list_components': text = JSON.stringify(listComponents(), null, 2); break;
        case 'loomweave_list_pending': text = JSON.stringify({ pending: doc.pendingIds() }, null, 2); break;
        case 'loomweave_export_code': text = exportCode(); break;
        case 'loomweave_switch_workspace': {
          const r = await sendToEditor('switchWorkspace', { workspace: args.workspace });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) { isError = true; text = JSON.stringify({ ok: false, error: r.error }, null, 2); }
          else text = JSON.stringify({ ok: true, workspace: r.workspace }, null, 2);
          break;
        }
        case 'loomweave_list_files': {
          const r = await sendToEditor('listFiles', {});
          if (!r.ok) { isError = true; text = JSON.stringify({ ok: false, error: r.error }, null, 2); }
          else text = JSON.stringify({ files: r.files }, null, 2);
          break;
        }
        case 'loomweave_read_file': {
          const r = await sendToEditor('readFile', { path: args.path });
          if (!r.ok) { isError = true; text = JSON.stringify({ ok: false, error: r.error || 'file not found' }, null, 2); }
          else text = r.content;
          break;
        }
        case 'loomweave_write_file': {
          const r = await sendToEditor('writeFile', { path: args.path, content: args.content });
          if (r.doc) doc.load(r.doc);
          if (!r.ok) { isError = true; text = JSON.stringify({ ok: false, error: r.error }, null, 2); }
          else text = JSON.stringify({ ok: true, path: r.path, created: r.created }, null, 2);
          break;
        }
        default:
          return reply(msg.id, { error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
    } catch (err) {
      isError = true;
      text = String(err?.message || err);
    }
    return reply(msg.id, { content: [{ type: 'text', text }], isError });
  }
  if (msg.id !== undefined) return reply(msg.id, {});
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
