// LoomWeave Editor - AI bridge (window side)
// Connects to the local AIMCP-protocol server over WebSocket. All state changes
// flow through here so undo, AI diffs and code sync stay consistent.

export class Bridge {
  constructor({ onOpen, onClose, onMessage } = {}) {
    this.ws = null;
    this.onOpen = onOpen;
    this.onClose = onClose;
    onMessage && (this.onMessage = onMessage);
    this.queue = [];
    this.connected = false;
  }

  connect(url) {
    if (this.ws) return;
    this.url = url || `ws://127.0.0.1:${location.port || 47831}`;
    this._open();
  }

  _open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('open', () => {
      this.connected = true;
      for (const m of this.queue) this.ws.send(m);
      this.queue.length = 0;
      this.onOpen?.();
    });
    this.ws.addEventListener('message', (e) => {
      try { this.onMessage?.(JSON.parse(e.data)); } catch {}
    });
    this.ws.addEventListener('close', () => {
      this.connected = false;
      this.onClose?.();
    });
  }

  send(type, payload) {
    const msg = JSON.stringify({ type, payload, t: Date.now() });
    if (this.connected && this.ws?.readyState === 1) this.ws.send(msg);
    else this.queue.push(msg);
  }

  close() {
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }
}
