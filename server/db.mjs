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
  first_name TEXT,
  middle_name TEXT,
  last_name TEXT,
  name TEXT NOT NULL,
  class_id TEXT REFERENCES classes(id),
  sex TEXT,
  dob TEXT,
  parent_phone TEXT,
  card_no TEXT,
  email TEXT,
  PRIMARY KEY (school_id, id),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE TABLE staff (
  school_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  position TEXT,
  card_no TEXT,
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
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'staff', 'pupil')),
  subject_id TEXT NOT NULL,
  created_at TEXT,
  last_seen_at TEXT
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id TEXT,
  actor_role TEXT,
  actor_id TEXT,
  actor_name TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'success',
  detail TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_school_time ON audit_log (school_id, created_at DESC, id DESC);
CREATE TABLE attendance_sync (
  school_id TEXT NOT NULL REFERENCES schools(id),
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  person_key TEXT NOT NULL,
  class_name TEXT,
  rec TEXT,
  ts INTEGER,
  PRIMARY KEY (school_id, day, kind, person_key)
);
CREATE TABLE billing_state (
  school_id TEXT PRIMARY KEY REFERENCES schools(id),
  data TEXT NOT NULL,
  updated_at TEXT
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
  "audit_log", "sessions", "attendance_sync", "billing_state",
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

// Shared login/password normalisation. Card numbers keep their original case and
// symbols when stored; only the lookup and password hash use normal forms.
function normalizePassword(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function surnameOf(name) {
  const parts = String(name == null ? "" : name).trim().split(/\s+/).filter(Boolean);
  return parts.length ? normalizePassword(parts[parts.length - 1]) : "";
}

function splitNameParts(name) {
  const parts = String(name == null ? "" : name).trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first: parts[0] || "", middle: "", last: "" };
  if (parts.length === 2) return { first: parts[0], middle: "", last: parts[1] };
  return { first: parts[0], middle: parts.slice(1, -1).join(" "), last: parts[parts.length - 1] };
}

function firstText(...values) {
  for (const value of values) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

function truthyFlag(value) {
  return value === true || value === 1 || value === "1" || value === "true";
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

export function openDatabase({ dbPath, dataDir, exportPath, onAudit }) {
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

  // Older database files predate card numbers; add the columns in place so
  // existing school data is not lost.
  const tableColumns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
  for (const table of ["pupils", "staff"]) {
    const names = tableColumns(table);
    if (names.length && !names.includes("card_no")) db.exec(`ALTER TABLE ${table} ADD COLUMN card_no TEXT`);
  }
  const pupilCols = tableColumns("pupils");
  if (pupilCols.length && !pupilCols.includes("email")) db.exec("ALTER TABLE pupils ADD COLUMN email TEXT");
  for (const col of ["first_name", "middle_name", "last_name"]) {
    if (pupilCols.length && !pupilCols.includes(col)) db.exec(`ALTER TABLE pupils ADD COLUMN ${col} TEXT`);
  }
  const sessionCols = tableColumns("sessions");
  if (sessionCols.length && !sessionCols.includes("last_seen_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN last_seen_at TEXT");
  }

  // Newer tables are added in place on existing databases too.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      school_id TEXT NOT NULL REFERENCES schools(id),
      role TEXT NOT NULL CHECK (role IN ('admin', 'staff', 'pupil')),
      subject_id TEXT NOT NULL,
      created_at TEXT,
      last_seen_at TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      school_id TEXT,
      actor_role TEXT,
      actor_id TEXT,
      actor_name TEXT,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'success',
      detail TEXT,
      ip TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_school_time ON audit_log (school_id, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS attendance_sync (
      school_id TEXT NOT NULL REFERENCES schools(id),
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      person_key TEXT NOT NULL,
      class_name TEXT,
      rec TEXT,
      ts INTEGER,
      PRIMARY KEY (school_id, day, kind, person_key)
    );
    CREATE TABLE IF NOT EXISTS billing_state (
      school_id TEXT PRIMARY KEY REFERENCES schools(id),
      data TEXT NOT NULL,
      updated_at TEXT
    );
  `);

  const pupils = db.prepare("SELECT COUNT(*) AS n FROM pupils").get().n;
  if (pupils === 0) importExport(db, dataDir, exportPath, admin);

  const stmt = {
    schools: db.prepare("SELECT id, name FROM schools ORDER BY name"),
    schoolById: db.prepare("SELECT * FROM schools WHERE id = ?"),
    schoolByName: db.prepare("SELECT * FROM schools WHERE lower(name) = lower(?)"),
    cred: db.prepare("SELECT salt, code_hash FROM credentials WHERE school_id = ? AND role = ? AND subject_id = ?"),
    saveCred: db.prepare(`INSERT INTO credentials (school_id, role, subject_id, salt, code_hash)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (school_id, role, subject_id)
      DO UPDATE SET salt = excluded.salt, code_hash = excluded.code_hash`),
    deleteCred: db.prepare("DELETE FROM credentials WHERE school_id = ? AND role = ? AND subject_id = ?"),
    insertSession: db.prepare("INSERT INTO sessions (token, school_id, role, subject_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)"),
    sessionByToken: db.prepare("SELECT token, school_id, role, subject_id, created_at, last_seen_at FROM sessions WHERE token = ?"),
    touchSession: db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token = ?"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE token = ?"),
    insertAudit: db.prepare(`INSERT INTO audit_log
      (school_id, actor_role, actor_id, actor_name, action, outcome, detail, ip, user_agent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    listAudit: db.prepare(`SELECT id, school_id, actor_role, actor_id, actor_name, action, outcome, detail, ip, user_agent, created_at
      FROM audit_log WHERE school_id = ? OR school_id IS NULL ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`),
    countAudit: db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE school_id = ? OR school_id IS NULL"),
    staffSubjectNames: db.prepare(`SELECT s.name FROM staff_subjects ss
      JOIN subjects s ON s.id = ss.subject_id AND s.school_id = ss.school_id
      WHERE ss.school_id = ? AND ss.staff_id = ? ORDER BY s.name`),
    attendanceSyncListDay: db.prepare("SELECT day, kind, person_key, class_name, rec, ts FROM attendance_sync WHERE school_id = ? AND day = ?"),
    attendanceSyncListPerson: db.prepare("SELECT day, kind, person_key, class_name, rec, ts FROM attendance_sync WHERE school_id = ? AND person_key = ? ORDER BY day"),
    attendanceSyncListAllPerson: db.prepare("SELECT day, kind, person_key, class_name, rec, ts FROM attendance_sync WHERE school_id = ? AND person_key = ? ORDER BY day, kind"),
    upsertAttendanceSync: db.prepare(`INSERT INTO attendance_sync (school_id, day, kind, person_key, class_name, rec, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (school_id, day, kind, person_key)
      DO UPDATE SET class_name = excluded.class_name, rec = excluded.rec, ts = excluded.ts
      WHERE excluded.ts >= COALESCE(attendance_sync.ts, 0)`),
    billingGet: db.prepare("SELECT data, updated_at FROM billing_state WHERE school_id = ?"),
    billingPut: db.prepare(`INSERT INTO billing_state (school_id, data, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (school_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    schoolPupilRows: db.prepare(`SELECT p.id, p.name, p.card_no, p.sex, p.dob, p.parent_phone, c.name AS cls, c.id AS class_id
      FROM pupils p LEFT JOIN classes c ON c.id = p.class_id AND c.school_id = p.school_id
      WHERE p.school_id = ? ORDER BY p.name`),
    schoolClassLinks: db.prepare(`SELECT c.name AS class_name, s.name AS subject_name
      FROM class_subjects cs JOIN classes c ON c.id = cs.class_id JOIN subjects s ON s.id = cs.subject_id
      WHERE cs.school_id = ? ORDER BY c.name, s.name`),
    staffName: db.prepare("SELECT name FROM staff WHERE school_id = ? AND id = ?"),
    pupilName: db.prepare("SELECT name FROM pupils WHERE school_id = ? AND id = ?"),
    operator: db.prepare("SELECT business_name, email, phone, address, bank_name, account_number, account_name FROM operator WHERE id = 'operator'"),
    setLocation: db.prepare("UPDATE schools SET lat = ?, lng = ? WHERE id = ?"),
    pupil: db.prepare("SELECT id, class_id FROM pupils WHERE school_id = ? AND id = ?"),
    staff: db.prepare("SELECT id FROM staff WHERE school_id = ? AND id = ?"),
    pupilFull: db.prepare("SELECT * FROM pupils WHERE school_id = ? AND id = ?"),
    staffFull: db.prepare("SELECT * FROM staff WHERE school_id = ? AND id = ?"),
    pupilCards: db.prepare("SELECT id, name, card_no FROM pupils WHERE school_id = ?"),
    staffCards: db.prepare("SELECT id, name, card_no FROM staff WHERE school_id = ?"),
    pupilAuthById: db.prepare("SELECT id, name, card_no FROM pupils WHERE school_id = ? AND id = ?"),
    staffAuthById: db.prepare("SELECT id, name, card_no FROM staff WHERE school_id = ? AND id = ?"),
    pupilCardOther: db.prepare("SELECT id, name FROM pupils WHERE school_id = ? AND lower(trim(card_no)) = lower(?) AND id <> ? LIMIT 1"),
    staffCardOther: db.prepare("SELECT id, name FROM staff WHERE school_id = ? AND lower(trim(card_no)) = lower(?) AND id <> ? LIMIT 1"),
    insertPupilRow: db.prepare("INSERT INTO pupils (school_id, id, name, first_name, middle_name, last_name, class_id, sex, dob, parent_phone, card_no, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
    updatePupilRow: db.prepare("UPDATE pupils SET name = ?, first_name = ?, middle_name = ?, last_name = ?, class_id = ?, sex = ?, dob = ?, parent_phone = ?, card_no = ?, email = ? WHERE school_id = ? AND id = ?"),
    insertStaffRow: db.prepare("INSERT INTO staff (school_id, id, name, phone, position, card_no) VALUES (?, ?, ?, ?, ?, ?)"),
    updateStaffRow: db.prepare("UPDATE staff SET name = ?, phone = ?, position = ?, card_no = ? WHERE school_id = ? AND id = ?"),
    deletePupilScores: db.prepare("DELETE FROM scores WHERE school_id = ? AND pupil_id = ?"),
    deletePupilNotes: db.prepare("DELETE FROM term_notes WHERE school_id = ? AND pupil_id = ?"),
    deletePupilNotices: db.prepare("DELETE FROM notification_sends WHERE school_id = ? AND pupil_id = ?"),
    deletePupilAttendance: db.prepare("DELETE FROM attendance WHERE school_id = ? AND person_kind = 'pupil' AND person_id = ?"),
    deletePupilRow: db.prepare("DELETE FROM pupils WHERE school_id = ? AND id = ?"),
    deleteStaffClasses: db.prepare("DELETE FROM staff_classes WHERE school_id = ? AND staff_id = ?"),
    deleteStaffSubjects: db.prepare("DELETE FROM staff_subjects WHERE school_id = ? AND staff_id = ?"),
    deleteStaffAttendance: db.prepare("DELETE FROM attendance WHERE school_id = ? AND person_kind = 'staff' AND person_id = ?"),
    deleteStaffRow: db.prepare("DELETE FROM staff WHERE school_id = ? AND id = ?"),
    deleteFilesFor: db.prepare("DELETE FROM files WHERE school_id = ? AND owner_kind = ? AND owner_id = ?"),
    insertStaffClass: db.prepare("INSERT OR IGNORE INTO staff_classes (school_id, staff_id, class_id) VALUES (?, ?, ?)"),
    insertStaffSubject: db.prepare("INSERT OR IGNORE INTO staff_subjects (school_id, staff_id, subject_id) VALUES (?, ?, ?)"),
    staffClassNames: db.prepare(`SELECT c.name FROM staff_classes sc
      JOIN classes c ON c.id = sc.class_id AND c.school_id = sc.school_id
      WHERE sc.school_id = ? AND sc.staff_id = ? ORDER BY c.name`),
    subjectByName: db.prepare("SELECT id FROM subjects WHERE school_id = ? AND lower(name) = lower(?)"),
    insertSubject: db.prepare("INSERT INTO subjects (id, school_id, name) VALUES (?, ?, ?)"),
    classByName: db.prepare("SELECT id, name FROM classes WHERE school_id = ? AND lower(trim(name)) = lower(?) LIMIT 1"),
    classById: db.prepare("SELECT id, name FROM classes WHERE school_id = ? AND id = ?"),
    insertClass: db.prepare("INSERT INTO classes (id, school_id, name) VALUES (?, ?, ?)"),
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
    // Existing apps can continue sending the admin code; staff/pupil apps send
    // the session token issued at login so no password is kept on the device.
    const tokenValue = body && (body.token || body.session || body.session_token);
    if (tokenValue) {
      const fromSession = sessionUserFromToken(tokenValue);
      if (fromSession) return fromSession;
    }
    const role = body && body.role;
    if (!role) {
      // Legacy code-only admin login (used by the standalone Results screen).
      // Staff/parent login must name its role so a pupil credential can never
      // fall through into an admin or staff session.
      const school = findSchool(body.s || body.school || "");
      const admin = school ? stmt.cred.get(school.id, "admin", "") : null;
      const ok = admin && codeMatches(body.code, admin.salt, admin.code_hash);
      if (!ok) {
        codeMatches(body.code, DUMMY_SALT, DUMMY_HASH);
        return null;
      }
      return { schoolId: school.id, schoolName: school.name, role: "admin", subjectId: "", name: school.name, paidUntil: school.paid_until || "" };
    }
    if (role === "admin") {
      // Admin save bodies also carry a pupil/staff `name`, so school/school id
      // fields win over `name` when they are present.
      let schoolRef = "";
      if (body.school != null && String(body.school).trim()) schoolRef = body.school;
      else if (body.sid != null && String(body.sid).trim()) schoolRef = body.sid;
      else if (body.s != null) schoolRef = body.s;
      else schoolRef = body.name || "";
      const school = findSchool(schoolRef);
      const admin = school ? stmt.cred.get(school.id, "admin", "") : null;
      const ok = admin && codeMatches(body.code, admin.salt, admin.code_hash);
      if (!school || !admin || !ok) {
        if (!ok) codeMatches(body.code, DUMMY_SALT, DUMMY_HASH);
        return null;
      }
      return { schoolId: school.id, schoolName: school.name, role: "admin", subjectId: "", name: school.name, paidUntil: school.paid_until || "" };
    }
    if (role !== "staff" && role !== "pupil") {
      codeMatches(body.password != null ? body.password : body.code, DUMMY_SALT, DUMMY_HASH);
      return null;
    }
    const school = findSchool(body.school || body.s || "");
    const identifier = firstText(body.person, body.id, body.card_no, body.identifier, body.person_id, body.staff_id, body.pupil_id);
    const rawPassword = body.password != null ? body.password : (body.code != null ? body.code : "");
    const password = normalizePassword(rawPassword);
    if (!school || !identifier || !password) {
      codeMatches(rawPassword, DUMMY_SALT, DUMMY_HASH);
      return null;
    }
    // The requested role picks exactly one table: role:'pupil' can never match
    // a staff or admin row, and vice versa. Card text keeps its case and symbols;
    // an exact trimmed match wins, then a Unicode-aware case-insensitive match.
    const cards = role === "staff" ? stmt.staffCards.all(school.id) : stmt.pupilCards.all(school.id);
    const wantedCard = identifier.toLowerCase();
    const cardText = (row) => String(row.card_no == null ? "" : row.card_no).trim();
    const byCard = cards.find((row) => cardText(row) === identifier)
      || cards.find((row) => {
        const card = cardText(row);
        return card && card.toLowerCase() === wantedCard;
      }) || null;
    // Internal id lookup is only a fallback for old rows that have no card_no.
    const person = byCard || (role === "staff"
      ? stmt.staffAuthById.get(school.id, identifier)
      : stmt.pupilAuthById.get(school.id, identifier));
    if (!person) {
      codeMatches(rawPassword, DUMMY_SALT, DUMMY_HASH);
      return null;
    }
    const result = { schoolId: school.id, schoolName: school.name, role, subjectId: person.id, name: person.name, paidUntil: school.paid_until || "" };
    const cred = stmt.cred.get(school.id, role, person.id);
    if (!cred) {
      // Imported/older rows have no credential yet. Only the published default
      // (surname, normalised) may create one; anything else still spends a scrypt.
      if (password !== surnameOf(person.name)) {
        codeMatches(rawPassword, DUMMY_SALT, DUMMY_HASH);
        return null;
      }
      const salt = randomBytes(16).toString("hex");
      stmt.saveCred.run(school.id, role, person.id, salt, hashCode(password, salt));
      return result;
    }
    const exact = String(rawPassword == null ? "" : rawPassword);
    // Accept both the exact typed password and its trimmed/lowercase form for
    // hashes created before normalisation was made consistent.
    let matched = codeMatches(exact, cred.salt, cred.code_hash);
    if (!matched && password !== exact) matched = codeMatches(password, cred.salt, cred.code_hash);
    return matched ? result : null;
  }

  function sessionUserFromToken(token) {
    const value = String(token == null ? "" : token).trim();
    if (!value) return null;
    const row = stmt.sessionByToken.get(value);
    if (!row) return null;
    const school = stmt.schoolById.get(row.school_id);
    if (!school) return null;
    let name = school.name;
    if (row.role === "staff") {
      const person = stmt.staffFull.get(row.school_id, row.subject_id);
      if (!person) return null;
      name = person.name;
    } else if (row.role === "pupil") {
      const person = stmt.pupilFull.get(row.school_id, row.subject_id);
      if (!person) return null;
      name = person.name;
    }
    const now = Date.now();
    const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    if (!seen || now - seen > 60000) {
      stmt.touchSession.run(new Date(now).toISOString(), value);
    }
    return {
      schoolId: school.id,
      schoolName: school.name,
      role: row.role,
      subjectId: row.role === "admin" ? "" : row.subject_id,
      name,
      paidUntil: school.paid_until || "",
      token: value,
    };
  }

  function createSession(user) {
    const token = randomBytes(24).toString("hex");
    const at = new Date().toISOString();
    stmt.insertSession.run(token, user.schoolId, user.role, user.subjectId || "", at, at);
    return token;
  }

  function logAudit(entry) {
    const e = entry || {};
    let detail = e.detail;
    if (detail != null && typeof detail !== "string") {
      try { detail = JSON.stringify(detail); } catch { detail = String(detail); }
    }
    const createdAt = e.createdAt || new Date().toISOString();
    stmt.insertAudit.run(
      e.schoolId == null ? null : String(e.schoolId),
      e.actorRole == null ? null : String(e.actorRole),
      e.actorId == null ? null : String(e.actorId),
      e.actorName == null ? null : String(e.actorName),
      String(e.action || "unknown"),
      String(e.outcome || "success"),
      detail == null ? null : String(detail).slice(0, 4000),
      e.ip == null ? null : String(e.ip).slice(0, 200),
      e.userAgent == null ? null : String(e.userAgent).slice(0, 500),
      createdAt,
    );
    if (typeof onAudit === "function") {
      try {
        onAudit({
          createdAt,
          schoolId: e.schoolId == null ? null : String(e.schoolId),
          actorRole: e.actorRole == null ? null : String(e.actorRole),
          actorId: e.actorId == null ? null : String(e.actorId),
          action: String(e.action || "unknown"),
          outcome: String(e.outcome || "success"),
          detail: detail == null ? null : String(detail).slice(0, 4000),
          ip: e.ip == null ? null : String(e.ip).slice(0, 200),
          userAgent: e.userAgent == null ? null : String(e.userAgent).slice(0, 500),
        });
      } catch {}
    }
    return { ok: true };
  }

  function logLoginFailure(body, meta) {
    const role = String((body && body.role) || "");
    let schoolRef = "";
    if (role === "admin") {
      schoolRef = firstText(
        body && body.school,
        body && body.sid,
        body && body.s,
        body && body.name,
      );
    } else {
      schoolRef = firstText(body && body.school, body && body.s);
    }
    const school = findSchool(schoolRef);
    const person = role === "staff" || role === "pupil"
      ? firstText(
        body && body.person,
        body && body.id,
        body && body.card_no,
        body && body.identifier,
        body && body.person_id,
        body && body.staff_id,
        body && body.pupil_id,
      )
      : "";
    logAudit({
      schoolId: school ? school.id : (schoolRef || null),
      actorRole: role || "unknown",
      actorId: person,
      actorName: "",
      action: "login",
      outcome: "failed",
      detail: {
        role: role || "unknown",
        school: school ? school.name : schoolRef,
        identifier: person || undefined,
        reason: "invalid_credentials",
      },
      ip: meta && meta.ip,
      userAgent: meta && meta.userAgent,
    });
    return { ok: true };
  }

  function auditList(user, body) {
    if (!user || user.role !== "admin") {
      return { status: 403, body: { error: "Only the admin can read the activity log" } };
    }
    const limit = Math.max(1, Math.min(500, Number(body && body.limit) || 100));
    const offset = Math.max(0, Number(body && body.offset) || 0);
    const rows = stmt.listAudit.all(user.schoolId, limit, offset).map((row) => {
      let detail = null;
      if (row.detail) {
        try { detail = JSON.parse(row.detail); } catch { detail = row.detail; }
      }
      return {
        id: row.id,
        role: row.actor_role || "",
        actor_id: row.actor_id || "",
        actor_name: row.actor_name || "",
        action: row.action,
        outcome: row.outcome,
        detail,
        ip: row.ip || "",
        user_agent: row.user_agent || "",
        created_at: row.created_at,
      };
    });
    const total = stmt.countAudit.get(user.schoolId).n;
    return { status: 200, body: { logs: rows, total, limit, offset } };
  }

  function activeSessions(user) {
    if (!user || user.role !== "admin") {
      return { status: 403, body: { error: "Only the admin can view active sessions" } };
    }
    const rows = db.prepare(`SELECT s.token, s.role, s.subject_id, s.created_at, s.last_seen_at,
      CASE WHEN s.role = 'staff' THEN st.name WHEN s.role = 'pupil' THEN p.name ELSE sc.name END AS person_name
      FROM sessions s
      JOIN schools sc ON sc.id = s.school_id
      LEFT JOIN staff st ON st.school_id = s.school_id AND st.id = s.subject_id
      LEFT JOIN pupils p ON p.school_id = s.school_id AND p.id = s.subject_id
      WHERE s.school_id = ?
      ORDER BY COALESCE(s.last_seen_at, s.created_at) DESC LIMIT 100`).all(user.schoolId);
    return {
      status: 200,
      body: {
        sessions: rows.map((row) => ({
          id: String(row.token).slice(0, 8) + "…",
          role: row.role,
          subject_id: row.subject_id || "",
          name: row.person_name || "",
          created_at: row.created_at || "",
          last_seen_at: row.last_seen_at || row.created_at || "",
        })),
      },
    };
  }

  function ensureClass(schoolId, value) {
    const name = String(value == null ? "" : value).trim();
    if (!name) return null;
    const found = stmt.classByName.get(schoolId, name);
    if (found) return { id: found.id, name: found.name };
    const id = newId();
    stmt.insertClass.run(id, schoolId, name);
    return { id, name };
  }

  function ensureSubject(schoolId, value) {
    const name = String(value == null ? "" : value).trim();
    if (!name) return null;
    const found = stmt.subjectByName.get(schoolId, name);
    if (found) return { id: found.id, name };
    const id = newId();
    stmt.insertSubject.run(id, schoolId, name);
    return { id, name };
  }

  function setPersonCredential(schoolId, role, subjectId, name, body, isNew) {
    const suppliedRaw = body.password != null ? String(body.password) : "";
    const supplied = suppliedRaw.trim() ? suppliedRaw : "";
    const existing = stmt.cred.get(schoolId, role, subjectId);
    // On creation the credential is always written. On edit keep the old password
    // unless the admin explicitly resets it (or supplies a new one).
    if (!isNew && existing && !truthyFlag(body.reset_password) && !supplied) return;
    const target = supplied || surnameOf(name);
    const normalized = normalizePassword(target);
    if (!normalized) return;
    const salt = randomBytes(16).toString("hex");
    stmt.saveCred.run(schoolId, role, subjectId, salt, hashCode(normalized, salt));
  }

  function adminSavePupil(user, body) {
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can save pupils" } };
    let name = String(body.name == null ? "" : body.name).trim();
    let first = firstText(body.first_name, body.first, body.firstName);
    let middle = firstText(body.middle_name, body.middle, body.middleName);
    let last = firstText(body.last_name, body.last, body.lastName);
    if (!first && !middle && !last) {
      const parts = splitNameParts(name);
      first = parts.first; middle = parts.middle; last = parts.last;
    } else if (!name) {
      name = [first, middle, last].filter(Boolean).join(" ");
    }
    if (!name) return { status: 400, body: { error: "Pupil name is required" } };
    const cardNo = String(body.card_no == null ? "" : body.card_no).trim();
    if (!cardNo) return { status: 400, body: { error: "Card number is required" } };
    const rawId = body.id != null ? String(body.id).trim() : "";
    const id = rawId || newId();
    const current = stmt.pupilFull.get(user.schoolId, id) || null;
    return tx(() => {
      const wanted = cardNo.toLowerCase();
      const duplicate = stmt.pupilCards.all(user.schoolId).find((row) =>
        row.id !== id && String(row.card_no == null ? "" : row.card_no).trim().toLowerCase() === wanted);
      if (duplicate) return { status: 409, body: { error: `Card number is already used by ${duplicate.name || "another pupil"}` } };
      let classInfo = null;
      if (body.class_id != null && String(body.class_id).trim() !== "") {
        const found = stmt.classById.get(user.schoolId, String(body.class_id).trim());
        if (!found) return { status: 400, body: { error: "Class not found" } };
        classInfo = { id: found.id, name: found.name };
      } else {
        const clsName = body.cls != null ? body.cls : (body.class_name != null ? body.class_name : "");
        if (!String(clsName == null ? "" : clsName).trim()) return { status: 400, body: { error: "Class is required" } };
        classInfo = ensureClass(user.schoolId, clsName);
      }
      const sex = body.sex !== undefined ? textOrNull(body.sex) : (current ? current.sex : null);
      const dob = body.dob !== undefined ? textOrNull(body.dob) : (current ? current.dob : null);
      const phInput = body.ph !== undefined ? body.ph : body.parent_phone;
      const ph = phInput !== undefined ? textOrNull(phInput) : (current ? current.parent_phone : null);
      const emailInput = body.email !== undefined ? body.email : body.email_address;
      const email = emailInput !== undefined ? textOrNull(emailInput) : (current ? current.email : null);
      if (current) {
        stmt.updatePupilRow.run(name, first, middle, last, classInfo.id, sex, dob, ph, cardNo, email, user.schoolId, id);
      } else {
        stmt.insertPupilRow.run(user.schoolId, id, name, first, middle, last, classInfo.id, sex, dob, ph, cardNo, email);
      }
      setPersonCredential(user.schoolId, "pupil", id, name, body, !current);
      return { status: 200, body: { ok: true, pupil: { id, name, first_name: first, middle_name: middle, last_name: last, card_no: cardNo, cls: classInfo.name } } };
    });
  }

  function adminSaveStaff(user, body) {
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can save staff" } };
    const name = String(body.name == null ? "" : body.name).trim();
    if (!name) return { status: 400, body: { error: "Staff name is required" } };
    const cardNo = String(body.card_no == null ? "" : body.card_no).trim();
    if (!cardNo) return { status: 400, body: { error: "Card number is required" } };
    const rawId = body.id != null ? String(body.id).trim() : "";
    const id = rawId || newId();
    const current = stmt.staffFull.get(user.schoolId, id) || null;
    return tx(() => {
      const wanted = cardNo.toLowerCase();
      const duplicate = stmt.staffCards.all(user.schoolId).find((row) =>
        row.id !== id && String(row.card_no == null ? "" : row.card_no).trim().toLowerCase() === wanted);
      if (duplicate) return { status: 409, body: { error: `Card number is already used by ${duplicate.name || "another staff member"}` } };
      const phone = body.phone !== undefined ? textOrNull(body.phone) : (current ? current.phone : null);
      const position = body.position !== undefined ? textOrNull(body.position) : (current ? current.position : null);
      if (current) {
        stmt.updateStaffRow.run(name, phone, position, cardNo, user.schoolId, id);
      } else {
        stmt.insertStaffRow.run(user.schoolId, id, name, phone, position, cardNo);
      }
      stmt.deleteStaffClasses.run(user.schoolId, id);
      stmt.deleteStaffSubjects.run(user.schoolId, id);
      for (const className of splitList(body.cls)) {
        const classInfo = ensureClass(user.schoolId, className);
        if (classInfo) stmt.insertStaffClass.run(user.schoolId, id, classInfo.id);
      }
      for (const subjectName of splitList(body.s)) {
        const subjectInfo = ensureSubject(user.schoolId, subjectName);
        if (subjectInfo) stmt.insertStaffSubject.run(user.schoolId, id, subjectInfo.id);
      }
      setPersonCredential(user.schoolId, "staff", id, name, body, !current);
      return { status: 200, body: { ok: true, staff: { id, name, card_no: cardNo } } };
    });
  }

  function adminDeletePupil(user, body) {
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can delete pupils" } };
    const id = firstText(body && body.id, body && body.pupil_id);
    if (!id) return { status: 400, body: { error: "Pupil id is required" } };
    if (!stmt.pupil.get(user.schoolId, id)) return { status: 404, body: { error: "Pupil not found" } };
    tx(() => {
      stmt.deletePupilScores.run(user.schoolId, id);
      stmt.deletePupilNotes.run(user.schoolId, id);
      stmt.deletePupilNotices.run(user.schoolId, id);
      stmt.deletePupilAttendance.run(user.schoolId, id);
      stmt.deleteFilesFor.run(user.schoolId, "pupil", id);
      stmt.deleteCred.run(user.schoolId, "pupil", id);
      stmt.deletePupilRow.run(user.schoolId, id);
    });
    return { status: 200, body: { ok: true } };
  }

  function adminDeleteStaff(user, body) {
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can delete staff" } };
    const id = firstText(body && body.id, body && body.staff_id);
    if (!id) return { status: 400, body: { error: "Staff id is required" } };
    if (!stmt.staff.get(user.schoolId, id)) return { status: 404, body: { error: "Staff not found" } };
    tx(() => {
      stmt.deleteStaffClasses.run(user.schoolId, id);
      stmt.deleteStaffSubjects.run(user.schoolId, id);
      stmt.deleteStaffAttendance.run(user.schoolId, id);
      stmt.deleteFilesFor.run(user.schoolId, "staff", id);
      stmt.deleteCred.run(user.schoolId, "staff", id);
      stmt.deleteStaffRow.run(user.schoolId, id);
    });
    return { status: 200, body: { ok: true } };
  }

  function schoolNameOf(user) {
    const school = user && stmt.schoolById.get(user.schoolId);
    return school && school.name ? String(school.name) : "";
  }

  function stampSchoolName(state, name) {
    if (!state || typeof state !== "object" || !name) return state;
    if (!state.set || typeof state.set !== "object") state.set = {};
    state.set.school = name;
    return state;
  }

  function billingPupils(user) {
    if (!user || (user.role !== "admin" && user.role !== "staff")) {
      return { status: 403, body: { error: "Only the admin or staff can read pupils" } };
    }
    const allowed = user.role === "staff" ? new Set(staffClassNames(user).map((name) => String(name).toLowerCase())) : null;
    let classes = db.prepare("SELECT name FROM classes WHERE school_id = ? ORDER BY name")
      .all(user.schoolId).map((row) => row.name);
    let pupils = db.prepare(`SELECT p.id, p.name, p.first_name, p.middle_name, p.last_name, p.card_no, p.sex, p.dob, p.parent_phone, p.email, c.name AS cls
      FROM pupils p
      LEFT JOIN classes c ON c.id = p.class_id AND c.school_id = p.school_id
      WHERE p.school_id = ?
      ORDER BY p.name`).all(user.schoolId).map((row) => ({
      id: row.id,
      name: row.name,
      first_name: row.first_name || "",
      middle_name: row.middle_name || "",
      last_name: row.last_name || "",
      cls: row.cls || "",
      card_no: String(row.card_no == null ? "" : row.card_no).trim(),
      sex: row.sex || "",
      dob: row.dob || "",
      ph: row.parent_phone || "",
      email: row.email || "",
    }));
    if (allowed) {
      classes = classes.filter((name) => allowed.has(String(name).toLowerCase()));
      pupils = pupils.filter((pupil) => allowed.has(String(pupil.cls || "").toLowerCase()));
    }
    return { status: 200, body: { classes, pupils, school: schoolNameOf(user) } };
  }

  function staffClassNames(user) {
    if (!user || user.role !== "staff") return [];
    return stmt.staffClassNames.all(user.schoolId, user.subjectId).map((row) => row.name);
  }

  function staffAssignments(user) {
    if (!user || user.role !== "staff") return { classes: [], subjects: [] };
    return {
      classes: stmt.staffClassNames.all(user.schoolId, user.subjectId).map((row) => row.name),
      subjects: stmt.staffSubjectNames.all(user.schoolId, user.subjectId).map((row) => row.name),
    };
  }

  function pupilGet(user) {
    if (!user || user.role !== "pupil") {
      if (user && user.role === "admin") return { status: 403, body: { error: "Open a report card as the pupil" } };
      return { status: 403, body: { error: "Only a pupil or parent can read this" } };
    }
    const pulled = pullSchool(user);
    if (pulled.status !== 200) return pulled;
    const meta = pulled.body.meta;
    const own = (meta.pupils || []).find((p) => String(p.id) === String(user.subjectId));
    if (!own) return { status: 404, body: { error: "Pupil record not found" } };
    const ownClass = own.cls || "";
    const cls = {};
    if (ownClass && meta.cls && meta.cls[ownClass]) cls[ownClass] = meta.cls[ownClass];
    const sc = {};
    for (const [termKey, pupils] of Object.entries(pulled.body.sc || {})) {
      if (pupils && pupils[own.id] != null) sc[termKey] = { [own.id]: pupils[own.id] };
    }
    const cm = {};
    for (const [termKey, pupils] of Object.entries(meta.cm || {})) {
      if (pupils && pupils[own.id] != null) cm[termKey] = { [own.id]: pupils[own.id] };
    }
    return {
      status: 200,
      body: {
        id: own.id,
        n: own.name,
        card_no: own.reg || "",
        set: meta.set,
        grades: meta.grades,
        cls,
        pupils: [own],
        sc,
        cm,
        lvl: {},
      },
    };
  }

  function attPush(user, body) {
    if (!user || (user.role !== "admin" && user.role !== "staff")) {
      return { status: 403, body: { error: "Only staff or the admin can record attendance" } };
    }
    const ops = Array.isArray(body.ops) ? body.ops.slice(0, 1000) : [];
    const allowed = new Set(user.role === "staff" ? staffClassNames(user).map((name) => String(name).toLowerCase()) : []);
    const res = [];
    let n = 0;
    for (const op of ops) {
      const day = String(op && op.d || "");
      const kind = String(op && op.kind || "");
      const key = String(op && op.k || "");
      let className = String(op && op.c || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !["in", "out", "wait"].includes(kind) || !key) {
        res.push("bad");
        continue;
      }
      if (key.startsWith("s:") && user.role !== "admin") {
        res.push("noaccess");
        continue;
      }
      if (key.startsWith("p:")) {
        const pupil = stmt.pupil.get(user.schoolId, key.slice(2));
        if (!pupil) {
          res.push("noaccess");
          continue;
        }
        const row = db.prepare("SELECT name FROM classes WHERE school_id = ? AND id = ?").get(user.schoolId, pupil.class_id);
        if (row && row.name) className = row.name;
      }
      if (user.role === "staff") {
        if (!className || !allowed.has(className.toLowerCase())) {
          res.push("noaccess");
          continue;
        }
      }
      const ts = Number.isFinite(Number(op.ts)) ? Number(op.ts) : Date.now();
      if (op.rec == null) {
        db.prepare("DELETE FROM attendance_sync WHERE school_id = ? AND day = ? AND kind = ? AND person_key = ?")
          .run(user.schoolId, day, kind, key);
      } else {
        stmt.upsertAttendanceSync.run(user.schoolId, day, kind, key, className, JSON.stringify(op.rec), ts);
      }
      n++;
      res.push("ok");
    }
    return { status: 200, body: { ok: true, n, res } };
  }

  function attPull(user, body) {
    if (!user || (user.role !== "admin" && user.role !== "staff" && user.role !== "pupil")) {
      return { status: 401, body: { error: "Those details are not right" } };
    }
    const allowed = user.role === "staff" ? new Set(staffClassNames(user).map((name) => String(name).toLowerCase())) : null;
    const day = String(body.day || body.d || "");
    let rows;
    if (user.role === "pupil") {
      rows = stmt.attendanceSyncListPerson.all(user.schoolId, "p:" + user.subjectId);
      if (day) rows = rows.filter((row) => row.day === day);
    } else if (day) {
      rows = stmt.attendanceSyncListDay.all(user.schoolId, day);
    } else {
      rows = [];
    }
    if (allowed) rows = rows.filter((row) => allowed.has(String(row.class_name || "").toLowerCase()));
    const recs = [];
    for (const row of rows) {
      if (!row.rec) continue;
      let rec;
      try { rec = JSON.parse(row.rec); } catch { continue; }
      recs.push({ key: row.kind + "|" + row.person_key, rec });
    }
    const fees = [];
    let allRows = [];
    if (user.role === "pupil") allRows = stmt.attendanceSyncListPerson.all(user.schoolId, "p:" + user.subjectId);
    else allRows = db.prepare("SELECT day, kind, person_key, class_name, rec FROM attendance_sync WHERE school_id = ? AND kind = 'out'").all(user.schoolId);
    for (const row of allRows) {
      if (row.kind !== "out" || !row.rec) continue;
      if (allowed && !allowed.has(String(row.class_name || "").toLowerCase())) continue;
      let rec;
      try { rec = JSON.parse(row.rec); } catch { continue; }
      if (!rec || !rec.f || rec.p) continue;
      fees.push({ d: row.day, k: row.person_key, n: rec.n || "", c: row.class_name || "", f: rec.f });
    }
    return { status: 200, body: { recs, fees } };
  }

  function myAttendance(user) {
    if (!user || user.role !== "pupil") return { status: 403, body: { error: "Only a pupil or parent can read this" } };
    const key = "p:" + user.subjectId;
    const rows = stmt.attendanceSyncListAllPerson.all(user.schoolId, key);
    const days = new Map();
    for (const row of rows) {
      if (!row.rec) continue;
      let rec;
      try { rec = JSON.parse(row.rec); } catch { continue; }
      const entry = days.get(row.day) || { day: row.day };
      if (row.kind === "in" || row.kind === "out") entry[row.kind] = rec;
      days.set(row.day, entry);
    }
    // Legacy attendance rows only recorded arrival; include them if no sync row exists.
    for (const row of stmt.attendanceByPerson.all(user.schoolId, "pupil", user.subjectId)) {
      if (!days.has(row.day)) days.set(row.day, { day: row.day, in: { t: row.marked_at || "" } });
    }
    const list = [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
    return { status: 200, body: { attendance: list } };
  }

  function billingGet(user) {
    if (!user || (user.role !== "admin" && user.role !== "pupil")) {
      return { status: 403, body: { error: "Only the admin or the pupil’s parent can open billing" } };
    }
    const row = stmt.billingGet.get(user.schoolId);
    const school = schoolNameOf(user);
    if (!row) return { status: 200, body: { state: null, updated_at: "", school } };
    let state;
    try { state = JSON.parse(row.data); } catch { return { status: 200, body: { state: null, updated_at: "", school } }; }
    stampSchoolName(state, school);
    if (user.role === "pupil") {
      const own = (state.pupils || []).find((p) => String(p.id) === String(user.subjectId));
      const scoped = {
        set: state.set || {},
        cls: state.cls || {},
        pupils: own ? [own] : [],
        pays: (state.pays || []).filter((x) => String(x.pid) === String(user.subjectId)),
        rc: state.rc,
        at: state.at,
      };
      stampSchoolName(scoped, school);
      return { status: 200, body: { state: scoped, updated_at: row.updated_at || "", school } };
    }
    return { status: 200, body: { state, updated_at: row.updated_at || "", school } };
  }

  function billingPut(user, body) {
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can save billing records" } };
    let state = body.state;
    if (typeof state === "string") {
      try { state = JSON.parse(state); } catch { return { status: 400, body: { error: "Billing data is not valid" } }; }
    }
    if (!state || typeof state !== "object" || !Array.isArray(state.pupils)) {
      return { status: 400, body: { error: "Billing data is not valid" } };
    }
    stampSchoolName(state, schoolNameOf(user));
    const updated = new Date().toISOString();
    stmt.billingPut.run(user.schoolId, JSON.stringify(state), updated);
    return { status: 200, body: { ok: true, updated_at: updated } };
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
    // Staff have read-only Results; only the school admin enters marks.
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can enter marks" } };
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
    const pupils = db.prepare("SELECT id, name, first_name, middle_name, last_name, class_id, sex, dob, parent_phone, card_no, email FROM pupils WHERE school_id = ? ORDER BY name").all(user.schoolId).map((row) => ({
      id: row.id,
      name: row.name,
      first_name: row.first_name || "",
      middle_name: row.middle_name || "",
      last_name: row.last_name || "",
      cls: className.get(row.class_id) || "",
      sex: row.sex || "",
      dob: row.dob || "",
      ph: row.parent_phone || "",
      reg: String(row.card_no == null ? "" : row.card_no).trim(),
      email: row.email || "",
    }));
    const staffRows = db.prepare("SELECT id, name, card_no FROM staff WHERE school_id = ? ORDER BY name").all(user.schoolId);
    const staffClass = db.prepare(`SELECT sc.staff_id, c.name FROM staff_classes sc JOIN classes c ON c.id = sc.class_id WHERE sc.school_id = ?`).all(user.schoolId);
    const staffSubject = db.prepare(`SELECT ss.staff_id, s.name FROM staff_subjects ss JOIN subjects s ON s.id = ss.subject_id WHERE ss.school_id = ?`).all(user.schoolId);
    const tch = staffRows.map((row) => ({
      id: row.id,
      n: row.name,
      c: "",
      cl: staffClass.filter((link) => link.staff_id === row.id).map((link) => link.name).join(", "),
      s: staffSubject.filter((link) => link.staff_id === row.id).map((link) => link.name).join(", "),
      reg: String(row.card_no == null ? "" : row.card_no).trim(),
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
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can enter marks" } };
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

  function planRev(row) {
    const raw = row && row.updated_at;
    if (raw == null || raw === "") return 0;
    const text = String(raw);
    if (/^\d+$/.test(text)) return Number(text);
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function planExtras(row) {
    let parsed = null;
    try { parsed = JSON.parse((row && row.body) || "{}"); } catch { parsed = null; }
    if (parsed && typeof parsed === "object" && parsed.f && typeof parsed.f === "object") {
      return { f: parsed.f, extras: parsed };
    }
    return { f: parsed && typeof parsed === "object" ? parsed : {}, extras: {} };
  }

  function planOwnerName(schoolId, ownerId) {
    if (!ownerId || ownerId === "admin") return "";
    const person = stmt.staffFull.get(schoolId, ownerId);
    return person ? person.name : "";
  }

  function planTime(value) {
    if (value == null || value === "") return 0;
    const text = String(value);
    if (/^\d+$/.test(text)) return Number(text);
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function readPlanRow(row) {
    const { f, extras } = planExtras(row);
    const rev = planRev(row);
    const comments = db.prepare("SELECT id, author, body, created_at FROM lesson_comments WHERE plan_id = ? ORDER BY created_at, id")
      .all(row.id).map((c) => ({
        id: c.id,
        by: c.author || "",
        at: planTime(c.created_at),
        t: c.body || "",
      }));
    const ownerName = planOwnerName(row.school_id, row.owner_id);
    return {
      id: row.id,
      own: row.owner_id === "admin" ? "admin" : row.owner_id,
      owner: ownerName,
      cls: row.class_name || "",
      subject: row.subject_name || "",
      topic: row.topic || "",
      term: row.term || "",
      week: row.week == null ? "" : row.week,
      date: row.plan_date || "",
      dur: row.duration_minutes || 40,
      pupils: extras.pupils || "",
      teacher: extras.teacher || ownerName || "",
      status: row.status || "draft",
      f,
      note: extras.note || "",
      stamp: extras.stamp || null,
      comments,
      at: extras.at || rev,
      up: rev,
      rev,
    };
  }

  function lpSave(user, body) {
    if (!user || (user.role !== "admin" && user.role !== "staff")) {
      return { status: 403, body: { error: "Only staff or the admin can save lesson plans" } };
    }
    const plan = body && body.plan;
    if (!plan || typeof plan !== "object") return { status: 400, body: { error: "Lesson plan is not valid" } };
    const id = String(plan.id || "").trim();
    if (!id) return { status: 400, body: { error: "Lesson plan id is required" } };
    const existing = db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? AND id = ?").get(user.schoolId, id);
    if (user.role === "staff") {
      if (existing && existing.owner_id !== user.subjectId) {
        return { status: 403, body: { error: "That lesson plan belongs to another teacher" } };
      }
      if (existing && existing.status === "approved") {
        return { status: 403, body: { error: "Approved plans are locked" } };
      }
      const allowed = new Set(staffClassNames(user).map((name) => String(name).toLowerCase()));
      const planClass = String(plan.cls == null ? (existing ? existing.class_name || "" : "") : plan.cls).trim();
      if (!planClass || !allowed.has(planClass.toLowerCase())) {
        return { status: 403, body: { error: "You can only write plans for your assigned classes" } };
      }
    }
    let status = plan.status === "pending" || plan.status === "draft" || plan.status === "approved" ? plan.status : "draft";
    if (user.role !== "admin" && status === "approved") {
      return { status: 403, body: { error: "Only the Head Teacher can approve a plan" } };
    }
    if (existing && !plan.status) status = existing.status;
    const old = existing ? planExtras(existing).extras : {};
    const extras = {
      f: plan.f && typeof plan.f === "object" ? plan.f : (existing ? planExtras(existing).f : {}),
      note: plan.note != null ? String(plan.note) : (old.note || ""),
      pupils: plan.pupils != null ? String(plan.pupils) : (old.pupils || ""),
      teacher: plan.teacher != null ? String(plan.teacher) : (old.teacher || ""),
      stamp: plan.stamp != null ? plan.stamp : (old.stamp || null),
      at: old.at || (existing ? planRev(existing) : Date.now()),
    };
    const ownerId = existing ? existing.owner_id : (user.role === "admin" ? "admin" : user.subjectId);
    const rev = Math.max(Date.now(), existing ? planRev(existing) + 1 : 0);
    const now = String(rev);
    const cls = String(plan.cls == null ? (existing ? existing.class_name || "" : "") : plan.cls).trim();
    const subject = String(plan.subject == null ? (existing ? existing.subject_name || "" : "") : plan.subject).trim();
    const topic = String(plan.topic == null ? (existing ? existing.topic || "" : "") : plan.topic).trim();
    const term = String(plan.term == null ? (existing ? existing.term || "" : "") : plan.term).trim();
    const week = plan.week == null ? (existing ? existing.week : null) : (String(plan.week).trim() || null);
    const date = String(plan.date == null ? (existing ? existing.plan_date || "" : "") : plan.date).trim() || null;
    const durNum = Number(plan.dur);
    const dur = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : (existing ? existing.duration_minutes : 40);
    const payload = JSON.stringify(extras);
    if (existing) {
      db.prepare(`UPDATE lesson_plans SET owner_id = ?, class_name = ?, subject_name = ?, topic = ?, term = ?, week = ?,
        plan_date = ?, duration_minutes = ?, status = ?, body = ?, updated_at = ? WHERE school_id = ? AND id = ?`)
        .run(ownerId, cls || null, subject || null, topic || null, term || null, week, date, dur, status, payload, now, user.schoolId, id);
    } else {
      db.prepare(`INSERT INTO lesson_plans (id, school_id, owner_id, class_name, subject_name, topic, term, week, plan_date,
        duration_minutes, status, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, user.schoolId, ownerId, cls || null, subject || null, topic || null, term || null, week, date, dur, status, payload, now, now);
    }
    const row = db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? AND id = ?").get(user.schoolId, id);
    return { status: 200, body: { ok: true, plan: readPlanRow(row) } };
  }

  function lpList(user, body) {
    if (!user || (user.role !== "admin" && user.role !== "staff")) {
      return { status: 403, body: { error: "Only staff or the admin can read lesson plans" } };
    }
    const rows = user.role === "admin"
      ? db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? ORDER BY updated_at").all(user.schoolId)
      : db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? AND owner_id = ? ORDER BY updated_at").all(user.schoolId, user.subjectId);
    const ids = rows.map((row) => row.id);
    const since = Number(body && body.since) || 0;
    const plans = rows.map(readPlanRow).filter((plan) => !since || plan.rev > since);
    return { status: 200, body: { ids, plans } };
  }

  function lpDel(user, body) {
    if (!user || (user.role !== "admin" && user.role !== "staff")) {
      return { status: 403, body: { error: "Only staff or the admin can delete lesson plans" } };
    }
    const id = String((body && body.id) || "").trim();
    if (!id) return { status: 400, body: { error: "Lesson plan id is required" } };
    const row = db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? AND id = ?").get(user.schoolId, id);
    if (!row) return { status: 200, body: { ok: true } };
    if (user.role === "staff") {
      if (row.owner_id !== user.subjectId) return { status: 403, body: { error: "That lesson plan belongs to another teacher" } };
      if (row.status === "approved") return { status: 403, body: { error: "Approved plans are locked" } };
    }
    tx(() => {
      db.prepare("DELETE FROM lesson_comments WHERE plan_id = ?").run(id);
      db.prepare("DELETE FROM lesson_plans WHERE school_id = ? AND id = ?").run(user.schoolId, id);
    });
    return { status: 200, body: { ok: true } };
  }

  function lpReview(user, body) {
    if (!user || user.role !== "admin") return { status: 403, body: { error: "Only the admin can review lesson plans" } };
    const id = String((body && body.id) || "").trim();
    if (!id) return { status: 400, body: { error: "Lesson plan id is required" } };
    const row = db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? AND id = ?").get(user.schoolId, id);
    if (!row) return { status: 404, body: { error: "Lesson plan not found" } };
    const status = body && body.status === "approved" ? "approved" : body && body.status === "draft" ? "draft" : "";
    if (!status) return { status: 400, body: { error: "Status must be approved or draft" } };
    const extras = planExtras(row).extras;
    const by = String((body && body.by) || "").trim();
    const sig = String((body && body.sig) || "");
    if (status === "approved") {
      extras.stamp = { by, sig, at: Date.now() };
    }
    const comment = String((body && body.comment) || "").trim();
    const rev = Math.max(Date.now(), planRev(row) + 1);
    const now = String(rev);
    tx(() => {
      db.prepare("UPDATE lesson_plans SET status = ?, body = ?, updated_at = ? WHERE school_id = ? AND id = ?")
        .run(status, JSON.stringify(extras), now, user.schoolId, id);
      if (comment) {
        db.prepare("INSERT INTO lesson_comments (id, plan_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(newId(), id, by || "Head Teacher", comment, now);
      }
    });
    const updated = db.prepare("SELECT * FROM lesson_plans WHERE school_id = ? AND id = ?").get(user.schoolId, id);
    return { status: 200, body: { ok: true, plan: readPlanRow(updated) } };
  }

  return {
    listSchools: () => stmt.schools.all(),
    operator: () => stmt.operator.get() || {},
    authenticate,
    createSession,
    deleteSession: (token) => stmt.deleteSession.run(String(token || "")),
    logAudit,
    logLoginFailure,
    auditList,
    activeSessions,
    adminSavePupil,
    adminSaveStaff,
    adminDeletePupil,
    adminDeleteStaff,
    billingPupils,
    staffClassNames,
    staffAssignments,
    pupilGet,
    attPush,
    attPull,
    myAttendance,
    billingGet,
    billingPut,
    saveLocation,
    putScore,
    markAttendance,
    listAttendance,
    pullSchool,
    putCells,
    lpSave,
    lpList,
    lpDel,
    lpReview,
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
  const insertPupil = db.prepare("INSERT INTO pupils (school_id, id, name, first_name, middle_name, last_name, class_id, sex, dob, parent_phone, card_no, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insertStaff = db.prepare("INSERT INTO staff (school_id, id, name, phone, position, card_no) VALUES (?, ?, ?, NULL, NULL, ?)");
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
      const parts = splitNameParts(String(pupil.name));
      const first = firstText(pupil.first_name, pupil.first, parts.first);
      const middle = firstText(pupil.middle_name, pupil.middle, parts.middle);
      const last = firstText(pupil.last_name, pupil.last, parts.last);
      insertPupil.run(schoolId, String(pupil.id), String(pupil.name), first, middle, last, classIdOf(pupil.cls), textOrNull(pupil.sex), textOrNull(pupil.dob), textOrNull(pupil.ph), textOrNull(pupil.reg), textOrNull(pupil.email));
    }
    for (const teacher of meta.tch || []) {
      const staffId = newId();
      const teacherName = String(teacher && teacher.n || "").trim();
      const teacherCard = teacher && (teacher.reg || teacher.card);
      insertStaff.run(schoolId, staffId, teacherName, textOrNull(teacherCard));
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
