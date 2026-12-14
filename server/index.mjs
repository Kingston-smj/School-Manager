// Local app server. SQLite keeps the school records in one file so the
// machine does not run a separate database process. The admin code is stored
// as a hash. The same tables can be copied to Neon when that account exists.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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
const SCHOOL = "default";

mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS schools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    salt TEXT NOT NULL,
    code_hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS docs (
    school TEXT NOT NULL,
    key TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (school, key)
  );
`);

const getDoc = db.prepare("SELECT body FROM docs WHERE school = ? AND key = ?");
const putDoc = db.prepare("INSERT INTO docs (school, key, body) VALUES (?, ?, ?) ON CONFLICT(school, key) DO UPDATE SET body = excluded.body");
const delDoc = db.prepare("DELETE FROM docs WHERE school = ? AND key = ?");
const listDocs = db.prepare("SELECT key, body FROM docs WHERE school = ? AND key LIKE ?");
const countSchools = db.prepare("SELECT COUNT(*) AS n FROM schools");
const getSchool = db.prepare("SELECT id, name, salt, code_hash FROM schools WHERE id = ?");
const insertSchool = db.prepare("INSERT INTO schools (id, name, salt, code_hash) VALUES (?, ?, ?, ?)");

function hashCode(code, salt) {
  return scryptSync(String(code), salt, 32).toString("hex");
}

function codeMatches(code, salt, hex) {
  const got = scryptSync(String(code), salt, 32);
  const want = Buffer.from(hex, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

function seed() {
  if (countSchools.get().n > 0) return;
  const code = process.env.SCHOOL_CODE || "";
  if (code.length < 6) {
    console.error("First start needs SCHOOL_CODE (6+ characters) so the admin hash can be saved.");
    process.exit(1);
  }
  const salt = randomBytes(16).toString("hex");
  let name = "Terre d'Or School";
  if (existsSync(exportPath)) {
    const dump = JSON.parse(readFileSync(exportPath, "utf8"));
    for (const file of dump.files || []) {
      const school = file.store === "site:platform" ? "platform" : SCHOOL;
      if (file.store === "site:platform" && file.key === "schools") {
        try {
          const reg = JSON.parse(file.text);
          if (reg.default && reg.default.name) name = reg.default.name;
        } catch {}
      }
      putDoc.run(school, file.key, file.text);
    }
    const metaRow = getDoc.get(SCHOOL, "meta");
    if (metaRow) {
      try {
        const meta = JSON.parse(metaRow.body);
        if (meta.set && meta.set.school) name = meta.set.school.trim() || name;
      } catch {}
    }
  }
  insertSchool.run(SCHOOL, name, salt, hashCode(code, salt));
  console.log("Created school record for " + name);
}

seed();

function readMeta() {
  const row = getDoc.get(SCHOOL, "meta");
  if (!row) return null;
  try { return JSON.parse(row.body); } catch { return null; }
}

function okMeta(m) {
  return m && m.set && m.set.session != null && m.set.term != null && m.cls && Array.isArray(m.pupils) && Array.isArray(m.grades);
}

function scoreMap() {
  const sc = {};
  for (const row of listDocs.all(SCHOOL, "sc/%")) {
    let d;
    try { d = JSON.parse(row.body); } catch { continue; }
    if (!d || !d.k || !d.s) continue;
    for (const [pid, marks] of Object.entries(d.d || {})) {
      sc[d.k] = sc[d.k] || {};
      sc[d.k][pid] = sc[d.k][pid] || {};
      sc[d.k][pid][d.s] = marks;
    }
  }
  return sc;
}

function findScore(k, cls, subject) {
  const want = String(subject).toLowerCase();
  for (const row of listDocs.all(SCHOOL, "sc/%")) {
    let d;
    try { d = JSON.parse(row.body); } catch { continue; }
    if (d && d.k === k && d.cls === cls && String(d.s).toLowerCase() === want) return { key: row.key, doc: d };
  }
  return null;
}

function saveScore(k, cls, subject, doc) {
  const existing = findScore(k, cls, subject);
  const key = existing ? existing.key : `sc/${k}/${cls}/${subject}`;
  putDoc.run(SCHOOL, key, JSON.stringify(doc));
}

const schoolRow = () => getSchool.get(SCHOOL);

function teacherOf(meta, code) {
  if (!meta || !code) return null;
  return (meta.tch || []).find((t) => t.c && String(t.c) === String(code)) || null;
}

function auth(code) {
  const school = schoolRow();
  if (!school) return { school: null, admin: false, teacher: null };
  const admin = !!code && codeMatches(code, school.salt, school.code_hash);
  const meta = readMeta();
  const teacher = admin ? null : teacherOf(meta, code);
  return { school, admin, teacher, meta };
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

function pull(full) {
  const meta = readMeta();
  if (!okMeta(meta)) return { empty: true };
  const sc = scoreMap();
  if (full) return { sc, meta, added: [], pe: {}, ce: [] };
  const cls = {};
  for (const [name, row] of Object.entries(meta.cls || {})) cls[name] = row.subjects || [];
  return { sc, added: [], pe: {}, ce: [], cls };
}

function putCells(body, who) {
  const meta = readMeta();
  if (!okMeta(meta)) return { error: "The admin has not uploaded the school data yet", status: 409 };
  const tk = meta.set.session + "|" + meta.set.term;
  const max = [+meta.set.c1 || 0, +meta.set.c2 || 0, +meta.set.ex || 0];
  const pupils = new Map((meta.pupils || []).map((p) => [p.id, p]));
  let bad = 0;
  const groups = new Map();
  for (const cell of (Array.isArray(body.cells) ? body.cells : []).slice(0, 3000)) {
    const pupil = pupils.get(cell && cell.pid);
    const i = cell && cell.i;
    if (!pupil || ![0, 1, 2].includes(i)) { bad++; continue; }
    const sub = ((meta.cls[pupil.cls] || {}).subjects || []).find((s) => s.toLowerCase() === String(cell.s).toLowerCase());
    if (!sub) { bad++; continue; }
    if (who.teacher) {
      const subjects = String(who.teacher.s || "").split(",").map((x) => x.trim().toLowerCase());
      const classes = String(who.teacher.cl || "").split(",").map((x) => x.trim().toLowerCase());
      const allowed = subjects.includes(sub.toLowerCase()) || classes.includes(String(pupil.cls).toLowerCase());
      if (!allowed || cell.k !== tk) { bad++; continue; }
    }
    const k = who.admin ? String(cell.k || tk) : tk;
    const id = `${k}\n${pupil.cls}\n${sub}`;
    if (!groups.has(id)) groups.set(id, { k, cls: pupil.cls, s: sub, cells: [] });
    const letter = typeof cell.v === "string" && cell.v !== "" && Number.isNaN(parseFloat(cell.v));
    const value = cell.v === "" || cell.v == null ? "" : letter ? String(cell.v).slice(0, 6) : Math.min(max[i] || 0, Math.max(0, Number(cell.v) || 0));
    groups.get(id).cells.push([pupil.id, i, value]);
  }
  for (const g of groups.values()) {
    const found = findScore(g.k, g.cls, g.s);
    const doc = found ? found.doc : { k: g.k, cls: g.cls, s: g.s, d: {} };
    for (const [pid, i, value] of g.cells) {
      const row = doc.d[pid] = doc.d[pid] || ["", "", ""];
      row[i] = value;
    }
    saveScore(g.k, g.cls, g.s, doc);
  }
  return { ok: true, rejected: bad };
}

function pushAll(meta, sc) {
  if (!okMeta(meta)) return { error: "Bad data", status: 400 };
  for (const row of listDocs.all(SCHOOL, "sc/%")) delDoc.run(SCHOOL, row.key);
  putDoc.run(SCHOOL, "meta", JSON.stringify(meta));
  const pupils = new Map((meta.pupils || []).map((p) => [p.id, p]));
  const groups = new Map();
  for (const [k, term] of Object.entries(sc || {})) {
    for (const [pid, subjects] of Object.entries(term || {})) {
      const pupil = pupils.get(pid);
      if (!pupil) continue;
      for (const [subject, marks] of Object.entries(subjects || {})) {
        const sub = ((meta.cls[pupil.cls] || {}).subjects || []).find((x) => x.toLowerCase() === subject.toLowerCase());
        if (!sub) continue;
        const id = `${k}\n${pupil.cls}\n${sub}`;
        if (!groups.has(id)) groups.set(id, { k, cls: pupil.cls, s: sub, d: {} });
        groups.get(id).d[pid] = Array.isArray(marks) ? marks.slice(0, 3) : ["", "", ""];
      }
    }
  }
  for (const g of groups.values()) saveScore(g.k, g.cls, g.s, g);
  return { ok: true };
}

function handle(body) {
  const code = String(body.code || "");
  const who = auth(code);
  if (body.a === "biz_info") {
    const row = getDoc.get("platform", "biz");
    return { status: 200, body: row ? JSON.parse(row.body) : {} };
  }
  if (!who.admin && !who.teacher) return { status: 401, body: { error: "Wrong code" } };
  const meta = who.meta;
  switch (body.a) {
    case "login":
      return { status: 200, body: who.admin
        ? { role: "admin", school: who.school.name, exp: "" }
        : { role: "teacher", n: who.teacher.n || "Teacher", school: who.school.name, exp: "" } };
    case "pull":
      return { status: 200, body: pull(!!body.full) };
    case "push_meta":
      if (!who.admin) return { status: 401, body: { error: "Wrong code" } };
      if (!okMeta(body.meta)) return { status: 400, body: { error: "Bad data" } };
      putDoc.run(SCHOOL, "meta", JSON.stringify(body.meta));
      return { status: 200, body: { ok: true } };
    case "push_all":
      if (!who.admin) return { status: 401, body: { error: "Wrong code" } };
      { const r = pushAll(body.meta, body.sc); return { status: r.status || 200, body: r.error ? { error: r.error } : r }; }
    case "put_cells":
      { const r = putCells(body, who); return { status: r.status || 200, body: r.error ? { error: r.error } : r }; }
    case "get_imgs":
      return { status: 200, body: { imgs: {} } };
    case "put_img":
    case "put_imgs":
      return { status: 200, body: { ok: true, n: 0, t: {} } };
    case "teacher_get": {
      if (!who.teacher) return { status: 401, body: { error: "Wrong code" } };
      if (!okMeta(meta)) return { status: 409, body: { error: "The admin has not uploaded the school data yet" } };
      const { adm, ...set } = meta.set || {};
      return { status: 200, body: { n: who.teacher.n || "Teacher", s: String(who.teacher.s || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean), cl: String(who.teacher.cl || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean), set, grades: meta.grades, cls: meta.cls, pupils: meta.pupils, sc: scoreMap(), cm: meta.cm || {}, lvl: {} } };
    }
    case "att_pull":
      return { status: 200, body: { recs: [], fees: [], now: Date.now() } };
    case "lp_list":
      return { status: 200, body: { plans: [], ids: [] } };
    case "pay_info":
      return { status: 200, body: { name: who.school.name, sid: SCHOOL, exp: "", expired: false, price: 0, plans: [], enabled: false, transfer: false, bank: {}, claim: null, last: null } };
    case "sms_info":
      return { status: 200, body: { enabled: false, left: 0, limit: 0 } };
    default:
      return { status: 400, body: { error: "That action is not in this build yet" } };
  }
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
    const result = handle(body);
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
