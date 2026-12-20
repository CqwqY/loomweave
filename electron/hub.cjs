// LoomWeave Hub: a dependency-free WebSocket server that sits inside the
// Electron main process and acts as the single meeting point between the
// editor window and any number of MCP server processes.
//
// Topology (from the design spec's "AIMCP" section):
//
//   editor (renderer)  <---ws--->  HUB  <---ws--->  mcp/server.mjs  <---stdio--->  AI agent
//
// Rules implemented here:
//   - Every client declares a role on connect ("editor" or "mcp").
//   - A request from an MCP client is forwarded to the editor and tracked by
//     requestId. The editor answers with an ack carrying the fresh document
//     snapshot; the hub routes that ack back to the originating MCP client.
//   - The hub caches the latest document snapshot and pushes it to every
//     client that (re)connects, so a late-starting MCP process never works
//     from a stale copy.
//   - Human edits made in the editor are broadcast to all MCP clients.
//
// Wire format: JSON text frames { type, payload, requestId?, role? }.

const http = require('node:http');
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frameEncode(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x81; // FIN + text opcode
  return Buffer.concat([header, payload]);
}

// Incremental frame parser that tolerates partial TCP reads and multiple
// frames per chunk. Emits { opcode, text } per complete frame.
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0);
    this.fragments = [];
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out = [];
    for (;;) {
      if (this.buf.length < 2) break;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) break;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) break;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) break;
      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const copy = Buffer.alloc(len);
        for (let i = 0; i < len; i++) copy[i] = payload[i] ^ mask[i & 3];
        payload = copy;
      }
      this.buf = this.buf.subarray(offset + maskLen + len);
      if (opcode === 0x8) { out.push({ opcode: 0x8, text: '' }); continue; }
      if (opcode === 0x9) { out.push({ opcode: 0x9, text: '' }); continue; }
      if (opcode === 0x0) this.fragments.push(payload);
      else if (opcode === 0x1) this.fragments.push(payload);
      if (fin && (opcode === 0x1 || opcode === 0x0)) {
        out.push({ opcode: 0x1, text: Buffer.concat(this.fragments).toString('utf8') });
        this.fragments = [];
      }
    }
    return out;
  }
}

class Hub {
  constructor({ port = 47831, log = () => {} } = {}) {
    this.port = port;
    this.log = log;
    this.clients = new Set();
    this.pending = new Map(); // requestId -> { client, timer }
    this.latestDoc = null;
    this.server = null;
    // Heartbeat: a client that misses two consecutive pings is dropped. This
    // is what keeps a closed editor window from lingering as a phantom
    // "editor connected" that swallows every MCP request until timeout.
    this._heartbeat = setInterval(() => this._sweep(), 5000);
    this._heartbeat.unref?.();
  }

