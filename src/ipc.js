// Discord local IPC: 8-byte little-endian header (opcode, payload length) + UTF-8 JSON.
// Protocol reference: discord/discord-rpc documentation/hard-mode.md
import net from "node:net";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

export function encodeFrame(op, payload) {
  const body = Buffer.from(JSON.stringify(payload ?? {}), "utf8");
  const head = Buffer.allocUnsafe(8);
  head.writeUInt32LE(op, 0);
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body], 8 + body.length);
}

export function decodeFrames(buf) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 8) {
    const op = buf.readUInt32LE(off);
    const len = buf.readUInt32LE(off + 4);
    if (buf.length - off - 8 < len) break;
    const raw = buf.subarray(off + 8, off + 8 + len).toString("utf8");
    off += 8 + len;
    let payload = null;
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = { raw };
      }
    }
    frames.push({ op, payload });
  }
  return { frames, rest: buf.subarray(off) };
}

export function pipePaths(env = process.env) {
  if (env.DISCORD_IPC_PATH) return [env.DISCORD_IPC_PATH];
  if (process.platform === "win32") {
    return Array.from({ length: 10 }, (_, i) => `\\\\.\\pipe\\discord-ipc-${i}`);
  }
  const base = env.XDG_RUNTIME_DIR || env.TMPDIR || tmpdir();
  return Array.from({ length: 10 }, (_, i) => join(base, `discord-ipc-${i}`));
}

export class DiscordIpc extends EventEmitter {
  #clientId;
  #log;
  #requestTimeout;
  #socket = null;
  #buffer = Buffer.alloc(0);
  #pending = new Map();
  #closing = false;

  constructor({ clientId, log = () => {}, requestTimeout = 8000 } = {}) {
    super();
    this.#clientId = String(clientId || "");
    this.#log = log;
    this.#requestTimeout = requestTimeout;
  }

  get connected() {
    return !!this.#socket;
  }

  async connect() {
    this.close();
    const paths = pipePaths();
    // probing a named pipe that does not exist can still block for a while, so filter first
    const candidates = paths.filter((path) => existsSync(path));
    if (!candidates.length) {
      throw new Error(`Discord client is not running (no pipe: ${paths[0]})`);
    }
    let lastError = null;
    for (const path of candidates) {
      try {
        await this.#open(path);
        await this.#handshake();
        this.#log("debug", "ipc ready on", path);
        this.emit("ready", path);
        return path;
      } catch (err) {
        lastError = err;
        this.#teardown();
      }
    }
    const error = new Error(
      `no Discord IPC pipe available${lastError ? ` (last: ${lastError.message})` : ""}`,
    );
    error.cause = lastError;
    throw error;
  }

  #open(path) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ path });
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off("connect", onConnect);
        socket.off("error", finish);
        if (err) {
          socket.destroy();
          reject(err);
        } else {
          resolve();
        }
      };
      const onConnect = () => {
        this.#socket = socket;
        this.#buffer = Buffer.alloc(0);
        socket.on("data", (chunk) => this.#onData(chunk));
        socket.on("error", (err) => this.#fail(err));
        socket.on("close", () => this.#fail(new Error("ipc socket closed")));
        finish();
      };
      const timer = setTimeout(() => finish(new Error(`connect timeout: ${path}`)), 1500);
      socket.once("connect", onConnect);
      socket.once("error", finish);
    });
  }

  #handshake() {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off("dispatch", onDispatch);
        this.off("closed", onClosed);
      };
      const onDispatch = (payload) => {
        if (payload?.cmd === "DISPATCH" && payload.evt === "READY") {
          cleanup();
          resolve(payload.data);
        }
      };
      const onClosed = (err) => {
        cleanup();
        reject(err || new Error("ipc closed during handshake"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("handshake timed out"));
      }, 8000);
      this.on("dispatch", onDispatch);
      this.on("closed", onClosed);
      try {
        this.#write(OP.HANDSHAKE, { v: 1, client_id: this.#clientId });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  #write(op, payload) {
    if (!this.#socket) throw new Error("ipc not connected");
    // the pipe expects one buffer per frame
    this.#socket.write(encodeFrame(op, payload));
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const { frames, rest } = decodeFrames(this.#buffer);
    this.#buffer = rest;
    for (const frame of frames) this.#onFrame(frame);
  }

  #onFrame({ op, payload }) {
    if (op === OP.PING) {
      try {
        this.#write(OP.PONG, payload);
      } catch {
        /* socket already gone */
      }
      return;
    }
    if (op === OP.PONG) return;
    if (op === OP.CLOSE) {
      this.#fail(
        new Error(`Discord closed the connection${payload?.message ? `: ${payload.message}` : ""}`),
      );
      return;
    }
    if (op !== OP.FRAME) return;

    if (payload?.nonce) {
      const pending = this.#pending.get(payload.nonce);
      if (pending) {
        this.#pending.delete(payload.nonce);
        clearTimeout(pending.timer);
        if (payload.evt === "ERROR") {
          const err = new Error(payload.data?.message || `${pending.cmd} failed`);
          err.code = payload.data?.code;
          pending.reject(err);
        } else {
          pending.resolve(payload.data ?? null);
        }
        return;
      }
    }
    this.emit("dispatch", payload);
  }

  request(cmd, args = {}) {
    if (!this.#socket) return Promise.reject(new Error("ipc not connected"));
    const nonce = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(nonce);
        reject(new Error(`${cmd} timed out after ${this.#requestTimeout}ms`));
      }, this.#requestTimeout);
      this.#pending.set(nonce, { resolve, reject, timer, cmd });
      try {
        this.#write(OP.FRAME, { cmd, args, nonce });
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(nonce);
        reject(err);
      }
    });
  }

  /** activity === null clears the presence. */
  setActivity(activity) {
    return this.request("SET_ACTIVITY", { pid: process.pid, activity: activity ?? null });
  }

  close() {
    this.#closing = true;
    this.#teardown();
    this.#closing = false;
  }

  #fail(err) {
    if (!this.#socket || this.#closing) return;
    this.#teardown();
    this.emit("closed", err);
  }

  #teardown() {
    const socket = this.#socket;
    this.#socket = null;
    this.#buffer = Buffer.alloc(0);
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("ipc disconnected"));
    }
    this.#pending.clear();
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
    }
  }
}
