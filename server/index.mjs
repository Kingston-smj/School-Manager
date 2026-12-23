// Local app server. Records are rows in data/school.db.
// The admin code is stored as a hash. A save updates one row.
// Vercel Hobby cannot keep the SQLite file. Hosting the site there means
// this schema on Postgres, reached only from the server.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db.mjs";
import { createLogger, envFlag } from "./logger.mjs";

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 1) continue;
    const key = t.slice(0, i).trim();
    let value = t.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!process.env[key]) process.env[key] = value;
  }
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(join(root, ".env"));
const publicDir = join(root, "public");
const dataDir = join(root, "data");
const dbPath = join(dataDir, "school.db");
const exportPath = process.env.SCHOOL_EXPORT || join(process.env.HOME || "", "Downloads/schmanager-export/blobs.json");
const port = Number(process.env.PORT) || 3000;

const logDir = process.env.LOG_DIR || join(dataDir, "logs");
const logLevel = process.env.LOG_LEVEL || "info";
const logToFile = envFlag(process.env.LOG_TO_FILE, true);
const logToStdout = envFlag(process.env.LOG_STDOUT, true);
const logMaxBytes = Math.max(1024, Number(process.env.LOG_MAX_BYTES) || 5 * 1024 * 1024);
const logKeep = Math.max(0, Number.isFinite(Number(process.env.LOG_KEEP)) ? Number(process.env.LOG_KEEP) : 5);

const logger = createLogger({ name: "server", dir: logDir, file: "server.log", toFile: logToFile, toStdout: logToStdout, level: logLevel, maxBytes: logMaxBytes, keep: logKeep });
const clientLogger = createLogger({ name: "client", dir: logDir, file: "client.log", toFile: logToFile, toStdout: logToStdout, level: "debug", maxBytes: logMaxBytes, keep: Math.max(1, logKeep) });

process.on("uncaughtException", (error) => {
  logger.error("uncaught_exception", { error: error && error.message, stack: error && error.stack });
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error("unhandled_rejection", {
    error: reason && reason.message ? reason.message : String(reason),
    stack: reason && reason.stack ? reason.stack : undefined,
  });
});

function parseDetail(detail) {
  if (typeof detail !== "string") return detail;
  try { return JSON.parse(detail); } catch { return detail; }
}

const data = openDatabase({
  dbPath,
  dataDir,
  exportPath,
  onAudit: (entry) => {
    logger.log(entry.outcome === "success" ? "info" : "warn", "audit", {
      created_at: entry.createdAt,
      school: entry.schoolId,
      actor_role: entry.actorRole,
      actor_id: entry.actorId,
      action: entry.action,
      outcome: entry.outcome,
      detail: parseDetail(entry.detail),
      ip: entry.ip,
      user_agent: entry.userAgent,
    });
  },
});

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

const CLIENT_LOG_KEYS = {
  ts: 40, event: 80, page: 160, action: 80, method: 16, url: 240, request_id: 80,
  message: 1000, stack: 4000, source: 240, error: 500, app_version: 40,
  online: 8, status: 8, duration_ms: 16, line: 12, col: 12,
};
const CLIENT_LOG_LIMIT = 54 * 1024;
const clientLogWindows = new Map();

function clientLogRateLimited(key) {
  const now = Date.now();
  if (clientLogWindows.size > 2000) {
    for (const [k, v] of clientLogWindows) if (now - v.start > 120000) clientLogWindows.delete(k);
  }
  let win = clientLogWindows.get(key);
  if (!win || now - win.start > 60000) {
    win = { start: now, count: 0 };
    clientLogWindows.set(key, win);
  }
  win.count++;
  return win.count > 120;
}

function clientLogValue(key, value) {
  if (key === "status" || key === "line" || key === "col") {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  if (key === "duration_ms") {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(3600000, n)) : 0;
  }
  if (key === "online") return value === true || value === "true" || value === 1 || value === "1";
  const max = CLIENT_LOG_KEYS[key] || 200;
  return String(value == null ? "" : value).slice(0, max);
}

