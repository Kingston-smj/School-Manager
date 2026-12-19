// Local database. One SQLite file, one row per fact.
// Vercel Hobby cannot keep this file: the function disk is not durable.
// Hosting the site there means this same schema on Postgres, without these PRAGMA lines.
import { DatabaseSync } from "node:sqlite";
import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MARK_METERS = 200;

const SCHEMA = `
CREATE TABLE schools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  session TEXT,
  term TEXT,
  ca1_max INTEGER,
  ca2_max INTEGER,
  exam_max INTEGER,
  color TEXT,
  skills TEXT,
  psychomotor TEXT,
  activities TEXT,
  lat REAL,
  lng REAL,
  status TEXT,
  paid_until TEXT,
  ai_limit INTEGER,
  created_at TEXT
);
CREATE TABLE classes (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL,
  UNIQUE (school_id, name)
);
CREATE TABLE subjects (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL
);
CREATE UNIQUE INDEX subjects_name_ci ON subjects (school_id, lower(name));
CREATE TABLE class_subjects (
  school_id TEXT NOT NULL REFERENCES schools(id),
  class_id TEXT NOT NULL REFERENCES classes(id),
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  PRIMARY KEY (class_id, subject_id)
);
CREATE TABLE pupils (
  school_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  class_id TEXT REFERENCES classes(id),
  sex TEXT,
  dob TEXT,
  parent_phone TEXT,
  PRIMARY KEY (school_id, id),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE TABLE staff (
  school_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  position TEXT,
  PRIMARY KEY (school_id, id),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE TABLE staff_classes (
  school_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  class_id TEXT NOT NULL REFERENCES classes(id),
  PRIMARY KEY (school_id, staff_id, class_id),
  FOREIGN KEY (school_id, staff_id) REFERENCES staff(school_id, id)
);
CREATE TABLE staff_subjects (
  school_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  PRIMARY KEY (school_id, staff_id, subject_id),
  FOREIGN KEY (school_id, staff_id) REFERENCES staff(school_id, id)
);
CREATE TABLE credentials (
  school_id TEXT NOT NULL REFERENCES schools(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'staff', 'pupil')),
  subject_id TEXT NOT NULL,
  salt TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  PRIMARY KEY (school_id, role, subject_id)
);
CREATE TABLE attendance (
  school_id TEXT NOT NULL REFERENCES schools(id),
  person_kind TEXT NOT NULL CHECK (person_kind IN ('pupil', 'staff')),
  person_id TEXT NOT NULL,
  day TEXT NOT NULL,
  class_id TEXT REFERENCES classes(id),
  marked_at TEXT,
  alerted INTEGER NOT NULL DEFAULT 0 CHECK (alerted IN (0, 1)),
  UNIQUE (school_id, person_kind, person_id, day)
);
CREATE TABLE notification_sends (
  school_id TEXT NOT NULL,
  pupil_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (school_id, pupil_id, day),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE TABLE lesson_plans (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id),
  owner_id TEXT,
  class_name TEXT,
  subject_name TEXT,
  topic TEXT,
  term TEXT,
  week TEXT,
  plan_date TEXT,
  duration_minutes INTEGER,
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending', 'approved')),
  body TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE lesson_comments (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES lesson_plans(id),
  author TEXT,
  body TEXT,
  created_at TEXT
);
CREATE TABLE grade_bands (
  school_id TEXT NOT NULL REFERENCES schools(id),
  min_mark INTEGER NOT NULL,
  grade TEXT,
  remark TEXT,
  sort INTEGER NOT NULL,
  PRIMARY KEY (school_id, sort)
);
CREATE TABLE scores (
  school_id TEXT NOT NULL,
  pupil_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  class_id TEXT REFERENCES classes(id),
  session TEXT NOT NULL,
  term TEXT NOT NULL,
  component TEXT NOT NULL CHECK (component IN ('ca1', 'ca2', 'exam')),
  value TEXT,
  UNIQUE (school_id, pupil_id, subject_id, session, term, component),
  FOREIGN KEY (school_id, pupil_id) REFERENCES pupils(school_id, id)
);
CREATE TABLE term_notes (
  school_id TEXT NOT NULL,
  pupil_id TEXT NOT NULL,
  session TEXT NOT NULL,
  term TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (school_id, pupil_id, session, term),
  FOREIGN KEY (school_id, pupil_id) REFERENCES pupils(school_id, id)
);
CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id),
  plan TEXT,
  amount REAL,
  state TEXT CHECK (state IN ('claimed', 'received', 'rejected')),
  created_at TEXT
);
CREATE TABLE operator (
  id TEXT PRIMARY KEY CHECK (id = 'operator'),
  business_name TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  bank_name TEXT,
  account_number TEXT,
  account_name TEXT
);
CREATE TABLE files (
  school_id TEXT NOT NULL REFERENCES schools(id),
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('logo', 'stamp', 'signature', 'photo')),
  path TEXT NOT NULL,
  PRIMARY KEY (school_id, owner_kind, owner_id, role)
);
`;

