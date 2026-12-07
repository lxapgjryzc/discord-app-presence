// Foreground window + idle tracking through a long-lived PowerShell helper.
// No native modules: the helper binds user32/kernel32 once via Add-Type and
// prints one compact JSON line whenever the visible state changes.
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";

const PS = "powershell.exe";
const PS_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];

function parseSession(line) {
  const s = line.trim();
  if (!s.startsWith("{")) return null;
  let raw;
  try {
    raw = JSON.parse(s);
  } catch {
    return null;
  }
  return {
    pid: Number(raw.pid) || 0,
    exe: raw.exe ? String(raw.exe).toLowerCase() : null,
    name: raw.name ? String(raw.name) : null,
    title: typeof raw.title === "string" ? raw.title : "",
    away: !!raw.away,
    idleMin: Number(raw.idleMin) || 0,
  };
}

/** One-shot read, used by `--once`. */
export function readForegroundOnce({ script, idleSeconds = 900, pollMs = 800 } = {}) {
  const res = spawnSync(
    PS,
    [...PS_ARGS, script, "-IdleSeconds", String(idleSeconds), "-PollMs", String(pollMs), "-Once"],
    { encoding: "utf8", windowsHide: true, timeout: 20000 },
  );
  if (res.error) throw res.error;
  const lines = String(res.stdout || "")
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"));
  const last = lines[lines.length - 1];
  return last ? parseSession(last) : null;
}

/** Visible top-level windows, for discovering process names (`--all`). */
export function listVisibleWindows({ script } = {}) {
  const res = spawnSync(PS, [...PS_ARGS, script, "-All"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  if (res.error) throw res.error;
  const text = String(res.stdout || "").trim();
  if (!text) return [];
  try {
    const rows = JSON.parse(text.split(/\r?\n/).pop());
    return Array.isArray(rows) ? rows : [rows];
  } catch {
    return [];
  }
}

/** Why is nothing shown? Dumps the foreground window and whether it passes the filter. */
export function checkForegroundWindow({ script } = {}) {
  const res = spawnSync(PS, [...PS_ARGS, script, "-Check"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  if (res.error) throw res.error;
  const line = String(res.stdout || "").trim().split(/\r?\n/).pop();
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export class ForegroundWatcher extends EventEmitter {
  #child = null;
  #opts;

  constructor({ script, idleSeconds = 900, pollMs = 800, log = () => {} }) {
    super();
    this.#opts = { script, idleSeconds, pollMs, log };
  }

  get running() {
    return !!this.#child;
  }

  start() {
    if (this.#child) return;
    const { script, idleSeconds, pollMs, log } = this.#opts;
    const child = spawn(
      PS,
      [...PS_ARGS, script, "-IdleSeconds", String(idleSeconds), "-PollMs", String(pollMs)],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    this.#child = child;

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const session = parseSession(line);
      if (session) this.emit("session", session);
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) log("debug", "watcher stderr:", text);
    });
    child.on("error", (err) => log("error", "watcher failed to start:", err.message));
    child.on("exit", (code, signal) => {
      this.#child = null;
      rl.close();
      this.emit("exit", { code, signal });
    });
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    if (child) child.kill();
  }
}
