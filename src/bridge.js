// LoomWeave Editor - AI bridge (window side)
// Connects to the in-app Hub (electron/hub.cjs) over WebSocket. The editor is
// the authority on the live SceneDocument: it applies requests forwarded by
// the hub from MCP clients, answers each with an ack carrying a fresh
// snapshot, and broadcasts human edits so AI agents always see current state.

export class Bridge {
  constructor({ role = 'editor', onOpen, onClose, onMessage } = {}) {
    this.ws = null;
    this.role = role;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onMessage = onMessage;
    this.queue = [];
    this.connected = false;
    this._reconnectDelay = 500;
  }

  connect(url) {
    if (this.ws) return;
    this.url = url || `ws://127.0.0.1:${location.port || 47831}`;
    this._open();
  }

  _open() {
    try {
      this.ws = new WebSocket(this.url);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws.addEventListener('open', () => {
      this.connected = true;
      this._reconnectDelay = 500;
      // Announce our role first so the hub routes requests to us.
      this.ws.send(JSON.stringify({ type: 'hello', payload: { role: this.role } }));
      for (const m of this.queue) this.ws.send(m);
      this.queue.length = 0;
      this.onOpen?.();
    });
    this.ws.addEventListener('message', (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      try { this.onMessage?.(msg); } catch (err) { console.error('bridge handler error', err); }
    });
    this.ws.addEventListener('close', () => {
      const was = this.connected;
      this.connected = false;
      this.ws = null;
      if (was) this.onClose?.();
      this._scheduleReconnect();
    });
    this.ws.addEventListener('error', () => { /* close follows */ });
  }

  _scheduleReconnect() {
    setTimeout(() => { if (!this.ws) this._open(); }, this._reconnectDelay);
    this._reconnectDelay = Math.min(this._reconnectDelay * 2, 5000);
  }

  send(type, payload, requestId) {
    const msg = JSON.stringify({ type, payload, requestId, t: Date.now() });
    if (this.connected && this.ws?.readyState === 1) this.ws.send(msg);
    else this.queue.push(msg);
  }

  ack(requestId, payload) {
    this.send('ack', payload, requestId);
  }

  close() {
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }
}