const DROP_ORDER = [
  "files", "notification_sends", "attendance", "scores", "term_notes",
  "lesson_comments", "lesson_plans", "grade_bands", "payments",
  "staff_classes", "staff_subjects", "credentials", "class_subjects",
  "pupils", "staff", "subjects", "classes", "operator", "schools", "docs", "access_codes",
];

function newId() {
  return randomBytes(5).toString("hex");
}

function hashCode(code, salt) {
  return scryptSync(String(code), salt, 32).toString("hex");
}

function codeMatches(code, salt, hex) {
  try {
    const got = scryptSync(String(code), String(salt), 32);
    const want = Buffer.from(String(hex), "hex");
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

// A missing account still spends one scrypt, so a wrong ID is not faster than a wrong code.
const DUMMY_SALT = randomBytes(16).toString("hex");
const DUMMY_HASH = hashCode("unused-login", DUMMY_SALT);

function timeText(value) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 1e11) return new Date(n).toISOString();
  if (value == null || value === "") return null;
  return String(value);
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const radius = 6371000;
  const turn = Math.PI / 180;
  const dLat = (lat2 - lat1) * turn;
  const dLng = (lng2 - lng1) * turn;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * turn) * Math.cos(lat2 * turn) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.min(1, Math.sqrt(a)));
}

function writeDataUrl(dir, role, dataUrl) {
  const source = String(dataUrl || "");
  const comma = source.indexOf(",");
  if (!source.startsWith("data:") || comma < 1) return null;
  const header = source.slice(5, comma);
  if (!header.includes("base64")) return null;
  const mime = header.split(";")[0];
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
  const name = role + "." + ext;
  writeFileSync(join(dir, name), Buffer.from(source.slice(comma + 1), "base64"));
  return name;
}

