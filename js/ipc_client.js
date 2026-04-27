"use strict";

/**
 * btcpc-p2p IPC Client
 * Shin Devlin
 *
 * Connects Node.js chain process to the Rust btcpc-p2p sidecar via Unix socket.
 * Drop-in replacement for the WebSocket P2P layer when BTCPC_USE_RUST_P2P=true.
 *
 * Exports the same interface as src/p2p/network.js:
 *   broadcast(msg, excludeAddress)
 *   send(ws, msg)           — no-op here; sidecar handles routing
 *   onMessage(handler)
 *   getPeers()
 *   getConnectedCount()
 *   startServer()           — starts the sidecar subprocess
 *   stopServer()
 */

const net = require("net");
const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const path = require("path");

const SOCKET_PATH = process.env.BTCPC_P2P_IPC_SOCKET || "/tmp/btcpc-p2p.sock";
const SIDECAR_BIN = process.env.BTCPC_P2P_BIN ||
  path.resolve(__dirname, "../target/release/btcpc-p2p");
const RECONNECT_DELAY_MS = 2000;

class RustP2PClient extends EventEmitter {
  constructor() {
    super();
    this._socket = null;
    this._buf = "";
    this._handlers = [];
    this._peers = new Map();
    this._sidecar = null;
    this._reconnectTimer = null;
    this._stopping = false;
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  startServer() {
    if (this._sidecar) return;
    this._stopping = false;

    console.log("[BTCPC P2P] Starting Rust sidecar:", SIDECAR_BIN);
    this._sidecar = spawn(SIDECAR_BIN, [], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });

    this._sidecar.stdout.on("data", (d) => process.stdout.write("[btcpc-p2p] " + d));
    this._sidecar.stderr.on("data", (d) => process.stderr.write("[btcpc-p2p] " + d));
    this._sidecar.on("exit", (code) => {
      console.warn("[BTCPC P2P] Sidecar exited (code " + code + ")");
      if (!this._stopping) {
        setTimeout(() => this.startServer(), 5000);
      }
    });

    // Give sidecar 500ms to bind the socket before connecting
    setTimeout(() => this._connect(), 500);
    return this;
  }

  stopServer() {
    this._stopping = true;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this._socket) { this._socket.destroy(); this._socket = null; }
    if (this._sidecar) { this._sidecar.kill("SIGTERM"); this._sidecar = null; }
    console.log("[BTCPC P2P] Sidecar stopped");
  }

  // ------------------------------------------------------------------
  // Connection management
  // ------------------------------------------------------------------

  _connect() {
    if (this._stopping) return;

    const socket = net.createConnection(SOCKET_PATH);
    this._socket = socket;
    this._buf = "";

    socket.on("connect", () => {
      console.log("[BTCPC P2P] Connected to Rust sidecar via", SOCKET_PATH);
      if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    });

    socket.on("data", (chunk) => {
      this._buf += chunk.toString("utf8");
      const lines = this._buf.split("\n");
      this._buf = lines.pop(); // incomplete last line
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this._handlePush(JSON.parse(line));
        } catch (e) {
          console.error("[BTCPC P2P] IPC parse error:", e.message);
        }
      }
    });

    socket.on("close", () => {
      if (!this._stopping) {
        console.warn("[BTCPC P2P] IPC socket closed — reconnecting in " + RECONNECT_DELAY_MS + "ms");
        this._reconnectTimer = setTimeout(() => this._connect(), RECONNECT_DELAY_MS);
      }
    });

    socket.on("error", (err) => {
      console.error("[BTCPC P2P] IPC socket error:", err.message);
    });
  }

  // ------------------------------------------------------------------
  // Push event handling (Rust → Node.js)
  // ------------------------------------------------------------------

  _handlePush(msg) {
    switch (msg.method) {
      case "message": {
        const { from, data } = msg.params;
        const fakePeer = { address: from, nodeId: data.nodeId || from, direction: "inbound" };
        for (const handler of this._handlers) {
          try { handler(data, fakePeer); } catch (e) {
            console.error("[BTCPC P2P] Handler error:", e.message);
          }
        }
        break;
      }
      case "peer_connected":
        this._peers.set(msg.params.peer, { status: "connected", lastSeen: Date.now() });
        break;
      case "peer_disconnected":
        this._peers.delete(msg.params.peer);
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------
  // Commands (Node.js → Rust)
  // ------------------------------------------------------------------

  _send(cmd) {
    if (!this._socket || !this._socket.writable) return;
    try {
      this._socket.write(JSON.stringify(cmd) + "\n");
    } catch (e) {
      console.error("[BTCPC P2P] IPC write error:", e.message);
    }
  }

  // network.js-compatible interface
  broadcast(message) {
    this._send({ method: "broadcast", params: { data: message } });
  }

  send(_ws, message) {
    // In sidecar mode, all sends go through gossipsub broadcast
    this._send({ method: "broadcast", params: { data: message } });
  }

  onMessage(handler) {
    this._handlers.push(handler);
  }

  getPeers() {
    return Array.from(this._peers.entries()).map(([id, p]) => ({
      address: id,
      nodeId: id,
      status: p.status,
      lastSeen: p.lastSeen,
      direction: "outbound",
    }));
  }

  getConnectedCount() {
    return Array.from(this._peers.values()).filter(p => p.status === "connected").length;
  }

  // Unused in sidecar mode but exported for interface compatibility
  connectToPeer() {}
  connectToSeeds() {}
  connectToRelays() {}
  getNodeId() { return process.env.BTCPC_NODE_ID || "rust-sidecar"; }
  get NODE_ID() { return this.getNodeId(); }
  get RELAY_URLS() { return []; }
  get peers() { return this._peers; }
}

const client = new RustP2PClient();
module.exports = client;
