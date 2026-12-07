#!/usr/bin/env node
// Bridge the foreground Windows app into Discord rich presence.
//
//   node src/index.js            run the bridge (Ctrl+C to stop)
//   node src/index.js --once     print the current session + payload, send once
//   node src/index.js --all      list visible windows (find process names)
//   node src/index.js --dry-run  never talk to Discord, log payloads only
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DiscordIpc } from "./ipc.js";
import {
  ForegroundWatcher,
  checkForegroundWindow,
  listVisibleWindows,
  readForegroundOnce,
} from "./foreground.js";
import { buildActivity, RateLimiter } from "./activity.js";
import { loadConfig } from "./config.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENV_FILE = join(ROOT, ".env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const SCRIPT = join(ROOT, "scripts", "watcher.ps1");
const cfg = loadConfig({ argv: process.argv.slice(2), iconsDir: join(ROOT, "icons") });

const LEVELS = { silent: 0, error: 1, info: 2, debug: 3 };
function log(level, ...args) {
  if ((LEVELS[cfg.logLevel] ?? 2) < LEVELS[level]) return;
  const out = level === "error" ? console.error : console.log;
  out(new Date().toISOString(), ...args);
}

const USAGE = `discord-app-presence — 把前台应用同步成 Discord 状态

用法:
  node src/index.js [选项]

选项:
  --once      读取当前前台窗口，打印 payload；配置了 ID 就发送一次
  --all       列出所有可见窗口（找进程名用，[overlay] 表示不会被同步）
  --check     诊断当前前台窗口为什么显示/不显示
  --dry-run   不连接 Discord，只在日志里打印要发送的内容
  --debug     详细日志
  -h, --help  显示本帮助

配置见 .env.example。`;

if (cfg.help) {
  console.log(USAGE);
  process.exit(0);
}
for (const warning of cfg.warn) log("error", "config:", warning);

if (!existsSync(SCRIPT)) {
  log("error", `missing ${SCRIPT}`);
  process.exit(1);
}

// ---------------------------------------------------------------- one-shot modes
async function runOnce() {
  const session = readForegroundOnce({
    script: SCRIPT,
    idleSeconds: cfg.idleMinutes * 60,
    pollMs: cfg.pollMs,
  });
  const eligible = session && session.pid && session.exe && !cfg.exclude.has(session.exe);
  const activity = eligible ? buildActivity(session, { ...cfg, since: Date.now() }) : null;
  console.log(JSON.stringify({ session, activity }, null, 2));
  if (session && !eligible) {
    log("info", `${session.exe || "desktop"} is excluded or has no window; activity would be cleared`);
  }

  if (!cfg.clientId || cfg.dryRun) return;
  const ipc = new DiscordIpc({ clientId: cfg.clientId, log });
  try {
    const path = await ipc.connect();
    log("info", `connected: ${path}`);
    await ipc.setActivity(activity);
    log("info", "activity accepted; it clears when this process exits");
  } catch (err) {
    log("error", "failed:", err.message);
    process.exitCode = 1;
  } finally {
    ipc.close();
  }
}