function storeClientLog(payload, meta) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.entries)) {
    return { status: 400, body: { error: "Bad client log payload" } };
  }
  const deviceId = String(payload.device_id == null ? "" : payload.device_id).trim().slice(0, 80);
  const key = (meta.ip || "unknown") + "|" + (deviceId || "anon");
  if (clientLogRateLimited(key)) return { status: 429, body: { error: "Too many log requests" } };
  const entries = payload.entries.slice(0, 50);
  let kept = 0;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const event = String(raw.event == null ? "" : raw.event).trim().slice(0, 80);
    if (!event) continue;
    const level = ["debug", "info", "warn", "error"].includes(String(raw.level)) ? String(raw.level) : "info";
    const fields = {
      received_at: new Date().toISOString(),
      device_id: deviceId || undefined,
      ip: meta.ip || undefined,
      user_agent: meta.userAgent || undefined,
    };
    for (const k of Object.keys(CLIENT_LOG_KEYS)) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") fields[k] = clientLogValue(k, raw[k]);
    }
    if (raw.app_version === undefined && payload.app_version) fields.app_version = clientLogValue("app_version", payload.app_version);
    if (raw.ts === undefined && payload.ts) fields.ts = clientLogValue("ts", payload.ts);
    clientLogger.log(level, "client_event", fields);
    kept++;
  }
  return { status: 200, body: { ok: true, kept } };
}

const AUDIT_ACTIONS = new Set([
  "push_meta", "push_all", "put_cells", "put_img", "put_imgs", "score_put",
  "save_location", "attendance_mark", "att_push", "billing_put",
  "admin_save_pupil", "admin_save_staff", "admin_delete_pupil", "admin_delete_staff",
  "lp_save", "lp_del", "lp_review",
]);

function actionDetail(action, body) {
  const b = body || {};
  if (action === "put_cells") return { cells: Array.isArray(b.cells) ? b.cells.length : 0 };
  if (action === "score_put") {
    return { pupil_id: b.pupil_id, subject: b.subject, component: b.component, session: b.session, term: b.term, value: b.value };
  }
  if (action === "admin_save_pupil") {
    return { id: b.id || "", name: b.name || "", cls: b.cls || "", card_no: b.card_no || "" };
  }
  if (action === "admin_save_staff") {
    return { id: b.id || "", name: b.name || "", card_no: b.card_no || "", cls: b.cls || "", subjects: b.s || "" };
  }
  if (action === "admin_delete_pupil" || action === "admin_delete_staff" || action === "lp_del") return { id: b.id || "" };
  if (action === "billing_put") {
    let state = b.state;
    if (typeof state === "string") { try { state = JSON.parse(state); } catch { state = null; } }
    return {
      pupils: Array.isArray(state && state.pupils) ? state.pupils.length : null,
      payments: Array.isArray(state && state.pays) ? state.pays.length : null,
    };
  }
  if (action === "att_push") {
    const ops = Array.isArray(b.ops) ? b.ops : [];
    return {
      ops: ops.length,
      days: [...new Set(ops.map((op) => op && op.d).filter(Boolean))].slice(0, 20),
      kinds: [...new Set(ops.map((op) => op && op.kind).filter(Boolean))],
    };
  }
  if (action === "attendance_mark") return { person_kind: b.person_kind, person_id: b.person_id, day: b.day };
  if (action === "save_location") return { lat: b.lat, lng: b.lng };
  if (action === "lp_save") {
    const plan = b.plan || {};
    return { id: plan.id || "", cls: plan.cls || "", subject: plan.subject || "", topic: plan.topic || "", status: plan.status || "" };
  }
  if (action === "lp_review") return { id: b.id || "", status: b.status || "", by: b.by || "" };
  if (action === "put_img") return { pupil_id: b.pid || "" };
  if (action === "put_imgs") return { count: b.imgs && typeof b.imgs === "object" ? Object.keys(b.imgs).length : 0 };
  if (action === "push_meta" || action === "push_all") {
    const meta = b.meta || {};
    return {
      pupils: Array.isArray(meta.pupils) ? meta.pupils.length : null,
      classes: meta.cls && typeof meta.cls === "object" ? Object.keys(meta.cls).length : null,
    };
  }
  return {};
}