export function openDatabase({ dbPath, dataDir, exportPath }) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 2000");

  const columns = () => {
    const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schools'").get();
    if (!table) return [];
    return db.prepare("PRAGMA table_info(schools)").all().map((column) => column.name);
  };

  const existing = columns();
  let admin = null;
  if (existing.includes("salt")) {
    admin = db.prepare("SELECT salt, code_hash FROM schools WHERE id = 'default'").get() || null;
  } else if (db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'credentials'").get()) {
    admin = db.prepare("SELECT salt, code_hash FROM credentials WHERE school_id = 'default' AND role = 'admin' AND subject_id = ''").get() || null;
  }
  if (existing.includes("salt") || process.env.REIMPORT_ROWS === "1") {
    db.exec("PRAGMA foreign_keys = OFF");
    for (const name of DROP_ORDER) db.exec(`DROP TABLE IF EXISTS ${name}`);
    db.exec("PRAGMA foreign_keys = ON");
  }
  if (!columns().includes("session")) db.exec(SCHEMA);

  const pupils = db.prepare("SELECT COUNT(*) AS n FROM pupils").get().n;
  if (pupils === 0) importExport(db, dataDir, exportPath, admin);

  const stmt = {
    schools: db.prepare("SELECT id, name FROM schools ORDER BY name"),
    schoolById: db.prepare("SELECT * FROM schools WHERE id = ?"),
    schoolByName: db.prepare("SELECT * FROM schools WHERE lower(name) = lower(?)"),
    cred: db.prepare("SELECT salt, code_hash FROM credentials WHERE school_id = ? AND role = ? AND subject_id = ?"),
    staffName: db.prepare("SELECT name FROM staff WHERE school_id = ? AND id = ?"),
    staffCreds: db.prepare("SELECT subject_id, salt, code_hash FROM credentials WHERE school_id = ? AND role = 'staff'"),
    pupilName: db.prepare("SELECT name FROM pupils WHERE school_id = ? AND id = ?"),
    operator: db.prepare("SELECT business_name, email, phone, address, bank_name, account_number, account_name FROM operator WHERE id = 'operator'"),
    setLocation: db.prepare("UPDATE schools SET lat = ?, lng = ? WHERE id = ?"),
    pupil: db.prepare("SELECT id, class_id FROM pupils WHERE school_id = ? AND id = ?"),
    staff: db.prepare("SELECT id FROM staff WHERE school_id = ? AND id = ?"),
    subjectByName: db.prepare("SELECT id FROM subjects WHERE school_id = ? AND lower(name) = lower(?)"),
    classInSchool: db.prepare("SELECT id FROM classes WHERE school_id = ? AND id = ?"),
    staffClass: db.prepare("SELECT 1 AS ok FROM staff_classes WHERE school_id = ? AND staff_id = ? AND class_id = ?"),
    staffSubject: db.prepare("SELECT 1 AS ok FROM staff_subjects WHERE school_id = ? AND staff_id = ? AND subject_id = ?"),
    upsertScore: db.prepare(`INSERT INTO scores (school_id, pupil_id, subject_id, class_id, session, term, component, value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (school_id, pupil_id, subject_id, session, term, component)
      DO UPDATE SET value = excluded.value, class_id = excluded.class_id`),
    deleteScore: db.prepare("DELETE FROM scores WHERE school_id = ? AND pupil_id = ? AND subject_id = ? AND session = ? AND term = ? AND component = ?"),
    insertAttendance: db.prepare(`INSERT INTO attendance (school_id, person_kind, person_id, day, class_id, marked_at, alerted)
      VALUES (?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT (school_id, person_kind, person_id, day) DO NOTHING`),
    oneAttendance: db.prepare("SELECT person_kind, person_id, day, class_id, marked_at, alerted FROM attendance WHERE school_id = ? AND person_kind = ? AND person_id = ? AND day = ?"),
    insertNotice: db.prepare("INSERT INTO notification_sends (school_id, pupil_id, day) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"),
    attendanceByDay: db.prepare("SELECT person_kind, person_id, day, class_id, marked_at, alerted FROM attendance WHERE school_id = ? AND day = ?"),
    attendanceByPerson: db.prepare("SELECT person_kind, person_id, day, class_id, marked_at, alerted FROM attendance WHERE school_id = ? AND person_kind = ? AND person_id = ? ORDER BY day"),
    attendanceStaffDay: db.prepare(`SELECT a.person_kind, a.person_id, a.day, a.class_id, a.marked_at, a.alerted
      FROM attendance a
      JOIN staff_classes sc ON sc.school_id = a.school_id AND sc.class_id = a.class_id AND sc.staff_id = ?
      WHERE a.school_id = ? AND a.person_kind = 'pupil' AND a.day = ?`),
    attendanceStaffPupil: db.prepare(`SELECT a.person_kind, a.person_id, a.day, a.class_id, a.marked_at, a.alerted
      FROM attendance a
      JOIN staff_classes sc ON sc.school_id = a.school_id AND sc.class_id = a.class_id AND sc.staff_id = ?
      WHERE a.school_id = ? AND a.person_kind = 'pupil' AND a.person_id = ?
      ORDER BY a.day`),
  };

  function tx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  function findSchool(ref) {
    const value = String(ref || "").trim();
    if (!value) return stmt.schoolById.get("default") || null;
    return stmt.schoolById.get(value) || stmt.schoolByName.get(value) || null;
  }

  function authenticate(body) {
    if (!body.role) {
      const school = findSchool(body.s || body.school || "");
      if (!school) {
        codeMatches(body.code, DUMMY_SALT, DUMMY_HASH);
        return null;
      }
      const admin = stmt.cred.get(school.id, "admin", "");
      if (admin && codeMatches(body.code, admin.salt, admin.code_hash)) {
        return { schoolId: school.id, schoolName: school.name, role: "admin", subjectId: "", name: school.name, paidUntil: school.paid_until || "" };
      }
      for (const row of stmt.staffCreds.all(school.id)) {
        if (codeMatches(body.code, row.salt, row.code_hash)) {
          const person = stmt.staffName.get(school.id, row.subject_id);
          return { schoolId: school.id, schoolName: school.name, role: "staff", subjectId: row.subject_id, name: person ? person.name : "", paidUntil: school.paid_until || "" };
        }
      }
      codeMatches(body.code, DUMMY_SALT, DUMMY_HASH);
      return null;
    }
    const role = body.role;
    const known = role === "admin" || role === "staff" || role === "pupil";
    const schoolRef = role === "admin"
      ? (body.name || body.school || body.s || "")
      : (body.school || body.s || "");
    const school = known ? findSchool(schoolRef) : null;
    const subjectId = role === "admin" ? "" : String(body.person || body.id || body.staff_id || body.pupil_id || "").trim();
    const cred = school && (role === "admin" || subjectId) ? stmt.cred.get(school.id, role, subjectId) : null;
    const matched = codeMatches(body.code, cred ? cred.salt : DUMMY_SALT, cred ? cred.code_hash : DUMMY_HASH);
    if (!school || !cred || !matched) return null;
    let name = school.name;
    if (role === "staff") name = (stmt.staffName.get(school.id, subjectId) || {}).name || name;
    if (role === "pupil") name = (stmt.pupilName.get(school.id, subjectId) || {}).name || name;
    return { schoolId: school.id, schoolName: school.name, role, subjectId, name, paidUntil: school.paid_until || "" };
  }

  function saveLocation(user, body) {
    if (user.role !== "admin") return { status: 403, body: { error: "The admin saves the school location" } };
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return { status: 400, body: { error: "Location is not valid" } };
    }
    stmt.setLocation.run(lat, lng, user.schoolId);
    return { status: 200, body: { ok: true } };
  }

  function assigned(user, classId, subjectId) {
    if (user.role === "admin") return true;
    if (user.role !== "staff") return false;
    if (classId && stmt.staffClass.get(user.schoolId, user.subjectId, classId)) return true;
    if (subjectId && stmt.staffSubject.get(user.schoolId, user.subjectId, subjectId)) return true;
    return false;
  }

  function putScore(user, body) {
    if (user.role === "pupil") return { status: 403, body: { error: "A parent cannot enter marks" } };
    const pupil = stmt.pupil.get(user.schoolId, String(body.pupil_id || ""));
    if (!pupil) return { status: 404, body: { error: "Pupil not found" } };
    const subject = stmt.subjectByName.get(user.schoolId, String(body.subject || ""));
    if (!subject) return { status: 404, body: { error: "Subject not found" } };
    const component = body.component;
    if (component !== "ca1" && component !== "ca2" && component !== "exam") {
      return { status: 400, body: { error: "Component must be ca1, ca2, or exam" } };
    }
    const session = String(body.session || "").trim();
    const term = String(body.term || "").trim();
    if (!session || !term) return { status: 400, body: { error: "Session and term are required" } };
    let classId = pupil.class_id;
    if (body.class_id) {
      const found = stmt.classInSchool.get(user.schoolId, String(body.class_id));
      if (!found) return { status: 404, body: { error: "Class not found" } };
      classId = found.id;
    }
    if (!assigned(user, classId, subject.id)) return { status: 403, body: { error: "That class or subject is not assigned to you" } };
    const value = markValue(body.value);
    tx(() => {
      if (!value) stmt.deleteScore.run(user.schoolId, pupil.id, subject.id, session, term, component);
      else stmt.upsertScore.run(user.schoolId, pupil.id, subject.id, classId, session, term, component, value);
    });
    return { status: 200, body: { ok: true } };
  }

  function markAttendance(user, body) {
    if (body.phone !== true) return { status: 403, body: { error: "A desktop cannot mark attendance" } };
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { status: 403, body: { error: "Location is required" } };
    const accuracy = Number(body.accuracy);
    if (!Number.isFinite(accuracy) || accuracy > MARK_METERS) {
      return { status: 403, body: { error: "The location reading is too vague" } };
    }
    const school = stmt.schoolById.get(user.schoolId);
    if (school.lat == null || school.lng == null) {
      return { status: 403, body: { error: "The school location is not saved" } };
    }
    if (distanceMeters(lat, lng, school.lat, school.lng) > MARK_METERS) {
      return { status: 403, body: { error: "Too far from the school" } };
    }
    const day = String(body.day || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { status: 400, body: { error: "Day must be YYYY-MM-DD" } };
    const kind = body.person_kind === "staff" ? "staff" : body.person_kind === "pupil" ? "pupil" : "";
    if (!kind) return { status: 400, body: { error: "person_kind must be pupil or staff" } };
    const personId = String(body.person_id || "");
    let classId = null;
    if (kind === "pupil") {
      const pupil = stmt.pupil.get(user.schoolId, personId);
      if (!pupil) return { status: 404, body: { error: "Pupil not found" } };
      classId = pupil.class_id;
      if (user.role === "pupil") return { status: 403, body: { error: "A parent cannot mark attendance" } };
      if (user.role === "staff" && !stmt.staffClass.get(user.schoolId, user.subjectId, classId)) {
        return { status: 403, body: { error: "That class is not assigned to you" } };
      }
    } else {
      if (user.role !== "admin") return { status: 403, body: { error: "Only the admin marks staff attendance" } };
      if (!stmt.staff.get(user.schoolId, personId)) return { status: 404, body: { error: "Staff not found" } };
    }
    const markedAt = new Date().toISOString();
    const notify = body.notify === true && kind === "pupil";
    const result = tx(() => {
      const inserted = stmt.insertAttendance.run(user.schoolId, kind, personId, day, classId, markedAt);
      const already = inserted.changes === 0;
      if (!already && notify) stmt.insertNotice.run(user.schoolId, personId, day);
      return { already, row: stmt.oneAttendance.get(user.schoolId, kind, personId, day) };
    });
    return { status: 200, body: { ok: true, already: result.already, attendance: result.row } };
  }

  function listAttendance(user, body) {
    const day = String(body.day || "");
    const personId = String(body.person_id || "");
    if (user.role === "pupil") {
      return { status: 200, body: { attendance: stmt.attendanceByPerson.all(user.schoolId, "pupil", user.subjectId) } };
    }
    if (!day && !personId) return { status: 400, body: { error: "Say which day or pupil" } };
    if (user.role === "staff") {
      const rows = day
        ? stmt.attendanceStaffDay.all(user.subjectId, user.schoolId, day)
        : stmt.attendanceStaffPupil.all(user.subjectId, user.schoolId, personId);
      return { status: 200, body: { attendance: rows } };
    }
    if (personId) return { status: 200, body: { attendance: stmt.attendanceByPerson.all(user.schoolId, body.person_kind === "staff" ? "staff" : "pupil", personId) } };
    return { status: 200, body: { attendance: stmt.attendanceByDay.all(user.schoolId, day) } };
  }

  function fileDataUrl(schoolId, role) {
    const row = db.prepare("SELECT path FROM files WHERE school_id = ? AND owner_kind = 'school' AND owner_id = ? AND role = ?").get(schoolId, schoolId, role);
    if (!row) return "";
    const abs = join(dataDir, "files", schoolId, row.path.split("/").pop());
    if (!existsSync(abs)) return "";
    const ext = abs.endsWith(".jpg") ? "jpeg" : abs.endsWith(".webp") ? "webp" : "png";
    return "data:image/" + ext + ";base64," + readFileSync(abs).toString("base64");
  }

  function pullSchool(user) {
    const school = stmt.schoolById.get(user.schoolId);
    if (!school) return { status: 404, body: { error: "School not found" } };
    let go = [];
    try { go = JSON.parse(school.activities || "[]"); } catch { go = []; }
    if (!Array.isArray(go)) go = [];
    const stampCfgPath = join(dataDir, "files", user.schoolId, "stamp-config.json");
    let stampCfg = {};
    if (existsSync(stampCfgPath)) {
      try { stampCfg = JSON.parse(readFileSync(stampCfgPath, "utf8")); } catch { stampCfg = {}; }
    }
    const classes = db.prepare("SELECT id, name FROM classes WHERE school_id = ? ORDER BY name").all(user.schoolId);
    const className = new Map(classes.map((row) => [row.id, row.name]));
    const cls = {};
    for (const row of classes) cls[row.name] = { subjects: [] };
    const links = db.prepare(`SELECT c.name AS class_name, s.name AS subject_name
      FROM class_subjects cs
      JOIN classes c ON c.id = cs.class_id
      JOIN subjects s ON s.id = cs.subject_id
      WHERE cs.school_id = ?
      ORDER BY c.name, s.name`).all(user.schoolId);
    for (const link of links) cls[link.class_name].subjects.push(link.subject_name);
    const pupils = db.prepare("SELECT id, name, class_id, sex, dob, parent_phone FROM pupils WHERE school_id = ? ORDER BY name").all(user.schoolId).map((row) => ({
      id: row.id,
      name: row.name,
      cls: className.get(row.class_id) || "",
      sex: row.sex || "",
      dob: row.dob || "",
      ph: row.parent_phone || "",
    }));
    const staffRows = db.prepare("SELECT id, name FROM staff WHERE school_id = ? ORDER BY name").all(user.schoolId);
    const staffClass = db.prepare(`SELECT sc.staff_id, c.name FROM staff_classes sc JOIN classes c ON c.id = sc.class_id WHERE sc.school_id = ?`).all(user.schoolId);
    const staffSubject = db.prepare(`SELECT ss.staff_id, s.name FROM staff_subjects ss JOIN subjects s ON s.id = ss.subject_id WHERE ss.school_id = ?`).all(user.schoolId);
    const tch = staffRows.map((row) => ({
      n: row.name,
      c: "",
      cl: staffClass.filter((link) => link.staff_id === row.id).map((link) => link.name).join(", "),
      s: staffSubject.filter((link) => link.staff_id === row.id).map((link) => link.name).join(", "),
    }));
    const grades = db.prepare("SELECT min_mark, grade, remark FROM grade_bands WHERE school_id = ? ORDER BY sort").all(user.schoolId).map((row) => ({
      min: row.min_mark, g: row.grade || "", r: row.remark || "",
    }));
    const cm = {};
    for (const note of db.prepare("SELECT pupil_id, session, term, body FROM term_notes WHERE school_id = ?").all(user.schoolId)) {
      const key = note.session + "|" + note.term;
      cm[key] = cm[key] || {};
      cm[key][note.pupil_id] = note.body;
    }
    const sc = {};
    const marks = db.prepare(`SELECT sc.pupil_id, sc.session, sc.term, sc.component, sc.value, s.name AS subject
      FROM scores sc JOIN subjects s ON s.id = sc.subject_id
      WHERE sc.school_id = ?`).all(user.schoolId);
    const slot = { ca1: 0, ca2: 1, exam: 2 };
    for (const mark of marks) {
      const key = mark.session + "|" + mark.term;
      sc[key] = sc[key] || {};
      sc[key][mark.pupil_id] = sc[key][mark.pupil_id] || {};
      const row = sc[key][mark.pupil_id][mark.subject] || ["", "", ""];
      row[slot[mark.component]] = mark.value == null ? "" : mark.value;
      sc[key][mark.pupil_id][mark.subject] = row;
    }
    const meta = {
      set: {
        school: school.name,
        session: school.session || "",
        term: school.term || "",
        c1: school.ca1_max == null ? 40 : school.ca1_max,
        c2: school.ca2_max == null ? 0 : school.ca2_max,
        ex: school.exam_max == null ? 60 : school.exam_max,
        color: school.color || "#4f46e5",
        skills: school.skills || "",
        psy: school.psychomotor || "",
        go,
        logo: fileDataUrl(user.schoolId, "logo"),
        stamp: fileDataUrl(user.schoolId, "stamp"),
        sig: fileDataUrl(user.schoolId, "signature"),
        stampCfg,
        v: 2,
      },
      cls,
      pupils,
      tch,
      grades,
      cm,
    };
    const classSubjects = {};
    for (const [name, row] of Object.entries(cls)) classSubjects[name] = row.subjects;
    return { status: 200, body: { sc, meta, added: [], pe: {}, ce: [], cls: classSubjects } };
  }

  function putCells(user, body) {
    const cells = Array.isArray(body.cells) ? body.cells.slice(0, 3000) : [];
    let rejected = 0;
    for (const cell of cells) {
      const component = cell && cell.i === 1 ? "ca2" : cell && cell.i === 2 ? "exam" : cell && cell.i === 0 ? "ca1" : "";
      const key = String(cell && cell.k || "");
      const bar = key.indexOf("|");
      if (!component || bar < 1) { rejected++; continue; }
      const result = putScore(user, {
        pupil_id: cell.pid,
        subject: cell.s,
        session: key.slice(0, bar),
        term: key.slice(bar + 1),
        component,
        value: cell.v,
      });
      if (result.status !== 200) rejected++;
    }
    return { status: 200, body: { ok: true, rejected } };
  }

  return {
    listSchools: () => stmt.schools.all(),
    operator: () => stmt.operator.get() || {},
    authenticate,
    saveLocation,
    putScore,
    markAttendance,
    listAttendance,
    pullSchool,
    putCells,
  };
}

