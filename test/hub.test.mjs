// Hub unit tests with a real Node WebSocket client against electron/hub.cjs.
// Run: node test/hub.test.mjs

import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Hub } = require('../electron/hub.cjs');

let passed = 0, failed = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('  ok  ', name); })
    .catch((err) => { failed++; console.log('  FAIL', name, '-', err.message); });
}

// Minimal WS client for tests: connects, sends text, collects JSON messages.
function wsClient(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname, headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'
      }
    });
    req.on('upgrade', (res, socket, head) => {
      const client = { socket, messages: [], waiters: [], closed: false };
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const push = (m) => { client.messages.push(m); while (client.waiters.length) client.waiters.shift()(m); };
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (buf.length < 2) break;
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) break;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          // Server frames are unmasked. Pings are protocol-level keepalives;
          // the hub no longer drops clients that skip the pong (Node's
          // built-in WebSocket never answers), so ignoring them is fine.
          if (opcode === 0x9) {
            const h = Buffer.alloc(2); h[0] = 0x8a; h[1] = 0x80;
            const mask = crypto.randomBytes(4);
            socket.write(Buffer.concat([h, mask]));
            continue;
          }
          if (opcode !== 0x1) continue;
          push(JSON.parse(payload.toString('utf8')));
        }
      });
      socket.on('close', () => { client.closed = true; });
      socket.on('error', () => { client.closed = true; });
      client.send = (obj) => {
        const p = Buffer.from(JSON.stringify(obj), 'utf8');
        const mask = crypto.randomBytes(4);
        let h;
        if (p.length < 126) { h = Buffer.alloc(2); h[1] = 0x80 | p.length; }
        else { h = Buffer.alloc(4); h[1] = 0x80 | 126; h.writeUInt16BE(p.length, 2); }
        h[0] = 0x81;
        const masked = Buffer.alloc(p.length);
        for (let i = 0; i < p.length; i++) masked[i] = p[i] ^ mask[i & 3];
        socket.write(Buffer.concat([h, mask, masked]));
      };
      client.next = (pred = () => true, timeout = 2000) => new Promise((res, rej) => {
        // Resolve with the first queued message matching pred, then wait for
        // new ones. Always consumes the matched message.
        const idx = client.messages.findIndex(pred);
        if (idx >= 0) return res(client.messages.splice(idx, 1)[0]);
        const t = setTimeout(() => { const i = client.waiters.indexOf(w); if (i >= 0) client.waiters.splice(i, 1); rej(new Error('timeout waiting for message')); }, timeout);
        const w = (m) => { if (pred(m)) { clearTimeout(t); res(m); } };
        client.waiters.push(w);
      });
      client.drain = () => { client.messages.length = 0; };
      resolve(client);
    });
    req.on('error', reject);
    req.end();
  });
}

const port = 47000 + Math.floor(Math.random() * 2000);
const hub = new Hub({ port });
await hub.listen();
const url = `ws://127.0.0.1:${port}`;

console.log('hub.cjs');