function auditOutcome(result) {
  if (result.status < 400) return "success";
  return result.status === 401 || result.status === 403 ? "denied" : "failed";
}

function auditResult(user, body, result, meta) {
  if (!AUDIT_ACTIONS.has(body.a)) return;
  const detail = actionDetail(body.a, body);
  detail.status = result.status;
  if (result.body && result.body.error) detail.error = String(result.body.error);
  data.logAudit({
    schoolId: user.schoolId,
    actorRole: user.role,
    actorId: user.subjectId || "",
    actorName: user.name || "",
    action: body.a,
    outcome: auditOutcome(result),
    detail,
    ip: meta && meta.ip,
    userAgent: meta && meta.userAgent,
  });
}

function handle(body, meta) {
  const m = meta || {};
  if (body.a === "schools") return { status: 200, body: { schools: data.listSchools() } };
  if (body.a === "biz_info") return { status: 200, body: data.operator() };
  if (body.a === "logout") {
    const who = body.token ? data.authenticate({ token: body.token }) : null;
    if (body.token) data.deleteSession(body.token);
    if (who) {
      data.logAudit({
        schoolId: who.schoolId,
        actorRole: who.role,
        actorId: who.subjectId || "",
        actorName: who.name || "",
        action: "logout",
        outcome: "success",
        detail: { role: who.role, school: who.schoolName },
        ip: m.ip,
        userAgent: m.userAgent,
      });
    }
    return { status: 200, body: { ok: true } };
  }
  const user = data.authenticate(body);
  if (user) m.actor = { role: user.role, id: user.subjectId || "" };
  if (body.a === "login") {
    if (!user) {
      data.logLoginFailure(body, m);
      return { status: 401, body: { error: "Those details are not right" } };
    }
    const role = user.role === "staff" && !body.role ? "teacher" : user.role;
    const reused = !!user.token;
    const token = user.token || data.createSession(user);
    // Token validation checks (e.g. subscription banner) touch the session's
    // last-seen time but are not new logins.
    if (!reused) {
      data.logAudit({
        schoolId: user.schoolId,
        actorRole: user.role,
        actorId: user.subjectId || "",
        actorName: user.name || "",
        action: "login",
        outcome: "success",
        detail: {
          role: user.role,
          school: user.schoolName,
          method: body.role ? "credentials" : "access_code",
        },
        ip: m.ip,
        userAgent: m.userAgent,
      });
    }
    return { status: 200, body: { role, school: user.schoolName, sid: user.schoolId, id: user.subjectId, name: user.name, exp: user.paidUntil, token } };
  }
  if (!user) {
    if (!["schools", "biz_info"].includes(body.a)) {
      data.logAudit({
        schoolId: null,
        actorRole: String(body.role || "unknown"),
        actorId: "",
        actorName: "",
        action: "request_denied",
        outcome: "denied",
        detail: {
          action: String(body.a || ""),
          role: body.role || undefined,
          school: body.school || body.s || undefined,
          reason: "unauthenticated",
        },
        ip: m.ip,
        userAgent: m.userAgent,
      });
    }
    return { status: 401, body: { error: "Those details are not right" } };
  }
  if (body.a === "push_meta" || body.a === "push_all") {
    const result = user.role !== "admin"
      ? { status: 401, body: { error: "Those details are not right" } }
      : { status: 200, body: { ok: true } };
    auditResult(user, body, result, m);
    return result;
  }
  let result;
  switch (body.a) {
    case "pull":
      result = user.role !== "admin"
        ? { status: 403, body: { error: "Only the admin can read the whole school" } }
        : data.pullSchool(user);
      break;
    case "put_cells":
      result = data.putCells(user, body);
      break;
    case "get_imgs":
      result = { status: 200, body: { imgs: {} } };
      break;
    case "put_img":
    case "put_imgs":
      result = { status: 200, body: { ok: true, n: 0, t: {} } };
      break;
    case "teacher_get": {
      if (user.role !== "staff") { result = { status: 401, body: { error: "Those details are not right" } }; break; }
      const pulled = data.pullSchool(user);
      if (pulled.status !== 200) { result = pulled; break; }
      const meta = pulled.body.meta;
      // Teachers only receive the classes assigned to them in staff_classes
      // (and pupils in those classes); subjects stay attached to each class.
      const assignments = data.staffAssignments(user) || { classes: [], subjects: [] };
      const allowed = new Set((assignments.classes || []).map((name) => String(name).toLowerCase()));
      const scopedCls = {};
      for (const [name, info] of Object.entries(meta.cls || {})) {
        if (allowed.has(String(name).toLowerCase())) scopedCls[name] = info;
      }
      const scopedPupils = (meta.pupils || []).filter((pupil) => allowed.has(String(pupil.cls || "").toLowerCase()));
      const allowedPupilIds = new Set(scopedPupils.map((pupil) => String(pupil.id)));
      const scopedSc = {};
      for (const [termKey, pupils] of Object.entries(pulled.body.sc || {})) {
        const keep = {};
        for (const [pid, marks] of Object.entries(pupils || {})) {
          if (allowedPupilIds.has(String(pid))) keep[pid] = marks;
        }
        if (Object.keys(keep).length) scopedSc[termKey] = keep;
      }
      const scopedCm = {};
      for (const [termKey, pupils] of Object.entries(meta.cm || {})) {
        const keep = {};
        for (const [pid, note] of Object.entries(pupils || {})) {
          if (allowedPupilIds.has(String(pid))) keep[pid] = note;
        }
        if (Object.keys(keep).length) scopedCm[termKey] = keep;
      }
      result = { status: 200, body: { n: user.name || "Teacher", s: assignments.subjects || [], cl: assignments.classes || [], set: meta.set, grades: meta.grades, cls: scopedCls, pupils: scopedPupils, sc: scopedSc, cm: scopedCm, lvl: {} } };
      break;
    }
    case "pupil_get":
      result = data.pupilGet(user);
      break;
    case "att_push":
      result = data.attPush(user, body);
      break;
    case "att_pull":
      result = data.attPull(user, body);
      break;
    case "my_attendance":
      result = data.myAttendance(user);
      break;
    case "billing_get":
      result = data.billingGet(user);
      break;
    case "billing_put":
      result = data.billingPut(user, body);
      break;
    case "save_location":
      result = data.saveLocation(user, body);
      break;
    case "score_put":
      result = data.putScore(user, body);
      break;
    case "attendance_mark":
      result = data.markAttendance(user, body);
      break;
    case "attendance":
      result = data.listAttendance(user, body);
      break;
    case "admin_save_pupil":
      result = data.adminSavePupil(user, body);
      break;
    case "admin_save_staff":
      result = data.adminSaveStaff(user, body);
      break;
    case "admin_delete_pupil":
      result = data.adminDeletePupil(user, body);
      break;
    case "admin_delete_staff":
      result = data.adminDeleteStaff(user, body);
      break;
    case "billing_pupils":
      result = data.billingPupils(user, body);
      break;
    case "lp_save":
      result = data.lpSave(user, body);
      break;
    case "lp_list":
      result = data.lpList(user, body);
      break;
    case "lp_del":
      result = data.lpDel(user, body);
      break;
    case "lp_review":
      result = data.lpReview(user, body);
      break;
    case "audit_list":
      result = data.auditList(user, body);
      break;
    case "sessions_list":
      result = data.activeSessions(user);
      break;
    default:
      result = { status: 400, body: { error: "That action is not in this build yet" } };
      break;
  }
  auditResult(user, body, result, m);
  return result;
}
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8" };

