// Session -> Discord activity payload, plus the update rate limiter.
export const MAX_FIELD = 128;

export const ACTIVITY_TYPES = { playing: 0, streaming: 1, listening: 2, watching: 3, competing: 5 };

export function clip(text, max = MAX_FIELD) {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
}

/** "file.txt - Notepad" -> "file.txt" */
export function cleanTitle(title, appName) {
  let t = String(title || "").replace(/\s+/g, " ").trim();
  t = t.replace(/^[*•●]\s*/, "");
  if (appName) {
    const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(`\\s*[-–—|·•]\\s*${escaped}\\s*$`, "i"), "");
  }
  return t.trim();
}

export function displayNameFor(session, overrides = {}) {
  const exe = (session.exe || "").toLowerCase();
  const bare = exe.replace(/\.exe$/, "");
  if (overrides[exe] || overrides[bare]) return overrides[exe] || overrides[bare];
  if (session.name) return session.name;
  if (!exe) return "";
  return exe
    .replace(/\.exe$/, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function buildActivity(session, cfg) {
  const type = typeof cfg.type === "number" ? cfg.type : (ACTIVITY_TYPES[cfg.type] ?? 0);

  if (session.away) {
    if (cfg.awayMode === "hide") return null;
    const label = clip(cfg.awayText || "Away");
    if (label.length < 2) return null;
    // `name` overrides the app name Discord would otherwise print (undocumented but supported)
    const activity = { type, name: label, details: label };
    if (session.idleMin > 0) activity.state = clip(`Idle for ${session.idleMin}m`);
    if (cfg.assets?.away) {
      activity.assets = { large_image: cfg.assets.away, large_text: label };
    }
    return activity;
  }

  const appName = clip(displayNameFor(session, cfg.names));
  // Discord rejects activity fields shorter than 2 characters
  if (appName.length < 2) return null;

  const activity = { type, name: appName };
  const title = cfg.showTitle ? clip(cleanTitle(session.title, appName)) : "";
  if (title.length >= 2) activity.details = title;
  const state = clip(cfg.stateText);
  if (state.length >= 2) activity.state = state;

  if (cfg.since) activity.timestamps = { start: Math.floor(cfg.since / 1000) };

  const exeKey = (session.exe || "").toLowerCase();
  const bare = exeKey.replace(/\.exe$/, "");
  const image =
    cfg.assets?.[exeKey] ??
    cfg.assets?.[bare] ??
    cfg.assets?.[bare.replace(/[^a-z0-9_]/g, "_")] ??
    cfg.assets?.default;
  if (image) activity.assets = { large_image: image, large_text: appName };
  return activity;
}

/**
 * Discord allows roughly 5 RPC updates per 20s. Keep a minimum gap too, so a
 * burst of window switches collapses into one update instead of five.
 */
export class RateLimiter {
  #max;
  #windowMs;
  #minIntervalMs;
  #stamps = [];

  constructor({ max = 5, windowMs = 20_000, minIntervalMs = 3_000 } = {}) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#minIntervalMs = minIntervalMs;
  }

  wait(now = Date.now()) {
    this.#stamps = this.#stamps.filter((t) => now - t < this.#windowMs);
    let wait = 0;
    const last = this.#stamps[this.#stamps.length - 1];
    if (last !== undefined) wait = last + this.#minIntervalMs - now;
    if (this.#stamps.length >= this.#max) {
      const oldest = this.#stamps[this.#stamps.length - this.#max];
      wait = Math.max(wait, oldest + this.#windowMs - now);
    }
    return Math.max(0, wait);
  }

  record(now = Date.now()) {
    this.#stamps.push(now);
  }
}