await test('hello assigns role; health endpoint reports clients', async () => {
  const c = await wsClient(url);
  c.send({ type: 'hello', payload: { role: 'editor' } });
  const health = await new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${port}/health`, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(JSON.parse(b))); }).on('error', rej);
  });
  assert.equal(health.ok, true);
  assert.equal(health.clients, 1);
  c.socket.destroy();
});

await test('mcp request is forwarded to editor; ack returns to mcp with doc', async () => {
  const ed = await wsClient(url);
  ed.send({ type: 'hello', payload: { role: 'editor' } });
  const mcp = await wsClient(url);
  mcp.send({ type: 'hello', payload: { role: 'mcp' } });
  mcp.send({ type: 'propose', requestId: 'r1', payload: { nodes: [{ name: 'X' }] } });
  const fwd = await ed.next((m) => m.type === 'propose');
  assert.equal(fwd.requestId, 'r1');
  assert.deepEqual(fwd.payload.nodes, [{ name: 'X' }]);
  ed.send({ type: 'ack', requestId: 'r1', payload: { ok: true, doc: { entities: [], root: { world: ['ent_1'], ui: [] } } } });
  const ack = await mcp.next((m) => m.type === 'ack');
  assert.equal(ack.requestId, 'r1');
  assert.equal(ack.payload.ok, true);
  assert.equal(ack.payload.doc.root.world[0], 'ent_1');
  ed.socket.destroy(); mcp.socket.destroy();
});

await test('editor doc broadcast reaches mcp; late mcp gets cached snapshot', async () => {
  const ed = await wsClient(url);
  ed.send({ type: 'hello', payload: { role: 'editor' } });
  const mcp = await wsClient(url);
  mcp.send({ type: 'hello', payload: { role: 'mcp' } });
  // The hub may push the previously cached snapshot on hello; drain it so we
  // only observe the broadcast we are about to send.
  await new Promise((r) => setTimeout(r, 50));
  mcp.drain();
  ed.send({ type: 'doc', payload: { doc: { entities: [], root: { world: [], ui: [] }, tag: 'v1' }, source: 'human' } });
  const b = await mcp.next((m) => m.type === 'doc');
  assert.equal(b.payload.doc.tag, 'v1');
  assert.equal(b.payload.source, 'human');
  const late = await wsClient(url);
  late.send({ type: 'hello', payload: { role: 'mcp' } });
  const snap = await late.next((m) => m.type === 'doc');
  assert.equal(snap.payload.doc.tag, 'v1');
  ed.socket.destroy(); mcp.socket.destroy(); late.socket.destroy();
});

await test('request without editor gets honest "not connected" ack', async () => {
  // Previous tests destroy their sockets; make sure the hub has actually
  // reaped them before asserting the no-editor path.
  const waitNoEditors = async () => {
    for (let i = 0; i < 40; i++) {
      const h = await new Promise((res, rej) => {
        http.get(`http://127.0.0.1:${port}/health`, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(JSON.parse(b))); }).on('error', rej);
      });
      if (h.editors === 0) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('editors never drained');
  };
  await waitNoEditors();
  const mcp = await wsClient(url);
  mcp.send({ type: 'hello', payload: { role: 'mcp' } });
  await new Promise((r) => setTimeout(r, 50));
  mcp.drain();
  mcp.send({ type: 'propose', requestId: 'r2', payload: {} });
  const ack = await mcp.next((m) => m.type === 'ack');
  assert.equal(ack.payload.ok, false);
  assert.match(ack.payload.error, /not connected/);
  mcp.socket.destroy();
});

await test('editor timeout yields error ack (slow editor)', async () => {
  const ed = await wsClient(url);
  ed.send({ type: 'hello', payload: { role: 'editor' } });
  const mcp = await wsClient(url);
  mcp.send({ type: 'hello', payload: { role: 'mcp' } });
  mcp.send({ type: 'propose', requestId: 'r3', payload: {} });
  await ed.next((m) => m.type === 'propose'); // editor never answers
  mcp.drain();
  const ack = await mcp.next((m) => m.type === 'ack', 7000);
  assert.equal(ack.payload.ok, false);
  assert.match(ack.payload.error, /timeout/);
  ed.socket.destroy(); mcp.socket.destroy();
});

await test('large doc frame (>125 bytes, 16-bit length) round-trips', async () => {
  const ed = await wsClient(url);
  ed.send({ type: 'hello', payload: { role: 'editor' } });
  const mcp = await wsClient(url);
  mcp.send({ type: 'hello', payload: { role: 'mcp' } });
  await new Promise((r) => setTimeout(r, 50));
  mcp.drain();
  const big = { entities: Array.from({ length: 200 }, (_, i) => ({ id: `ent_${i}`, name: 'n'.repeat(40) })), root: { world: [], ui: [] } };
  ed.send({ type: 'doc', payload: { doc: big } });
  const b = await mcp.next((m) => m.type === 'doc', 3000);
  assert.equal(b.payload.doc.entities.length, 200);
  ed.socket.destroy(); mcp.socket.destroy();
});

await hub.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