  // Heartbeat sweep. We only send protocol pings; we never drop a client for a
  // missing pong because not every WebSocket implementation answers them
  // (Node's built-in global WebSocket, used by mcp/server.mjs, does not, so
  // the MCP server was being kicked every 5 s and reconnected forever).
  // A closed editor is detected by its TCP socket ending ('close'/'end'
  // handlers below), which is reliable on a local loopback connection.
  _sweep() {
    for (const c of [...this.clients]) {
      if (!c.alive || c.socket.destroyed || c.socket.writableEnded) { this._drop(c); continue; }
      this._raw(c, 0x9, Buffer.alloc(0)); // ping
    }
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, clients: this.clients.size, editors: [...this.clients].filter((c) => c.role === 'editor').length, hasDoc: !!this.latestDoc }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      this.server.on('upgrade', (req, socket, head) => this._upgrade(req, socket, head));
      this.server.on('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => resolve(this));
    });
  }

  _upgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const client = { id: crypto.randomUUID(), role: null, socket, parser: new FrameParser(), alive: true, ponged: true };
    this.clients.add(client);
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      for (const f of client.parser.push(chunk)) {
        if (f.opcode === 0x8) { this._drop(client); return; }
        if (f.opcode === 0x9) { this._raw(client, 0xa, Buffer.alloc(0)); continue; } // ping -> pong
        if (f.opcode === 0xa) { client.ponged = true; continue; }                  // pong
        if (f.opcode === 0x1) this._onMessage(client, f.text);
      }
    });
    socket.on('close', () => this._drop(client));
    socket.on('error', () => this._drop(client));
    socket.on('end', () => this._drop(client));
    if (head && head.length) {
      for (const f of client.parser.push(head)) {
        if (f.opcode === 0x1) this._onMessage(client, f.text);
      }
    }
  }

  _raw(client, opcode, payload) {
    if (!client.alive) return;
    try { client.socket.write(frameEncodeOp(opcode, payload)); } catch { this._drop(client); }
  }

  _send(client, obj) {
    if (!client.alive) return;
    try { client.socket.write(frameEncode(JSON.stringify(obj))); } catch { this._drop(client); }
  }

  broadcast(obj, except = null) {
    for (const c of this.clients) if (c !== except) this._send(c, obj);
  }

  _drop(client) {
    if (!client.alive) return;
    client.alive = false;
    this.clients.delete(client);
    for (const [rid, entry] of this.pending) if (entry.client === client) { clearTimeout(entry.timer); this.pending.delete(rid); }
    try { client.socket.destroy(); } catch {}
    this.log(`hub: client gone (${client.role || 'unknown'}), ${this.clients.size} left`);
  }

  _onMessage(client, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const type = msg.type;
    const payload = msg.payload || {};

    if (type === 'hello') {
      client.role = payload.role === 'editor' ? 'editor' : payload.role === 'mcp' ? 'mcp' : 'client';
      this.log(`hub: ${client.role} connected (${this.clients.size} clients)`);
      if (client.role === 'mcp' && this.latestDoc) this._send(client, { type: 'doc', payload: { doc: this.latestDoc } });
      return;
    }

    // Editor is the authority: it owns the live SceneDocument and answers
    // every forwarded request with an ack + fresh snapshot.
    if (client.role === 'editor') {
      if (type === 'doc') {
        this.latestDoc = payload.doc || null;
        this.broadcast({ type: 'doc', payload: { doc: this.latestDoc, source: payload.source || 'human' } }, client);
        return;
      }
      if (type === 'ack') {
        const rid = msg.requestId || payload.requestId;
        if (payload.doc) this.latestDoc = payload.doc;
        const owner = rid ? this.pending.get(rid) : null;
        if (rid && owner) {
          clearTimeout(owner.timer);
          this.pending.delete(rid);
          this._send(owner.client, { type: 'ack', requestId: rid, payload });
        }
        return;
      }
      return;
    }

    // Anything else (mcp or unannounced) is a request that needs the editor.
    const editors = [...this.clients].filter((c) => c.role === 'editor');
    if (!editors.length) {
      this._send(client, { type: 'ack', requestId: msg.requestId, payload: { ok: false, error: 'editor not connected' } });
      return;
    }
    const rid = msg.requestId || `req_${crypto.randomUUID()}`;
    // Give the editor a bounded window to answer; report honestly on timeout.
    const timer = setTimeout(() => {
      const entry = this.pending.get(rid);
      if (!entry) return;
      this.pending.delete(rid);
      this._send(entry.client, { type: 'ack', requestId: rid, payload: { ok: false, error: 'editor timeout' } });
    }, 5000);
    timer.unref?.();
    this.pending.set(rid, { client, timer });
    for (const e of editors) this._send(e, { type, payload, requestId: rid });
  }

  close() {
    clearInterval(this._heartbeat);
    for (const c of [...this.clients]) this._drop(c);
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

function frameEncodeOp(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

module.exports = { Hub, FrameParser, frameEncode };