function markValue(value) {
  if (value == null) return "";
  const text = String(value).trim();
  if (!text) return "";
  if (Number.isNaN(Number(text))) return text.slice(0, 6);
  return text;
}

function importExport(db, dataDir, exportPath, admin) {
  if (!admin) {
    const code = process.env.SCHOOL_CODE || "";
    if (code.length < 6) {
      console.error("First start needs SCHOOL_CODE (6+ characters) so the admin hash can be saved.");
      process.exit(1);
    }
    const salt = randomBytes(16).toString("hex");
    admin = { salt, code_hash: hashCode(code, salt) };
  }
  if (!existsSync(exportPath)) {
    console.error("School export not found: " + exportPath);
    process.exit(1);
  }
  const dump = JSON.parse(readFileSync(exportPath, "utf8"));
  const byKey = new Map();
  const schoolFiles = [];
  for (const file of dump.files || []) {
    if (file.store === "site:platform") byKey.set(file.key, file.text);
    else if (file.store === "site:school-results") schoolFiles.push(file);
  }
  const registry = parseJson(byKey.get("schools")) || {};
  const record = registry.default || {};
  const metaFile = schoolFiles.find((file) => file.key === "meta");
  const meta = metaFile ? parseJson(metaFile.text) : null;
  if (!meta || !meta.set) {
    console.error("The export has no school meta.");
    process.exit(1);
  }
  const schoolId = "default";
  const set = meta.set;
  const name = String(set.school || record.name || "School").trim() || "School";
  const activities = Array.isArray(set.go) ? JSON.stringify(set.go) : (set.go == null ? null : String(set.go));

  const insertSchool = db.prepare(`INSERT INTO schools (
    id, name, session, term, ca1_max, ca2_max, exam_max, color, skills, psychomotor, activities,
    lat, lng, status, paid_until, ai_limit, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`);
  const insertClass = db.prepare("INSERT INTO classes (id, school_id, name) VALUES (?, ?, ?)");
  const insertSubject = db.prepare("INSERT INTO subjects (id, school_id, name) VALUES (?, ?, ?)");
  const findSubject = db.prepare("SELECT id FROM subjects WHERE school_id = ? AND lower(name) = lower(?)");
  const insertClassSubject = db.prepare("INSERT OR IGNORE INTO class_subjects (school_id, class_id, subject_id) VALUES (?, ?, ?)");
  const insertPupil = db.prepare("INSERT INTO pupils (school_id, id, name, class_id, sex, dob, parent_phone) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertStaff = db.prepare("INSERT INTO staff (school_id, id, name, phone, position) VALUES (?, ?, ?, NULL, NULL)");
  const insertStaffClass = db.prepare("INSERT OR IGNORE INTO staff_classes (school_id, staff_id, class_id) VALUES (?, ?, ?)");
  const insertStaffSubject = db.prepare("INSERT OR IGNORE INTO staff_subjects (school_id, staff_id, subject_id) VALUES (?, ?, ?)");
  const insertCred = db.prepare("INSERT INTO credentials (school_id, role, subject_id, salt, code_hash) VALUES (?, ?, ?, ?, ?)");
  const insertGrade = db.prepare("INSERT INTO grade_bands (school_id, min_mark, grade, remark, sort) VALUES (?, ?, ?, ?, ?)");
  const insertScore = db.prepare("INSERT INTO scores (school_id, pupil_id, subject_id, class_id, session, term, component, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const insertNote = db.prepare("INSERT INTO term_notes (school_id, pupil_id, session, term, body) VALUES (?, ?, ?, ?, ?)");
  const insertAttendance = db.prepare("INSERT OR IGNORE INTO attendance (school_id, person_kind, person_id, day, class_id, marked_at, alerted) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertNotice = db.prepare("INSERT OR IGNORE INTO notification_sends (school_id, pupil_id, day) VALUES (?, ?, ?)");
  const insertPlan = db.prepare(`INSERT INTO lesson_plans (
    id, school_id, owner_id, class_name, subject_name, topic, term, week, plan_date, duration_minutes, status, body, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertComment = db.prepare("INSERT INTO lesson_comments (id, plan_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)");
  const insertFile = db.prepare("INSERT INTO files (school_id, owner_kind, owner_id, role, path) VALUES (?, ?, ?, ?, ?)");
  const insertOperator = db.prepare(`INSERT INTO operator (
    id, business_name, email, phone, address, bank_name, account_number, account_name
  ) VALUES ('operator', ?, ?, ?, ?, ?, ?, ?)`);
  const pupilExists = db.prepare("SELECT 1 AS ok FROM pupils WHERE school_id = ? AND id = ?");

  const fileDir = join(dataDir, "files", schoolId);
  mkdirSync(fileDir, { recursive: true });
  const fileRows = [];
  for (const role of ["logo", "stamp", "signature"]) {
    const source = role === "logo" ? set.logo : role === "stamp" ? set.stamp : set.sig;
    const written = writeDataUrl(fileDir, role, source);
    if (written) fileRows.push([schoolId, "school", schoolId, role, join("data", "files", schoolId, written)]);
  }
  if (set.stampCfg && typeof set.stampCfg === "object") {
    writeFileSync(join(fileDir, "stamp-config.json"), JSON.stringify(set.stampCfg));
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    insertSchool.run(
      schoolId, name, textOrNull(set.session), textOrNull(set.term),
      intOrNull(set.c1), intOrNull(set.c2), intOrNull(set.ex), textOrNull(set.color),
      textOrNull(set.skills), textOrNull(set.psy), activities,
      textOrNull(record.status) || "active",
      textOrNull(record.exp),
      intOrNull(record.aiLimit),
      timeText(record.created)
    );
    insertCred.run(schoolId, "admin", "", admin.salt, admin.code_hash);

    const classIds = new Map();
    const subjectIds = new Map();
    const ensureSubject = (subjectName) => {
      const key = String(subjectName || "").trim();
      if (!key) return null;
      const known = subjectIds.get(key.toLowerCase());
      if (known) return known;
      const found = findSubject.get(schoolId, key);
      if (found) {
        subjectIds.set(key.toLowerCase(), found.id);
        return found.id;
      }
      const id = newId();
      insertSubject.run(id, schoolId, key);
      subjectIds.set(key.toLowerCase(), id);
      return id;
    };
    for (const [className, info] of Object.entries(meta.cls || {})) {
      const classId = newId();
      insertClass.run(classId, schoolId, className);
      classIds.set(className.toLowerCase(), classId);
      for (const subjectName of (info && info.subjects) || []) {
        const subjectId = ensureSubject(subjectName);
        if (subjectId) insertClassSubject.run(schoolId, classId, subjectId);
      }
    }
    const classIdOf = (className) => classIds.get(String(className || "").trim().toLowerCase()) || null;

    for (const pupil of meta.pupils || []) {
      if (!pupil || !pupil.id || !pupil.name) continue;
      insertPupil.run(schoolId, String(pupil.id), String(pupil.name), classIdOf(pupil.cls), textOrNull(pupil.sex), textOrNull(pupil.dob), textOrNull(pupil.ph));
    }
    for (const teacher of meta.tch || []) {
      const staffId = newId();
      const teacherName = String(teacher && teacher.n || "").trim();
      insertStaff.run(schoolId, staffId, teacherName);
      for (const className of splitList(teacher.cl)) {
        const classId = classIdOf(className);
        if (classId) insertStaffClass.run(schoolId, staffId, classId);
      }
      for (const subjectName of splitList(teacher.s)) {
        const subjectId = ensureSubject(subjectName);
        if (subjectId) insertStaffSubject.run(schoolId, staffId, subjectId);
      }
      const plain = teacher && teacher.c;
      if (plain) {
        const salt = randomBytes(16).toString("hex");
        insertCred.run(schoolId, "staff", staffId, salt, hashCode(plain, salt));
      }
    }
    (meta.grades || []).forEach((band, sort) => {
      insertGrade.run(schoolId, Number(band.min) || 0, textOrNull(band.g), textOrNull(band.r), sort);
    });
    for (const [key, value] of Object.entries(meta.cm || {})) {
      if (!value || typeof value !== "object") continue;
      const bar = String(key).indexOf("|");
      if (bar < 1) continue;
      const session = String(key).slice(0, bar);
      const term = String(key).slice(bar + 1);
      for (const [pupilId, note] of Object.entries(value)) {
        if (typeof note !== "string" || !note.trim()) continue;
        if (!pupilExists.get(schoolId, pupilId)) continue;
        insertNote.run(schoolId, pupilId, session, term, note.trim());
      }
    }
    for (const file of schoolFiles) {
      if (file.key.startsWith("sc/")) importScore(file.text, schoolId, classIdOf, ensureSubject, pupilExists, insertScore);
      else if (file.key.startsWith("att/")) importAttendance(file, schoolId, classIdOf, pupilExists, insertAttendance, insertNotice);
      else if (file.key.startsWith("lp/")) importPlan(file.text, schoolId, insertPlan, insertComment);
    }
    for (const row of fileRows) insertFile.run(...row);
    const biz = parseJson(byKey.get("biz")) || {};
    const bank = parseJson(byKey.get("bank")) || {};
    insertOperator.run(
      textOrNull(biz.name), textOrNull(biz.email), textOrNull(biz.phone), textOrNull(biz.address),
      textOrNull(bank.name), textOrNull(bank.no), textOrNull(bank.acct)
    );
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
  const counts = db.prepare(`SELECT
    (SELECT COUNT(*) FROM pupils) AS pupils,
    (SELECT COUNT(*) FROM classes) AS classes,
    (SELECT COUNT(*) FROM staff) AS staff,
    (SELECT COUNT(*) FROM scores) AS scores,
    (SELECT COUNT(*) FROM attendance) AS attendance
  `).get();
  db.exec("VACUUM");
  console.log(`Imported ${name}: ${counts.pupils} pupils, ${counts.classes} classes, ${counts.staff} staff, ${counts.scores} scores, ${counts.attendance} attendance`);
}

function importScore(text, schoolId, classIdOf, ensureSubject, pupilExists, insertScore) {
  const doc = parseJson(text);
  if (!doc || !doc.k || !doc.s) return;
  const bar = String(doc.k).indexOf("|");
  if (bar < 1) return;
  const session = String(doc.k).slice(0, bar);
  const term = String(doc.k).slice(bar + 1);
  const classId = classIdOf(doc.cls);
  const subjectId = ensureSubject(doc.s);
  if (!subjectId) return;
  const components = ["ca1", "ca2", "exam"];
  for (const [pupilId, marks] of Object.entries(doc.d || {})) {
    if (!pupilExists.get(schoolId, pupilId) || !Array.isArray(marks)) continue;
    marks.slice(0, 3).forEach((value, index) => {
      const stored = markValue(value);
      if (stored) insertScore.run(schoolId, pupilId, subjectId, classId, session, term, components[index], stored);
    });
  }
}

function importAttendance(file, schoolId, classIdOf, pupilExists, insertAttendance, insertNotice) {
  const doc = parseJson(file.text);
  if (!doc || !doc.r) return;
  const parts = String(file.key).split("/");
  const day = parts[1];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || "")) return;
  const classId = classIdOf(doc.c || parts.slice(2).join("/"));
  for (const [key, row] of Object.entries(doc.r)) {
    const match = /^in\|([ps]):(.+)$/.exec(key);
    if (!match || !row || row.e === "nopupil" || row.x) continue;
    if (!row.t && !row.ts) continue;
    const kind = match[1] === "s" ? "staff" : "pupil";
    const personId = match[2];
    const alerted = row.a ? 1 : 0;
    insertAttendance.run(schoolId, kind, personId, day, classId, timeText(row.ts || row.t), alerted);
    if (alerted && kind === "pupil") insertNotice.run(schoolId, personId, day);
  }
}

function importPlan(text, schoolId, insertPlan, insertComment) {
  const plan = parseJson(text);
  if (!plan || typeof plan !== "object") return;
  const status = plan.status === "pending" || plan.status === "approved" ? plan.status : "draft";
  const id = String(plan.id || newId());
  const duration = Number(plan.dur);
  insertPlan.run(
    id, schoolId, textOrNull(plan.own), textOrNull(plan.cls), textOrNull(plan.subject), textOrNull(plan.topic),
    textOrNull(plan.term), plan.week == null ? null : String(plan.week), textOrNull(plan.date),
    Number.isFinite(duration) ? duration : null, status,
    JSON.stringify(plan.f || {}),
    timeText(plan.at), timeText(plan.rev || plan.at)
  );
  for (const comment of plan.comments || []) {
    const body = typeof comment.t === "string" ? comment.t : typeof comment.body === "string" ? comment.body : "";
    if (!body.trim()) continue;
    insertComment.run(String(comment.id || newId()), id, textOrNull(comment.by || comment.author), body.trim(), timeText(comment.at));
  }
}

function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function textOrNull(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function intOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

function splitList(value) {
  return String(value || "").split(",").map((part) => part.trim()).filter(Boolean);
}
