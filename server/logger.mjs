// Structured JSON-lines logger. Writes to stdout (for hosted log collectors)
// and optionally to a size-rotated file under data/logs/ (for local/dev use).
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE_KEY = /(pass|code|token|secret|authorization|cookie|salt|hash|card_no|cardno|email|phone|dob)/i;
const SENSITIVE_EXACT = /^(name|actor_name|pupil_name|staff_name|student_name|parent_phone|body_text|password|code)$/i;

function text(value, max) {
  const s = String(value);
  return s.length > max ? s.slice(0, max) + "…" : s;
}

export function sanitize(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === "string") return text(value, 2000);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) {
    if (depth > 3) return "[array]";
    return value.slice(0, 50).map((item) => sanitize(item, depth + 1));
  }
  if (typeof value === "object") {
    if (depth > 3) return "[object]";
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key) || SENSITIVE_EXACT.test(key)) out[key] = "[redacted]";
      else out[key] = sanitize(item, depth + 1);
    }
    return out;
  }
  return text(value, 500);
}

export function envFlag(value, fallback) {
  if (value == null || value === "") return fallback;
  const s = String(value).trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(s)) return false;
  if (["1", "true", "on", "yes"].includes(s)) return true;
  return fallback;
}

export function createLogger(options = {}) {
  const name = options.name || "app";
  const dir = options.dir || "";
  const file = options.file || `${name}.log`;
  const toFile = options.toFile !== false;
  const toStdout = options.toStdout !== false;
  const threshold = LEVELS[String(options.level || "info").toLowerCase()] || LEVELS.info;
  const maxBytes = Math.max(1024, Number(options.maxBytes) || 5 * 1024 * 1024);
  const keep = Math.max(0, Number.isFinite(Number(options.keep)) ? Number(options.keep) : 5);
  let filePath = "";
  let bytes = 0;
  let fileReady = false;
  let warned = false;

  function setupFile() {
    if (!toFile || !dir || fileReady) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      filePath = join(dir, file);
      bytes = existsSync(filePath) ? statSync(filePath).size : 0;
      fileReady = true;
    } catch (error) {
      if (!warned) {
        warned = true;
        process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "warn", logger: name, event: "log_file_unavailable", error: error.message }) + "\n");
      }
    }
  }

  function rotate() {
    try {
      if (keep <= 0) {
        rmSync(filePath, { force: true });
      } else {
        rmSync(`${filePath}.${keep}`, { force: true });
        for (let i = keep - 1; i >= 1; i--) {
          const from = `${filePath}.${i}`;
          const to = `${filePath}.${i + 1}`;
          if (existsSync(from)) renameSync(from, to);
        }
        if (existsSync(filePath)) renameSync(filePath, `${filePath}.1`);
      }
      bytes = 0;
    } catch (error) {
      if (!warned) {
        warned = true;
        process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "warn", logger: name, event: "log_rotate_failed", error: error.message }) + "\n");
      }
    }
  }

  function write(level, event, fields) {
    const lvl = String(level || "info").toLowerCase();
    const rank = LEVELS[lvl] || LEVELS.info;
    if (rank < threshold) return;
    const record = {
      ts: new Date().toISOString(),
      level: lvl,
      logger: name,
      event: text(event || "log", 80),
      ...(fields && typeof fields === "object" ? sanitize(fields) : {}),
    };
    let line;
    try {
      line = JSON.stringify(record) + "\n";
    } catch {
      line = JSON.stringify({ ts: record.ts, level: "error", logger: name, event: record.event, error: "unserializable_log_record" }) + "\n";
    }
    if (toStdout) {
      try { process.stdout.write(line); } catch {}
    }
    if (!toFile) return;
    setupFile();
    if (!fileReady) return;
    try {
      const size = Buffer.byteLength(line);
      if (bytes > 0 && bytes + size > maxBytes) rotate();
      appendFileSync(filePath, line, { mode: 0o600 });
      bytes += size;
    } catch (error) {
      fileReady = false;
      if (!warned) {
        warned = true;
        process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "warn", logger: name, event: "log_file_write_failed", error: error.message }) + "\n");
      }
    }
  }

  return {
    log: write,
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
    path: () => filePath,
  };
}
