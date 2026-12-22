// Local app server. Records are rows in data/school.db.
// The admin code is stored as a hash. A save updates one row.
// Vercel Hobby cannot keep the SQLite file. Hosting the site there means
// this schema on Postgres, reached only from the server.
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db.mjs";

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

const data = openDatabase({ dbPath, dataDir, exportPath });

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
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
  if (!file.startsWith(publicDir)) { res.writeHead(403); res.end("Forbidden"); return; }
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end("Not found"); return; }
  res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && (url.pathname === "/api" || url.pathname === "/api/lesson-background")) {
    if (url.pathname === "/api/lesson-background") {
      send(res, 503, { error: "Lesson generation is not set up yet" });
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
    catch { send(res, 400, { error: "Bad request" }); return; }
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const meta = { ip: forwarded || req.socket.remoteAddress || "", userAgent: req.headers["user-agent"] || "" };
    const result = handle(body, meta);
    if (result.status === 401) await new Promise((r) => setTimeout(r, 400));
    send(res, result.status, result.body);
    return;
  }
  if (req.method === "GET" || req.method === "HEAD") { serveStatic(req, res); return; }
  res.writeHead(405); res.end("Method not allowed");
}).listen(port, "127.0.0.1", () => {
  console.log("School Manager http://127.0.0.1:" + port + "/");
  console.log("Database " + dbPath);
});
