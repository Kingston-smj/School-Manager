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

function handle(body) {
  if (body.a === "schools") return { status: 200, body: { schools: data.listSchools() } };
  if (body.a === "biz_info") return { status: 200, body: data.operator() };
  const user = data.authenticate(body);
  if (body.a === "login") {
    if (!user) return { status: 401, body: { error: "Those details are not right" } };
    const role = user.role === "staff" && !body.role ? "teacher" : user.role;
    return { status: 200, body: { role, school: user.schoolName, sid: user.schoolId, id: user.subjectId, name: user.name, exp: user.paidUntil } };
  }
  if (!user) return { status: 401, body: { error: "Those details are not right" } };
  if (body.a === "push_meta" || body.a === "push_all") {
    if (user.role !== "admin") return { status: 401, body: { error: "Those details are not right" } };
    return { status: 200, body: { ok: true } };
  }
  switch (body.a) {
    case "pull":
      return data.pullSchool(user);
    case "put_cells":
      return data.putCells(user, body);
    case "get_imgs":
      return { status: 200, body: { imgs: {} } };
    case "put_img":
    case "put_imgs":
      return { status: 200, body: { ok: true, n: 0, t: {} } };
    case "teacher_get": {
      if (user.role !== "staff") return { status: 401, body: { error: "Those details are not right" } };
      const pulled = data.pullSchool(user);
      if (pulled.status !== 200) return pulled;
      const meta = pulled.body.meta;
      return { status: 200, body: { n: user.name || "Teacher", s: [], cl: [], set: meta.set, grades: meta.grades, cls: meta.cls, pupils: meta.pupils, sc: pulled.body.sc, cm: meta.cm, lvl: {} } };
    }
    case "save_location":
      return data.saveLocation(user, body);
    case "score_put":
      return data.putScore(user, body);
    case "attendance_mark":
      return data.markAttendance(user, body);
    case "attendance":
      return data.listAttendance(user, body);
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
