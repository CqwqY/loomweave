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

const EDITOR_WS = process.env.LOOMWEAVE_EDITOR_WS || 'ws://127.0.0.1:47831';
let doc = new SceneDocument();
let ws = null;
let seq = 0;
const pendingReplies = new Map();

// --- editor link -----------------------------------------------------------

function connectEditor() {
  // Lazy import to avoid a hard dependency when running without a WS client.
  const globalWs = globalThis.WebSocket;
  if (!globalWs) return;
  try {
    ws = new globalWs(EDITOR_WS);
  } catch { return; }
  ws.addEventListener('open', () => { try { ws.send(JSON.stringify({ type: 'hello', role: 'mcp' })); } catch {} });
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'doc' && msg.payload?.doc) doc.load(msg.payload.doc);
    if (msg.type === 'ack' && msg.payload?.requestId && pendingReplies.has(msg.requestId)) {
      pendingReplies.get(msg.requestId)(msg.payload);
      pendingReplies.delete(msg.requestId);
    }
  });
  ws.addEventListener('close', () => { ws = null; setTimeout(connectEditor, 1500); });
}

function sendToEditor(type, payload) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== 1) return resolve({ ok: false, error: 'editor not connected' });
    const requestId = `req_${++seq}`;
    pendingReplies.set(requestId, resolve);
    ws.send(JSON.stringify({ type, payload: { ...payload, requestId } }));
    setTimeout(() => {
      if (pendingReplies.has(requestId)) { pendingReplies.delete(requestId); resolve({ ok: false, error: 'timeout' }); }
    }, 5000);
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

function handle(msg) {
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
    try {
      switch (name) {
        case 'loomweave_get_scene': text = JSON.stringify(doc.serialize(), null, 2); break;
        case 'loomweave_propose_nodes': {
          const ids = doc.proposeNodes(args.nodes || [], { source: 'ai' });
          sendToEditor('propose', { nodes: args.nodes || [] }).catch(() => {});
          text = JSON.stringify({ proposed: ids, note: 'Pending human acceptance in the editor.' }, null, 2);
          break;
        }
        case 'loomweave_set_field': {
          doc.setField(args.entityId, args.componentId, args.path, args.value, { source: 'ai', pending: true });
          sendToEditor('setField', args).catch(() => {});
          text = JSON.stringify({ ok: true, note: 'Pending human acceptance.' });
          break;
        }
        case 'loomweave_list_components': text = JSON.stringify(listComponents(), null, 2); break;
        case 'loomweave_list_pending': text = JSON.stringify({ pending: doc.pendingIds() }, null, 2); break;
        case 'loomweave_export_code': text = exportCode(); break;
        default:
          return reply(msg.id, { error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
    } catch (err) {
      return reply(msg.id, { error: { code: -32000, message: String(err?.message || err) } });
    }
    return reply(msg.id, { content: [{ type: 'text', text }], isError: false });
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