function runList() {
  const rows = listVisibleWindows({ script: SCRIPT });
  const seen = new Set();
  for (const row of rows) {
    const key = `${row.exe}|${row.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.log(
      `${row.overlay ? "[overlay] " : ""}${row.exe}\t${row.name || ""}\t${row.title}`,
    );
  }
  if (!rows.length) log("error", "no visible windows found");
}

function runCheck() {
  const info = checkForegroundWindow({ script: SCRIPT });
  console.log(JSON.stringify(info, null, 2));
  if (info && !info.shown) {
    log("info", "foreground window is an overlay/cloaked window; the presence keeps the last real app");
  }
}

// ---------------------------------------------------------------- daemon
const LOCK = join(ROOT, "data", "bridge.lock");
function acquireLock() {
  mkdirSync(dirname(LOCK), { recursive: true });
  if (existsSync(LOCK)) {
    const pid = Number(readFileSync(LOCK, "utf8").trim());
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        log("error", `another bridge is running (pid ${pid}); exiting`);
        process.exit(0);
      } catch {
        /* stale lock */
      }
    }
  }
  writeFileSync(LOCK, String(process.pid));
  process.on("exit", () => {
    try {
      if (Number(readFileSync(LOCK, "utf8").trim()) === process.pid) rmSync(LOCK);
    } catch {
      /* ignore */
    }
  });
}

function runBridge() {
  if (!cfg.clientId && !cfg.dryRun) {
    log("error", "PRESENCE_CLIENT_ID is missing in .env (Developer Portal → Application ID)");
    process.exit(1);
  }
  acquireLock();

  const ipc = new DiscordIpc({ clientId: cfg.clientId, log });
  const limiter = new RateLimiter({ max: 5, windowMs: 20_000, minIntervalMs: 3_000 });
  const watcher = new ForegroundWatcher({
    script: SCRIPT,
    idleSeconds: cfg.idleMinutes * 60,
    pollMs: cfg.pollMs,
    log,
  });

  let stopping = false;
  let connected = cfg.dryRun; // dry-run never opens the pipe; flush() logs instead
  let connecting = false;
  let lastExe = null;
  let since = Date.now();
  let pending;
  let pendingKey;
  let lastSentKey = null;
  let flushTimer = null;
  let flushing = false;

  const scheduleFlush = () => {
    if (stopping || flushTimer) return;
    const wait = limiter.wait();
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, Math.max(0, wait));
  };

  async function flush() {
    if (stopping || flushing) return;
    if (pendingKey === undefined || pendingKey === lastSentKey) return;
    if (!connected) {
      void ensureConnection();
      return;
    }
    const wait = limiter.wait();
    if (wait > 0) {
      scheduleFlush();
      return;
    }

    flushing = true;
    const key = pendingKey;
    const activity = pending;
    try {
      if (cfg.dryRun) {
        log("info", "dry-run:", key);
      } else {
        await ipc.setActivity(activity);
        limiter.record();
        log(
          "info",
          activity
            ? `presence: ${activity.name}${activity.details && activity.details !== activity.name ? ` · ${activity.details}` : ""}`
            : "presence cleared",
        );
      }
      lastSentKey = key;
    } catch (err) {
      log("error", "SET_ACTIVITY failed:", err.message);
      lastSentKey = null;
    } finally {
      flushing = false;
      if (!stopping && pendingKey !== lastSentKey) scheduleFlush();
    }
  }

  async function ensureConnection() {
    if (connecting || stopping || cfg.dryRun) return;
    connecting = true;
    try {
      const path = await ipc.connect();
      connected = true;
      lastSentKey = null;
      log("info", `connected: ${path}`);
      scheduleFlush();
    } catch (err) {
      log("debug", "not connected:", err.message);
    } finally {
      connecting = false;
    }
  }

  function setDesired(activity) {
    const key = JSON.stringify(activity);
    if (key === pendingKey) return;
    pending = activity;
    pendingKey = key;
    log("debug", "desired:", key);
    scheduleFlush();
  }

  watcher.on("session", (session) => {
    log("debug", "session:", JSON.stringify(session));
    if (!session.pid) {
      setDesired(null);
      return;
    }
    if (!session.exe || cfg.exclude.has(session.exe)) {
      setDesired(null);
      return;
    }
    if (session.exe !== lastExe) {
      lastExe = session.exe;
      since = Date.now();
    }
    setDesired(buildActivity(session, { ...cfg, since }));
  });

  watcher.on("exit", ({ code, signal }) => {
    if (stopping) return;
    log("error", `watcher exited (code ${code}, signal ${signal}); restarting`);
    setTimeout(() => {
      if (!stopping) watcher.start();
    }, 2000);
  });

  ipc.on("closed", (err) => {
    if (stopping) return;
    connected = false;
    lastSentKey = null;
    log("error", "ipc closed:", err?.message || "unknown");
    setTimeout(() => void ensureConnection(), 3000);
  });

  const retryTimer = setInterval(() => {
    if (!connected && !stopping) void ensureConnection();
  }, 5_000);
  retryTimer.unref();

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    log("info", `stopping (${signal})`);
    clearTimeout(flushTimer);
    clearInterval(retryTimer);
    watcher.stop();
    try {
      if (connected && !cfg.dryRun) await ipc.setActivity(null);
    } catch {
      /* best effort */
    }
    ipc.close();
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (err) => log("error", "unhandledRejection:", err?.stack || err));
  process.on("uncaughtException", (err) => log("error", "uncaughtException:", err?.stack || err));

  log(
    "info",
    `bridge started (type ${cfg.type}, poll ${cfg.pollMs}ms, idle ${cfg.idleMinutes}m, away ${cfg.awayMode})`,
  );
  watcher.start();
  void ensureConnection();
}

if (cfg.check) runCheck();
else if (cfg.all) runList();
else if (cfg.once) void runOnce();
else runBridge();
