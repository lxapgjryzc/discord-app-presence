// Environment -> typed config. All knobs are optional except the client id.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ACTIVITY_TYPES } from "./activity.js";

const LOG_LEVELS = new Set(["silent", "error", "info", "debug"]);

function toInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseObject(value, name, warn) {
  if (!value || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    warn.push(`${name} must be a JSON object`);
  } catch (err) {
    warn.push(`${name} is not valid JSON: ${err.message}`);
  }
  return {};
}

function lowerKeys(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string" && value.trim()) out[key.trim().toLowerCase()] = value.trim();
  }
  return out;
}

/** icons/<exe>.png files were uploaded to the app's Art Assets with the same key. */
function iconAssets(dir) {
  const out = {};
  if (!dir || !existsSync(dir)) return out;
  for (const file of readdirSync(dir)) {
    if (!file.toLowerCase().endsWith(".png")) continue;
    const key = file.slice(0, -4).toLowerCase();
    if (/^[a-z0-9_]+$/.test(key)) out[key] = key;
  }
  // icons/map.json maps apps whose name cannot be a asset key (non-ASCII, spaces)
  const mapFile = join(dir, "map.json");
  if (existsSync(mapFile)) {
    try {
      for (const [app, key] of Object.entries(JSON.parse(readFileSync(mapFile, "utf8")))) {
        const from = app.trim().toLowerCase();
        const to = String(key).trim().toLowerCase();
        if (from && /^[a-z0-9_]+$/.test(to)) {
          out[from] = to;
          if (!from.endsWith(".exe")) out[`${from}.exe`] = to;
        }
      }
    } catch {
      /* ignore a broken map.json */
    }
  }
  return out;
}

export function loadConfig({ env = process.env, argv = [], iconsDir } = {}) {
  const warn = [];
  const flags = new Set(argv);

  const rawType = String(env.PRESENCE_TYPE || "playing").trim().toLowerCase();
  let type = ACTIVITY_TYPES[rawType];
  if (type === undefined) {
    const n = Number(rawType);
    if (Number.isInteger(n) && n >= 0 && n <= 5) type = n;
    else {
      warn.push(`unknown PRESENCE_TYPE "${rawType}", falling back to playing`);
      type = 0;
    }
  }

  const logLevel = String(env.PRESENCE_LOG_LEVEL || "info").trim().toLowerCase();
  if (!LOG_LEVELS.has(logLevel)) warn.push(`unknown PRESENCE_LOG_LEVEL "${logLevel}", using info`);

  const exclude = new Set(
    String(env.PRESENCE_EXCLUDE ?? "discord")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.endsWith(".exe") ? s : `${s}.exe`)),
  );

  return {
    clientId: String(env.PRESENCE_CLIENT_ID || "").trim(),
    type,
    stateText: String(env.PRESENCE_STATE || "").trim(),
    showTitle: !/^(0|false|no|off)$/i.test(String(env.PRESENCE_SHOW_TITLE ?? "true").trim()),
    idleMinutes: toInt(env.PRESENCE_IDLE_MINUTES ?? 15, 15, 0, 1440),
    awayMode: String(env.PRESENCE_AWAY || "hide").trim().toLowerCase() === "show" ? "show" : "hide",
    awayText: String(env.PRESENCE_AWAY_TEXT || "Away").trim(),
    pollMs: toInt(env.PRESENCE_POLL_MS ?? 800, 800, 250, 10000),
    exclude,
    assets: { ...iconAssets(iconsDir), ...lowerKeys(parseObject(env.PRESENCE_ASSETS, "PRESENCE_ASSETS", warn)) },
    names: lowerKeys(parseObject(env.PRESENCE_NAMES, "PRESENCE_NAMES", warn)),
    logLevel: flags.has("--debug") ? "debug" : LOG_LEVELS.has(logLevel) ? logLevel : "info",
    once: flags.has("--once"),
    all: flags.has("--all"),
    check: flags.has("--check"),
    dryRun: flags.has("--dry-run"),
    help: flags.has("--help") || flags.has("-h"),
    warn,
  };
}