function serveStatic(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  if (rel.endsWith("/") || rel === "") rel += "index.html";
  const file = normalize(join(publicDir, rel));
  if (!file.startsWith(publicDir)) { res.writeHead(403); res.end("Forbidden"); return 403; }
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end("Not found"); return 404; }
  res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
  return 200;
}

async function readBodyLimited(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Body too large");
      error.code = "BODY_TOO_LARGE";
      try { req.resume(); } catch {}
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

createServer(async (req, res) => {
  const requestId = randomUUID();
  res.setHeader("x-request-id", requestId);
  const url = new URL(req.url, "http://127.0.0.1");
  const started = process.hrtime.bigint();
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const meta = { ip: forwarded || req.socket.remoteAddress || "", userAgent: req.headers["user-agent"] || "", requestId };
  const elapsed = () => Math.round(Number(process.hrtime.bigint() - started) / 10000) / 100;
  const outcomeOf = (status) => (status < 400 ? "success" : (status === 401 || status === 403 ? "denied" : "failed"));

  try {
    if (req.method === "POST" && url.pathname === "/api/client-log") {
      let raw;
      try {
        raw = await readBodyLimited(req, CLIENT_LOG_LIMIT);
      } catch (error) {
        if (error && error.code === "BODY_TOO_LARGE") {
          send(res, 413, { error: "Log payload too large" });
          logger.warn("http_request", { request_id: requestId, method: "POST", path: url.pathname, action: "client-log", status: 413, outcome: "failed", duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
          return;
        }
        throw error;
      }
      let payload;
      try { payload = JSON.parse(raw || "{}"); }
      catch {
        send(res, 400, { error: "Bad request" });
        logger.warn("http_request", { request_id: requestId, method: "POST", path: url.pathname, action: "client-log", status: 400, outcome: "failed", duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
        return;
      }
      const result = storeClientLog(payload, meta);
      send(res, result.status, result.body);
      logger.debug("http_request", { request_id: requestId, method: "POST", path: url.pathname, action: "client-log", status: result.status, outcome: outcomeOf(result.status), duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent, kept: result.body && result.body.kept });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/lesson-background") {
      send(res, 503, { error: "Lesson generation is not set up yet" });
      logger.info("http_request", { request_id: requestId, method: "POST", path: url.pathname, action: "lesson-background", status: 503, outcome: "failed", duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
      catch {
        send(res, 400, { error: "Bad request" });
        logger.warn("http_request", { request_id: requestId, method: "POST", path: url.pathname, action: "unknown", status: 400, outcome: "failed", error: "Bad request", duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
        return;
      }
      const result = handle(body, meta);
      if (result.status === 401) await new Promise((r) => setTimeout(r, 400));
      send(res, result.status, result.body);
      logger.info("http_request", {
        request_id: requestId,
        method: req.method,
        path: url.pathname,
        action: String(body && body.a == null ? "" : body.a).slice(0, 80),
        status: result.status,
        outcome: outcomeOf(result.status),
        duration_ms: elapsed(),
        ip: meta.ip,
        user_agent: meta.userAgent,
        role: meta.actor && meta.actor.role ? meta.actor.role : undefined,
        actor_id: meta.actor && meta.actor.id ? meta.actor.id : undefined,
        error: result.body && result.body.error ? String(result.body.error).slice(0, 200) : undefined,
      });
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const status = serveStatic(req, res);
      if (status >= 400) {
        logger.warn("http_request", { request_id: requestId, method: req.method, path: url.pathname, status, outcome: outcomeOf(status), duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
      } else {
        logger.debug("http_request", { request_id: requestId, method: req.method, path: url.pathname, status, outcome: "success", duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
      }
      return;
    }
    res.writeHead(405); res.end("Method not allowed");
    logger.warn("http_request", { request_id: requestId, method: req.method, path: url.pathname, status: 405, outcome: "failed", duration_ms: elapsed(), ip: meta.ip, user_agent: meta.userAgent });
  } catch (error) {
    logger.error("request_error", { request_id: requestId, method: req.method, path: url.pathname, error: error && error.message, stack: error && error.stack });
    if (!res.headersSent) send(res, 500, { error: "Server error", request_id: requestId });
    else { try { res.end(); } catch {} }
  }
}).listen(port, "127.0.0.1", () => {
  logger.info("startup", {
    url: "http://127.0.0.1:" + port + "/",
    port,
    database: dbPath,
    log_dir: logDir,
    log_level: logLevel,
    log_to_file: logToFile,
    log_to_stdout: logToStdout,
  });
});
