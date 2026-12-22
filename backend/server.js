const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const https  = require('https');
const net    = require('net');
const { MANAGERS, WRITERS, canReadEntity, fieldWorkerAllowed } = require('./access');

/* helper: make an HTTPS request and return { status, body } — forces IPv4 to avoid IPv6 timeout */
function httpsRequest(options, postBody) {
  // ברירת מחדל 60ש' — מספיק להורדת קבצים מצורפים גדולים ולקריאות חילוץ AI (vision).
  // ניתן לדריסה ע"י options.timeoutMs. (https.request מתעלם ממאפיין לא מוכר.)
  const timeoutMs = options.timeoutMs || 60000;
  return new Promise((resolve, reject) => {
    const req = https.request({ family: 4, ...options }, res => {
      // חובה לצבור Buffers ולפענח פעם אחת בסוף. `raw += chunk` מפענח כל chunk בנפרד,
      // ותו עברי (2 בתים ב-UTF-8) שנחתך על גבול chunk הופך ל-"��" — מה שהשחית שמות
      // ספקים, כתובות ושמות קבצים מצורפים בכל תשובה גדולה מ-Claude ומ-Gmail API.
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('HTTPS request timeout')); });
    if (postBody) req.write(postBody);
    req.end();
  });
}

// pdf-parse (pdf.js ישן) זורק לפעמים rejection שלא נתפס על PDF פגום — ב-Node 22 זה מפיל את התהליך.
// מתעדים וממשיכים: בקשה בודדת נכשלת, השרת לא.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', String(reason?.stack || reason?.message || reason).slice(0, 500));
});

const app = express();
const PORT = process.env.PORT || 3001;

// JWT_SECRET must be set explicitly — no weak fallback in production
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Refusing to start.');
  process.exit(1);
}

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'farmflow.db');
const ALLOW_REGISTRATION = process.env.ALLOW_REGISTRATION === 'true';
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID     || null;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || null;
const APP_BASE_URL         = process.env.APP_BASE_URL         || 'https://farm.nitur-ai.com';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL'); // safe with WAL, avoids an fsync on every commit
db.pragma('foreign_keys = ON');
db.pragma('cache_size = -16000');  // ~16MB page cache (negative = KiB)
db.pragma('mmap_size = 268435456'); // 256MB memory-mapped I/O

const NOW = () => new Date().toISOString();

// ─── SCHEMA ───────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    full_name TEXT DEFAULT '',
    avatar_url TEXT DEFAULT '',
    farm_ids TEXT DEFAULT '[]',
    current_farm_id TEXT DEFAULT NULL,
    is_admin INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS entities (
    id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    farm_id TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (id, entity_type)
  );
  CREATE TABLE IF NOT EXISTS farm_members (
    id TEXT PRIMARY KEY,
    farm_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT DEFAULT 'viewer',
    invited_by TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(farm_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    recipient_id TEXT,
    farm_id TEXT,
    title TEXT NOT NULL,
    body TEXT DEFAULT '',
    type TEXT DEFAULT 'info',
    sent_by TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS notification_reads (
    notification_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    dismissed INTEGER DEFAULT 0,
    read_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (notification_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_entity_type ON entities(entity_type);
  CREATE INDEX IF NOT EXISTS idx_entity_type_farm ON entities(entity_type, farm_id);
  -- Expression indexes for the hot detail-page filters (json_extract = ? in GET /api/:entity)
  CREATE INDEX IF NOT EXISTS idx_ent_seeding      ON entities(json_extract(data, '$.seeding_id'));
  CREATE INDEX IF NOT EXISTS idx_ent_employee     ON entities(json_extract(data, '$.employee_id'));
  CREATE INDEX IF NOT EXISTS idx_ent_vehicle      ON entities(json_extract(data, '$.vehicle_id'));
  CREATE INDEX IF NOT EXISTS idx_ent_certificate  ON entities(json_extract(data, '$.certificate_id'));
  CREATE INDEX IF NOT EXISTS idx_ent_plot         ON entities(json_extract(data, '$.plot_id'));
  CREATE INDEX IF NOT EXISTS idx_ent_subscription ON entities(json_extract(data, '$.subscription_id'));
  CREATE INDEX IF NOT EXISTS idx_farm_members_farm ON farm_members(farm_id);
  CREATE INDEX IF NOT EXISTS idx_farm_members_user ON farm_members(user_id);
  CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_id);
  CREATE INDEX IF NOT EXISTS idx_notifications_farm ON notifications(farm_id);
  CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);

// ─── MIGRATIONS ───────────────────────────────────────────────────────────────
const migrateColumns = [
  "ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1",
  "ALTER TABLE users ADD COLUMN google_id TEXT",
  "ALTER TABLE users ADD COLUMN telegram_chat_id TEXT",
  "ALTER TABLE users ADD COLUMN telegram_username TEXT",
  // Field-worker accounts are locked to the reduced (Thai) data-entry UI.
  "ALTER TABLE users ADD COLUMN field_worker INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN language TEXT",
  // ביטול טוקנים: מועלה בשינוי/איפוס סיסמה, השבתה ומחיקה — JWT עם tv ישן נדחה
  "ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0",
  // משתמשים קיימים נחשבים מאומתים (DEFAULT 1); הרשמה עצמית חדשה נוצרת עם 0
  "ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 1",
  // כורר "קבלת התראות" בתפריט המשתמש (ברירת מחדל: פעיל)
  "ALTER TABLE users ADD COLUMN notifications_enabled INTEGER DEFAULT 1",
];
for (const sql of migrateColumns) {
  try { db.exec(sql); } catch (_) {}
}

// טבלת farm_members היא מקור האמת לגישה למשקים. (בעבר כל farm_id ב-users.farm_ids הפך
// כאן ל-owner בכל עליית שרת — וכיוון ש-farm_ids היה ניתן לעריכה ע"י המשתמש, זה איפשר
// השתלטות על משק זר. ההעברה כבר רצה בעבר; היא הוסרה.)
db.exec(`CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
)`);
// טוקן אימות מייל נושא את ה-hash של הסיסמה שנבחרה באותה הרשמה (מונע pre-hijack: מי שמחזיק בתיבה קובע את הסיסמה)
try { db.exec('ALTER TABLE auth_tokens ADD COLUMN payload TEXT'); } catch (_) {}

// דחיסת תשובות: ה-JSON עובר במנהרת Cloudflare עד הקצה, דחיסה מקצרת את הדרך
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: '5mb' }));

// CORS — whitelist only the allowed origins
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://farm.nitur-ai.com,http://192.168.1.231,http://192.168.1.231:3002')
  .split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    // allow same-origin (no Origin header) and whitelisted origins
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
}));

// Security headers
app.use(helmet({
  contentSecurityPolicy: false, // managed by Cloudflare
  crossOriginEmbedderPolicy: false,
}));

// Trust Cloudflare proxy for accurate IP-based rate limiting
app.set('trust proxy', 1);

// Rate limiters
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Too many login attempts, try again later' } });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, message: { error: 'Too many registration attempts' } });
const aiLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, message: { error: 'AI extraction rate limit exceeded' } });
const apiLimiter = rateLimit({ windowMs: 60 * 1000, max: 300, message: { error: 'Too many requests' } });
app.use('/api/', apiLimiter);

// ─── FILE UPLOADS ──────────────────────────────────────────────────────────────
const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Serve uploaded files — require valid JWT
app.use('/uploads', (req, res, next) => {
  const token = fileToken(req);
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  const sess = verifySessionToken(token);
  if (!sess) return res.status(401).json({ error: 'Invalid token' });
  // קובץ מוגש רק לפי רשומת הבעלות שלו (ראה userCanAccessUpload)
  let fname; try { fname = decodeURIComponent(req.path).slice(1); } catch { return res.status(404).json({ error: 'Not found' }); }
  if (!fname || /[\/\\]/.test(fname)) return res.status(404).json({ error: 'Not found' });
  if (!userCanAccessUpload(getUser(sess.id), fname)) return res.status(403).json({ error: 'Forbidden' });
  // רק סוגי קבצים מוכרים מוגשים; כל השאר כהורדה (הגנה מ-XSS בקבצים ישנים)
  const ext = path.extname(req.path).toLowerCase();
  if (!UPLOAD_EXTS.has(ext)) res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  next();
}, express.static(UPLOADS_DIR));

// ─── תמונות ממוזערות למסמכים (גלריה) ─────────────────────────────────────────
// PDF מרונדר לעמוד 1 ע"י pdftoppm (poppler-utils), תמונות מוקטנות ע"י jimp. התוצאה
// נשמרת במטמון בדיסק, כך שכל קובץ מעובד פעם אחת בלבד. הנייד מוריד ~20KB במקום PDF
// של מגה-בייטים — זו כל הנקודה.
const THUMBS_DIR = path.join(UPLOADS_DIR, '.thumbs');
fs.mkdirSync(THUMBS_DIR, { recursive: true });
const THUMB_SIZES = [400, 1200]; // רשימת היתר — מונעת ייצור אינסופי של גדלים

// pdftoppm (poppler-utils) הוא תלות מערכת, לא npm. בלעדיו כל חשבונית PDF מוצגת בגלריה
// כקלף ריק — הקובץ עצמו קיים, רק הממוזערת לא נוצרת. נבדק בעלייה ומדווח בפאנל האדמין.
let PDF_RENDERER_OK = null;
function checkPdfRenderer() {
  require('child_process').execFile('pdftoppm', ['-v'], { timeout: 5000 }, (err) => {
    PDF_RENDERER_OK = !(err && err.code === 'ENOENT');
    if (!PDF_RENDERER_OK) console.warn('[thumb] pdftoppm לא נמצא — תצוגות מקדימות של PDF לא ייווצרו. התקנה: apt-get install -y poppler-utils');
  });
}
checkPdfRenderer();

async function generateThumbnail(srcPath, outPath, width) {
  const ext = path.extname(srcPath).toLowerCase();
  if (ext === '.pdf') {
    // -singlefile גורם ל-pdftoppm לכתוב בדיוק <prefix>.jpg ולא <prefix>-1.jpg
    const prefix = outPath.replace(/\.jpg$/, '');
    await new Promise((resolve, reject) => {
      require('child_process').execFile(
        'pdftoppm',
        ['-jpeg', '-singlefile', '-f', '1', '-l', '1', '-scale-to', String(width), srcPath, prefix],
        { timeout: 30_000 },
        (err) => {
          if (err && err.code === 'ENOENT') { PDF_RENDERER_OK = false; err.reason = 'pdftoppm_missing'; }
          return err ? reject(err) : resolve();
        },
      );
    });
    return;
  }
  const Jimp = require('jimp');
  const img = await Jimp.read(srcPath);
  if (Math.max(img.bitmap.width, img.bitmap.height) > width) img.scaleToFit(width, width);
  img.quality(78);
  await img.writeAsync(outPath);
}

app.get('/api/files/thumb/:filename', async (req, res) => {
  const sess = verifySessionToken(fileToken(req));
  if (!sess) return res.status(401).json({ error: 'Unauthorized' });

  const name = String(req.params.filename || '');
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) return res.status(400).json({ error: 'Bad filename' });
  const width = THUMB_SIZES.includes(parseInt(req.query.w, 10)) ? parseInt(req.query.w, 10) : 400;

  if (!userCanAccessUpload(getUser(sess.id), name)) return res.status(403).json({ error: 'Forbidden' });
  const srcPath = path.join(UPLOADS_DIR, name);
  if (!fs.existsSync(srcPath)) return res.status(404).json({ error: 'Not found' });
  const outPath = path.join(THUMBS_DIR, `${name}.${width}.jpg`);

  try {
    if (!fs.existsSync(outPath)) await generateThumbnail(srcPath, outPath, width);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.type('image/jpeg');
    fs.createReadStream(outPath).pipe(res);
  } catch (err) {
    // PDF פגום / פורמט לא נתמך — הממשק נופל חזרה לאייקון גנרי
    console.warn('[thumb] failed for', name, String(err?.message || err).slice(0, 120));
    res.status(415).json({ error: 'Cannot render preview', reason: err?.reason || 'render_failed' });
  }
});

const UPLOAD_EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/heic': '.heic', 'image/heif': '.heif', 'application/pdf': '.pdf',
};
const UPLOAD_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.pdf']);
function safeUploadExt(file) {
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  if (UPLOAD_EXTS.has(ext)) return ext;
  return UPLOAD_EXT_BY_MIME[String(file.mimetype).toLowerCase()] || '.bin';
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
      cb(null, `${uuidv4()}${safeUploadExt(file)}`);
    }
  }),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB max
  fileFilter: (req, file, cb) => {
    // הסיומת נקבעת מרשימה סגורה (לא מהשם שהלקוח שלח) — קובץ ‎.html‎ לא יכול להישמר ולהיות מוגש
    cb(null, !!UPLOAD_EXT_BY_MIME[String(file.mimetype).toLowerCase()] || UPLOAD_EXTS.has(path.extname(file.originalname).toLowerCase()));
  }
});

// ─── HELPERS ──────────────────────────────────────────────────────────────────
// טוקן התחברות: תקף רק אם המשתמש קיים, פעיל, וגרסת הטוקן (tv) תואמת — כך שינוי/איפוס
// סיסמה, השבתה או מחיקה מנתקים מיד את כל המכשירים.
function signSessionToken(user) {
  return jwt.sign({ id: user.id, email: user.email, tv: user.token_version || 0 }, JWT_SECRET, { expiresIn: '30d' });
}
function verifySessionToken(token) {
  if (!token) return null;
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); } catch { return null; }
  if (!payload?.id || payload.kind) return null; // state של OAuth וכד' אינו טוקן כניסה
  const u = db.prepare('SELECT is_active, token_version FROM users WHERE id = ?').get(payload.id);
  if (!u || u.is_active === 0) return null;
  if ((payload.tv || 0) !== (u.token_version || 0)) return null;
  return payload;
}
function bumpTokenVersion(userId) {
  db.prepare('UPDATE users SET token_version = COALESCE(token_version, 0) + 1, updated_at = ? WHERE id = ?').run(NOW(), userId);
}

// תמונות וקישורי קבצים לא יכולים לשלוח כותרת Authorization — הם מזדהים בעוגיית HttpOnly,
// כך שהסשן לעולם לא מופיע בכתובת (ולכן לא בלוגים). העוגייה תקפה לנתיבי קבצים בלבד.
const FILE_COOKIE = 'ff_files';
function readFileCookie(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)ff_files=([^;]+)/);
  return m ? m[1] : null;
}
function setFileCookie(req, res, value, maxAge) {
  res.append('Set-Cookie', `${FILE_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`);
}
const bearerToken = (req) => (String(req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
function fileToken(req) { return bearerToken(req) || readFileCookie(req); }
function fileAuth(req, _res, next) {
  const c = !req.headers.authorization && readFileCookie(req);
  if (c) req.headers.authorization = `Bearer ${c}`;
  next();
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized', type: 'auth_required' });
  const payload = verifySessionToken(token);
  if (!payload) return res.status(401).json({ error: 'Invalid token', type: 'auth_required' });
  req.user = payload;
  if (readFileCookie(req) !== token) setFileCookie(req, res, token, 30 * 24 * 3600);
  next();
}

function adminMiddleware(req, res, next) {
  const user = getUser(req.user.id);
  if (!user || !user.is_admin) return res.status(403).json({ error: 'Admin access required' });
  next();
}

// המשקים של משתמש נגזרים מ-farm_members בלבד. users.farm_ids נשמר רק לסדר התצוגה.
function memberFarmIds(userId, storedOrder = []) {
  const ids = db.prepare('SELECT farm_id FROM farm_members WHERE user_id = ?').all(userId).map(r => r.farm_id);
  const set = new Set(ids);
  const ordered = storedOrder.filter(f => set.has(f));
  for (const f of ids) if (!ordered.includes(f)) ordered.push(f);
  return ordered;
}

function getUser(id) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return null;
  let stored = [];
  try { stored = JSON.parse(user.farm_ids || '[]'); } catch { stored = []; }
  const farm_ids = memberFarmIds(user.id, Array.isArray(stored) ? stored : []);
  // משק פעיל שהמשתמש כבר לא חבר בו (הוסר/נמחק) — לא נגיש; עוברים למשק הראשון שלו
  const current_farm_id = farm_ids.includes(user.current_farm_id) ? user.current_farm_id : (farm_ids[0] || null);
  return { ...user, farm_ids, current_farm_id };
}

function formatUser(user) {
  const farm_ids = Array.isArray(user.farm_ids)
    ? user.farm_ids
    : JSON.parse(user.farm_ids || '[]');
  // Role within the currently-selected farm (used for client-side gating).
  let role = null;
  if (user.current_farm_id) {
    const m = db.prepare('SELECT role FROM farm_members WHERE farm_id = ? AND user_id = ?').get(user.current_farm_id, user.id);
    role = m?.role || null;
  }
  return {
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    avatar_url: user.avatar_url,
    farm_ids,
    current_farm_id: user.current_farm_id,
    is_admin: !!user.is_admin,
    is_active: user.is_active !== 0,
    field_worker: !!user.field_worker,
    language: user.language || null,
    notifications_enabled: user.notifications_enabled !== 0,
    role,
    created_at: user.created_at,
    updated_at: user.updated_at,
  };
}

function formatEntity(row) {
  if (!row) return null;
  const data = JSON.parse(row.data || '{}');
  // Compute full_name for any entity that has first_name / last_name but no full_name
  if (!data.full_name && (data.first_name || data.last_name)) {
    data.full_name = [data.first_name, data.last_name].filter(Boolean).join(' ');
  }
  return { id: row.id, ...data, farm_id: row.farm_id, created_at: row.created_at, updated_at: row.updated_at };
}

// ─── SEEDING DATE SYNC ────────────────────────────────────────────────────────
// תאריכי המזרע נגזרים מהאירועים שלו:
//   פעילות "שתילה"  → planting_date      (התאריך המוקדם ביותר)
//   קטיף            → first_harvest_date (הקטיף המוקדם ביותר)
//   פעילות "עקירה"  → end_date           (התאריך המאוחר ביותר)
// נקרא אחרי כל יצירה/עדכון/מחיקה של activities או harvests.
const PLANTING_TYPE_RE  = /שתיל|planting/i;
// "עקירת עשבים" / "weed uprooting" הם עישוב, לא סיום הגידול
const UPROOTING_TYPE_RE = /^(?!.*(עשב|weed)).*(עקיר|uproot)/i;
// סטטוס מזרע נגזר מהפעילויות — מתקדם קדימה אוטומטית; חוזר אחורה רק אם הוא עצמו נקבע אוטומטית
const SEEDING_STATUS_RANK = { ordered: 0, preparation: 1, growing: 2, harvesting: 3, uprooted: 4, archived: 5 };

function syncSeedingDates(seedingId) {
  if (!seedingId) return;
  const seedRow = db.prepare("SELECT * FROM entities WHERE entity_type='seedings' AND id=?").get(seedingId);
  if (!seedRow) return;

  const acts = db.prepare("SELECT data FROM entities WHERE entity_type='activities' AND json_extract(data,'$.seeding_id')=?")
    .all(seedingId).map(r => { try { return JSON.parse(r.data || '{}'); } catch { return null; } }).filter(Boolean);
  const harvs = db.prepare("SELECT data FROM entities WHERE entity_type='harvests' AND json_extract(data,'$.seeding_id')=?")
    .all(seedingId).map(r => { try { return JSON.parse(r.data || '{}'); } catch { return null; } }).filter(Boolean);

  const dateOf = e => (e && typeof e.date === 'string' && e.date.trim()) ? e.date.slice(0, 10) : null;
  const minDate = list => list.map(dateOf).filter(Boolean).sort()[0] || null;
  const maxDate = list => list.map(dateOf).filter(Boolean).sort().slice(-1)[0] || null;

  const planting  = minDate(acts.filter(a => PLANTING_TYPE_RE.test(String(a.activity_type || ''))));
  const uprooting = maxDate(acts.filter(a => UPROOTING_TYPE_RE.test(String(a.activity_type || ''))));
  const firstHarv = minDate(harvs);

  let seed; try { seed = JSON.parse(seedRow.data || '{}'); } catch { return; }
  const next = { ...seed };
  // שתילה: פעילות שתילה תמיד גוברת; בלי פעילות — משאירים ערך ידני קיים
  if (planting) {
    next.planting_date = planting;
    // אותה נוסחה כמו בטופס המזרע: שתילה + ימים לקטיף ראשון → סיום משוער (רק אם עדיין ריק)
    const days = parseInt(seed.days_from_planting_to_harvest, 10);
    if (!seed.estimated_end_date && days > 0) {
      const d = new Date(planting + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + days);
      next.estimated_end_date = d.toISOString().slice(0, 10);
    }
  }
  next.first_harvest_date = firstHarv;
  next.end_date = uprooting;

  const derived = uprooting ? 'uprooted' : firstHarv ? 'harvesting' : planting ? 'growing' : null;
  const cur = seed.status;
  const rank = (st) => SEEDING_STATUS_RANK[st] ?? -1;
  if (cur !== 'archived') {
    if (derived && rank(cur) < rank(derived)) {
      next.status = derived;
      if (!seed.status_auto) next.status_before_auto = cur || null;
      next.status_auto = true;
    } else if (seed.status_auto && rank(derived) < rank(cur)) {
      // הפעילות שקבעה את הסטטוס נמחקה → חוזרים לסטטוס הנגזר (או למה שהיה לפני האוטומציה)
      const fallback = seed.status_before_auto || 'ordered';
      next.status = derived && rank(derived) >= rank(fallback) ? derived : fallback;
      if (rank(next.status) <= rank(fallback)) { delete next.status_auto; delete next.status_before_auto; }
    }
  }

  if (JSON.stringify(next) === JSON.stringify(seed)) return;
  // שדות נגזרים בלבד — לא מקדמים updated_at, כדי שקטיף/פעילות לא יופיעו גם כ"עדכון מזרע" בעדכונים האחרונים
  db.prepare("UPDATE entities SET data=? WHERE entity_type='seedings' AND id=?")
    .run(JSON.stringify(next), seedingId);
}

// סוגי פעילות ברירת מחדל שנדרשים לסנכרון התאריכים — נוצרים לכל משק אם חסרים
function ensureDefaultActivityTypes() {
  const DEFAULTS = [
    { name: 'שתילה', name_en: 'Planting',  unit: 'fixed_amount', price_per_dunam: null, re: PLANTING_TYPE_RE },
    { name: 'עקירה', name_en: 'Uprooting', unit: 'fixed_amount', price_per_dunam: null, re: UPROOTING_TYPE_RE },
  ];
  try {
    const farms = db.prepare("SELECT id FROM entities WHERE entity_type='farms'").all();
    const existing = db.prepare("SELECT farm_id, data FROM entities WHERE entity_type='activity_types'").all();
    const has = (farmId, re) => existing.some(r => {
      if (r.farm_id !== farmId) return false;
      try { return re.test(String(JSON.parse(r.data || '{}').name || '')); } catch { return false; }
    });
    const ins = db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const f of farms) {
      for (const { re, ...d } of DEFAULTS) {
        if (has(f.id, re)) continue;
        const now = NOW();
        ins.run(uuidv4(), 'activity_types', f.id, JSON.stringify(d), now, now);
      }
    }
  } catch (e) { console.error('ensureDefaultActivityTypes failed:', e.message); }
}
ensureDefaultActivityTypes();

// מילוי חד-פעמי בעלייה: מזרעים קיימים מקבלים תאריכים מהאירועים שכבר תועדו (אידמפוטנטי)
try {
  for (const r of db.prepare("SELECT id FROM entities WHERE entity_type='seedings'").all()) syncSeedingDates(r.id);
} catch (e) { console.error('seeding date backfill failed:', e.message); }

function getFarmMember(farmId, userId) {
  return db.prepare('SELECT * FROM farm_members WHERE farm_id = ? AND user_id = ?').get(farmId, userId);
}

// 403 unless the user holds one of `roles` in their current farm
function denyUnlessRole(res, user, roles) {
  if (user.is_admin || roles.includes(getFarmMember(user.current_farm_id, user.id)?.role)) return false;
  res.status(403).json({ error: 'אין הרשאה לפעולה זו במשק' });
  return true;
}

// מחיקת משק: כל הרשומות, החברויות, ההתראות וטוקני הסוכנים שלו
function deleteFarms(ids) {
  if (!ids.length) return;
  const ph = ids.map(() => '?').join(',');
  db.transaction(() => {
    db.prepare(`DELETE FROM entities WHERE farm_id IN (${ph})`).run(...ids);
    db.prepare(`DELETE FROM entities WHERE entity_type = 'farms' AND id IN (${ph})`).run(...ids);
    db.prepare(`DELETE FROM farm_members WHERE farm_id IN (${ph})`).run(...ids);
    db.prepare(`DELETE FROM mcp_tokens WHERE farm_id IN (${ph})`).run(...ids);
    db.prepare(`DELETE FROM notification_reads WHERE notification_id IN (SELECT id FROM notifications WHERE farm_id IN (${ph}))`).run(...ids);
    db.prepare(`DELETE FROM notifications WHERE farm_id IN (${ph})`).run(...ids);
  })();
}

// ─── TRIAL (תקופת ניסיון) ─────────────────────────────────────────────────────
// משק שנפתח בהרשמה עצמית מקבל plan='trial' + trial_ends_at. בסיום התקופה המשק עובר
// לצפייה בלבד (כל כתיבה נחסמת ב-402) עד שמנהל המערכת מאריך/מפעיל. משקים בלי plan — ללא הגבלה.
const TRIAL_DAYS = 14;
const PLAN_FIELDS = ['plan', 'trial_ends_at'];
const trialFields = () => ({ plan: 'trial', trial_ends_at: new Date(Date.now() + TRIAL_DAYS * 864e5).toISOString() });
function farmTrialExpired(farmId) {
  if (!farmId) return false;
  const row = db.prepare("SELECT data FROM entities WHERE entity_type='farms' AND id=?").get(farmId);
  if (!row) return false;
  let d = {}; try { d = JSON.parse(row.data || '{}'); } catch { return false; }
  return d.plan === 'trial' && !!d.trial_ends_at && Date.parse(d.trial_ends_at) <= Date.now();
}
// מותר גם במשק שתקופתו הסתיימה: כניסה/פרופיל/החלפת משק, ניהול מערכת, התראות, סנכרון שעון נוכחות
const TRIAL_WRITE_ALLOW = [/^\/auth\//, /^\/admin\//, /^\/notifications(\/|$)/, /^\/attendance\/sync$/];
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (TRIAL_WRITE_ALLOW.some(r => r.test(req.path))) return next();
  const h = req.headers.authorization;
  const payload = h && h.startsWith('Bearer ') ? verifySessionToken(h.slice(7)) : null;
  if (!payload) return next(); // הראוט עצמו יחזיר 401
  const user = getUser(payload.id);
  if (!user || user.is_admin) return next();
  const farms = new Set();
  // ראוטים רבים (leases/maven/procurement/attendance) לוקחים את המשק מ-query לפני body/current
  if (typeof req.query?.farm_id === 'string') farms.add(req.query.farm_id);
  for (const it of (Array.isArray(req.body) ? req.body : [req.body])) {
    if (it && typeof it.farm_id === 'string') farms.add(it.farm_id);
  }
  const m = req.path.match(/^\/([a-z_]+)\/([A-Za-z0-9_-]{1,64})$/);
  if (m && ['PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const row = db.prepare('SELECT id, entity_type, farm_id FROM entities WHERE entity_type = ? AND id = ?').get(m[1], m[2]);
    if (row?.entity_type === 'farms' && req.method === 'DELETE') return next(); // מחיקת המשק עצמו מותרת
    if (row) farms.add(row.entity_type === 'farms' ? row.id : row.farm_id);
  }
  if (!farms.size && user.current_farm_id) farms.add(user.current_farm_id);
  for (const fid of farms) {
    if (farmTrialExpired(fid)) {
      return res.status(402).json({ error: 'תקופת הניסיון של המשק הסתיימה — המערכת במצב צפייה בלבד. להארכה פנה למנהל המערכת.', code: 'trial_expired' });
    }
  }
  next();
});

// חשבון עובד שדה מוגבל למסך הזנה אחד — גם בצד השרת
app.use('/api', (req, res, next) => {
  const payload = verifySessionToken(bearerToken(req));
  if (!payload) return next(); // הראוט עצמו יחזיר 401
  const user = getUser(payload.id);
  if (!user?.field_worker || user.is_admin || fieldWorkerAllowed(req.method, req.path)) return next();
  res.status(403).json({ error: 'אין הרשאה' });
});

app.post('/api/auth/logout', (req, res) => {
  setFileCookie(req, res, '', 0);
  res.json({ success: true });
});

// ─── HEALTH ───────────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => res.json({ status: 'ok', time: NOW() }));

// ─── AI SETTINGS ──────────────────────────────────────────────────────────────
function getAiApiKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get('anthropic_api_key');
    return row?.value || null;
  } catch (_) { return null; }
}

function getGroqApiKey() {
  if (process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY;
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get('groq_api_key');
    return row?.value || null;
  } catch (_) { return null; }
}

// ─── Attendance (time-clock) machine-to-machine API keys — ONE PER FARM ───────
// Stored as internal entity `attendance_api_keys` (id attnkey_<farm_id>). The key
// identifies the farm, so the bridge can never push records into another farm.
function getFarmAttendanceKey(farmId, { create = true } = {}) {
  const row = db.prepare("SELECT data FROM entities WHERE entity_type = 'attendance_api_keys' AND farm_id = ?").get(farmId);
  if (row) { try { const d = JSON.parse(row.data); if (d.key) return d.key; } catch { /* fallthrough */ } }
  if (!create) return null;
  return rotateFarmAttendanceKey(farmId);
}
function rotateFarmAttendanceKey(farmId) {
  const key = 'attn_' + crypto.randomBytes(24).toString('hex');
  const now = NOW();
  db.prepare("INSERT OR REPLACE INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'attendance_api_keys', ?, ?, ?, ?)")
    .run(`attnkey_${farmId}`, farmId, JSON.stringify({ key, rotated_at: now }), now, now);
  return key;
}
function findFarmByAttendanceKey(key) {
  if (!key || typeof key !== 'string' || key.length < 20) return null;
  const row = db.prepare("SELECT farm_id FROM entities WHERE entity_type = 'attendance_api_keys' AND json_extract(data, '$.key') = ?").get(key);
  return row?.farm_id || null;
}
// One-time migration from the legacy GLOBAL key (system_settings.attendance_api_key):
// hand it to the single farm that already syncs attendance so the running bridge keeps
// working, then drop the global key. With 0 or 2+ candidate farms the key is just dropped.
(function migrateLegacyAttendanceKey() {
  try {
    const legacy = db.prepare("SELECT value FROM system_settings WHERE key = 'attendance_api_key'").get()?.value;
    if (!legacy) return;
    const farms = db.prepare("SELECT DISTINCT farm_id FROM entities WHERE entity_type = 'attendance_records' AND farm_id IS NOT NULL").all().map(r => r.farm_id);
    if (farms.length === 1 && !db.prepare("SELECT 1 FROM entities WHERE entity_type = 'attendance_api_keys' AND farm_id = ?").get(farms[0])) {
      const now = NOW();
      db.prepare("INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'attendance_api_keys', ?, ?, ?, ?)")
        .run(`attnkey_${farms[0]}`, farms[0], JSON.stringify({ key: legacy, rotated_at: now, migrated_from_global: true }), now, now);
      console.log(`[attendance] migrated legacy global API key to farm ${farms[0]}`);
    } else {
      console.log(`[attendance] legacy global API key dropped (candidate farms: ${farms.length}) — issue per-farm keys in Settings`);
    }
    db.prepare("DELETE FROM system_settings WHERE key = 'attendance_api_key'").run();
  } catch (e) { console.error('[attendance] legacy key migration failed:', e.message); }
})();

// ─── Upload ownership ─────────────────────────────────────────────────────────
// Every new upload is registered (entity `uploads`, id up_<filename>) with the uploader
// and their current farm. Access = admin, uploader, or member of that farm. Files from
// before the registry exist only as references inside farm rows — those are allowed when
// some row of the user's farms references them.
function recordUpload(filename, farmId, extra = {}) {
  try {
    const now = NOW();
    db.prepare("INSERT OR REPLACE INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'uploads', ?, ?, ?, ?)")
      .run(`up_${filename}`, farmId || null, JSON.stringify({ filename, ...extra }), now, now);
  } catch (e) { console.error('[upload] register failed:', e.message); }
}
function registerUpload(file, user) {
  recordUpload(file.filename, user?.current_farm_id, { original_name: file.originalname, size: file.size, uploader_id: user?.id || null });
}
function userCanAccessUpload(user, filename) {
  if (!user || !filename) return false;
  if (user.is_admin) return true;
  const reg = db.prepare("SELECT farm_id, data FROM entities WHERE entity_type = 'uploads' AND id = ?").get(`up_${filename}`);
  if (!reg) return false;
  let d = {}; try { d = JSON.parse(reg.data); } catch { /* ignore */ }
  // קובץ ללא משק (הועלה לפני פתיחת משק) — למעלה בלבד
  if (!reg.farm_id) return d.uploader_id === user.id;
  return [reg.farm_id, ...(d.shared_farm_ids || [])].some(f => user.farm_ids.includes(f));
}

// חד-פעמי: קבצים שנשמרו בלי רשומת בעלות משויכים למשקים שמפנים אליהם עכשיו. אחרי הריצה
// הזו הפניה ברשומה כבר לא מעניקה גישה.
(function backfillUploadRegistry() {
  const FLAG = 'uploads_registry_backfilled';
  if (db.prepare('SELECT 1 FROM system_settings WHERE key = ?').get(FLAG)) return;
  const unrecorded = new Set(fs.readdirSync(UPLOADS_DIR, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name)
    .filter(n => !db.prepare("SELECT 1 FROM entities WHERE entity_type = 'uploads' AND id = ?").get(`up_${n}`)));
  const owners = new Map();
  const rows = db.prepare("SELECT CASE WHEN entity_type = 'farms' THEN id ELSE farm_id END AS farm, data FROM entities WHERE entity_type != 'uploads'").all();
  for (const { farm, data } of rows) {
    if (!farm) continue;
    // /uploads/<name> בקישור, או "<name>" כערך שלם (file_name)
    for (const m of String(data || '').matchAll(/\/uploads\/([^"'?#\\\/\s]+)|"([^"\\\/]+\.[A-Za-z0-9]{3,4})"/g)) {
      let name = m[1] || m[2];
      try { name = decodeURIComponent(name); } catch { /* שם כפי שהוא */ }
      if (!unrecorded.has(name)) continue;
      if (!owners.has(name)) owners.set(name, new Set());
      owners.get(name).add(farm);
    }
  }
  db.transaction(() => {
    for (const [name, farms] of owners) {
      const [first, ...rest] = farms;
      recordUpload(name, first, { shared_farm_ids: rest, backfilled: true });
    }
    db.prepare('INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)').run(FLAG, '1', NOW());
  })();
  console.log(`[uploads] ownership recorded for ${owners.size} files; ${unrecorded.size - owners.size} unreferenced files are admin-only`);
})();

// Anthropic AI settings
app.get('/api/settings/ai', authMiddleware, (req, res) => {
  const key = getAiApiKey();
  res.json({
    has_api_key: !!key,
    source: process.env.ANTHROPIC_API_KEY ? 'env' : (key ? 'db' : 'none'),
    key_preview: key ? `sk-ant-...${key.slice(-6)}` : null
  });
});
app.post('/api/settings/ai', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user || !user.is_admin) return res.status(403).json({ error: 'אדמין בלבד' });
  const { api_key } = req.body;
  if (!api_key || !api_key.startsWith('sk-ant-'))
    return res.status(400).json({ error: 'מפתח לא תקין — חייב להתחיל ב-sk-ant-' });
  db.prepare('INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)').run('anthropic_api_key', api_key, NOW());
  res.json({ success: true, key_preview: `sk-ant-...${api_key.slice(-6)}` });
});
app.delete('/api/settings/ai', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user || !user.is_admin) return res.status(403).json({ error: 'אדמין בלבד' });
  db.prepare('DELETE FROM system_settings WHERE key = ?').run('anthropic_api_key');
  res.json({ success: true });
});

// Groq settings
app.get('/api/settings/groq', authMiddleware, (req, res) => {
  const key = getGroqApiKey();
  res.json({
    has_api_key: !!key,
    source: process.env.GROQ_API_KEY ? 'env' : (key ? 'db' : 'none'),
    key_preview: key ? `gsk_...${key.slice(-6)}` : null
  });
});
app.post('/api/settings/groq', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user || !user.is_admin) return res.status(403).json({ error: 'אדמין בלבד' });
  const { api_key } = req.body;
  if (!api_key || !api_key.startsWith('gsk_'))
    return res.status(400).json({ error: 'מפתח לא תקין — חייב להתחיל ב-gsk_' });
  db.prepare('INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)').run('groq_api_key', api_key, NOW());
  res.json({ success: true, key_preview: `gsk_...${api_key.slice(-6)}` });
});
app.delete('/api/settings/groq', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user || !user.is_admin) return res.status(403).json({ error: 'אדמין בלבד' });
  db.prepare('DELETE FROM system_settings WHERE key = ?').run('groq_api_key');
  res.json({ success: true });
});

// ─── BOOKKEEPER — יעד שליחת חשבוניות (פר-farm) ────────────────────────────────
const BOOKKEEPER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function getBookkeeperSettings(farmId) {
  const row = db.prepare("SELECT data FROM entities WHERE entity_type='bookkeeper_settings' AND farm_id=?").get(farmId);
  const d = row ? JSON.parse(row.data || '{}') : {};
  return {
    recipient_email: d.recipient_email || null,
    cc_email: d.cc_email || null,
    auto_send: d.auto_send !== false, // ברירת מחדל: שליחה אוטומטית פעילה
  };
}

function setBookkeeperSettings(farmId, data) {
  const payload = {
    recipient_email: data.recipient_email || null,
    cc_email: data.cc_email || null,
    auto_send: data.auto_send !== false,
  };
  const existing = db.prepare("SELECT id FROM entities WHERE entity_type='bookkeeper_settings' AND farm_id=?").get(farmId);
  if (existing) {
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='bookkeeper_settings' AND id=?")
      .run(JSON.stringify(payload), NOW(), existing.id);
  } else {
    db.prepare("INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'bookkeeper_settings', ?, ?, ?, ?)")
      .run(uuidv4(), farmId, JSON.stringify(payload), NOW(), NOW());
  }
  return payload;
}

app.get('/api/settings/bookkeeper', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  res.json(getBookkeeperSettings(user.current_farm_id));
});

app.put('/api/settings/bookkeeper', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  if (denyUnlessRole(res, user, MANAGERS)) return;
  const { recipient_email, cc_email, auto_send } = req.body || {};
  const r = recipient_email ? String(recipient_email).trim() : null;
  const c = cc_email ? String(cc_email).trim() : null;
  if (r && !BOOKKEEPER_EMAIL_RE.test(r)) return res.status(400).json({ error: 'כתובת אימייל לא תקינה' });
  if (c && !BOOKKEEPER_EMAIL_RE.test(c)) return res.status(400).json({ error: 'כתובת CC לא תקינה' });
  const saved = setBookkeeperSettings(user.current_farm_id, { recipient_email: r, cc_email: c, auto_send });
  res.json({ success: true, ...saved });
});

// ─── INVOICE EXTRACTION PROMPT (Hebrew/English supplier invoices) ─────────────
const INVOICE_EXTRACTION_PROMPT = `This is a Hebrew or English supplier invoice (חשבונית מס / חשבונית עסקה).
Extract ONLY these fields as a JSON object — do not invent values, use null when absent:
- supplier_name: string (the issuer's business name, in its original language)
- supplier_vat_id: string (Israeli ח.פ./עוסק מורשה — 9 digits, or null)
- supplier_phone: string or null
- supplier_address: string or null
- invoice_number: string ("מספר חשבונית", "Invoice #", "מס' חשבונית")
- invoice_type: one of "tax_invoice" (חשבונית מס), "deal_invoice" (חשבונית עסקה), "receipt" (קבלה), "credit" (זיכוי), "delivery_note" (תעודת משלוח), "other"
  IMPORTANT: a delivery note (תעודת משלוח / ת. משלוח / תעודת הובלה / Delivery Note / Packing Slip) lists goods delivered
  and is NOT a payment demand — classify it as "delivery_note" even when quantities or prices appear.
  If the document is titled "חשבונית מס" (or includes "חשבונית") it is an invoice, not a delivery note.
- date: YYYY-MM-DD (the invoice date, "תאריך")
- due_date: YYYY-MM-DD or null (תאריך פירעון)
- subtotal: number or null (סכום לפני מע"מ)
- vat_rate: number or null (e.g. 17, 18)
- vat_amount: number or null (סכום המע"מ)
- total: number (סה"כ לתשלום — the most important field)
- currency: "ILS" | "USD" | "EUR" (default "ILS" if shekel sign ₪ or "ש"ח" appears)
- items: array of { description: string, qty: number, unit_price: number, total: number }. May be empty if line items aren't clear.
- notes: string or null (any other notable text — e.g. "תשלום במזומן")
Inside JSON strings write Hebrew abbreviations with the gershayim character ״ (e.g. בע״מ, ש״ח) or escape the quote as \\" — never a bare ".
Return ONLY valid JSON. No markdown, no explanation.`;

// ─── ENCRYPTION HELPER (for Gmail refresh tokens) ─────────────────────────────
const crypto = require('crypto');
const TOKEN_ENC_KEY = (() => {
  const raw = process.env.TOKEN_ENC_KEY || JWT_SECRET;
  // Derive a stable 32-byte key from whatever's provided
  return crypto.createHash('sha256').update(raw).digest();
})();
function encryptSecret(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', TOKEN_ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function decryptSecret(b64) {
  if (!b64) return null;
  try {
    const buf = Buffer.from(b64, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', TOKEN_ENC_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch (_) { return null; }
}

// ─── OCR HELPERS (Tesseract.js fallback when no Anthropic key) ────────────────

const COUNTRY_MAP = {
  THA: 'תאילנד', PHL: 'פיליפינים', IND: 'הודו', CHN: 'סין',
  VNM: 'וייטנאם', ISR: 'ישראל', JOR: 'ירדן', EGY: 'מצרים',
  UKR: 'אוקראינה', RUS: 'רוסיה', MDA: 'מולדובה', GEO: 'גאורגיה',
  MNG: 'מונגוליה', NPL: 'נפאל', BGD: 'בנגלדש', LKA: 'סרי לנקה',
  IDN: 'אינדונזיה', KHM: 'קמבודיה', MMR: 'מיאנמר',
};

function parseMRZ(text) {
  const toDate = (yymmdd) => {
    if (!/^\d{6}$/.test(yymmdd)) return null;
    const yy = parseInt(yymmdd.slice(0, 2));
    const year = yy <= 40 ? 2000 + yy : 1900 + yy;
    return `${year}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
  };

  // ── Pass 1: strict MRZ lines (40+ chars, only valid MRZ chars) ──────────
  const strictLines = text.split('\n')
    .map(l => l.replace(/[^A-Z0-9<]/g, '').toUpperCase())
    .filter(l => l.length >= 40);

  let line1 = strictLines.find(l => /^P[<A-Z]/.test(l));
  let line2 = strictLines.find(l => /^[A-Z0-9]{9}[0-9]/.test(l) && l !== line1);

  // ── Pass 2: lenient — OCR often inserts spaces/noise, so join all text ──
  if (!line1 || !line2) {
    // Remove everything except A-Z, 0-9, <, newline — then look for MRZ patterns
    const cleaned = text.toUpperCase().replace(/[^A-Z0-9<\n]/g, '');
    const allOneLine = cleaned.replace(/\n/g, '');

    if (!line1) {
      // Look for P< anywhere followed by country code + long name field
      const m = allOneLine.match(/P[<A-Z][A-Z]{3}([A-Z<]{30,})/);
      if (m) line1 = 'P' + allOneLine.slice(allOneLine.indexOf('P'), allOneLine.indexOf('P') + 44);
    }
    if (!line2) {
      // Look for 9 alphanum chars + check digit + 3-letter nationality + 6 digits
      const m = allOneLine.match(/([A-Z0-9]{9}[0-9][A-Z]{3}\d{6}[0-9]\d{6}[0-9])/);
      if (m) line2 = m[1];
    }
  }

  const result = {};

  if (line1) {
    const countryCode = line1.slice(2, 5).replace(/</g, '');
    const namePart    = line1.slice(5);
    const dblChevron  = namePart.indexOf('<<');
    if (dblChevron >= 0) {
      const rawLast  = namePart.slice(0, dblChevron);
      const rawFirst = namePart.slice(dblChevron + 2);
      const lastName  = rawLast.replace(/<+/g, ' ').trim();
      // Split BEFORE replacing < with spaces — avoids trailing noise characters
      const firstName = rawFirst.split('<')[0].trim();
      if (lastName)  result.last_name  = lastName;
      if (firstName) result.first_name = firstName;
    }
    const country = COUNTRY_MAP[countryCode];
    if (country) result.country_of_origin = country;
  }

  if (line2) {
    const passNum   = line2.slice(0, 9).replace(/</g, '');
    const natCode   = line2.slice(10, 13).replace(/</g, '');
    const birthRaw  = line2.slice(13, 19);  // positions 13-18: YYMMDD
    const expiryRaw = line2.slice(21, 27);  // positions 21-26: YYMMDD (pos 20 = sex indicator M/F)
    if (passNum && passNum.length >= 5) result.passport_number = passNum;
    const expiry = toDate(expiryRaw);
    if (expiry) result.passport_expiry = expiry;
    const birth  = toDate(birthRaw);
    if (birth)  result.birth_date = birth;
    if (!result.country_of_origin && COUNTRY_MAP[natCode]) result.country_of_origin = COUNTRY_MAP[natCode];
  }

  // ── Pass 3: fallback — extract from VIZ (visible inspection zone) ────────
  // OCR reads the human-readable top section even when MRZ lines are garbled
  const upper = text.toUpperCase();

  // Helper: parse DDMMMYYYY or DMMMYYYY (e.g. 08JUL1989, NSEP2032 where N=1 OCR error)
  const MONTH_MAP = { JAN:'01',FEB:'02',MAR:'03',APR:'04',MAY:'05',JUN:'06',
                      JUL:'07',AUG:'08',SEP:'09',OCT:'10',NOV:'11',DEC:'12' };
  const parseDMMMYYYY = (s) => {
    // Allow first char to be digit or OCR noise like N/I (misread 1), O (misread 0)
    const m = s.match(/^([0-9NIOno]{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{4})$/i);
    if (!m) return null;
    const dayRaw = m[1].replace(/[NI]/gi,'1').replace(/[Oo]/g,'0');
    const day = dayRaw.padStart(2,'0');
    const mon = MONTH_MAP[m[2].toUpperCase()];
    const yr  = m[3];
    if (!mon || isNaN(parseInt(day))) return null;
    return `${yr}-${mon}-${day}`;
  };

  // Nationality abbreviation map (passport VIZ zone uses 4-5 letter codes, not ISO 3166-1 alpha-3)
  const NATWORD_MAP = {
    THAI: 'תאילנד', PHILIPPINE: 'פיליפינים', FILIPINO: 'פיליפינים',
    INDIAN: 'הודו', CHINESE: 'סין', ISRAELI: 'ישראל',
    JORDANIAN: 'ירדן', MYANMAR: 'מיאנמר', BURMESE: 'מיאנמר',
    VIETNAMESE: 'וייטנאם', INDONESIAN: 'אינדונזיה', CAMBODIAN: 'קמבודיה',
    NEPALI: 'נפאל', NEPALESE: 'נפאל', BANGLADESHI: 'בנגלדש',
    ETHIOPIAN: 'אתיופיה', NIGERIAN: 'ניגריה', GHANAIAN: 'גאנה',
    UKRAINIAN: 'אוקראינה', RUSSIAN: 'רוסיה', AMERICAN: 'ארצות הברית',
    BRITISH: 'בריטניה',
  };

  if (!result.last_name) {
    // Surname line: ALL-CAPS word(s) on the line following "Surname"
    const sm = text.match(/[Ss]urname[^A-Z\n]{0,20}\n?\s*([A-Z]{2,}(?:\s+[A-Z]{2,})*)/);
    if (sm) result.last_name = sm[1].trim();
  }

  if (!result.first_name) {
    // Given name: line after "Name" / "Given" label, optionally prefixed by MR./MRS.
    const nm = text.match(/(?:Given Names?|[Tt]itle[^A-Z\n]{0,15}[Nn]ame)[^A-Z\n]{0,30}\n?\s*(?:(?:MR|MRS|MS|DR)\.?\s+)?([A-Z]{2,}(?:\s+[A-Z]{2,})*)/);
    if (nm) result.first_name = nm[1].replace(/^(?:MR|MRS|MS|DR)\.?\s+/i, '').trim();
  }

  if (!result.first_name) {
    // Fallback: name preceded immediately by MR/MRS/MS title (e.g. "MRWORASIN" → "WORASIN")
    const titleM = upper.match(/\bMRS?([A-Z]{3,})\b/);
    if (titleM) result.first_name = titleM[1];
  }

  if (!result.country_of_origin) {
    // Full English name: "KINGDOM OF THAILAND", "REPUBLIC OF …" etc.
    const engHebFull = {
      THAILAND: 'תאילנד', PHILIPPINES: 'פיליפינים', INDIA: 'הודו',
      CHINA: 'סין', ISRAEL: 'ישראל', JORDAN: 'ירדן', MYANMAR: 'מיאנמר',
      VIETNAM: 'וייטנאם', INDONESIA: 'אינדונזיה', CAMBODIA: 'קמבודיה',
      NEPAL: 'נפאל', SRILANKA: 'סרי לנקה', BANGLADESH: 'בנגלדש',
      ETHIOPIA: 'אתיופיה', NIGERIA: 'ניגריה', GHANA: 'גאנה',
      UKRAINE: 'אוקראינה', RUSSIA: 'רוסיה', UNITEDSTATES: 'ארצות הברית',
      AMERICA: 'ארצות הברית', BRITAIN: 'בריטניה', UK: 'בריטניה',
    };
    const kingdomMatch = upper.match(/(?:KINGDOM|REPUBLIC|PEOPLES?|DEMOCRATIC)\s+OF\s+([A-Z]+(?:\s+[A-Z]+)?)/);
    if (kingdomMatch) {
      const key = kingdomMatch[1].replace(/\s+/g, '');
      result.country_of_origin = engHebFull[key] || null;
    }
    if (!result.country_of_origin) {
      for (const [eng, heb] of Object.entries(engHebFull)) {
        if (upper.includes(eng)) { result.country_of_origin = heb; break; }
      }
    }
    if (!result.country_of_origin) {
      // Nationality adjective words (e.g. "THAI", "INDIAN") used in VIZ zone
      for (const [word, heb] of Object.entries(NATWORD_MAP)) {
        if (upper.includes(word)) { result.country_of_origin = heb; break; }
      }
    }
  }

  if (!result.passport_number) {
    // Passport number: 1-2 letters + 6-9 digits (or letter+digit mix for some countries)
    const pnMatch = text.match(/\b([A-Z]{1,2}\d{6,9})\b/)
                 || text.match(/\b([A-Z]\d[A-Z0-9]{6,8})\b/);
    if (pnMatch) result.passport_number = pnMatch[1];
  }

  // Collect all DDMMMYYYY dates from the text
  const dmmm = [...upper.matchAll(/\b([0-9NIOno]{1,2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{4})\b/g)]
    .map(m => parseDMMMYYYY(m[1])).filter(Boolean);

  // Also collect DD/MM/YYYY style dates
  const dslash = [...upper.matchAll(/\b(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.]((?:19|20)\d{2})\b/g)]
    .map(m => `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`);

  const allDates = [...dmmm, ...dslash];

  // Assign dates by year heuristic:
  //   birth_date   → year well in the past (born at least 10 years ago)
  //   passport_expiry → future date (or at most 1 year expired as fallback)
  const nowYear = new Date().getFullYear();
  if (!result.birth_date || !result.passport_expiry) {
    for (const d of allDates) {
      const yr = parseInt(d.slice(0, 4));
      if (!result.birth_date && yr <= nowYear - 10) { result.birth_date = d; }
    }
    // Prefer strictly future expiry first
    for (const d of allDates) {
      const yr = parseInt(d.slice(0, 4));
      if (!result.passport_expiry && yr >= nowYear) { result.passport_expiry = d; }
    }
    // Fallback: most recent past date (could be recent expiry or issue date)
    if (!result.passport_expiry) {
      const recent = allDates.filter(d => parseInt(d.slice(0,4)) >= nowYear - 2 && parseInt(d.slice(0,4)) < nowYear);
      if (recent.length) result.passport_expiry = recent[recent.length - 1];
    }
  }

  // Expiry date: look near "Expiry" / "Date of Expiry" label (overrides heuristic)
  if (!result.passport_expiry) {
    const expiryNear = text.match(/[Ee]xpir[^\d]{0,20}(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.](?:20\d{2}|\d{2}))/);
    if (expiryNear) {
      const parts = expiryNear[1].split(/[\/\-\.]/);
      if (parts.length === 3) {
        const y = parts[2].length === 2 ? '20' + parts[2] : parts[2];
        result.passport_expiry = `${y}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
      }
    }
  }

  // Birth date: near "Date of Birth" / "Birth" label (overrides heuristic)
  if (!result.birth_date) {
    const bm = text.match(/[Bb]irth[^0-9]{0,25}(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.](?:19|20)\d{2})/);
    if (bm) {
      const parts = bm[1].split(/[\/\-\.]/);
      if (parts.length === 3) {
        result.birth_date = `${parts[2]}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
      }
    }
  }

  return result;
}

function parseVehicleLicense(text) {
  const result = {};

  // ── License plate ─────────────────────────────────────────────────────────
  // New Israeli format: 12-345-67 or 123-45-678 (pure digits with dashes/spaces)
  // Old format: 12-345 or 12-34-567
  const plateMatch = text.match(/\b(\d{2,3}[-\s]\d{2,3}[-\s]\d{2,3})\b/)
                  || text.match(/\b(\d{2,3}[-\s]\d{2,3})\b/)
                  || text.match(/([א-ת]{1,3}[-\s]\d{2,4}[-\s][א-ת]{0,3})/);
  if (plateMatch) result.license_plate = plateMatch[1].replace(/\s+/g, '-').replace(/-+/g, '-');

  // ── Year ──────────────────────────────────────────────────────────────────
  // Look near שנת / year label first, then anywhere
  const yearNear = text.match(/(?:שנת|שנה)[^\d]{0,10}(\d{4})/);
  const yearAny  = text.match(/\b(19[7-9]\d|20[0-2]\d)\b/);
  const yearSrc  = yearNear || yearAny;
  if (yearSrc) result.year = parseInt(yearSrc[1]);

  // ── Manufacturer ──────────────────────────────────────────────────────────
  const MAKES = [
    ['טויוטה','Toyota','TOYOTA'], ['מזדה','Mazda','MAZDA'], ['הונדה','Honda','HONDA'],
    ['מיצובישי','Mitsubishi','MITSUBISHI'], ['ניסאן','Nissan','NISSAN'],
    ['יונדאי','Hyundai','HYUNDAI'], ['קיה','Kia','KIA'], ['סוזוקי','Suzuki','SUZUKI'],
    ['פורד','Ford','FORD'], ['פולקסוואגן','Volkswagen','VW','VOLKSWAGEN'],
    ['BMW'], ['אאודי','Audi','AUDI'], ['מרצדס','Mercedes','MERCEDES','BENZ'],
    ['וולוו','Volvo','VOLVO'], ['סובארו','Subaru','SUBARU'],
    ["פיג'ו",'Peugeot','PEUGEOT'], ['רנו','Renault','RENAULT'],
    ['סיטרואן','Citroen','CITROEN'], ['איסוזו','Isuzu','ISUZU'],
    ['MAN'], ['שברולט','Chevrolet','CHEVROLET'], ['אופל','Opel','OPEL'],
    ['פיאט','Fiat','FIAT'], ['סקודה','Skoda','SKODA'], ['סיאט','Seat','SEAT'],
    ['לקסוס','Lexus','LEXUS'], ['דאיהטסו','Daihatsu','DAIHATSU'],
    ['DODGE'], ['JEEP'], ['CHRYSLER'], ['TESLA'],
    ['מאזדה','Mazda','MAZDA'], // alternate spelling
  ];
  // Also check text after יצרן label
  const makeLabel = text.match(/(?:יצרן|סוג|מותג)[:\s]+([^\n\r]{2,30})/);
  if (makeLabel) {
    const labelText = makeLabel[1].trim();
    for (const variants of MAKES) {
      if (variants.some(v => new RegExp(v, 'i').test(labelText))) {
        result.manufacturer = variants[0]; break;
      }
    }
  }
  if (!result.manufacturer) {
    for (const variants of MAKES) {
      if (variants.some(v => new RegExp(v, 'i').test(text))) {
        result.manufacturer = variants[0]; break;
      }
    }
  }

  // ── Test dates ────────────────────────────────────────────────────────────
  const toIsoDate = (raw) => {
    if (!raw) return null;
    const parts = raw.split(/[./\-]/);
    if (parts.length !== 3) return null;
    const y = parts[2].length === 2 ? '20' + parts[2] : parts[2];
    return `${y}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
  };

  // Look for dates near "טסט" / "בדיקה" / "תוקף"
  const allDates = [...text.matchAll(/(\d{1,2}[./\-]\d{1,2}[./\-]\d{2,4})/g)].map(m => m[1]);
  const nextTestMatch = text.match(/(?:טסט|בדיקה|תוקף)[^\d]{0,30}(\d{1,2}[./\-]\d{1,2}[./\-]\d{2,4})/);
  const lastTestMatch = text.match(/(?:עבר|אחרון)[^\d]{0,30}(\d{1,2}[./\-]\d{1,2}[./\-]\d{2,4})/);

  if (nextTestMatch) result.next_test_date = toIsoDate(nextTestMatch[1]);
  if (lastTestMatch) result.last_test_date  = toIsoDate(lastTestMatch[1]);

  // If we have 2+ date values and no labeled match, assume first=last_test, second=next_test
  if (!result.next_test_date && !result.last_test_date && allDates.length >= 2) {
    result.last_test_date  = toIsoDate(allDates[0]);
    result.next_test_date  = toIsoDate(allDates[1]);
  } else if (!result.next_test_date && allDates.length >= 1) {
    result.next_test_date = toIsoDate(allDates[0]);
  }

  // Remove null values
  for (const k of Object.keys(result)) { if (!result[k]) delete result[k]; }
  return result;
}

async function ocrExtractDocument(filePath, documentType) {
  const { createWorker } = require('tesseract.js');
  const isPassport = documentType !== 'vehicle_license';
  // Passport MRZ is always Latin; vehicle license has Hebrew
  const langs = isPassport ? 'eng' : 'heb+eng';
  console.log(`[OCR] starting ${documentType}, langs=${langs}`);
  const tessDataPath = path.join(__dirname, 'tessdata');
  fs.mkdirSync(tessDataPath, { recursive: true });

  // Check if language files exist locally; if not, log a clear error
  const requiredFiles = isPassport ? ['eng.traineddata'] : ['heb.traineddata', 'eng.traineddata'];
  const missing = requiredFiles.filter(f => !fs.existsSync(path.join(tessDataPath, f)));
  if (missing.length > 0) {
    console.error(`[OCR] Missing tessdata files: ${missing.join(', ')}. Run the download script on the server.`);
    throw new Error(`חסרים קבצי OCR: ${missing.join(', ')}. הורד אותם לתיקיית tessdata.`);
  }

  const worker = await createWorker(langs, 1, {
    langPath: tessDataPath,   // use local files — no internet download needed
    cachePath: tessDataPath,
    logger: m => { if (m.status !== 'recognizing text') console.log('[OCR]', m.status, Math.round((m.progress||0)*100)+'%'); },
  });
  try {
    if (isPassport) {
      // For passports restrict chars to MRZ alphabet + let Tesseract focus on clean lines
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<',
        tessedit_pageseg_mode: '6',   // uniform block of text
      });
    }
    const { data: { text } } = await worker.recognize(filePath);
    console.log('[OCR raw]', text.replace(/\s+/g, ' ').slice(0, 500));
    const extracted = isPassport ? parseMRZ(text) : parseVehicleLicense(text);
    console.log('[OCR extracted]', JSON.stringify(extracted));
    return extracted;
  } finally {
    await worker.terminate();
  }
}

// ─── Groq Vision OCR ──────────────────────────────────────────────────────────
// llama-4-scout כובה ב-Groq ב-17/07/2026. מודל הראייה הנוכחי: qwen/qwen3.8-27b (עד 3 תמונות לבקשה).
// ניתן לעקוף ב-GROQ_VISION_MODEL. PDF מרונדר ל-JPEG (pdftoppm, עד 3 עמודים) כי Groq לא מקבל PDF.
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';
const GROQ_MAX_IMAGES = 3;

function pdfToJpegPages(pdfPath, maxPages = GROQ_MAX_IMAGES) {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ff-groq-'));
  return new Promise((resolve, reject) => {
    require('child_process').execFile('pdftoppm',
      ['-jpeg', '-r', '150', '-f', '1', '-l', String(maxPages), pdfPath, path.join(dir, 'p')],
      { timeout: 60_000 },
      (err) => {
        if (err) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
          return reject(new Error(err.code === 'ENOENT' ? 'pdftoppm לא מותקן בשרת' : `המרת PDF לתמונה נכשלה: ${err.message}`));
        }
        const files = fs.readdirSync(dir).filter(f => f.endsWith('.jpg')).sort().map(f => path.join(dir, f));
        resolve({ files, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } });
      });
  });
}

async function groqVisionExtract(filePath, documentType) {
  const GROQ_KEY = getGroqApiKey();
  if (!GROQ_KEY) throw new Error('GROQ_API_KEY not configured');

  const isPdf = path.extname(filePath).toLowerCase() === '.pdf';
  let pages = [filePath], cleanup = () => {};
  if (isPdf) {
    ({ files: pages, cleanup } = await pdfToJpegPages(filePath));
    if (!pages.length) { cleanup(); throw new Error('ה-PDF לא הומר לתמונה'); }
  }
  let imageParts;
  try {
    imageParts = [];
    for (const p of pages.slice(0, GROQ_MAX_IMAGES)) {
      let buf;
      try {
        const Jimp = require('jimp');
        const img = await Jimp.read(p);
        if (Math.max(img.bitmap.width, img.bitmap.height) > 1568) img.scaleToFit(1568, 1568);
        img.quality(80);
        buf = await img.getBufferAsync(Jimp.MIME_JPEG);
      } catch { buf = fs.readFileSync(p); }
      imageParts.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${buf.toString('base64')}` } });
    }
  } finally { cleanup(); }

  const prompt = documentType === 'vehicle_license'
    ? 'This is an Israeli vehicle license (רישיון רכב). Extract ONLY these fields as a JSON object: license_plate (string), manufacturer (string), model (string), year (number), last_test_date (YYYY-MM-DD), next_test_date (YYYY-MM-DD). Return ONLY valid JSON, nothing else.'
    : documentType === 'invoice'
    ? INVOICE_EXTRACTION_PROMPT
    : 'This is a passport photo page. Extract ONLY these fields as a JSON object: first_name (Latin letters as printed), last_name (Latin letters as printed), passport_number (string), passport_expiry (YYYY-MM-DD), country_of_origin (in Hebrew, e.g. תאילנד פיליפינים הודו), birth_date (YYYY-MM-DD). Return ONLY valid JSON, nothing else.';

  const call = (jsonMode) => {
    const body = JSON.stringify({
      model: GROQ_VISION_MODEL,
      messages: [{ role: 'user', content: [...imageParts, { type: 'text', text: prompt }] }],
      max_tokens: documentType === 'invoice' ? 4000 : 1000,
      temperature: 0.1,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    });
    return httpsRequest({
      hostname: 'api.groq.com',
      path: '/openai/v1/chat/completions',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${GROQ_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, body);
  };

  console.log(`[Groq Vision] model=${GROQ_VISION_MODEL} file=${path.basename(filePath)} images=${imageParts.length} type=${documentType}`);
  // מכסת הדקה של Groq (free tier: ~1000 output tokens/min ≈ חשבונית אחת לדקה) נגמרת בסנכרון
  // של כמה חשבוניות. ממתינים כפי ש-Groq מבקש ומנסים שוב, במקום לשמור את החשבונית ריקה.
  const callWithRateLimit = async (jsonMode) => {
    let r = await call(jsonMode);
    for (let attempt = 1; r.status === 429 && attempt <= 4; attempt++) {
      const m = /try again in\s+(?:(\d+)m)?\s*([\d.]+)s/i.exec(String(r.body || ''));
      const waitSec = m ? (Number(m[1] || 0) * 60 + Number(m[2])) : 30;
      if (waitSec > 90) break; // מכסה יומית/ארוכה — אין טעם להמתין
      console.warn(`[Groq Vision] 429, waiting ${Math.ceil(waitSec)}s (attempt ${attempt})`);
      await new Promise(res => setTimeout(res, Math.ceil(waitSec * 1000) + 1000));
      r = await call(jsonMode);
    }
    return r;
  };
  let result = await callWithRateLimit(true);
  // JSON mode נדחה (או JSON לא תקין שנחסם ע"י Groq) → שוב בלי, ומפענחים בעצמנו
  if (result.status === 400) {
    console.warn('[Groq Vision] 400 in JSON mode, retrying without:', String(result.body || '').slice(0, 200));
    result = await callWithRateLimit(false);
  }
  if (result.status !== 200) {
    console.error('[Groq Vision] API error:', result.status, String(result.body || '').slice(0, 300));
    let msg = '';
    try { msg = JSON.parse(result.body)?.error?.message || ''; } catch {}
    const he = result.status === 401 ? 'מפתח Groq אינו תקף'
      : result.status === 429 ? 'חריגה ממכסת Groq — נסו שוב מאוחר יותר'
      : (result.status === 404 || /model/i.test(msg)) ? `מודל Groq ${GROQ_VISION_MODEL} לא זמין`
      : `Groq HTTP ${result.status}`;
    throw new Error(msg ? `${he} (${msg.slice(0, 140)})` : he);
  }

  const data = JSON.parse(result.body);
  const text = String(data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  console.log('[Groq Vision] raw response:', text.slice(0, 300));
  const extracted = parseLlmJson(text);
  if (!extracted) throw new Error('Groq לא החזיר JSON תקין');
  for (const k of Object.keys(extracted)) {
    if (extracted[k] === null || extracted[k] === '' || extracted[k] === undefined) delete extracted[k];
  }
  if (documentType === 'invoice' && !['supplier_name', 'invoice_number', 'total', 'date', 'subtotal'].some(k => extracted[k] != null)) {
    throw new Error('Groq לא זיהה פרטי חשבונית במסמך');
  }
  return extracted;
}

// ─── HuggingFace Vision OCR ────────────────────────────────────────────────────
async function hfVisionExtract(filePath, documentType) {
  const HF_TOKEN = process.env.HF_TOKEN;
  if (!HF_TOKEN) throw new Error('HF_TOKEN not configured');

  const fileBuffer = fs.readFileSync(filePath);
  const base64Data = fileBuffer.toString('base64');
  const ext = path.extname(filePath).toLowerCase();
  const mediaType = ext === '.png' ? 'image/png' : 'image/jpeg';

  const prompt = documentType === 'vehicle_license'
    ? 'This is an Israeli vehicle license (רישיון רכב). Extract ONLY these fields as a JSON object: license_plate (string), manufacturer (string), model (string), year (number), last_test_date (YYYY-MM-DD format), next_test_date (YYYY-MM-DD format). Return ONLY valid JSON, no explanation.'
    : documentType === 'invoice'
    ? INVOICE_EXTRACTION_PROMPT
    : 'This is a passport. Extract ONLY these fields as a JSON object: first_name (Latin, as printed), last_name (Latin, as printed), passport_number (string), passport_expiry (YYYY-MM-DD), country_of_origin (in Hebrew, e.g. תאילנד), birth_date (YYYY-MM-DD). Return ONLY valid JSON, no explanation.';

  const body = JSON.stringify({
    model: process.env.HF_MODEL || 'Qwen/Qwen2.5-VL-3B-Instruct',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64Data}` } },
        { type: 'text', text: prompt }
      ]
    }],
    max_tokens: 300
  });

  console.log('[HF] calling inference API, model:', process.env.HF_MODEL || 'Qwen/Qwen2.5-VL-3B-Instruct');
  const result = await httpsRequest({
    hostname: 'router.huggingface.co',
    path: '/v1/chat/completions',
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${HF_TOKEN}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body)
    }
  }, body);

  if (result.status !== 200) {
    console.error('[HF] API error status:', result.status, result.body.slice(0, 200));
    throw new Error(`HuggingFace API error: ${result.status}`);
  }

  const data = JSON.parse(result.body);
  const text = data.choices?.[0]?.message?.content || '{}';
  console.log('[HF] raw response:', text.slice(0, 300));
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON in HF response');
  const extracted = JSON.parse(jsonMatch[0]);
  // Remove null/empty values
  for (const k of Object.keys(extracted)) { if (!extracted[k]) delete extracted[k]; }
  return extracted;
}

// שגיאת Claude API → הודעה ברורה למשתמש (מה לבדוק), עם ההודעה המקורית בסוגריים
function claudeErrorHe(status, err) {
  const msg = String(err?.message || 'Claude API error');
  const type = String(err?.type || '');
  let he = null;
  if (status === 401 || type === 'authentication_error') he = 'מפתח ה-API של Claude אינו תקף (הגדרות מערכת)';
  else if (status === 403 || type === 'permission_error') he = 'למפתח ה-API של Claude אין הרשאה למודל';
  else if (/credit balance/i.test(msg)) he = 'נגמרה יתרת הקרדיט בחשבון ה-Anthropic';
  else if (status === 429 || type === 'rate_limit_error') he = 'חריגה ממגבלת הקצב של Claude, נסו שוב בעוד דקה';
  else if (status === 529 || type === 'overloaded_error' || status >= 500) he = 'שירות Claude עמוס כרגע, נסו שוב מאוחר יותר';
  return he ? `${he} (${msg.slice(0, 160)})` : `Claude: ${msg.slice(0, 200)}`;
}

// ─── CLAUDE VISION EXTRACT (callable from any handler) ────────────────────────
async function claudeVisionExtract(filePath, documentType) {
  const apiKey = getAiApiKey();
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not configured');

  const ext = path.extname(filePath).toLowerCase();
  const isPdf = ext === '.pdf';

  let fileBuffer, mediaType;
  if (isPdf) {
    fileBuffer = fs.readFileSync(filePath);
    mediaType = 'application/pdf';
  } else {
    // צילומים מהנייד יכולים להיות 2-5MB — מקטינים ודוחסים לפני השליחה ל-Claude
    // (מהיר וזול הרבה יותר; jimp גם מתקן אוריינטציית EXIF). דרכון מכיל טקסט קטן
    // (מספר דרכון/MRZ) ולכן נשמר ברזולוציה גבוהה יותר; שאר המסמכים ב-1568px.
    const maxSide = (documentType === 'passport' || documentType === 'vehicle_license') ? 2000 : 1568;
    try {
      const Jimp = require('jimp');
      const img = await Jimp.read(filePath);
      if (Math.max(img.bitmap.width, img.bitmap.height) > maxSide) img.scaleToFit(maxSide, maxSide);
      img.quality(documentType === 'passport' ? 85 : 80);
      fileBuffer = await img.getBufferAsync(Jimp.MIME_JPEG);
      mediaType = 'image/jpeg';
    } catch (e) {
      console.warn('[Claude Vision] jimp resize failed, sending original:', String(e?.message || e));
      fileBuffer = fs.readFileSync(filePath);
      mediaType = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    }
  }
  const base64Data = fileBuffer.toString('base64');

  const prompt = documentType === 'vehicle_license'
    ? `Analyze this Israeli vehicle license image and extract: license_plate (string), manufacturer (string), model (string), year (number), last_test_date (YYYY-MM-DD string), next_test_date (YYYY-MM-DD string). Return ONLY a JSON object, no other text.`
    : documentType === 'invoice'
    ? INVOICE_EXTRACTION_PROMPT
    : documentType === 'insurance_policy'
    ? `This is an Israeli vehicle insurance policy (פוליסת ביטוח רכב). Extract as a JSON object — use null for any field not present:
- provider: string (the insurance company name, in Hebrew — e.g. הראל, כלל, מנורה, איילון, AIG)
- policy_number: string (מספר פוליסה)
- start_date: string (coverage start date / תחילת תקופת הביטוח, YYYY-MM-DD)
- end_date: string (coverage end date / תום תקופת הביטוח, YYYY-MM-DD)
- cost: number (total premium / סך הפרמיה לתשלום, digits only, no currency symbol)
- license_plate: string (the insured vehicle plate / מספר רכב, if shown)
Return ONLY the JSON object, no other text.`
    : documentType === 'employee_document'
    ? `This document was received by email and is NOT an invoice. It may relate to a foreign worker (insurance policy, ministry permit, visa, contract, medical form). Extract as a JSON object — use null or [] when absent:
- passport_numbers: array of strings (every passport number appearing in the document; typically 1-2 letters followed by 6-9 digits)
- person_names: array of strings (names of the people the document is about, as printed)
- document_kind: string in Hebrew describing the document (e.g. "פוליסת ביטוח עובד", "אישור משרד הפנים", "ויזה", "חוזה העסקה")
- is_employee_document: boolean (true only if the document is clearly about a specific person, not a company)
Return ONLY the JSON object, no other text.`
    : `Analyze this passport image and extract: first_name (English, as on passport), last_name (English, as on passport), passport_number (string), passport_expiry (YYYY-MM-DD), country_of_origin (in Hebrew, e.g. תאילנד), birth_date (YYYY-MM-DD). Return ONLY a JSON object, no other text. Do NOT translate names.`;

  // Claude content blocks: 'document' for PDFs, 'image' for everything else
  const source = { type: 'base64', media_type: mediaType, data: base64Data };
  const contentBlock = isPdf ? { type: 'document', source } : { type: 'image', source };

  // Invoices need more tokens (line items can be long); PDFs can have multiple pages
  const maxTokens = documentType === 'invoice' ? 8000 : 2000;

  // Claude Haiku 5.5 (ודגמי 5.x) חושבים כברירת מחדל: התשובה נפתחת בבלוק thinking ריק, וה-JSON
  // מגיע רק בבלוק text שאחריו. חילוץ שדות לא צריך חשיבה → מכבים (מותר ב-Haiku 5.5 עד effort high).
  // דגמי 4.x לא חושבים בלי בקשה מפורשת, ולכן לא שולחים להם את השדה.
  const thinkingOffFor = (model) => /^claude-[a-z]+-5/.test(model);
  const callModel = (model, { thinkingOff = thinkingOffFor(model) } = {}) => {
    const body = JSON.stringify({
      model,
      max_tokens: maxTokens,
      ...(thinkingOff ? { thinking: { type: 'disabled' } } : {}),
      messages: [{ role: 'user', content: [contentBlock, { type: 'text', text: prompt }] }]
    });
    return httpsRequest({
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      }
    }, body);
  };

  console.log(`[Claude Vision] model=${CLAUDE_VISION_MODEL} file=${path.basename(filePath)} type=${documentType} mediaType=${mediaType} size=${fileBuffer.length}B`);

  let rawResult = await callModel(CLAUDE_VISION_MODEL);
  // אם ה-API דוחה את כיבוי החשיבה — שולחים שוב בלעדיו (ואז קוראים את בלוק ה-text שאחרי ה-thinking)
  if (rawResult.status === 400 && /thinking/i.test(rawResult.body || '') && thinkingOffFor(CLAUDE_VISION_MODEL)) {
    console.warn(`[Claude Vision] thinking:disabled rejected for ${CLAUDE_VISION_MODEL} — retrying with default thinking`);
    rawResult = await callModel(CLAUDE_VISION_MODEL, { thinkingOff: false });
  }
  // מודל לא זמין לחשבון (404 / not_found / invalid model) → נסיון חוזר במודל הקודם, כדי שהסריקה לא תיעצר
  if ((rawResult.status === 404 || rawResult.status === 400) && /not_found|model/i.test(rawResult.body || '') && CLAUDE_VISION_FALLBACK !== CLAUDE_VISION_MODEL) {
    console.warn(`[Claude Vision] model ${CLAUDE_VISION_MODEL} rejected (HTTP ${rawResult.status}) — falling back to ${CLAUDE_VISION_FALLBACK}`);
    rawResult = await callModel(CLAUDE_VISION_FALLBACK);
  }

  if (rawResult.status >= 400) {
    console.error(`[Claude Vision] HTTP ${rawResult.status} body=${rawResult.body.slice(0, 500)}`);
  }
  let result;
  try { result = JSON.parse(rawResult.body); }
  catch { throw new Error(`Claude API non-JSON response (HTTP ${rawResult.status})`); }
  if (result.error) throw new Error(claudeErrorHe(rawResult.status, result.error));
  if (result.stop_reason === 'refusal') throw new Error('Claude סירב לעבד את המסמך');

  // כל בלוקי ה-text (בלוק thinking יכול להופיע ראשון — content[0] אינו בהכרח הטקסט)
  const text = (Array.isArray(result.content) ? result.content : [])
    .filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
  if (result.stop_reason === 'max_tokens') console.warn(`[Claude Vision] response cut at max_tokens (${maxTokens}) for ${path.basename(filePath)}`);
  if (!/\{[\s\S]*\}/.test(text)) {
    throw new Error(result.stop_reason === 'max_tokens'
      ? 'תשובת Claude נקטעה לפני שהתקבלו נתונים'
      : 'Claude לא החזיר נתונים מהמסמך');
  }
  const extracted = parseLlmJson(text);
  if (!extracted) {
    // בעבר: JSON שבור → {} בשקט, והחשבונית נשמרה ריקה בלי שום הודעה
    console.error(`[Claude Vision] unparseable JSON for ${path.basename(filePath)}: ${text.slice(0, 300)}`);
    throw new Error(result.stop_reason === 'max_tokens'
      ? 'תשובת Claude נקטעה לפני שהתקבלו נתונים'
      : 'תשובת Claude לא הייתה JSON תקין');
  }
  for (const k of Object.keys(extracted)) {
    if (extracted[k] === null || extracted[k] === '' || extracted[k] === undefined) delete extracted[k];
  }
  if (documentType === 'invoice' && !['supplier_name', 'invoice_number', 'total', 'date', 'subtotal'].some(k => extracted[k] != null)) {
    throw new Error('Claude לא זיהה פרטי חשבונית במסמך');
  }
  return extracted;
}

// פענוח JSON מתשובת מודל: מסיר ```json, לוקח את האובייקט הראשון השלם, ומתקן שגיאות נפוצות:
// מירכאה לא מוברחת בראשי תיבות עבריים (בע"מ, ש"ח, סה"כ, מע"מ → גרשיים ״), פסיקים עוקבים, תווי בקרה.
// מחזיר null אם אין אובייקט תקין.
function parseLlmJson(text) {
  const src = String(text || '').replace(/```(?:json)?/gi, '');
  const start = src.indexOf('{');
  if (start < 0) return null;
  const candidates = [];
  // האובייקט הראשון לפי איזון סוגריים (מתעלם מסוגריים בתוך מחרוזות תקינות)
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { candidates.push(src.slice(start, i + 1)); break; }
  }
  const greedy = src.slice(start, src.lastIndexOf('}') + 1);
  if (greedy && !candidates.includes(greedy)) candidates.push(greedy);
  const repair = (s) => s
    .replace(/([א-ת])"(?=[א-ת])/g, '$1״')
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/[\u0000-\u001F]+/g, ' ');
  for (const c of candidates) {
    for (const s of [c, repair(c)]) {
      try {
        const v = JSON.parse(s);
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      } catch { /* next */ }
    }
  }
  return null;
}

// ─── DOCUMENT EXTRACTION (Claude → Groq Vision → HuggingFace → Tesseract) ──────
// PDFs go ONLY through Claude (Groq/HF/Tesseract can't process PDFs).
// Invoice extraction skips Tesseract (no working parser for free-form invoices).
// ─── PDF TEXT EXTRACTION (free, no AI) ────────────────────────────────────────
// מחלץ את שכבת הטקסט מ-PDF (pdf-parse) ומריץ פרסר חשבוניות עברי היוריסטי.
// עובד על PDF שהופק ממחשב (שכבת טקסט). PDF סרוק/תמונה יחזיר טקסט ריק.
async function pdfTextExtractInvoice(filePath) {
  // require של הקובץ הפנימי עוקף באג idx ב-pdf-parse@1.1.1 (קריאת test pdf)
  const pdfParse = require('pdf-parse/lib/pdf-parse.js');
  const buf = fs.readFileSync(filePath);
  const parsed = await pdfParse(buf);
  const text = (parsed && parsed.text) ? parsed.text : '';
  if (!text.trim()) return {};
  return parseInvoiceText(text);
}

// פרסר חשבונית עברית מתוך טקסט גולמי. מחזיר שדות בשמות שהמערכת מצפה להם.
function parseInvoiceText(rawText) {
  const text = String(rawText || '')
    .replace(/[״”“]/g, '"').replace(/[׳’]/g, "'");

  // אם אין מילת-מפתח עברית בסדר לוגי — כנראה PDF עם טקסט הפוך (RTL), קידוד legacy או סרוק.
  // במקרים אלה חילוץ היוריסטי מייצר נתונים שגויים — עדיף לא לנחש ולהשאיר למילוי ידני.
  const HEB_KW = ['חשבונית', 'מע"מ', 'לתשלום', 'סה"כ', 'סהכ', 'חשבון', 'קבלה'];
  if (!HEB_KW.some(k => text.includes(k))) return {};

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  const MONEY = /(\d{1,3}(?:[,.\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/g;
  const toNum = (s) => {
    s = String(s).replace(/\s/g, '');
    if (s.includes(',') && s.includes('.')) s = s.replace(/,/g, '');
    else if ((s.match(/,/g) || []).length === 1 && s.split(',')[1]?.length === 2) s = s.replace(',', '.');
    else s = s.replace(/,/g, '');
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
  };
  // סכום סביר לחשבונית — מסנן מספרים ענקיים כמו ח.פ/ת.ז/מס' חשבון (לא ייבחרו כסכום)
  const plausible = (v) => v != null && v > 0 && v < 10000000;
  const amountsOn = (line) => (line.match(MONEY) || []).map(m => [m, toNum(m)]).filter(([, v]) => plausible(v));
  const largest = (str) => {
    let best = null, bv = -1;
    for (const m of (str.match(MONEY) || [])) { const v = toNum(m); if (plausible(v) && v > bv) { bv = v; best = m; } }
    return best;
  };

  const TOTAL_KW = ['סה"כ לתשלום', 'סהכ לתשלום', 'סך הכל לתשלום', 'לתשלום', 'סה"כ כולל מע"מ', 'total', 'סה"כ', 'סהכ', 'סך הכל', 'סך הכול'];
  const VAT_KW = ['מע"מ', 'מעמ', 'מס ערך מוסף', 'vat'];
  const INV_KW = ['חשבונית מס\'', 'חשבונית מספר', 'מס\' חשבונית', 'מספר חשבונית', 'חשבונית מס', 'מסמך מס', 'invoice'];
  const ID_KW = ['עוסק מורשה', 'עוסק פטור', 'ח.פ', 'חפ', 'ע.מ', 'עוסק', 'ת.ז'];

  const lower = lines.map(l => l.toLowerCase());

  // total
  let total = null;
  for (const kw of TOTAL_KW) {
    for (let i = 0; i < lower.length; i++) {
      if (lower[i].includes(kw.toLowerCase())) {
        let a = amountsOn(lines[i]);
        if (!a.length && i + 1 < lines.length) a = amountsOn(lines[i + 1]);
        if (a.length) { a.sort((x, y) => y[1] - x[1]); total = a[0][0]; break; }
      }
    }
    if (total) break;
  }
  if (!total) total = largest(text);

  // vat
  let vat = null;
  for (const kw of VAT_KW) {
    for (let i = 0; i < lower.length; i++) {
      if (lower[i].includes(kw.toLowerCase())) {
        const a = amountsOn(lines[i]);
        const cand = a.find(([, v]) => ![17, 18, 0.17, 0.18].includes(v));
        if (cand) { vat = cand[0]; break; }
      }
    }
    if (vat) break;
  }

  // invoice number
  let invoiceNumber = null;
  for (const kw of INV_KW) {
    const rx = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "[^\\d]{0,8}(\\d{2,}(?:[-/]\\d{2,})?)", 'i');
    const m = text.match(rx);
    if (m) { invoiceNumber = m[1]; break; }
  }
  if (!invoiceNumber) { const m = text.match(/#\s*(\d{3,})/); if (m) invoiceNumber = m[1]; }

  // date -> normalize to YYYY-MM-DD when possible
  let date = null;
  let dm = text.match(/תאריך\D{0,10}(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/) || text.match(/\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/);
  if (dm) {
    const parts = dm[1].split(/[./-]/);
    let [d, mo, y] = parts;
    if (y && y.length === 2) y = '20' + y;
    if (y && mo && d) date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    else date = dm[1];
  }

  // business id (ח.פ / עוסק)
  let businessId = null;
  for (const kw of ID_KW) {
    const rx = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "[^\\d]{0,6}(\\d{8,9})");
    const m = text.match(rx);
    if (m) { businessId = m[1]; break; }
  }
  if (!businessId) { const m = text.match(/\b(\d{9})\b/); if (m) businessId = m[1]; }

  // supplier = first meaningful line near the top
  let supplier = null;
  const skip = ['חשבונית', 'קבלה', 'מקור', 'עותק', 'tax', 'invoice', 'מסמך'];
  for (const l of lines.slice(0, 8)) {
    if (l.length < 3) continue;
    const digits = (l.match(/\d/g) || []).length;
    if (digits > l.length * 0.4) continue;
    if (skip.some(t => l.toLowerCase().includes(t))) continue;
    supplier = l; break;
  }
  if (!supplier && lines.length) supplier = lines[0];

  return {
    supplier_name: supplier || null,
    supplier_vat_id: businessId || null,
    invoice_number: invoiceNumber || null,
    date: date || null,
    total: total != null ? toNum(total) : null,
    vat_amount: vat != null ? toNum(vat) : null,
    currency: 'ILS',
  };
}

// מודל Claude לחילוץ מסמכים (חשבוניות, סריקות, מיילים, ביטוחים, דרכונים). ניתן לעקוף ב-CLAUDE_MODEL
const CLAUDE_VISION_MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
const CLAUDE_VISION_FALLBACK = 'claude-haiku-4-5';

async function runDocumentExtraction(filePath, documentType) {
  const apiKey  = getAiApiKey();
  const groqKey = getGroqApiKey();
  const isInvoice = documentType === 'invoice';
  const isPdf = path.extname(filePath).toLowerCase() === '.pdf';

  // השגיאה של Claude נשמרת כדי שההודעה הסופית תסביר את הסיבה האמיתית (מפתח/קרדיט/עומס)
  let claudeErr = null, groqErr = null;
  const withCause = (msg) => [msg, claudeErr && `Claude: ${claudeErr}`, groqErr && `Groq: ${groqErr}`].filter(Boolean).join(' · ');
  const tryGroq = async () => {
    if (!groqKey) return null;
    try {
      return { method: 'groq_vision', data: await groqVisionExtract(filePath, documentType) };
    } catch (err) {
      groqErr = String(err?.message || err);
      console.error('[Groq Vision] error, trying next:', groqErr);
      return null;
    }
  };

  if (isPdf) {
    // 1) Claude vision (הכי מדויק) — אם מוגדר מפתח
    if (apiKey) {
      try {
        const data = await claudeVisionExtract(filePath, documentType);
        return { method: 'claude', data };
      } catch (err) {
        claudeErr = String(err?.message || err);
        console.error('[Claude PDF] error, trying Groq / text extraction:', claudeErr);
      }
    }
    // 2) Groq vision על עמודי ה-PDF כתמונות — אם מוגדר מפתח Groq
    const groqRes = await tryGroq();
    if (groqRes) return groqRes;
    // 3) חילוץ שכבת טקסט מה-PDF + פרסר עברי (חינמי, ללא מפתח) — לחשבוניות בלבד
    if (isInvoice) {
      try {
        const data = await pdfTextExtractInvoice(filePath);
        if (data && (data.total != null || data.invoice_number || data.supplier_name)) {
          return { method: 'pdf-text', data };
        }
        console.log('[pdf-text] לא נמצאה שכבת טקסט מספקת (כנראה PDF סרוק)');
      } catch (err) {
        console.error('[pdf-text] error:', String(err?.message || err));
      }
    }
    throw new Error(claudeErr || groqErr
      ? withCause('זיהוי הפרטים נכשל')
      : 'עיבוד PDF נכשל: אין שכבת טקסט לחילוץ ואין מפתח Claude / Groq. החשבונית תישמר למילוי ידני.');
  }

  if (apiKey) {
    try {
      const data = await claudeVisionExtract(filePath, documentType);
      return { method: 'claude', data };
    } catch (err) {
      claudeErr = String(err?.message || err);
      console.error('[Claude Vision] error, trying next:', claudeErr);
    }
  }
  const groqRes = await tryGroq();
  if (groqRes) return groqRes;
  if (process.env.HF_TOKEN) {
    try {
      const data = await hfVisionExtract(filePath, documentType);
      return { method: 'hf', data };
    } catch (err) {
      console.error('[HF] error:', String(err?.message || err));
    }
  }
  if (isInvoice) {
    throw new Error(claudeErr || groqErr
      ? withCause('זיהוי הפרטים נכשל')
      : 'חילוץ חשבונית דורש מפתח AI (Anthropic / Groq / HuggingFace). אין חזרה ל-OCR מקומי.');
  }
  // Tesseract fallback only for passport/vehicle docs that have hand-coded parsers
  const data = await ocrExtractDocument(filePath, documentType);
  return { method: 'ocr', data };
}

app.post('/api/extract-document', authMiddleware, aiLimiter, async (req, res) => {
  const { file_url, document_type } = req.body;
  if (!file_url) return res.status(400).json({ error: 'file_url required' });
  try {
    const filename = path.basename(file_url.split('?')[0]);
    const filePath = path.join(UPLOADS_DIR, filename);
    console.log('[extract] file_url:', file_url, '→ filePath:', filePath, 'exists:', fs.existsSync(filePath), 'doc_type:', document_type);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    if (!userCanAccessUpload(getUser(req.user.id), filename)) return res.status(403).json({ error: 'Forbidden' });
    const { method, data } = await runDocumentExtraction(filePath, document_type);
    const count = Object.keys(data || {}).length;
    res.json({ success: count > 0, data, method });
  } catch (err) {
    console.error('extract-document error:', String(err), err?.stack?.split('\n')[1] || '');
    res.json({ success: false, error: String(err?.message || err), data: {} });
  }
});

// ─── INVOICES & SUPPLIERS ─────────────────────────────────────────────────────

// Normalize a name for fuzzy matching: lower-case, strip punctuation and bidi marks
function normName(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/["'`׳״]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// כתובות מספקי דואר צרכניים אינן מזהות עסק — הן שייכות לאדם ששלח/העביר את המייל.
// שימוש בהן לזיהוי ספק מקשר חשבוניות של ספקים שונים לאותה רשומה.
const CONSUMER_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.co.il', 'outlook.com', 'live.com',
  'yahoo.com', 'yahoo.co.il', 'walla.com', 'walla.co.il', 'icloud.com', 'me.com', '013.net', 'bezeqint.net',
]);

function isIdentifyingEmail(email) {
  const e = String(email || '').toLowerCase().trim();
  if (!e.includes('@')) return false;
  return !CONSUMER_EMAIL_DOMAINS.has(e.split('@').pop());
}

// Find or create a supplier in the given farm, by vat_id first, then by fuzzy name match
function findOrCreateSupplier(farmId, { name, vat_id, phone, address, email } = {}) {
  const farmRows = db.prepare("SELECT id, data FROM entities WHERE entity_type='suppliers' AND farm_id=?").all(farmId);
  const suppliers = farmRows.map(r => ({ id: r.id, ...JSON.parse(r.data || '{}') }));

  // כתובת השולח היא רמז חלש: חשבונית שהמשתמש מעביר לעצמו נשלחת מהכתובת הפרטית שלו,
  // וגם ספקים רבים שולחים מ-gmail. התאמה לפיה קישרה 39 חשבוניות לספק שגוי — כל חשבונית
  // שהועברה מ-guydid@gmail.com "נדבקה" לספק הראשון שקיבל את הכתובת הזו.
  // לכן: אימייל צרכני לעולם לא משמש לזיהוי, והוא נבדק רק *אחרי* השם.
  const usableEmail = isIdentifyingEmail(email) ? String(email).toLowerCase().trim() : null;

  let match = null;
  if (vat_id) {
    const cleanVat = String(vat_id).replace(/\D/g, '');
    match = suppliers.find(s => String(s.vat_id || '').replace(/\D/g, '') === cleanVat && cleanVat.length >= 7);
  }
  if (!match && name) {
    const target = normName(name);
    match = suppliers.find(s => normName(s.name) === target);
  }
  if (!match && usableEmail) {
    match = suppliers.find(s => Array.isArray(s.email_addresses) && s.email_addresses.some(x => String(x).toLowerCase() === usableEmail));
  }

  if (match) {
    // Augment supplier with new info we learned (email/phone/address) if absent
    const update = { ...match };
    let changed = false;
    // רק כתובות מזהות נשמרות על הספק — אחרת כתובת פרטית מזהמת רשומות ומקשרת ספקים זרים
    if (usableEmail) {
      const list = Array.isArray(update.email_addresses) ? update.email_addresses : [];
      if (!list.some(e => String(e).toLowerCase() === usableEmail)) {
        update.email_addresses = [...list, usableEmail];
        changed = true;
      }
    }
    if (phone && !update.phone) { update.phone = phone; changed = true; }
    if (address && !update.address) { update.address = address; changed = true; }
    if (vat_id && !update.vat_id) { update.vat_id = vat_id; changed = true; }
    if (changed) {
      const data = { ...update };
      delete data.id;
      db.prepare('UPDATE entities SET data=?, updated_at=? WHERE entity_type=? AND id=?').run(
        JSON.stringify(data), NOW(), 'suppliers', match.id
      );
    }
    return { ...update, id: match.id };
  }

  // Create new supplier
  const id = uuidv4();
  const data = {
    name: name || 'ספק לא ידוע',
    vat_id: vat_id || null,
    phone: phone || null,
    address: address || null,
    email_addresses: usableEmail ? [usableEmail] : [],
    notes: '',
  };
  db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, 'suppliers', farmId, JSON.stringify(data), NOW(), NOW()
  );
  return { id, ...data };
}

// אותה חשבונית מגיעה לעיתים בשני מיילים נפרדים (מקור + תזכורת/העברה), ואז דילוג לפי
// message_id לא תופס אותה. שם הספק ושם הקובץ אינם דטרמיניסטיים — אותה חשבונית הופקה
// עם שם ספק שונה במקצת בכל חילוץ, וספקים מצרפים לעיתים שם קובץ שונה בכל שליחה.
// לכן שלוש שכבות זיהוי, מהחזקה לחלשה:
//   1. שם קובץ + סכום (המפתח המקורי — תופס העברות של אותו קובץ בדיוק).
//   2. כתובת השולח + מספר חשבונית + סכום — יציב גם כששם הקובץ/הספק משתנה.
//   3. כתובת השולח + תאריך + סכום, רק כשלשני הצדדים אין מספר חשבונית.
// ל-Invoice.pdf ול-Receipt.pdf של אותה עסקה יש אותו ספק, מספר וסכום — שני מסמכים
// שונים שאסור לקפל לאחד, ולכן שכבות 2-3 דורשות שסוג המסמך לא יסתור.
//   4. (סריקה ידנית בלבד — אין שולח) מספר חשבונית + סכום, כל עוד ח.פ. הספק לא סותר.
//      תופס חשבונית שנסרקה במצלמה אחרי שכבר הגיעה ב-Gmail או הועלתה בעבר.
function findExistingInvoice(farmId, extracted, attachmentName, fromEmail) {
  if (extracted?.total == null) return null;
  const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  // רק אותיות וספרות — בסריקת מצלמה "INV-554" נקרא לעיתים כ-"INV 554" או "INV554"
  const normNum = s => String(s || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const fileKey = attachmentName ? `${norm(attachmentName)}|${extracted.total}` : null;
  const senderEmail = norm(fromEmail);
  const extractedNum = normNum(extracted.invoice_number);
  const rows = db.prepare("SELECT id, data FROM entities WHERE entity_type='invoices' AND farm_id=?").all(farmId);
  for (const r of rows) {
    let d;
    try { d = JSON.parse(r.data || '{}'); } catch { continue; }
    if (d.total == null) continue;

    // שכבה 1: אותו שם קובץ + אותו סכום — אלא אם מספר החשבונית או התאריך שונים.
    // ספקים קבועים (סלולר, חשמל, ליסינג) שולחים כל חודש קובץ באותו שם ובאותו סכום;
    // בלי הבדיקה, כל חודש אחרי הראשון נזרק כ"כפילות".
    if (fileKey && d.source_meta?.attachment_name &&
        `${norm(d.source_meta.attachment_name)}|${d.total}` === fileKey) {
      const numA = extractedNum, numB = normNum(d.invoice_number);
      const numsDiffer = numA && numB && numA !== numB;
      const datesDiffer = extracted.date && d.date && extracted.date !== d.date;
      if (!numsDiffer && !datesDiffer) return { id: r.id, ...d };
    }

    if (Number(d.total) !== Number(extracted.total)) continue;
    const typeA = extracted.invoice_type || null;
    const typeB = d.invoice_type || null;
    const typesCompatible = !typeA || !typeB || typeA === typeB;
    if (!typesCompatible) continue;
    const existingNum = normNum(d.invoice_number);

    // שכבה 4: סריקה ידנית — אין כתובת שולח להשוות אליה, ולכן מספר חשבונית + סכום מספיקים.
    // חל גם כשהקיימת היא סריקה (בלי שולח) והחדשה הגיעה מ-Gmail — אחרת העותק מהמייל נשמר שוב.
    if (!senderEmail || !d.source_meta?.from) {
      if (!extractedNum || !existingNum || extractedNum !== existingNum) continue;
      const vatA = String(extracted.supplier_vat_id || '').replace(/\D/g, '');
      const vatB = String(d.extracted_raw?.supplier_vat_id || '').replace(/\D/g, '');
      if (vatA && vatB && vatA !== vatB) continue;
      return { id: r.id, ...d };
    }

    if (norm(d.source_meta?.from) !== senderEmail) continue;

    // שכבה 2: אותו שולח + אותו מספר חשבונית + אותו סכום
    if (extractedNum && existingNum && extractedNum === existingNum) return { id: r.id, ...d };

    // שכבה 3: אין מספר חשבונית בשני הצדדים — אותו שולח + תאריך + סכום
    if (!extractedNum && !existingNum && extracted.date && d.date === extracted.date) return { id: r.id, ...d };
  }
  return null;
}

// אותו קובץ בייט-בייט שכבר נשמר (מ-Gmail או מהעלאה קודמת) — בלי תלות בחילוץ.
function findInvoiceByFileHash(farmId, sha256) {
  if (!sha256) return null;
  const rows = db.prepare("SELECT id, data FROM entities WHERE entity_type='invoices' AND farm_id=?").all(farmId);
  for (const r of rows) {
    let d;
    try { d = JSON.parse(r.data || '{}'); } catch { continue; }
    if (d.source_meta?.file_sha256 === sha256) return { id: r.id, ...d };
  }
  return null;
}

function saveInvoiceFromExtraction(farmId, supplierId, extracted, fileInfo, source, sourceMeta = {}) {
  const id = uuidv4();
  // הספק כבר זוהה (ח.פ./שם/כתובת מייל) → שם הספק כפי שהוא רשום, לא השם שה-AI קרא מהמסמך.
  // Groq משבש לעיתים שמות בעברית ("אביר-גלון סא.יא" במקום "אברך-אלון ג'י.אס") והחשבונית
  // נראית כאילו לא זוהתה, למרות שהיא מקושרת לספק הנכון.
  let supplierName = extracted.supplier_name || null;
  if (supplierId) {
    try {
      const row = db.prepare("SELECT data FROM entities WHERE entity_type='suppliers' AND id=?").get(supplierId);
      const name = row ? JSON.parse(row.data || '{}').name : null;
      if (name) supplierName = name;
    } catch {}
  }
  const data = {
    supplier_id: supplierId,
    supplier_name: supplierName,
    invoice_number: extracted.invoice_number || null,
    invoice_type: extracted.invoice_type || null,
    date: extracted.date || null,
    due_date: extracted.due_date || null,
    subtotal: extracted.subtotal ?? null,
    vat_rate: extracted.vat_rate ?? null,
    vat_amount: extracted.vat_amount ?? null,
    total: extracted.total ?? null,
    currency: extracted.currency || 'ILS',
    items: Array.isArray(extracted.items) ? extracted.items : [],
    notes: extracted.notes || null,
    file_url: fileInfo?.file_url || null,
    file_name: fileInfo?.filename || null,
    source, // 'upload' | 'gmail' | 'manual'
    source_meta: sourceMeta,
    status: 'pending', // pending | reviewed | approved
    extracted_raw: extracted,
  };
  deriveInvoicePayments(data);
  db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, 'invoices', farmId, JSON.stringify(data), NOW(), NOW()
  );
  return { id, farm_id: farmId, ...data };
}

// ─── זיהוי פרטים מחדש לחשבונית קיימת ─────────────────────────────────────────
// מריץ שוב את חילוץ ה-AI על קובץ החשבונית. ברירת מחדל: ממלא רק שדות ריקים (לא דורס תיקונים
// ידניים); overwrite=true מחליף את כל השדות שזוהו. מגבלה נפרדת מ-aiLimiter (20 לשעה) כדי
// שאפשר יהיה לעדכן חודש שלם בבת אחת — Haiku זול, והפעולה מוגבלת לחשבוניות קיימות במשק.
const reextractLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 300, message: { error: 'חריגה ממגבלת הזיהוי מחדש לשעה. נסו שוב מאוחר יותר' } });
const REEXTRACT_FIELDS = ['supplier_name', 'invoice_number', 'invoice_type', 'date', 'due_date', 'subtotal', 'vat_rate', 'vat_amount', 'total', 'currency', 'notes'];
const isBlank = (v) => v === null || v === undefined || v === '';

// פונקציה טהורה: מיזוג תוצאת החילוץ לתוך החשבונית. מחזירה את השדות לעדכון ואת רשימת השדות שמולאו.
function mergeExtractedIntoInvoice(inv, extracted, { overwrite = false } = {}) {
  const patch = {}; const filled = [];
  for (const f of REEXTRACT_FIELDS) {
    const v = extracted[f];
    if (isBlank(v)) continue;
    // מטבע ILS הוא ברירת מחדל שנשמרת גם בחשבונית ריקה — אינו "ערך של המשתמש"
    const current = inv[f];
    const empty = isBlank(current) || (f === 'currency' && current === 'ILS');
    if ((overwrite || empty) && current !== v) { patch[f] = v; filled.push(f); }
  }
  const items = Array.isArray(extracted.items) ? extracted.items : [];
  if (items.length && (overwrite || !Array.isArray(inv.items) || inv.items.length === 0)) { patch.items = items; filled.push('items'); }
  return { patch, filled };
}

app.post('/api/invoices/:id/reextract', authMiddleware, reextractLimiter, async (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  const row = db.prepare("SELECT farm_id, data FROM entities WHERE entity_type='invoices' AND id=?").get(req.params.id);
  if (!row || !(user.is_admin || user.farm_ids.includes(row.farm_id))) return res.status(404).json({ error: 'חשבונית לא נמצאה' });
  const member = getFarmMember(row.farm_id, req.user.id);
  if (!user.is_admin && (!member || member.role === 'viewer')) return res.status(403).json({ error: 'אין הרשאת עריכה' });
  let inv = {}; try { inv = JSON.parse(row.data || '{}'); } catch { /* ignore */ }

  if (!inv.file_name && !inv.file_url) return res.status(400).json({ error: 'לחשבונית אין קובץ מצורף', code: 'no_file' });
  const filename = path.basename(String(inv.file_name || String(inv.file_url).split('?')[0]));
  const filePath = path.join(UPLOADS_DIR, filename);
  if (!/^[A-Za-z0-9._-]+$/.test(filename) || path.dirname(filePath) !== UPLOADS_DIR) return res.status(400).json({ error: 'שם קובץ לא תקין' });
  if (!userCanAccessUpload(user, filename)) return res.status(403).json({ error: 'Forbidden' });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'קובץ החשבונית לא נמצא בשרת', code: 'no_file' });

  let method, extracted;
  try {
    ({ method, data: extracted } = await runDocumentExtraction(filePath, 'invoice'));
  } catch (e) {
    const msg = String(e?.message || e);
    console.error(`[invoices/reextract] ${req.params.id} failed:`, msg);
    return res.status(422).json({ success: false, error: msg });
  }
  extracted = extracted || {};

  // קריאה טרייה לפני הכתיבה — החילוץ איטי, וייתכן שהמשתמש ערך בינתיים
  const fresh = db.prepare("SELECT data FROM entities WHERE entity_type='invoices' AND id=?").get(req.params.id);
  let cur = inv; try { cur = JSON.parse(fresh?.data || '{}'); } catch { /* ignore */ }
  const { patch, filled } = mergeExtractedIntoInvoice(cur, extracted, { overwrite: !!req.body?.overwrite });

  // ספק: רק אם החשבונית עוד לא מקושרת לספק במערכת
  let supplier = null;
  if (!cur.supplier_id && (extracted.supplier_name || extracted.supplier_vat_id)) {
    supplier = findOrCreateSupplier(row.farm_id, {
      name: extracted.supplier_name, vat_id: extracted.supplier_vat_id,
      phone: extracted.supplier_phone, address: extracted.supplier_address,
      email: cur.source === 'gmail' ? (String(cur.source_meta?.from || '').match(/<([^>]+)>/)?.[1] || cur.source_meta?.from) : null,
    });
    if (supplier?.id) { patch.supplier_id = supplier.id; filled.push('supplier_id'); }
  }

  const sourceMeta = { ...(cur.source_meta || {}), method, reextracted_at: NOW() };
  delete sourceMeta.extraction_error;
  const updated = deriveInvoicePayments({ ...cur, ...patch, extracted_raw: extracted, source_meta: sourceMeta });
  db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='invoices' AND id=?").run(JSON.stringify(updated), NOW(), req.params.id);
  const found = Object.keys(extracted).filter(k => !isBlank(extracted[k])).length;
  console.log(`[invoices/reextract] ${req.params.id} method=${method} found=${found} filled=${filled.join(',') || '-'}`);
  res.json({ success: true, method, filled, found, invoice: { id: req.params.id, farm_id: row.farm_id, ...updated }, supplier });
});

// POST /api/invoices/scan
//   multipart: pages=<jpg> × N  — עמודי סריקה מהמצלמה (כבר חתוכים/מיושרים בדפדפן) → PDF אחד
//          או: file=<image|pdf> — העלאת קובץ בודד (תמונה מומרת ל-PDF, PDF נשמר כמו שהוא)
// כל סריקה נשמרת כ-PDF, כך שהחשבונית, התצוגה והשליחה למנהלת החשבונות עובדים על אותו קובץ.
const MAX_SCAN_PAGES = 10;
app.post('/api/invoices/scan', authMiddleware, aiLimiter,
  upload.fields([{ name: 'file', maxCount: 1 }, { name: 'pages', maxCount: MAX_SCAN_PAGES }]),
  async (req, res) => {
  const uploaded = [...(req.files?.pages || []), ...(req.files?.file || [])];
  const uploadedPaths = uploaded.map(f => path.join(UPLOADS_DIR, f.filename));
  const cleanup = (paths) => { for (const p of paths) { try { fs.unlinkSync(p); } catch {} } };

  const user = getUser(req.user.id);
  if (!user || !user.current_farm_id) { cleanup(uploadedPaths); return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' }); }
  if (uploaded.length === 0) return res.status(400).json({ error: 'לא הועלה קובץ' });

  const member = getFarmMember(user.current_farm_id, req.user.id);
  if (member && member.role === 'viewer') {
    cleanup(uploadedPaths);
    return res.status(403).json({ error: 'משתמש בתפקיד צופה — אין הרשאת יצירה' });
  }

  const farmId = user.current_farm_id;
  const force = String(req.body?.force || req.query?.force || '') === '1';
  const originalName = uploaded[0].originalname || null;
  const isPdfUpload = uploaded.length === 1 && path.extname(uploaded[0].filename).toLowerCase() === '.pdf';
  if (!isPdfUpload && uploaded.some(f => path.extname(f.filename).toLowerCase() === '.pdf')) {
    cleanup(uploadedPaths);
    return res.status(400).json({ error: 'אפשר לשלב כמה עמודים רק כתמונות' });
  }

  // הקובץ שנשמר על החשבונית: ה-PDF שהועלה, או PDF חדש שנבנה מהתמונות
  let pdfName = isPdfUpload ? uploaded[0].filename : null;
  const pdfPath = () => path.join(UPLOADS_DIR, pdfName);

  // תשובת "כפילות": הקבצים נמחקים, והלקוח מקבל את פרטי החשבונית הקיימת כדי להציע
  // לפתוח אותה או לשמור בכל זאת (force=1). לא מבזבזים קריאת AI על קובץ זהה בייט-בייט.
  const duplicateResponse = (existing, reason) => {
    cleanup(uploadedPaths); if (pdfName) cleanup([pdfPath()]);
    return res.status(409).json({
      success: false, duplicate: true, reason,
      error: 'חשבונית זו כבר קיימת במערכת',
      existing: {
        id: existing.id, supplier_name: existing.supplier_name || null, invoice_number: existing.invoice_number || null,
        total: existing.total ?? null, currency: existing.currency || 'ILS', date: existing.date || null,
        source: existing.source || null, status: existing.status || 'pending',
        sent_to_bookkeeper_at: existing.sent_to_bookkeeper_at || null, file_name: existing.file_name || null,
      },
    });
  };

  try {
    // ה-hash מחושב על הקבצים כפי שהועלו (לפני בניית ה-PDF), בסדר העמודים
    const hasher = crypto.createHash('sha256');
    for (const p of uploadedPaths) hasher.update(fs.readFileSync(p));
    const fileSha256 = hasher.digest('hex');
    if (!force) {
      const sameFile = findInvoiceByFileHash(farmId, fileSha256);
      if (sameFile) return duplicateResponse(sameFile, 'same_file');
    }

    if (!isPdfUpload) {
      pdfName = `${uuidv4()}.pdf`;
      fs.writeFileSync(pdfPath(), await imagesToPdf(uploadedPaths));
    }

    // חילוץ: עמוד בודד — מהתמונה (כל ספקי ה-AI תומכים בה); כמה עמודים — מה-PDF השלם
    // (Claude קורא את כל העמודים יחד), ואם נכשל — מהעמוד הראשון בלבד.
    let method = null, extracted = null, extractionError = null;
    try {
      if (isPdfUpload || uploaded.length > 1) {
        try { ({ method, data: extracted } = await runDocumentExtraction(pdfPath(), 'invoice')); }
        catch (e) {
          if (isPdfUpload) throw e;
          console.warn('[invoices/scan] multi-page PDF extraction failed, using page 1:', String(e?.message || e));
          ({ method, data: extracted } = await runDocumentExtraction(uploadedPaths[0], 'invoice'));
        }
      } else {
        ({ method, data: extracted } = await runDocumentExtraction(uploadedPaths[0], 'invoice'));
      }
    } catch (e) {
      // החילוץ נכשל — החשבונית נשמרת בכל זאת עם ה-PDF, למילוי ידני (לא מאבדים את הסריקה)
      extractionError = String(e?.message || e);
      console.error('[invoices/scan] extraction failed, saving for manual entry:', extractionError);
      extracted = {};
    }

    // תעודת משלוח אינה חשבונית — לא נשמרת (אלא אם המשתמש מתעקש עם force=1)
    if (!force && extracted?.invoice_type === 'delivery_note') {
      cleanup(uploadedPaths); cleanup([pdfPath()]);
      return res.status(422).json({
        success: false, skipped: 'delivery_note', error: 'זוהתה תעודת משלוח — לא נשמרה כחשבונית',
        extracted: { supplier_name: extracted.supplier_name || null, invoice_number: extracted.invoice_number || null, date: extracted.date || null, total: extracted.total ?? null, currency: extracted.currency || 'ILS' },
      });
    }

    if (!force && !extractionError) {
      const dup = findExistingInvoice(farmId, extracted, originalName, null);
      if (dup) return duplicateResponse(dup, 'same_content');
    }

    // התמונות כבר בתוך ה-PDF — אין צורך לשמור אותן בנפרד
    if (!isPdfUpload) cleanup(uploadedPaths);

    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const hostWithoutPort = host.split(':')[0];
    const protocol = req.headers['x-forwarded-proto'] || 'http';
    const file_url = `${protocol}://${hostWithoutPort}/uploads/${pdfName}`;
    recordUpload(pdfName, farmId, { original_name: originalName, uploader_id: user.id });

    const supplier = extractionError ? null : findOrCreateSupplier(farmId, {
      name: extracted.supplier_name,
      vat_id: extracted.supplier_vat_id,
      phone: extracted.supplier_phone,
      address: extracted.supplier_address,
    });
    const invoice = saveInvoiceFromExtraction(
      farmId, supplier?.id || null, extracted,
      { file_url, filename: pdfName },
      'upload',
      {
        attachment_name: originalName, method, file_sha256: fileSha256, pages: isPdfUpload ? null : uploaded.length,
        ...(extractionError ? { extraction_error: extractionError } : {}),
        ...(force ? { forced_duplicate: true } : {}),
      }
    );
    res.json({ success: true, method, invoice, supplier, extracted, pages: uploaded.length, extraction_failed: !!extractionError, extraction_error: extractionError });
  } catch (err) {
    console.error('[invoices/scan] error:', String(err?.message || err));
    cleanup(uploadedPaths); if (pdfName && !isPdfUpload) cleanup([pdfPath()]);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

// POST /api/invoices/:id/send — שליחת החשבונית כ-PDF למנהלת החשבונות (אוטומטי/ידני)
app.post('/api/invoices/:id/send', authMiddleware, aiLimiter, async (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  const farmId = user.current_farm_id;

  const member = getFarmMember(farmId, req.user.id);
  if (member && member.role === 'viewer') return res.status(403).json({ error: 'משתמש בתפקיד צופה — אין הרשאת שליחה' });

  // טען חשבונית ובדוק שייכות ל-farm
  const row = db.prepare("SELECT * FROM entities WHERE entity_type='invoices' AND id=?").get(req.params.id);
  if (!row || row.farm_id !== farmId) return res.status(404).json({ error: 'חשבונית לא נמצאה' });
  const inv = JSON.parse(row.data || '{}');

  // נמען: מהבקשה אם נשלח, אחרת ברירת המחדל של ה-farm
  const settings = getBookkeeperSettings(farmId);
  const to = (req.body?.to !== undefined ? String(req.body.to) : (settings.recipient_email || '')).trim();
  const cc = (req.body?.cc !== undefined ? String(req.body.cc) : (settings.cc_email || '')).trim();
  if (!to) return res.status(400).json({ error: 'לא הוגדרה כתובת מנהלת החשבונות. הגדר אותה בהגדרות.' });
  if (!BOOKKEEPER_EMAIL_RE.test(to)) return res.status(400).json({ error: 'כתובת יעד לא תקינה' });
  if (cc && !BOOKKEEPER_EMAIL_RE.test(cc)) return res.status(400).json({ error: 'כתובת CC לא תקינה' });

  // חיבור Gmail של המשתמש (השולח)
  const conn = getGmailConnectionForUser(farmId, req.user.id);
  if (!conn) return res.status(400).json({ error: 'אין חיבור Gmail. חבר את חשבון ה-Gmail בהגדרות.' });

  // אתר את קובץ החשבונית
  if (!inv.file_name && !inv.file_url) return res.status(400).json({ error: 'לחשבונית אין קובץ מצורף' });
  const filename = path.basename(String(inv.file_name || String(inv.file_url).split('?')[0]));
  const filePath = path.join(UPLOADS_DIR, filename);
  if (!/^[A-Za-z0-9._-]+$/.test(filename) || path.dirname(filePath) !== UPLOADS_DIR) return res.status(400).json({ error: 'שם קובץ לא תקין' });
  if (!userCanAccessUpload(user, filename)) return res.status(403).json({ error: 'Forbidden' });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'קובץ החשבונית לא נמצא בשרת' });

  try {
    const pdf = await invoiceFileToPdf(filePath);
    const subject = buildBookkeeperSubject(inv);
    const text = buildBookkeeperBody(inv, '');
    const attachmentName = buildInvoiceFilename(inv);
    const raw = buildRawEmail({
      to, cc: cc || null, subject, text,
      attachment: { filename: attachmentName, mime: 'application/pdf', buffer: pdf },
    });

    await sendGmailMessage(farmId, conn, raw);

    // שמירת עותק PDF על השרת (נגיש דרך /uploads עם טוקן)
    const pdfName = `${req.params.id}.pdf`;
    fs.writeFileSync(path.join(UPLOADS_DIR, pdfName), pdf);
    recordUpload(pdfName, farmId, { uploader_id: req.user.id });
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const hostNoPort = host.split(':')[0];
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const pdfUrl = `${proto}://${hostNoPort}/uploads/${pdfName}`;

    // קרא מחדש את החשבונית טרי לפני הכתיבה — השליחה איטית (PDF+Gmail), וייתכן שהמשתמש
    // ערך שדות (שם ספק וכו') בזמן הזה. מיזוג על צילום ישן היה דורס את העריכה.
    const freshRow = db.prepare("SELECT data FROM entities WHERE entity_type='invoices' AND id=?").get(req.params.id);
    const freshInv = freshRow ? JSON.parse(freshRow.data || '{}') : inv;
    // ה-PDF שיצא חוזר לעיתים דרך סנכרון Gmail (תיקיית "נשלח" / עותק CC) — ה-hash שלו
    // נשמר כדי שהסנכרון יזהה אותו כקובץ מוכר ולא ייצור חשבונית כפולה.
    const sentPdfSha256 = crypto.createHash('sha256').update(pdf).digest('hex');
    const updated = {
      ...freshInv, sent_to_bookkeeper_at: NOW(), sent_to: to, status: 'sent',
      pdf_file_name: pdfName, pdf_url: pdfUrl,
      source_meta: { ...(freshInv.source_meta || {}), sent_pdf_sha256: sentPdfSha256 },
    };
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='invoices' AND id=?")
      .run(JSON.stringify(updated), NOW(), req.params.id);

    res.json({ success: true, to, cc: cc || null, subject, pdf_url: pdfUrl, sent_to_bookkeeper_at: updated.sent_to_bookkeeper_at });
  } catch (err) {
    const b = String(err?.body || err?.message || err);
    if (err?.status === 403 || /insufficient|scope|ACCESS_TOKEN_SCOPE/i.test(b)) {
      return res.status(403).json({ error: 'חיבור ה-Gmail ללא הרשאת שליחה. חבר מחדש את Gmail בהגדרות.' });
    }
    // Refresh token expired/revoked — e.g. Google "Testing" apps expire refresh tokens after 7 days.
    if (/expired or revoked|invalid_grant|Refresh failed/i.test(b)) {
      // מסמנים גם את החיבור עצמו — כדי שהפולר יפסיק לנסות והמשתמש יראה התראה בהגדרות
      recordGmailSyncFailure(farmId, conn, err);
      return res.status(401).json({ needs_reauth: true, error: 'חיבור ה-Gmail פג תוקף. חבר מחדש את Gmail בהגדרות כדי להמשיך לשלוח.' });
    }
    console.error('[invoices/send] error:', b.slice(0, 300));
    res.status(500).json({ error: `שליחת המייל נכשלה: ${String(err?.message || err).slice(0, 200)}` });
  }
});

// ─── GMAIL INTEGRATION ────────────────────────────────────────────────────────
// readonly = inbound sync (קריאת חשבוניות מהמייל); send = שליחה יוצאת למנהלת החשבונות.
// שינוי ה-scope מחייב משתמשים שכבר חיברו Gmail "לחבר מחדש" פעם אחת כדי לקבל הרשאת שליחה.
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
// "שבוני" — שגיאת הקלדה נפוצה בלי ה-ח ("שבוניות 10+11/26" של ספק אמיתי נבלע בשקט, 12/2026)
const INVOICE_SUBJECT_REGEX = /חשבונית|חשבון|שבוני|invoice|fakturah?|receipt|קבלה|זיכוי/i;
const ALLOWED_SYNC_INTERVALS = [5, 10, 15, 30, 60, 120, 240, 360, 720, 1440]; // minutes
const DEFAULT_SYNC_INTERVAL_MIN = 15;

// One Gmail connection per (farm, user). user_id is stored in the entity data.
function getGmailConnectionForUser(farmId, userId) {
  const rows = db.prepare("SELECT id, data FROM entities WHERE entity_type='gmail_connections' AND farm_id=?").all(farmId);
  for (const r of rows) {
    const d = JSON.parse(r.data || '{}');
    if (d.user_id === userId) return { id: r.id, ...d };
  }
  return null;
}

function canWriteFarm(userId, farmId) {
  const u = getUser(userId);
  return !!u && u.is_active !== 0 && (!!u.is_admin || WRITERS.includes(getFarmMember(farmId, userId)?.role));
}

function setGmailConnectionForUser(farmId, userId, data) {
  const existing = getGmailConnectionForUser(farmId, userId);
  const payload = { ...data, user_id: userId };
  if (existing) {
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='gmail_connections' AND id=?")
      .run(JSON.stringify(payload), NOW(), existing.id);
    return { id: existing.id, ...payload };
  }
  const id = uuidv4();
  db.prepare("INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'gmail_connections', ?, ?, ?, ?)")
    .run(id, farmId, JSON.stringify(payload), NOW(), NOW());
  return { id, ...payload };
}

function normalizeSyncInterval(n) {
  const v = parseInt(n, 10);
  if (!ALLOWED_SYNC_INTERVALS.includes(v)) return DEFAULT_SYNC_INTERVAL_MIN;
  return v;
}

// שגיאות OAuth שניסיון חוזר לא יפתור — הטוקן מת וצריך חיבור מחדש של המשתמש.
// invalid_grant הוא המקרה השכיח: מסך הסכמה ב-Google Cloud במצב "Testing" מנפיק
// refresh token שפג אחרי 7 ימים (Google מחזירה אותו עם error_description="Bad Request").
const FATAL_OAUTH_ERRORS = ['invalid_grant', 'invalid_client', 'unauthorized_client'];
const GMAIL_MAX_BACKOFF_MIN = 240;

function isFatalOAuthError(err) {
  if (FATAL_OAUTH_ERRORS.includes(err?.oauthError)) return true;
  // גם גוף התשובה של Gmail API — 401 מגיע כ-"Token has been expired or revoked"
  const text = `${err?.message || ''} ${err?.body || ''}`;
  return /invalid_grant|invalid_client|unauthorized_client|expired or revoked/i.test(text);
}

// כישלון סנכרון: שגיאת OAuth סופית מסמנת needs_reauth (הפולר מפסיק לנסות והמשתמש רואה
// התראה ב-UI); שגיאה חולפת (רשת/429) מקבלת backoff מעריכי, כדי שחיבור שבור לא יכה
// ב-Google כל דקה עד אינסוף.
function recordGmailSyncFailure(farmId, conn, err) {
  const fresh = getGmailConnectionForUser(farmId, conn.user_id);
  if (!fresh) return false;
  const fatal = isFatalOAuthError(err);
  const failCount = (fresh.fail_count || 0) + 1;
  const backoffMin = Math.min(GMAIL_MAX_BACKOFF_MIN, 5 * Math.pow(2, Math.min(failCount - 1, 6)));
  const updated = {
    ...fresh,
    fail_count: failCount,
    last_error: String(err?.message || err).slice(0, 300),
    last_error_at: NOW(),
    needs_reauth: fatal,
    next_retry_at: fatal ? null : Date.now() + backoffMin * 60 * 1000,
  };
  delete updated.id;
  setGmailConnectionForUser(farmId, conn.user_id, updated);
  return fatal;
}

// ─── למידה מ"לא חשבונית" ──────────────────────────────────────────────────────
// כשמשתמש מסמן שקובץ אינו חשבונית, נשמר כלל: שולח + תבנית שם הקובץ. רצפי ספרות
// מנורמלים ל-# כדי שכלל אחד יכסה גם את הקבצים הבאים באותה סדרה
// (01-08-2026_6928738.pdf ו-02-09-2026_7014522.pdf → #-#-#_#.pdf).
function normalizeFilenamePattern(filename) {
  return String(filename || '').toLowerCase().trim().replace(/\d+/g, '#');
}

function getGmailIgnoreRules(farmId) {
  return db.prepare("SELECT id, data FROM entities WHERE entity_type='gmail_ignore_rules' AND farm_id=?").all(farmId)
    .map(r => { try { return { id: r.id, ...JSON.parse(r.data || '{}') }; } catch { return null; } })
    .filter(Boolean);
}

function matchesIgnoreRule(rules, fromEmail, filename) {
  const pattern = normalizeFilenamePattern(filename);
  const from = String(fromEmail || '').toLowerCase();
  return rules.some(r => r.filename_pattern === pattern && (!r.from_email || r.from_email === from));
}

function addGmailIgnoreRule(farmId, { from_email, filename, subject, created_by }) {
  const filename_pattern = normalizeFilenamePattern(filename);
  if (!filename_pattern) return null;
  const from = String(from_email || '').toLowerCase() || null;
  const existing = getGmailIgnoreRules(farmId)
    .find(r => r.filename_pattern === filename_pattern && (r.from_email || null) === from);
  if (existing) return existing;
  const id = uuidv4();
  const data = { from_email: from, filename_pattern, sample_filename: filename, sample_subject: subject || null, created_by: created_by || null };
  db.prepare("INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'gmail_ignore_rules', ?, ?, ?, ?)")
    .run(id, farmId, JSON.stringify(data), NOW(), NOW());
  return { id, ...data };
}

// message_id של חשבוניות שנמחקו ידנית — כדי שסנכרון עם חלון אחורה קבוע לא יחזיר אותן.
function getDismissedGmailMessageIds(farmId) {
  const rows = db.prepare("SELECT data FROM entities WHERE entity_type='gmail_dismissed' AND farm_id=?").all(farmId);
  return rows.map(r => { try { return JSON.parse(r.data || '{}').message_id; } catch { return null; } }).filter(Boolean);
}

function dismissGmailMessageId(farmId, messageId) {
  if (!farmId || !messageId) return;
  const exists = getDismissedGmailMessageIds(farmId).includes(messageId);
  if (exists) return;
  db.prepare("INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, 'gmail_dismissed', ?, ?, ?, ?)")
    .run(uuidv4(), farmId, JSON.stringify({ message_id: messageId }), NOW(), NOW());
}

// GET /api/gmail/status — current user's Gmail connection in their farm
app.get('/api/gmail/status', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.json({ connected: false });
  const conn = getGmailConnectionForUser(user.current_farm_id, req.user.id);
  if (!conn) return res.json({ connected: false, oauth_configured: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) });
  res.json({
    connected: true,
    oauth_configured: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
    email: conn.email,
    last_sync_at: conn.last_sync_at || null,
    label: conn.label || null,
    auto_sync: conn.auto_sync !== false,
    subject_filter: conn.subject_filter || null,
    sync_interval_min: conn.sync_interval_min || DEFAULT_SYNC_INTERVAL_MIN,
    allowed_intervals: ALLOWED_SYNC_INTERVALS,
    needs_reauth: !!conn.needs_reauth,
    last_error: conn.last_error || null,
    last_error_at: conn.last_error_at || null,
    syncing: isGmailSyncRunning(user.current_farm_id, req.user.id),
    progress: getGmailSyncProgress(user.current_farm_id, req.user.id),
    last_sync_result: conn.last_sync_result || null,
  });
});

// GET /api/gmail/connect — start OAuth (token in query because callback can't be authenticated)
app.get('/api/gmail/connect', authMiddleware, (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(400).json({ error: 'Google OAuth לא הוגדר בשרת' });
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  if (denyUnlessRole(res, user, WRITERS)) return;
  // Signed state — survives the redirect to Google and back
  const state = jwt.sign({ user_id: user.id, farm_id: user.current_farm_id, kind: 'gmail' }, JWT_SECRET, { expiresIn: '15m' });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${APP_BASE_URL}/api/gmail/callback`,
    response_type: 'code',
    scope: `openid email ${GMAIL_SCOPE}`,
    access_type: 'offline',
    prompt: 'consent', // force consent screen so we always get a refresh_token
    state,
  });
  res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
});

// GET /api/gmail/callback — Google redirects here with code+state
app.get('/api/gmail/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error || !code || !state) return res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&error=cancelled`);
  let payload;
  try { payload = jwt.verify(state, JWT_SECRET); }
  catch { return res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&error=state_expired`); }
  if (payload.kind !== 'gmail') return res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&error=bad_state`);
  if (!canWriteFarm(payload.user_id, payload.farm_id)) return res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&error=forbidden`);
  try {
    const tokenBody = new URLSearchParams({
      code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: `${APP_BASE_URL}/api/gmail/callback`,
      grant_type: 'authorization_code',
    }).toString();
    const tokenResult = await httpsRequest({
      hostname: 'oauth2.googleapis.com',
      path: '/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(tokenBody),
      },
    }, tokenBody);
    const tokens = JSON.parse(tokenResult.body);
    if (!tokens.access_token || !tokens.refresh_token) {
      console.error('[gmail/callback] missing tokens:', tokens);
      return res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&error=no_refresh_token`);
    }
    // Get user email
    const infoResult = await httpsRequest({
      hostname: 'www.googleapis.com',
      path: '/oauth2/v2/userinfo',
      method: 'GET',
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const gu = JSON.parse(infoResult.body);

    // Preserve existing preferences (interval, label) if the user is re-authorizing
    const existing = getGmailConnectionForUser(payload.farm_id, payload.user_id) || {};
    setGmailConnectionForUser(payload.farm_id, payload.user_id, {
      email: gu.email,
      refresh_token_enc: encryptSecret(tokens.refresh_token),
      access_token_enc: encryptSecret(tokens.access_token),
      access_token_expires_at: Date.now() + (tokens.expires_in || 3600) * 1000,
      connected_at: existing.connected_at || NOW(),
      last_sync_at: existing.last_sync_at || null,
      label: existing.label !== undefined ? existing.label : '', // ברירת מחדל: ללא סינון תווית — זיהוי לפי נושא (חשבונית/invoice/קבלה...)
      auto_sync: existing.auto_sync !== false,
      subject_filter: existing.subject_filter || null,
      sync_interval_min: normalizeSyncInterval(existing.sync_interval_min),
      // חיבור מחדש מנקה מצב כשל — טוקן חדש, מתחילים מאפס
      needs_reauth: false,
      last_error: null,
      last_error_at: null,
      fail_count: 0,
      next_retry_at: null,
    });
    res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&connected=1`);
  } catch (err) {
    console.error('[gmail/callback] error:', String(err?.message || err));
    res.redirect(`${APP_BASE_URL}/Settings?tab=gmail&error=oauth_failed`);
  }
});

// PUT /api/gmail/settings — update label, auto_sync, subject_filter, sync_interval_min
app.put('/api/gmail/settings', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  if (denyUnlessRole(res, user, WRITERS)) return;
  const conn = getGmailConnectionForUser(user.current_farm_id, req.user.id);
  if (!conn) return res.status(404).json({ error: 'אין חיבור Gmail' });
  const { label, auto_sync, subject_filter, sync_interval_min } = req.body || {};
  const updated = { ...conn };
  delete updated.id;
  if (label !== undefined) updated.label = label || null;
  if (auto_sync !== undefined) updated.auto_sync = !!auto_sync;
  if (subject_filter !== undefined) updated.subject_filter = subject_filter || null;
  if (sync_interval_min !== undefined) updated.sync_interval_min = normalizeSyncInterval(sync_interval_min);
  setGmailConnectionForUser(user.current_farm_id, req.user.id, updated);
  res.json({ success: true, sync_interval_min: updated.sync_interval_min });
});

// DELETE /api/gmail/disconnect — only disconnects the calling user
app.delete('/api/gmail/disconnect', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  const conn = getGmailConnectionForUser(user.current_farm_id, req.user.id);
  if (!conn) return res.json({ success: true });
  db.prepare("DELETE FROM entities WHERE entity_type='gmail_connections' AND id=?").run(conn.id);
  res.json({ success: true });
});

// POST /api/gmail/sync — manual sync of the calling user's connection
app.post('/api/gmail/sync', authMiddleware, async (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  if (denyUnlessRole(res, user, WRITERS)) return;
  const conn = getGmailConnectionForUser(user.current_farm_id, req.user.id);
  if (!conn) return res.status(404).json({ error: 'אין חיבור Gmail' });
  if (conn.needs_reauth) {
    return res.status(401).json({
      success: false,
      needs_reauth: true,
      error: 'חיבור ה-Gmail פג תוקף. נתק וחבר מחדש את Gmail בהגדרות.',
    });
  }
  const farmId = user.current_farm_id;
  if (isGmailSyncRunning(farmId, req.user.id)) {
    return res.status(409).json({ success: false, running: true, error: 'סנכרון כבר רץ — המתן לסיומו' });
  }

  // סנכרון ידני סורק חלון אחורה קבוע (ברירת מחדל 30 יום) ולא מ-last_sync_at — אחרת כל
  // סנכרון ידני מצטמצם ל"מעכשיו" (הפולר מעדכן last_sync_at ברקע) ותמיד מחזיר 0.
  // חשבוניות שכבר יובאו מסוננות לפי message_id, ומחיקה ידנית רושמת tombstone.
  const days = Math.min(365, Math.max(1, parseInt(req.body?.days, 10) || 30));

  // רץ ברקע ולא מחזיק את בקשת ה-HTTP: סריקה של 30 יום אורכת דקות (כל PDF עובר חילוץ AI),
  // ו-Cloudflare חותך את החיבור אחרי ~100 שניות — מה שגרם ל"סנכרון נכשל" בממשק בזמן
  // שהשרת דווקא המשיך לעבוד. הממשק מתשאל את /api/gmail/status עד לסיום.
  syncGmailConnection(farmId, conn, { sinceMs: Date.now() - days * 24 * 60 * 60 * 1000 })
    .then(result => {
      console.log(`[gmail/sync] manual done scanned=${result.scanned} saved=${result.saved} skipped=${result.skipped}`);
    })
    .catch(err => {
      if (err?.alreadyRunning) return;
      console.error('[gmail/sync] error:', String(err?.message || err));
      recordGmailSyncFailure(farmId, conn, err);
    });

  res.status(202).json({ success: true, started: true, days });
});

// POST /api/invoices/:id/mark-sent — סימון ידני "נשלח לחשבונות" כשהמסמך הועבר בדרך אחרת
// (וואטסאפ, מייל מתיבה אחרת, נמסר ביד, הספק שלח ישירות). לא שולח כלום — רק מתעד.
// body: { via: 'whatsapp'|'email'|'hand'|'supplier'|'other', sent_at?: 'YYYY-MM-DD', note?: string }
// POST /api/invoices/:id/unmark-sent — ביטול הסימון (ידני או אוטומטי).
const SENT_VIA_LABELS = { whatsapp: 'וואטסאפ', email: 'מייל (מתיבה אחרת)', hand: 'נמסר ביד', supplier: 'הספק שלח ישירות', other: 'מקור אחר' };
function loadInvoiceForWrite(req, res) {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) { res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' }); return null; }
  const farmId = user.current_farm_id;
  const row = db.prepare("SELECT * FROM entities WHERE entity_type='invoices' AND id=?").get(req.params.id);
  if (!row) { res.status(404).json({ error: 'החשבונית לא נמצאה' }); return null; }
  if (row.farm_id !== farmId) { res.status(403).json({ error: 'Forbidden' }); return null; }
  const member = getFarmMember(farmId, req.user.id);
  if (member && member.role === 'viewer') { res.status(403).json({ error: 'משתמש בתפקיד צופה — אין הרשאה' }); return null; }
  let inv = {};
  try { inv = JSON.parse(row.data || '{}'); } catch { inv = {}; }
  return { farmId, inv, user };
}
app.post('/api/invoices/:id/mark-sent', authMiddleware, (req, res) => {
  const ctx = loadInvoiceForWrite(req, res);
  if (!ctx) return;
  const b = req.body || {};
  const via = SENT_VIA_LABELS[b.via] ? b.via : 'other';
  const sentAt = /^\d{4}-\d{2}-\d{2}$/.test(String(b.sent_at || '')) ? `${b.sent_at}T12:00:00.000Z` : NOW();
  const note = String(b.note || '').trim().slice(0, 300);
  const updated = {
    ...ctx.inv,
    sent_to_bookkeeper_at: sentAt,
    sent_to: note || SENT_VIA_LABELS[via],
    sent_via: via,
    sent_manually: true,
    sent_marked_by: ctx.user.full_name || ctx.user.email || null,
    status: 'sent',
  };
  db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='invoices' AND id=?")
    .run(JSON.stringify(updated), NOW(), req.params.id);
  res.json({ success: true, sent_to_bookkeeper_at: sentAt, sent_via: via, sent_to: updated.sent_to });
});
app.post('/api/invoices/:id/unmark-sent', authMiddleware, (req, res) => {
  const ctx = loadInvoiceForWrite(req, res);
  if (!ctx) return;
  const { sent_to_bookkeeper_at, sent_to, sent_via, sent_manually, sent_marked_by, ...rest } = ctx.inv; // eslint-disable-line no-unused-vars
  const updated = { ...rest, status: rest.status === 'sent' ? (rest.extracted_raw ? 'reviewed' : 'pending') : rest.status };
  db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='invoices' AND id=?")
    .run(JSON.stringify(updated), NOW(), req.params.id);
  res.json({ success: true });
});

// POST /api/invoices/:id/not-invoice — הקובץ אינו חשבונית: מנפה (הפיך, ראו restore-invoice), רושם tombstone ולומד כלל
app.post('/api/invoices/:id/not-invoice', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  const farmId = user.current_farm_id;

  const row = db.prepare("SELECT * FROM entities WHERE entity_type='invoices' AND id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: 'החשבונית לא נמצאה' });
  if (row.farm_id !== farmId) return res.status(403).json({ error: 'Forbidden' });
  const member = getFarmMember(farmId, req.user.id);
  if (member && ['viewer', 'worker'].includes(member.role)) return res.status(403).json({ error: 'אין הרשאה' });

  let inv = {};
  try { inv = JSON.parse(row.data || '{}'); } catch { /* פגום — עדיין מוחקים */ }
  const meta = inv.source_meta || {};

  let rule = null, ruleIsNew = false;
  if (meta.attachment_name) {
    const known = new Set(getGmailIgnoreRules(farmId).map(r => r.id));
    rule = addGmailIgnoreRule(farmId, {
      from_email: meta.from,
      filename: meta.attachment_name,
      subject: meta.subject,
      created_by: req.user.id,
    });
    ruleIsNew = !!rule && !known.has(rule.id);
  }
  if (meta.message_id) dismissGmailMessageId(farmId, meta.message_id);
  procurement.unlinkInvoice(farmId, user.full_name || user.email, req.params.id);
  supplierInvoices.exclude(farmId, user.full_name || user.email, req.params.id, { rule_id: ruleIsNew ? rule.id : null });

  res.json({ success: true, rule });
});

// GET /api/gmail/ignore-rules — הכללים שנלמדו מ"לא חשבונית"
app.get('/api/gmail/ignore-rules', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.json({ rules: [] });
  res.json({ rules: getGmailIgnoreRules(user.current_farm_id) });
});

// DELETE /api/gmail/ignore-rules/:id — ביטול כלל שנלמד בטעות
app.delete('/api/gmail/ignore-rules/:id', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user?.current_farm_id) return res.status(400).json({ error: 'משתמש ללא חוות ברירת מחדל' });
  if (denyUnlessRole(res, user, MANAGERS)) return;
  const row = db.prepare("SELECT farm_id FROM entities WHERE entity_type='gmail_ignore_rules' AND id=?").get(req.params.id);
  if (!row) return res.json({ success: true });
  if (row.farm_id !== user.current_farm_id) return res.status(403).json({ error: 'Forbidden' });
  db.prepare("DELETE FROM entities WHERE entity_type='gmail_ignore_rules' AND id=?").run(req.params.id);
  res.json({ success: true });
});

// ─── GMAIL CLIENT HELPERS ─────────────────────────────────────────────────────
async function refreshGmailAccessToken(farmId, conn) {
  const refresh_token = decryptSecret(conn.refresh_token_enc);
  if (!refresh_token) throw new Error('Gmail refresh_token unavailable');
  const body = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    client_secret: GOOGLE_CLIENT_SECRET,
    refresh_token,
    grant_type: 'refresh_token',
  }).toString();
  const result = await httpsRequest({
    hostname: 'oauth2.googleapis.com',
    path: '/token',
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
    },
  }, body);
  const tokens = JSON.parse(result.body);
  if (!tokens.access_token) {
    // חשוב לכלול את tokens.error עצמו: Google מחזירה invalid_grant עם
    // error_description="Bad Request" בלבד, וההודעה יוצאת חסרת משמעות בלעדיו.
    const detail = [tokens.error, tokens.error_description].filter(Boolean).join(' — ') || 'unknown';
    const err = new Error('Refresh failed: ' + detail);
    err.oauthError = tokens.error || null;
    throw err;
  }
  // Disconnected while the refresh was in flight → don't resurrect the connection.
  const current = getGmailConnectionForUser(farmId, conn.user_id);
  if (!current) return tokens.access_token;
  const updated = {
    ...current,
    access_token_enc: encryptSecret(tokens.access_token),
    access_token_expires_at: Date.now() + (tokens.expires_in || 3600) * 1000,
  };
  delete updated.id;
  setGmailConnectionForUser(farmId, conn.user_id, updated);
  return tokens.access_token;
}

async function ensureGmailAccessToken(farmId, conn) {
  const now = Date.now();
  if (conn.access_token_enc && conn.access_token_expires_at && conn.access_token_expires_at > now + 60_000) {
    const t = decryptSecret(conn.access_token_enc);
    if (t) return t;
  }
  return refreshGmailAccessToken(farmId, conn);
}

async function gmailApiGet(accessToken, pathAndQuery) {
  const result = await httpsRequest({
    hostname: 'gmail.googleapis.com',
    path: pathAndQuery,
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (result.status !== 200) {
    throw new Error(`Gmail API ${result.status}: ${result.body.slice(0, 200)}`);
  }
  return JSON.parse(result.body);
}

// Decode base64url payload returned by Gmail API
function b64urlToBuffer(s) {
  return Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// ─── OUTBOUND: שליחת חשבונית כ-PDF למנהלת החשבונות ─────────────────────────────

// POST ל-Gmail API (מקביל ל-gmailApiGet). זורק שגיאה עם .status על תשובה שאינה 200.
async function gmailApiPost(accessToken, pathAndQuery, jsonBody) {
  const body = JSON.stringify(jsonBody);
  const result = await httpsRequest({
    hostname: 'gmail.googleapis.com',
    path: pathAndQuery,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
  }, body);
  if (result.status !== 200) {
    const err = new Error(`Gmail API ${result.status}: ${result.body.slice(0, 300)}`);
    err.status = result.status;
    err.body = result.body;
    throw err;
  }
  return JSON.parse(result.body);
}

// קידוד base64 עם שבירת שורות ל-76 תווים (תקן MIME)
function b64Lines(buf) {
  return Buffer.from(buf).toString('base64').replace(/(.{76})/g, '$1\r\n');
}

// קידוד כותרת לא-ASCII (נושא) כ-RFC 2047, בחלקים בטוחים מבחינת UTF-8
function encodeHeaderWord(str) {
  const s = String(str || '');
  if (/^[\x00-\x7F]*$/.test(s)) return s; // ASCII בלבד — אין צורך בקידוד
  const chars = Array.from(s);
  const chunks = [];
  let cur = '';
  for (const ch of chars) {
    if (Buffer.byteLength(cur + ch) > 39) { chunks.push(cur); cur = ch; }
    else cur += ch;
  }
  if (cur) chunks.push(cur);
  return chunks
    .map(c => `=?UTF-8?B?${Buffer.from(c, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

// בניית הודעת MIME (multipart/mixed) עם קובץ מצורף, מקודדת base64url ל-Gmail API
function buildRawEmail({ to, cc, subject, text, attachment }) {
  const boundary = 'ff_' + uuidv4().replace(/-/g, '');
  const enc = encodeURIComponent(attachment.filename);
  const headers = [
    `To: ${to}`,
    cc ? `Cc: ${cc}` : null,
    `Subject: ${encodeHeaderWord(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].filter(Boolean);

  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64Lines(Buffer.from(text, 'utf8')),
    `--${boundary}`,
    `Content-Type: ${attachment.mime}; name="invoice.pdf"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename*=UTF-8''${enc}`,
    '',
    b64Lines(attachment.buffer),
    `--${boundary}--`,
    '',
  ];

  const mime = headers.join('\r\n') + '\r\n\r\n' + body.join('\r\n');
  return Buffer.from(mime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// שליחה בפועל דרך חיבור ה-Gmail של המשתמש
async function sendGmailMessage(farmId, conn, rawEmail) {
  const token = await ensureGmailAccessToken(farmId, conn);
  return gmailApiPost(token, '/gmail/v1/users/me/messages/send', { raw: rawEmail });
}

// בניית הודעת text/plain פשוטה (ללא קובץ מצורף) — לשימוש במייל הזמנה
function buildPlainRawEmail({ to, subject, text }) {
  const headers = [
    `To: ${to}`,
    `Subject: ${encodeHeaderWord(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ];
  const mime = headers.join('\r\n') + '\r\n\r\n' + b64Lines(Buffer.from(text, 'utf8'));
  return Buffer.from(mime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// המרת קובץ החשבונית ל-PDF. PDF מקורי מצורף כמו שהוא; תמונה מומרת (jimp→pdf-lib).
async function invoiceFileToPdf(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return fs.readFileSync(filePath);

  return imagesToPdf([filePath]);
}

// כמה תמונות (עמודי סריקה) → PDF אחד, עמוד לכל תמונה. רוחב העמוד הוא רוחב A4 והגובה
// לפי יחס התמונה — כך ה-PDF נפתח ומודפס בגודל מסמך רגיל ולא בגודל הפיקסלים.
const PDF_PAGE_WIDTH_PT = 595; // A4
async function imagesToPdf(imagePaths) {
  const { PDFDocument } = require('pdf-lib');
  const Jimp = require('jimp');
  const pdf = await PDFDocument.create();
  for (const p of imagePaths) {
    const img = await Jimp.read(p); // jimp מתקן אוריינטציית EXIF בקריאה
    if (Math.max(img.bitmap.width, img.bitmap.height) > 2200) img.scaleToFit(2200, 2200);
    img.quality(82);
    const image = await pdf.embedJpg(await img.getBufferAsync(Jimp.MIME_JPEG));
    const w = PDF_PAGE_WIDTH_PT, h = Math.round(PDF_PAGE_WIDTH_PT * image.height / image.width);
    pdf.addPage([w, h]).drawImage(image, { x: 0, y: 0, width: w, height: h });
  }
  return Buffer.from(await pdf.save());
}

function fmtInvoiceMoney(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n.toLocaleString('he-IL', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

// נושא קל לזיהוי:  חשבונית • <ספק> • מס׳ <מספר> • <סכום>₪ • <תאריך>
function buildBookkeeperSubject(inv) {
  const parts = ['חשבונית'];
  if (inv.supplier_name) parts.push(String(inv.supplier_name).trim());
  if (inv.invoice_number) parts.push(`מס׳ ${inv.invoice_number}`);
  const total = fmtInvoiceMoney(inv.total);
  if (total) parts.push(`${total}₪`);
  if (inv.date) parts.push(inv.date);
  return parts.join(' • ');
}

// גוף מייל מובנה בעברית עם הפרטים שחולצו
function buildBookkeeperBody(inv, businessName) {
  const rows = [
    ['ספק', inv.supplier_name],
    ['ח.פ / עוסק', inv.supplier_vat_id],
    ['מספר חשבונית', inv.invoice_number],
    ['תאריך', inv.date],
    ['סכום כולל', fmtInvoiceMoney(inv.total) && `${fmtInvoiceMoney(inv.total)} ${inv.currency || 'ILS'}`],
    ['מתוכו מע"מ', fmtInvoiceMoney(inv.vat_amount) && `${fmtInvoiceMoney(inv.vat_amount)} ${inv.currency || 'ILS'}`],
  ];
  const lines = ['שלום,', '', 'מצורפת חשבונית לטיפול. להלן הפרטים:', ''];
  for (const [label, val] of rows) {
    if (val) lines.push(`• ${label}: ${String(val).trim()}`);
  }
  lines.push('', businessName ? `בברכה,\n${businessName}` : 'בברכה,');
  lines.push('', '— נשלח ממערכת farm-flow —');
  return lines.join('\n');
}

// שם קובץ PDF קריא ובטוח
function buildInvoiceFilename(inv) {
  const supplier = (inv.supplier_name || 'חשבונית').trim();
  const date = String(inv.date || '').replace(/[./]/g, '-');
  const parts = ['חשבונית', supplier];
  if (inv.invoice_number) parts.push(String(inv.invoice_number));
  if (date) parts.push(date);
  const name = parts.join('_').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_').replace(/^_+|_+$/g, '');
  return `${name}.pdf`;
}

// Walk message parts and collect attachments matching invoice MIME types
function collectInvoiceAttachments(payload) {
  const out = [];
  const visit = (part) => {
    if (!part) return;
    const mime = (part.mimeType || '').toLowerCase();
    const filename = part.filename || '';
    const isAttachment = filename && part.body && part.body.attachmentId;
    const isInvoiceLike = /pdf|jpeg|jpg|png|webp/i.test(mime) || /\.(pdf|jpe?g|png|webp)$/i.test(filename);
    // תמונות זעירות הן כמעט תמיד לוגו בחתימת המייל (image001.png וחבריו) ולא חשבונית —
    // בלי הסינון הן נשמרות כחשבוניות "ממתינות" ריקות ומזהמות את הרשימה.
    const isSignatureImage = !/pdf/i.test(mime) && (part.body.size || 0) < 30 * 1024;
    if (isAttachment && isInvoiceLike && !isSignatureImage) {
      out.push({ filename, mimeType: mime, attachmentId: part.body.attachmentId, size: part.body.size || 0 });
    }
    if (Array.isArray(part.parts)) part.parts.forEach(visit);
  };
  visit(payload);
  return out;
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return null;
  const h = headers.find(x => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value || null;
}

function parseEmailAddress(raw) {
  if (!raw) return { name: null, email: null };
  const m = raw.match(/^(.*?)<([^>]+)>\s*$/);
  if (m) return { name: m[1].replace(/"/g, '').trim() || null, email: m[2].trim().toLowerCase() };
  return { name: null, email: raw.trim().toLowerCase() };
}

// נעילה לכל חיבור. בלעדיה פולר + לחיצות "סנכרן עכשיו" רצים במקביל, וכל ריצה מחזיקה
// snapshot משלה של seenInvoiceKeys — כך שכולן מייבאות שוב את אותן חשבוניות (ראינו 48
// קבצים ייחודיים שהפכו ל-110 רשומות).
const gmailSyncLocks = new Set();
// התקדמות חיה של סריקה שרצה, לתצוגה בממשק (בזיכרון בלבד — נמחקת בסיום ובאתחול השרת)
const gmailSyncProgress = new Map();
const gmailLockKey = (farmId, userId) => `${farmId}:${userId}`;

function isGmailSyncRunning(farmId, userId) {
  return gmailSyncLocks.has(gmailLockKey(farmId, userId));
}

function getGmailSyncProgress(farmId, userId) {
  return gmailSyncProgress.get(gmailLockKey(farmId, userId)) || null;
}

async function syncGmailConnection(farmId, conn, opts = {}) {
  if (!conn) throw new Error('No Gmail connection');
  const lockKey = gmailLockKey(farmId, conn.user_id);
  if (gmailSyncLocks.has(lockKey)) {
    const err = new Error('סנכרון Gmail כבר רץ עבור חיבור זה');
    err.alreadyRunning = true;
    throw err;
  }
  gmailSyncLocks.add(lockKey);
  gmailSyncProgress.set(lockKey, { scanned: 0, saved: 0, skipped: 0, total: 0, phase: 'starting', started_at: Date.now() });
  try {
    return await runGmailSync(farmId, conn, opts);
  } finally {
    gmailSyncLocks.delete(lockKey);
    gmailSyncProgress.delete(lockKey);
  }
}

// ─── ניתוב מסמכי עובדים ───────────────────────────────────────────────────────
// מסמך שהגיע במייל ואינו חשבונית מכיל לרוב את מספר הדרכון של העובד, ולכן אפשר לשייך
// אותו אוטומטית ל-general_documents שלו במקום ליצור חשבונית מיותרת.
const normPassport = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function tryFileAsEmployeeDocument(farmId, localPath, ctx) {
  let data;
  try {
    ctx.reportProgress?.(`extracting:${ctx.attachment_name}`);
    const r = await runDocumentExtraction(localPath, 'employee_document');
    data = r.data || {};
  } catch (err) {
    console.log(`[gmail-sync] employee-doc check failed for ${ctx.attachment_name}: ${String(err?.message || err).slice(0, 80)}`);
    return null;
  }
  if (data.is_employee_document === false) return null;

  // דורשים 6 תווים לפחות — מספר קצר מדי מזמין התאמות שגויות
  const found = (Array.isArray(data.passport_numbers) ? data.passport_numbers : [])
    .map(normPassport).filter(p => p.length >= 6);
  if (!found.length) return null;

  const employees = db.prepare("SELECT id, data FROM entities WHERE entity_type='employees' AND farm_id=?").all(farmId)
    .map(r => { try { return { id: r.id, ...JSON.parse(r.data || '{}') }; } catch { return null; } })
    .filter(Boolean);

  const match = employees.find(e => e.passport_number && found.includes(normPassport(e.passport_number)));
  if (!match) return null;

  const docName = [data.document_kind || 'מסמך מהמייל', ctx.attachment_name].filter(Boolean).join(' — ');
  const general_documents = [
    ...(Array.isArray(match.general_documents) ? match.general_documents : []),
    {
      document_name: docName,
      document_url: ctx.file_url,
      upload_date: NOW(),
      source: 'gmail',
      source_meta: { message_id: ctx.message_id, subject: ctx.subject, from: ctx.from, attachment_name: ctx.attachment_name },
    },
  ];
  const updated = { ...match, general_documents };
  delete updated.id;
  db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='employees' AND id=?")
    .run(JSON.stringify(updated), NOW(), match.id);

  return {
    employee_id: match.id,
    employee_name: match.full_name || `${match.first_name || ''} ${match.last_name || ''}`.trim(),
    passport_number: match.passport_number,
    document_kind: data.document_kind || null,
  };
}

// מייל יוצא של האפליקציה: נשלח מחשבון ה-Gmail המחובר, הנושא בפורמט buildBookkeeperSubject
// ("חשבונית • …" עם מפרידי •) וכל הקבצים המצורפים בפורמט buildInvoiceFilename ("חשבונית_…pdf").
function isOwnBookkeeperMail(conn, fromEmail, subject, attachments) {
  const me = String(conn?.email || '').toLowerCase().trim();
  if (!me || String(fromEmail || '').toLowerCase().trim() !== me) return false;
  const subj = String(subject || '').trim();
  if (!/^(fwd?:\s*|re:\s*)*חשבונית(\s+•\s+|$)/i.test(subj)) return false;
  return attachments.length > 0 && attachments.every(a => /^חשבונית_.*\.pdf$/i.test(String(a.filename || '')));
}

async function runGmailSync(farmId, conn, opts = {}) {
  const accessToken = await ensureGmailAccessToken(farmId, conn);

  // Build search query: messages with attachments since last sync (or 30 days back on first run).
  // opts.sinceMs overrides — manual sync uses a fixed lookback so it can catch already-arrived emails
  // that predate last_sync_at (otherwise repeated manual syncs keep narrowing the window to "now").
  const sinceMs = opts.sinceMs != null
    ? opts.sinceMs
    : (conn.last_sync_at ? new Date(conn.last_sync_at).getTime() : Date.now() - 30 * 24 * 60 * 60 * 1000);
  const sinceSec = Math.floor(sinceMs / 1000);
  const labelPart = conn.label ? `label:"${conn.label}"` : '';
  const q = `has:attachment after:${sinceSec} ${labelPart}`.trim();

  const subjectRegex = conn.subject_filter ? new RegExp(conn.subject_filter, 'i') : INVOICE_SUBJECT_REGEX;

  let pageToken = null;
  let scanned = 0, saved = 0, skipped = 0, total = 0, filedToEmployees = 0;
  let deliveryNotes = 0; // תעודות משלוח שדולגו

  // דיווח התקדמות לממשק. total הוא resultSizeEstimate של Gmail — הערכה בלבד, ולכן
  // הממשק מציג "~" ומגביל את האחוז ל-100.
  const progressKey = gmailLockKey(farmId, conn.user_id);
  const reportProgress = (phase) => {
    if (!gmailSyncProgress.has(progressKey)) return;
    gmailSyncProgress.set(progressKey, {
      ...gmailSyncProgress.get(progressKey),
      scanned, saved, skipped, total, filedToEmployees, phase,
    });
  };

  // דילוג על מיילים שכבר יובאו — וגם על כאלה שהחשבונית שלהם נמחקה ידנית, אחרת חלון
  // אחורה קבוע היה מחזיר אותן בכל סנכרון.
  const invoiceMetas = db.prepare("SELECT data FROM entities WHERE entity_type='invoices' AND farm_id=?").all(farmId)
    .map(r => { try { return JSON.parse(r.data || '{}'); } catch { return null; } })
    .filter(Boolean);
  const seenInvoiceKeys = new Set([
    ...invoiceMetas.map(d => d.source_meta?.message_id).filter(Boolean),
    ...getDismissedGmailMessageIds(farmId),
  ]);
  // אותו קובץ בייט-בייט שהגיע שוב (העברה/תזכורת ממייל אחר) — message_id שונה, ו-findExistingInvoice
  // מנוטרל כשהחילוץ לא החזיר סכום. sha256 של תוכן הקובץ תופס את זה בלי תלות בחילוץ.
  const seenFileHashes = new Set([
    ...invoiceMetas.map(d => d.source_meta?.file_sha256),
    ...invoiceMetas.map(d => d.source_meta?.sent_pdf_sha256), // ה-PDF שהאפליקציה שלחה למנהלת החשבונות
  ].filter(Boolean));
  const ignoreRules = getGmailIgnoreRules(farmId);
  // שולחים מוכרים — מי שכבר שלח חשבונית שיובאה, או כתובת שרשומה על ספק. מייל מהם עם קובץ
  // מצורף נכנס גם כשהנושא לא מכיל "חשבונית" (ספקים כותבים נושא חופשי / עם שגיאות הקלדה).
  // החשבון המחובר עצמו לא נחשב — העברות עצמיות ומיילים יוצאים עדיין צריכים נושא מתאים.
  const ownEmail = String(conn.email || '').toLowerCase().trim();
  const knownSenders = new Set([
    ...invoiceMetas.filter(d => !d.not_invoice).map(d => d.source_meta?.from),
    ...db.prepare("SELECT data FROM entities WHERE entity_type='suppliers' AND farm_id=?").all(farmId)
      .flatMap(r => { try { const s = JSON.parse(r.data || '{}'); return Array.isArray(s.email_addresses) ? s.email_addresses : []; } catch { return []; } }),
  ].filter(Boolean).map(e => String(e).toLowerCase().trim()).filter(e => e && e !== ownEmail));

  do {
    const listPath = `/gmail/v1/users/me/messages?q=${encodeURIComponent(q)}&maxResults=25${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const list = await gmailApiGet(accessToken, listPath);
    const messages = list.messages || [];
    pageToken = list.nextPageToken || null;
    if (list.resultSizeEstimate) total = Math.max(total, list.resultSizeEstimate);
    reportProgress('scanning');

    for (const msg of messages) {
      scanned++;
      if (seenInvoiceKeys.has(msg.id)) { skipped++; reportProgress('scanning'); continue; }
      const full = await gmailApiGet(accessToken, `/gmail/v1/users/me/messages/${msg.id}?format=full`);
      const headers = full.payload?.headers || [];
      const subject = getHeader(headers, 'Subject') || '';
      const from = parseEmailAddress(getHeader(headers, 'From'));
      const dateHeader = getHeader(headers, 'Date');
      const attachments = collectInvoiceAttachments(full.payload);

      // Apply subject filter (or accept when a configured label is matching the messages)
      const subjectMatched = !!conn.label || subjectRegex.test(subject)
        || attachments.some(a => subjectRegex.test(a.filename || ''));
      // שולח מוכר בלי נושא מתאים: נכנס רק אם החילוץ מזהה מסמך חשבונאי עם מספר (ראו למטה) —
      // אחרת ספקים מוכרים מכניסים דוחות חובות פתוחים, כרטסות ובקשות תשלום כ"חשבוניות".
      const viaKnownSender = !subjectMatched && knownSenders.has(String(from.email || '').toLowerCase().trim());
      const subjectOk = subjectMatched || viaKnownSender;
      if (!subjectOk || attachments.length === 0) {
        if (attachments.length > 0) console.log(`[gmail-sync] subject not matched, unknown sender ${from.email} (${subject.slice(0, 60)}) — skipped`);
        skipped++; reportProgress('scanning'); continue;
      }

      // המייל שהאפליקציה עצמה שלחה למנהלת החשבונות (נושא "חשבונית • ספק • מס׳ …" מחשבון המשתמש)
      // מופיע ב-has:attachment דרך תיקיית "נשלח". לא חשבונית חדשה — מדלגים בלי חילוץ.
      if (isOwnBookkeeperMail(conn, from.email, subject, attachments)) {
        console.log(`[gmail-sync] own outgoing bookkeeper mail (${subject.slice(0, 60)}) — skipped`);
        dismissGmailMessageId(farmId, msg.id);
        seenInvoiceKeys.add(msg.id);
        skipped++; reportProgress('scanning');
        continue;
      }

      // קבצים שהמשתמש כבר סימן כ"לא חשבונית" — מדלגים לפני החילוץ, כדי לא לבזבז קריאת AI
      const keptAttachments = attachments.filter(att => !matchesIgnoreRule(ignoreRules, from.email, att.filename));
      if (keptAttachments.length === 0) { skipped++; reportProgress('scanning'); seenInvoiceKeys.add(msg.id); continue; }

      let msgSaved = 0, msgDeliveryNotes = 0;
      for (const att of keptAttachments) {
        try {
          const attRes = await gmailApiGet(accessToken, `/gmail/v1/users/me/messages/${msg.id}/attachments/${att.attachmentId}`);
          const buf = b64urlToBuffer(attRes.data);
          const fileSha256 = crypto.createHash('sha256').update(buf).digest('hex');
          if (seenFileHashes.has(fileSha256)) {
            console.log(`[gmail-sync] identical file already imported (${att.filename}) — skipped`);
            skipped++;
            reportProgress('scanning');
            continue;
          }
          const safeExt = (path.extname(att.filename) || (att.mimeType.includes('pdf') ? '.pdf' : '.jpg')).toLowerCase();
          const localName = `gmail_${uuidv4()}${safeExt}`;
          const localPath = path.join(UPLOADS_DIR, localName);
          fs.writeFileSync(localPath, buf);
          recordUpload(localName, farmId, { original_name: att.filename, uploader_id: conn.user_id });

          // חילוץ AI — אם נכשל (למשל אין מפתח Claude ל-PDF), עדיין שומרים את החשבונית
          // כ"ממתינה" עם הקובץ המצורף, כדי שהמשתמש ימלא ידנית. כך הייבוא מהמייל עובד תמיד.
          let method = 'none', extracted = {};
          try {
            reportProgress(`extracting:${att.filename}`);
            const r = await runDocumentExtraction(localPath, 'invoice');
            method = r.method; extracted = r.data || {};
            if (!extracted || Object.keys(extracted).length === 0 || !extracted.total) {
              console.log(`[gmail-sync] no fields extracted from ${att.filename}, keeping file as pending`);
            }
          } catch (exErr) {
            console.log(`[gmail-sync] extraction failed for ${att.filename} (${String(exErr?.message || exErr).slice(0, 80)}) — saving as pending for manual entry`);
          }

          if (viaKnownSender && !(extracted?.invoice_number
              && ['tax_invoice', 'deal_invoice', 'receipt', 'credit'].includes(extracted?.invoice_type))) {
            console.log(`[gmail-sync] known sender, subject not matched and ${att.filename} not recognized as an invoice (${method}) — skipped`);
            try { fs.unlinkSync(localPath); } catch {}
            skipped++;
            reportProgress('scanning');
            continue;
          }

          // תעודת משלוח — לא חשבונית. לא נשמרת, ולא מנסים לתייק כמסמך עובד.
          if (extracted?.invoice_type === 'delivery_note') {
            console.log(`[gmail-sync] ${att.filename} is a delivery note — skipped`);
            try { fs.unlinkSync(localPath); } catch {}
            msgDeliveryNotes++; deliveryNotes++; skipped++;
            reportProgress('scanning');
            continue;
          }

          // לא חשבונית? ייתכן שזה מסמך של עובד (פוליסה, אישור משרד הפנים, ויזה).
          // הקריאה הנוספת ל-AI רצה רק כאן — כלומר רק על מסמכים שכבר נכשלו כחשבונית.
          if (!extracted?.total) {
            const fileUrlBase0 = process.env.PUBLIC_FILE_URL_BASE || APP_BASE_URL;
            const filed = await tryFileAsEmployeeDocument(farmId, localPath, {
              file_url: `${fileUrlBase0}/uploads/${localName}`,
              attachment_name: att.filename,
              subject,
              from: from.email,
              message_id: msg.id,
              reportProgress,
            });
            if (filed) {
              console.log(`[gmail-sync] ${att.filename} → תיק העובד ${filed.employee_name} (דרכון ${filed.passport_number})`);
              filedToEmployees++;
              seenInvoiceKeys.add(msg.id);
              dismissGmailMessageId(farmId, msg.id); // לא יחזור כחשבונית בסריקה הבאה
              reportProgress('scanning');
              continue;
            }
          }

          // אותה חשבונית שהגיעה גם בתזכורת/העברה — מדלגים לפי תוכן, לא לפי message_id
          const dup = findExistingInvoice(farmId, extracted, att.filename, from.email);
          if (dup) {
            console.log(`[gmail-sync] duplicate of invoice ${dup.id} (${att.filename}) — skipped`);
            fs.unlinkSync(localPath);
            db.prepare("DELETE FROM entities WHERE entity_type = 'uploads' AND id = ?").run(`up_${localName}`);
            skipped++;
            reportProgress('scanning');
            continue;
          }

          // Use From email as a hint when supplier_name missing
          const supplier = findOrCreateSupplier(farmId, {
            name: extracted.supplier_name || from.name,
            vat_id: extracted.supplier_vat_id,
            phone: extracted.supplier_phone,
            address: extracted.supplier_address,
            email: from.email,
          });

          const fileUrlBase = process.env.PUBLIC_FILE_URL_BASE || APP_BASE_URL;
          saveInvoiceFromExtraction(
            farmId, supplier.id, extracted,
            { file_url: `${fileUrlBase}/uploads/${localName}`, filename: localName },
            'gmail',
            { message_id: msg.id, subject, from: from.email, date: dateHeader, attachment_name: att.filename, method, file_sha256: fileSha256 }
          );
          seenFileHashes.add(fileSha256);
          saved++; msgSaved++;
          reportProgress('scanning');
        } catch (attErr) {
          console.error('[gmail-sync] attachment failed:', att.filename, String(attErr?.message || attErr));
        }
      }
      // מייל שהכיל רק תעודות משלוח — נרשם כ-dismissed, אחרת החלון האחורי היה מחלץ אותו מחדש בכל סנכרון
      if (msgDeliveryNotes > 0 && msgSaved === 0) dismissGmailMessageId(farmId, msg.id);
      seenInvoiceKeys.add(msg.id);
    }
  } while (pageToken);

  // קוראים מחדש מה-DB ולא כותבים את conn המקורי: ensureGmailAccessToken אולי רענן טוקן
  // באמצע הריצה, וכתיבת העותק הישן הייתה דורסת אותו בטוקן שכבר פג.
  const fresh = getGmailConnectionForUser(farmId, conn.user_id);
  // החיבור נותק באמצע הסנכרון → לא כותבים אותו מחדש (היה מחזיר את הטוקנים שנמחקו)
  if (!fresh) {
    console.log(`[gmail-sync] connection removed mid-sync farm=${farmId} — not saving state`);
    return { scanned, saved, skipped, filedToEmployees };
  }
  const updated = {
    ...fresh,
    last_sync_at: NOW(),
    last_sync_result: { scanned, saved, skipped, filedToEmployees, deliveryNotes },
    needs_reauth: false,
    last_error: null,
    last_error_at: null,
    fail_count: 0,
    next_retry_at: null,
  };
  delete updated.id;
  setGmailConnectionForUser(farmId, conn.user_id, updated);
  console.log(`[gmail-sync] done scanned=${scanned} saved=${saved} skipped=${skipped} filedToEmployees=${filedToEmployees}`);
  return { scanned, saved, skipped, filedToEmployees };
}

// ─── BACKGROUND GMAIL POLLER ───────────────────────────────────────────────────
// Tick runs every TICK_INTERVAL_MIN minutes (default 1). For each connection,
// we check whether the user-configured sync_interval_min has elapsed since
// last_sync_at, and only sync those that are due.
const GMAIL_TICK_INTERVAL_MIN = Math.max(1, parseInt(process.env.GMAIL_TICK_INTERVAL_MIN || '1', 10));
let gmailSyncRunning = false;
async function gmailPollerTick() {
  if (gmailSyncRunning) return;
  gmailSyncRunning = true;
  try {
    const rows = db.prepare("SELECT id, farm_id, data FROM entities WHERE entity_type='gmail_connections'").all();
    const now = Date.now();
    for (const r of rows) {
      let conn;
      try { conn = { id: r.id, ...JSON.parse(r.data || '{}') }; } catch { continue; }
      if (conn.auto_sync === false) continue;
      if (!canWriteFarm(conn.user_id, r.farm_id)) continue; // הוסר מהמשק או הפך לצופה
      // חיבור מת (invalid_grant) לא ינסה שוב לבד — רק חיבור מחדש של המשתמש מנקה את הדגל.
      // בלי זה הפולר מכה ב-Google כל דקה עד אינסוף (~1,400 בקשות כושלות ביום).
      if (conn.needs_reauth) continue;
      if (conn.next_retry_at && now < conn.next_retry_at) continue; // backoff אחרי כשל חולף
      const intervalMs = normalizeSyncInterval(conn.sync_interval_min) * 60 * 1000;
      const lastMs = conn.last_sync_at ? new Date(conn.last_sync_at).getTime() : 0;
      if (lastMs && (now - lastMs) < intervalMs) continue; // not due yet
      try {
        const result = await syncGmailConnection(r.farm_id, conn);
        if (result.saved > 0 || result.scanned > 0) {
          console.log(`[gmail-poller] farm=${r.farm_id} user=${conn.user_id} email=${conn.email} scanned=${result.scanned} saved=${result.saved}`);
        }
      } catch (err) {
        const fatal = recordGmailSyncFailure(r.farm_id, conn, err);
        console.error(`[gmail-poller] farm=${r.farm_id} user=${conn.user_id} failed:`, String(err?.message || err), fatal ? '— needs re-auth, poller stopped for this connection' : '— will retry with backoff');
      }
    }
  } finally {
    gmailSyncRunning = false;
  }
}
if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  setInterval(gmailPollerTick, GMAIL_TICK_INTERVAL_MIN * 60 * 1000);
  console.log(`[gmail-poller] enabled, tick=${GMAIL_TICK_INTERVAL_MIN}min, allowed intervals=${ALLOWED_SYNC_INTERVALS.join(',')}min`);
}

// ─── FACE EXTRACTION FROM PASSPORT ──────────────────────────────────────────
// Crops the photo region from a passport bio-data page using jimp (pure JS).
// Passport photo is typically on the LEFT side: ~38% width × ~50% height,
// starting at ~8% from top.
app.post('/api/extract-face', authMiddleware, async (req, res) => {
  const { file_url } = req.body;
  if (!file_url) return res.status(400).json({ error: 'file_url required' });

  try {
    const filename = path.basename(file_url.split('?')[0]);
    const filePath = path.join(UPLOADS_DIR, filename);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    if (!userCanAccessUpload(getUser(req.user.id), filename)) return res.status(403).json({ error: 'Forbidden' });

    // Try jimp — graceful fallback: return original if not installed
    let Jimp;
    try { Jimp = require('jimp'); } catch (_) {
      console.warn('[extract-face] jimp not available, returning original');
      return res.json({ success: true, face_url: file_url, method: 'original' });
    }

    const image = await Jimp.read(filePath);
    const w = image.bitmap.width;
    const h = image.bitmap.height;

    // Portrait vs landscape: passport photo is always on the shorter left edge
    const isPortrait = h >= w;
    let cropX, cropY, cropW, cropH;
    if (isPortrait) {
      // Upright passport scan — photo in lower-left quadrant
      cropX = 0;
      cropY = Math.floor(h * 0.08);
      cropW = Math.floor(w * 0.40);
      cropH = Math.floor(h * 0.52);
    } else {
      // Landscape scan — photo in upper-left area
      cropX = Math.floor(w * 0.02);
      cropY = Math.floor(h * 0.05);
      cropW = Math.floor(w * 0.28);
      cropH = Math.floor(h * 0.75);
    }

    // Ensure crop dimensions are valid
    cropW = Math.min(cropW, w - cropX);
    cropH = Math.min(cropH, h - cropY);
    if (cropW < 20 || cropH < 20) {
      return res.json({ success: true, face_url: file_url, method: 'original' });
    }

    image.crop(cropX, cropY, cropW, cropH);

    const outName = `face_${uuidv4()}.jpg`;
    const outPath = path.join(UPLOADS_DIR, outName);
    await image.quality(88).writeAsync(outPath);
    registerUpload({ filename: outName }, getUser(req.user.id));

    // Build URL same way as /upload
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const hostWithoutPort = host.split(':')[0];
    const protocol = req.headers['x-forwarded-proto'] || 'http';
    const face_url = `${protocol}://${hostWithoutPort}/uploads/${outName}`;

    console.log(`[extract-face] cropped ${cropW}×${cropH} from ${w}×${h} → ${outName}`);
    res.json({ success: true, face_url, method: 'jimp' });
  } catch (err) {
    console.error('[extract-face] error:', String(err?.message || err));
    // Don't fail — return original passport URL as fallback
    res.json({ success: true, face_url: file_url, method: 'original', warn: String(err?.message || err) });
  }
});

// Upload file — returns { file_url } pointing to /uploads/<uuid>.<ext>
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  registerUpload(req.file, getUser(req.user.id));
  // Build URL that goes through nginx (port 80), not direct to backend
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const hostWithoutPort = host.split(':')[0];
  const protocol = req.headers['x-forwarded-proto'] || 'http';
  const file_url = `${protocol}://${hostWithoutPort}/uploads/${req.file.filename}`;
  res.json({ file_url, filename: req.file.filename, size: req.file.size });
});

// ─── FIRST-TIME ADMIN SETUP ───────────────────────────────────────────────────
// Disabled unless SETUP_SECRET env var is explicitly set
app.post('/api/admin/setup', async (req, res) => {
  const SETUP_SECRET = process.env.SETUP_SECRET;
  if (!SETUP_SECRET) return res.status(403).json({ error: 'Setup endpoint is disabled' });

  const adminCount = db.prepare('SELECT COUNT(*) as cnt FROM users WHERE is_admin = 1').get();
  if (adminCount.cnt > 0) {
    return res.status(403).json({ error: 'Admin already exists. Use login instead.' });
  }
  const { email, secret } = req.body;
  if (secret !== SETUP_SECRET) return res.status(403).json({ error: 'Invalid setup secret' });
  if (!email) return res.status(400).json({ error: 'Email required' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found' });

  db.prepare('UPDATE users SET is_admin = 1, updated_at = ? WHERE id = ?').run(NOW(), user.id);
  res.json({ success: true, message: `${email} is now an admin` });
});

// ─── AUTH ─────────────────────────────────────────────────────────────────────
const mailer = require('./mailer');
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();
const strongPassword = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 200 && /[A-Za-z\u0590-\u05FF]/.test(p) && /\d/.test(p);
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

// שולח מיילי מערכת דרך חיבור ה-Gmail של מנהל המערכת, כשאין SMTP מוגדר
mailer.setFallbackSender({
  conn() {
    const admins = db.prepare('SELECT id, current_farm_id FROM users WHERE is_admin = 1 AND is_active = 1').all();
    for (const a of admins) {
      if (!a.current_farm_id) continue;
      const c = getGmailConnectionForUser(a.current_farm_id, a.id);
      if (c && !c.needs_reauth) return { farmId: a.current_farm_id, conn: c };
    }
    return null;
  },
  available() { try { return !!this.conn(); } catch { return false; } },
  async send({ to, subject, text }) {
    const x = this.conn();
    if (!x) throw Object.assign(new Error('Email service not configured'), { code: 'email_unavailable' });
    await sendGmailMessage(x.farmId, x.conn, buildPlainRawEmail({ to, subject, text }));
  },
});

// טוקן חד-פעמי למייל (אימות/איפוס) — נשמר רק ה-hash
function issueAuthToken(userId, kind, ttlMs, payload = null) {
  // טוקני אימות נשמרים במקביל (כל אחד עם הסיסמה של ההרשמה שלו) — כך הרשמה מאוחרת של אחר לא מבטלת
  // את הקישור שבתיבה של הבעלים האמיתי. בשאר הסוגים — רק הטוקן האחרון תקף.
  if (kind !== 'verify') db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND kind = ?').run(userId, kind);
  const raw = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO auth_tokens (id, user_id, kind, token_hash, expires_at, payload) VALUES (?, ?, ?, ?, ?, ?)')
    .run(uuidv4(), userId, kind, sha256(raw), Date.now() + ttlMs, payload);
  return raw;
}
function consumeAuthToken(raw, kind) {
  if (!raw || typeof raw !== 'string' || raw.length > 200) return null;
  const row = db.prepare('SELECT * FROM auth_tokens WHERE token_hash = ? AND kind = ?').get(sha256(raw), kind);
  if (!row || row.used_at || row.expires_at < Date.now()) return null;
  db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ?').run(NOW(), row.id);
  return row;
}

async function sendVerificationEmail(user, passwordHash = null) {
  const raw = issueAuthToken(user.id, 'verify', 48 * 3600 * 1000, passwordHash);
  const url = `${APP_BASE_URL}/login?verify=${encodeURIComponent(raw)}`;
  const { html, text } = mailer.renderEmail({
    title: 'אימות כתובת המייל',
    intro: `שלום ${user.full_name || ''}, תודה שנרשמת ל-Farm Flow. כדי להפעיל את החשבון, אשר את כתובת המייל.`.replace('שלום ,', 'שלום,'),
    buttonText: 'אימות החשבון', url,
    outro: 'הקישור תקף ל-48 שעות. אם לא נרשמת, אפשר להתעלם מהמייל.',
  });
  await mailer.sendMail({ to: user.email, subject: 'אימות החשבון ב-Farm Flow', html, text });
}

async function sendPasswordResetEmail(user) {
  const raw = issueAuthToken(user.id, 'reset', 3600 * 1000);
  const url = `${APP_BASE_URL}/login?reset=${encodeURIComponent(raw)}`;
  const { html, text } = mailer.renderEmail({
    title: 'איפוס סיסמה',
    intro: 'קיבלנו בקשה לאיפוס הסיסמה לחשבון שלך ב-Farm Flow.',
    buttonText: 'בחירת סיסמה חדשה', url,
    outro: 'הקישור תקף לשעה ולשימוש אחד. אם לא ביקשת איפוס, אפשר להתעלם — הסיסמה לא תשתנה.',
  });
  await mailer.sendMail({ to: user.email, subject: 'איפוס סיסמה ב-Farm Flow', html, text });
}

function loginPayload(user) {
  const u = getUser(user.id);
  return {
    token: signSessionToken(u),
    user: {
      id: u.id, email: u.email, full_name: u.full_name, avatar_url: u.avatar_url,
      farm_ids: u.farm_ids, current_farm_id: u.current_farm_id,
      is_admin: !!u.is_admin, is_active: u.is_active !== 0,
    },
  };
}

// משק חדש + בעלות — משמש בהרשמה (סיסמה/Google)
function createFarmForUser(userId, farmName, { trial = true } = {}) {
  const farmId = uuidv4();
  const now = NOW();
  db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    farmId, 'farms', null, JSON.stringify({ name: farmName, owner_id: userId, ...(trial ? trialFields() : {}) }), now, now
  );
  db.prepare('INSERT OR IGNORE INTO farm_members (id, farm_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)').run(uuidv4(), farmId, userId, 'owner', now);
  db.prepare('UPDATE users SET farm_ids = ?, current_farm_id = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([farmId]), farmId, now, userId);
  ensureDefaultActivityTypes();
  return farmId;
}

// מבטל הרשמה שנכשלה אחרי יצירת המשתמש והמשק (מייל האימות לא נשלח)
function rollbackRegistration(userId, farmId) {
  try {
    db.transaction(() => {
      db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM farm_members WHERE user_id = ?').run(userId);
      if (farmId) {
        db.prepare('DELETE FROM entities WHERE farm_id = ?').run(farmId);
        db.prepare("DELETE FROM entities WHERE entity_type = 'farms' AND id = ?").run(farmId);
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    })();
  } catch (e) { console.error('[auth] registration rollback failed:', e.message); }
}

const registrationOpen = () => ALLOW_REGISTRATION;
const authEmailLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 8, message: { error: 'Too many requests', code: 'rate_limited' } });
// הגבלה לפי חשבון (בנוסף ל-IP): 10 כישלונות ב-15 דק' נועלים את המייל הזה זמנית
const loginFailures = new Map();
function loginLocked(email) {
  const f = loginFailures.get(email);
  return f && f.count >= 10 && Date.now() - f.first < 15 * 60 * 1000;
}
function noteLoginFailure(email) {
  const f = loginFailures.get(email);
  if (!f || Date.now() - f.first > 15 * 60 * 1000) loginFailures.set(email, { count: 1, first: Date.now() });
  else f.count++;
  if (loginFailures.size > 5000) loginFailures.clear();
}

// הגדרות מסך הכניסה (ציבורי)
app.get('/api/auth/config', (_req, res) => {
  res.json({
    registration: registrationOpen() && mailer.mailAvailable(),
    google: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
    email: mailer.mailAvailable(),
  });
});

app.post('/api/auth/register', registerLimiter, async (req, res) => {
  const userCount = db.prepare('SELECT COUNT(*) as cnt FROM users').get().cnt;
  const isFirstUser = userCount === 0;
  if (!isFirstUser && !registrationOpen()) {
    return res.status(403).json({ error: 'Registration is disabled. Contact the administrator.', code: 'registration_disabled' });
  }
  const email = normEmail(req.body?.email);
  const password = req.body?.password;
  const full_name = String(req.body?.full_name || '').trim().slice(0, 80);
  const farm_name = String(req.body?.farm_name || '').trim().slice(0, 80);
  if (!EMAIL_RE.test(email) || email.length > 200) return res.status(400).json({ error: 'Invalid email', code: 'invalid_email' });
  if (!strongPassword(password)) return res.status(400).json({ error: 'Password must be at least 8 characters with a letter and a digit', code: 'weak_password' });
  // אימות מייל חובה (חוץ מהמשתמש הראשון — אתחול המערכת)
  const needVerify = !isFirstUser;
  if (needVerify && !mailer.mailAvailable()) return res.status(503).json({ error: 'Email service not configured', code: 'email_unavailable' });

  const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (existing) {
    // לא חושפים אם המייל רשום: חשבון שלא אומת מקבל שוב מייל אימות, ובחשבון קיים — כלום.
    // הקישור נושא את הסיסמה של ההרשמה הזו; היא נקבעת רק כשלוחצים עליו מתוך התיבה.
    if (!existing.email_verified) {
      const hash = await bcrypt.hash(password, 12);
      await sendVerificationEmail(existing, hash).catch(e => console.error('[auth] verify mail:', e.message));
    }
    return res.json({ verify_required: true });
  }

  const password_hash = await bcrypt.hash(password, 12);
  const userId = uuidv4();
  const now = NOW();
  let farmId = null;
  db.transaction(() => {
    db.prepare('INSERT INTO users (id, email, password_hash, full_name, farm_ids, current_farm_id, is_admin, is_active, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)').run(
      userId, email, password_hash, full_name, '[]', null, isFirstUser ? 1 : 0, needVerify ? 0 : 1, now, now
    );
    farmId = createFarmForUser(userId, farm_name || (full_name ? `המשק של ${full_name}` : 'המשק שלי'), { trial: !isFirstUser });
  })();

  if (!needVerify) return res.json(loginPayload({ id: userId }));
  try {
    await sendVerificationEmail({ id: userId, email, full_name }, password_hash);
  } catch (e) {
    console.error('[auth] verification email failed:', e.message);
    // בלי מייל אימות אין דרך להיכנס — לא משאירים משתמש ומשק יתומים; אפשר להירשם שוב
    rollbackRegistration(userId, farmId);
    return res.status(503).json({ error: 'Could not send verification email', code: 'email_unavailable' });
  }
  res.json({ verify_required: true });
});

app.post('/api/auth/verify-email', authEmailLimiter, (req, res) => {
  const row = consumeAuthToken(req.body?.token, 'verify');
  if (!row) return res.status(400).json({ error: 'Invalid or expired link', code: 'invalid_token' });
  const before = db.prepare('SELECT email_verified FROM users WHERE id = ?').get(row.user_id);
  if (before && !before.email_verified) {
    // אימות ראשון: הסיסמה היא זו שנבחרה בהרשמה שהקישור שלה נלחץ. קישור בלי סיסמה (שליחה חוזרת)
    // מנקה את הסיסמה — אולי נקבעה ע"י מי שרשם את המייל לפני הבעלים; נכנסים ובוחרים חדשה ב"שכחתי סיסמה".
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(row.payload || '', row.user_id);
    db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND kind = 'verify'").run(row.user_id);
    bumpTokenVersion(row.user_id);
  }
  db.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').run(NOW(), row.user_id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user || user.is_active === 0) return res.json({ success: true });
  res.json({ success: true, ...loginPayload(user) });
});

app.post('/api/auth/resend-verification', authEmailLimiter, async (req, res) => {
  const email = normEmail(req.body?.email);
  const user = EMAIL_RE.test(email) ? db.prepare('SELECT * FROM users WHERE email = ?').get(email) : null;
  if (user && !user.email_verified && user.is_active !== 0) {
    try { await sendVerificationEmail(user); }
    catch (e) { return res.status(503).json({ error: 'Email service not configured', code: 'email_unavailable' }); }
  }
  res.json({ success: true });
});

app.post('/api/auth/forgot-password', authEmailLimiter, async (req, res) => {
  const email = normEmail(req.body?.email);
  if (!mailer.mailAvailable()) return res.status(503).json({ error: 'Email service not configured', code: 'email_unavailable' });
  const user = EMAIL_RE.test(email) ? db.prepare('SELECT * FROM users WHERE email = ?').get(email) : null;
  // תמיד אותה תשובה — לא חושפים אילו מיילים רשומים
  if (user && user.is_active !== 0) {
    await sendPasswordResetEmail(user).catch(e => console.error('[auth] reset mail:', e.message));
  }
  res.json({ success: true });
});

app.post('/api/auth/reset-password', authEmailLimiter, async (req, res) => {
  const { token, password } = req.body || {};
  if (!strongPassword(password)) return res.status(400).json({ error: 'Weak password', code: 'weak_password' });
  const row = consumeAuthToken(token, 'reset');
  if (!row) return res.status(400).json({ error: 'Invalid or expired link', code: 'invalid_token' });
  const hash = await bcrypt.hash(password, 12);
  // איפוס דרך המייל מוכיח גם בעלות על הכתובת
  db.prepare('UPDATE users SET password_hash = ?, email_verified = 1, updated_at = ? WHERE id = ?').run(hash, NOW(), row.user_id);
  bumpTokenVersion(row.user_id);
  loginFailures.delete(normEmail(db.prepare('SELECT email FROM users WHERE id = ?').get(row.user_id)?.email));
  res.json({ success: true });
});

// hash קבוע להשוואת זמן כשהמשתמש לא קיים (מונע זיהוי מיילים רשומים לפי זמן תגובה)
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const email = normEmail(req.body?.email);
  const password = req.body?.password;
  if (!email || !password || typeof password !== 'string') return res.status(400).json({ error: 'Email and password are required' });
  if (loginLocked(email)) return res.status(429).json({ error: 'Too many login attempts, try again later', code: 'rate_limited' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const valid = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
  if (!user || !user.password_hash || !valid) {
    noteLoginFailure(email);
    return res.status(401).json({ error: 'Invalid email or password', code: 'invalid_credentials' });
  }
  if (user.is_active === 0) return res.status(403).json({ error: 'Account is disabled. Contact administrator.', code: 'account_disabled' });
  if (!user.email_verified) return res.status(403).json({ error: 'Email not verified', code: 'email_not_verified' });
  loginFailures.delete(email);
  res.json(loginPayload(user));
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const out = formatUser(user);
  // המשק הנוכחי מצורף לתשובה כדי לחסוך סבב רשת נוסף (me → farm) בכל טעינת עמוד
  if (user.current_farm_id && out.farm_ids.includes(user.current_farm_id)) {
    const farmRow = db.prepare("SELECT * FROM entities WHERE entity_type='farms' AND id=?").get(user.current_farm_id);
    out.current_farm = farmRow ? formatEntity(farmRow) : null;
  }
  res.json(out);
});

app.put('/api/auth/me', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  // farm_ids לא ניתן לעריכה כאן — הגישה למשקים נקבעת רק ע"י farm_members.
  // farm_ids שנשלח משמש רק לסדר התצוגה של משקים שהמשתמש כבר חבר בהם.
  const { full_name, avatar_url, current_farm_id, farm_ids, language, notifications_enabled } = req.body || {};
  if (current_farm_id !== undefined && current_farm_id !== null && !user.farm_ids.includes(current_farm_id)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  const order = Array.isArray(farm_ids) ? farm_ids.filter(f => user.farm_ids.includes(f)) : user.farm_ids;
  for (const f of user.farm_ids) if (!order.includes(f)) order.push(f);
  const updated = {
    full_name: full_name !== undefined ? String(full_name).slice(0, 80) : user.full_name,
    avatar_url: avatar_url !== undefined ? String(avatar_url || '').slice(0, 500) : user.avatar_url,
    current_farm_id: current_farm_id !== undefined ? current_farm_id : user.current_farm_id,
    farm_ids_str: JSON.stringify(order),
    language: language !== undefined ? (language ? String(language).slice(0, 8) : null) : user.language,
    notifications_enabled: notifications_enabled !== undefined ? (notifications_enabled ? 1 : 0) : (user.notifications_enabled === 0 ? 0 : 1),
  };

  db.prepare('UPDATE users SET full_name=?, avatar_url=?, current_farm_id=?, farm_ids=?, language=?, notifications_enabled=?, updated_at=? WHERE id=?').run(
    updated.full_name, updated.avatar_url, updated.current_farm_id, updated.farm_ids_str, updated.language, updated.notifications_enabled, NOW(), user.id
  );

  res.json(formatUser(getUser(user.id)));
});

app.post('/api/auth/change-password', authMiddleware, async (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!current_password || !new_password) return res.status(400).json({ error: 'Both passwords required' });
  if (!strongPassword(new_password)) return res.status(400).json({ error: 'Weak password', code: 'weak_password' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const valid = await bcrypt.compare(current_password, user.password_hash || DUMMY_HASH);
  if (!user.password_hash || !valid) return res.status(401).json({ error: 'Current password is incorrect' });

  const hash = await bcrypt.hash(new_password, 12);
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hash, NOW(), user.id);
  bumpTokenVersion(user.id);
  // המכשיר הנוכחי ממשיך מחובר עם טוקן חדש; כל השאר מנותקים
  res.json({ success: true, token: signSessionToken(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) });
});

// ─── GOOGLE OAUTH ─────────────────────────────────────────────────────────────

app.get('/api/auth/google/config', (_req, res) => {
  res.json({ enabled: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) });
});

app.get('/api/auth/google', (_req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET)
    return res.redirect(`${APP_BASE_URL}/login?error=google_not_configured`);
  // state חתום + nonce בעוגייה — מונע login CSRF (הפניית callback עם code של התוקף)
  const nonce = crypto.randomBytes(16).toString('hex');
  const state = jwt.sign({ kind: 'google_login', n: nonce }, JWT_SECRET, { expiresIn: '10m' });
  res.cookie('g_oauth', nonce, { httpOnly: true, secure: APP_BASE_URL.startsWith('https'), sameSite: 'lax', maxAge: 10 * 60 * 1000, path: '/api/auth/google' });
  const params = new URLSearchParams({
    state,
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${APP_BASE_URL}/api/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    access_type: 'offline',
    prompt: 'select_account',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

app.get('/api/auth/google/callback', async (req, res) => {
  const { code, error, state } = req.query;
  if (error || !code) return res.redirect(`${APP_BASE_URL}/login?error=google_cancelled`);
  try {
    const st = jwt.verify(String(state || ''), JWT_SECRET);
    const cookieNonce = (String(req.headers.cookie || '').match(/(?:^|;\s*)g_oauth=([a-f0-9]+)/) || [])[1];
    if (st.kind !== 'google_login' || !cookieNonce || cookieNonce !== st.n) throw new Error('state');
  } catch {
    return res.redirect(`${APP_BASE_URL}/login?error=google_state`);
  }
  res.clearCookie('g_oauth', { path: '/api/auth/google' });
  try {
    // Exchange code for tokens using native https (avoids fetch/undici timeout issues)
    const tokenBody = new URLSearchParams({
      code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: `${APP_BASE_URL}/api/auth/google/callback`,
      grant_type: 'authorization_code',
    }).toString();
    const tokenResult = await httpsRequest({
      hostname: 'oauth2.googleapis.com',
      path: '/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(tokenBody),
      },
    }, tokenBody);
    const tokens = JSON.parse(tokenResult.body);
    if (!tokens.access_token) return res.redirect(`${APP_BASE_URL}/login?error=google_token_failed`);

    // Get user info using native https
    const infoResult = await httpsRequest({
      hostname: 'www.googleapis.com',
      path: '/oauth2/v2/userinfo',
      method: 'GET',
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const gu = JSON.parse(infoResult.body);
    if (!gu.email) return res.redirect(`${APP_BASE_URL}/login?error=google_no_email`);
    // קישור לחשבון קיים לפי מייל רק כש-Google מאשר שהמייל מאומת
    if (gu.verified_email === false) return res.redirect(`${APP_BASE_URL}/login?error=google_no_email`);

    // Find by google_id → then by email → else create
    let user = db.prepare('SELECT * FROM users WHERE google_id = ?').get(gu.id);
    if (!user) {
      user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(gu.email);
      if (user) {
        db.prepare("UPDATE users SET google_id = ?, password_hash = CASE WHEN COALESCE(email_verified, 1) = 1 THEN password_hash ELSE '' END, email_verified = 1, avatar_url = COALESCE(NULLIF(avatar_url,''),?), updated_at = ? WHERE id = ?")
          .run(gu.id, gu.picture || '', NOW(), user.id);
        user = getUser(user.id);
      } else {
        const cnt = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
        if (!ALLOW_REGISTRATION && cnt > 0)
          return res.redirect(`${APP_BASE_URL}/login?error=registration_disabled`);
        const newId = uuidv4();
        const isFirst = cnt === 0 ? 1 : 0;
        db.prepare('INSERT INTO users (id,email,password_hash,full_name,avatar_url,google_id,is_admin,is_active,email_verified,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,1,?,?)')
          .run(newId, normEmail(gu.email), '', gu.name || '', gu.picture || '', gu.id, isFirst, NOW(), NOW());
        createFarmForUser(newId, gu.name ? `המשק של ${gu.name}` : 'המשק שלי', { trial: !isFirst });
        user = getUser(newId);
      }
    }
    if (!user || !user.is_active) return res.redirect(`${APP_BASE_URL}/login?error=account_disabled`);
    const token = signSessionToken(user);
    // הטוקן ב-fragment (#) — לא נשלח לשרת, לא נרשם בלוגים ולא דולף ב-Referer
    res.redirect(`${APP_BASE_URL}/auth/google/success#token=${encodeURIComponent(token)}`);
  } catch (err) {
    console.error('Google OAuth error:', err);
    res.redirect(`${APP_BASE_URL}/login?error=google_error`);
  }
});

// ─── ADMIN ROUTES ─────────────────────────────────────────────────────────────

app.get('/api/admin/stats', authMiddleware, adminMiddleware, (req, res) => {
  const totalUsers = db.prepare('SELECT COUNT(*) as cnt FROM users').get().cnt;
  const activeUsers = db.prepare('SELECT COUNT(*) as cnt FROM users WHERE is_active = 1').get().cnt;
  const adminUsers = db.prepare('SELECT COUNT(*) as cnt FROM users WHERE is_admin = 1').get().cnt;
  const totalFarms = db.prepare("SELECT COUNT(*) as cnt FROM entities WHERE entity_type = 'farms'").get().cnt;
  const totalEntities = db.prepare("SELECT COUNT(*) as cnt FROM entities WHERE entity_type != 'farms'").get().cnt;
  const entityBreakdown = db.prepare(
    "SELECT entity_type, COUNT(*) as cnt FROM entities WHERE entity_type != 'farms' GROUP BY entity_type ORDER BY cnt DESC LIMIT 10"
  ).all();
  const recentUsers = db.prepare(
    "SELECT COUNT(*) as cnt FROM users WHERE created_at > datetime('now', '-30 days')"
  ).get().cnt;
  const totalNotifications = db.prepare('SELECT COUNT(*) as cnt FROM notifications').get().cnt;
  let dbSize = 0;
  try { dbSize = fs.statSync(DB_PATH).size; } catch (_) {}

  res.json({
    users: { total: totalUsers, active: activeUsers, admins: adminUsers, recent_30d: recentUsers },
    farms: { total: totalFarms },
    entities: { total: totalEntities, breakdown: entityBreakdown },
    notifications: { total: totalNotifications },
    system: { db_size_bytes: dbSize, uptime_seconds: Math.floor(process.uptime()), node_version: process.version }
  });
});

// מצב שרת לבקרה (דיסק/זיכרון/uptime/uploads) — אחרי האירוע של דיסק מלא.
app.get('/api/admin/server-status', authMiddleware, adminMiddleware, async (req, res) => {
  const os = require('os');
  const out = {
    server_time: NOW(),
    uptime_seconds: Math.floor(process.uptime()),
    node_version: process.version,
    load_avg: os.loadavg().map(x => Math.round(x * 100) / 100),
  };
  // דיסק (שורש /) — מחשב כמו df
  try {
    const s = await fs.promises.statfs('/');
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const used = (s.blocks - s.bfree) * s.bsize;
    out.disk = { total, free, used, use_percent: Math.round((used / (used + free)) * 100) };
  } catch { out.disk = null; }
  // זיכרון
  const totalMem = os.totalmem(), freeMem = os.freemem();
  out.memory = {
    total: totalMem, free: freeMem, used: totalMem - freeMem,
    use_percent: Math.round(((totalMem - freeMem) / totalMem) * 100),
    process_rss: process.memoryUsage().rss,
  };
  // DB + uploads
  try { out.db_size_bytes = fs.statSync(DB_PATH).size; } catch { out.db_size_bytes = 0; }
  try {
    const files = fs.readdirSync(UPLOADS_DIR);
    let sz = 0;
    for (const f of files) { try { sz += fs.statSync(path.join(UPLOADS_DIR, f)).size; } catch { /* skip */ } }
    out.uploads = { count: files.length, size_bytes: sz };
  } catch { out.uploads = { count: 0, size_bytes: 0 }; }
  // תצוגות מקדימות של PDF דורשות pdftoppm; ללא — הגלריה מראה קלפים ריקים
  out.pdf_renderer = PDF_RENDERER_OK;
  // חשבוניות שהרשומה שלהן מצביעה על קובץ שאינו קיים בדיסק (הגירה חלקית / מחיקה ידנית)
  try {
    const rows = db.prepare("SELECT id, farm_id, data FROM entities WHERE entity_type = 'invoices'").all();
    const missing = [];
    let withFile = 0, noFile = 0;
    for (const r of rows) {
      let d; try { d = JSON.parse(r.data || '{}'); } catch { continue; }
      const fname = d.file_name || (d.file_url ? path.basename(String(d.file_url).split('?')[0]) : null);
      if (!fname) { noFile++; continue; }
      withFile++;
      if (!fs.existsSync(path.join(UPLOADS_DIR, fname))) {
        missing.push({ id: r.id, farm_id: r.farm_id, supplier_name: d.supplier_name || null, date: d.date || null, total: d.total ?? null, file_name: fname, source: d.source || null });
      }
    }
    out.invoice_files = { total: rows.length, with_file: withFile, without_file: noFile, missing_on_disk: missing.length, missing: missing.slice(0, 50) };
  } catch (e) { out.invoice_files = { error: e.message }; }
  res.json(out);
});

app.get('/api/admin/users', authMiddleware, adminMiddleware, (req, res) => {
  const users = db.prepare('SELECT * FROM users ORDER BY created_at DESC').all();
  const result = users.map(u => {
    const farmIds = JSON.parse(u.farm_ids || '[]');
    const farms = farmIds.length > 0
      ? db.prepare(`SELECT id, data FROM entities WHERE entity_type = 'farms' AND id IN (${farmIds.map(() => '?').join(',')})`).all(...farmIds)
        .map(f => ({ id: f.id, name: JSON.parse(f.data || '{}').name || 'Unnamed' }))
      : [];
    const entityCount = farmIds.length > 0
      ? db.prepare(`SELECT COUNT(*) as cnt FROM entities WHERE entity_type != 'farms' AND farm_id IN (${farmIds.map(() => '?').join(',')})`).get(...farmIds).cnt
      : 0;
    return {
      id: u.id, email: u.email, full_name: u.full_name,
      is_admin: !!u.is_admin, is_active: u.is_active !== 0,
      farm_ids: farmIds, farms, entity_count: entityCount,
      created_at: u.created_at, updated_at: u.updated_at,
    };
  });
  res.json(result);
});

app.put('/api/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
  const { id } = req.params;
  if (id === req.user.id) return res.status(400).json({ error: 'Cannot modify your own admin account' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const { is_admin, is_active, full_name, new_password } = req.body;
  const updates = [];
  const params = [];

  if (is_admin !== undefined) { updates.push('is_admin = ?'); params.push(is_admin ? 1 : 0); }
  if (is_active !== undefined) { updates.push('is_active = ?'); params.push(is_active ? 1 : 0); }
  if (full_name !== undefined) { updates.push('full_name = ?'); params.push(full_name); }
  if (new_password) {
    if (!strongPassword(new_password)) return res.status(400).json({ error: 'סיסמה: לפחות 8 תווים עם אות וספרה', code: 'weak_password' });
    const hash = await bcrypt.hash(new_password, 10);
    updates.push('password_hash = ?');
    params.push(hash);
  }

  if (updates.length === 0) return res.status(400).json({ error: 'No changes provided' });

  updates.push('updated_at = ?');
  params.push(NOW());
  params.push(id);

  db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  // סיסמה חדשה או השבתה → כל ההתחברויות הקיימות של המשתמש מתבטלות
  if (new_password || is_active === false || is_active === 0) bumpTokenVersion(id);
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  res.json(formatUser(updated));
});

app.delete('/api/admin/users/:id', authMiddleware, adminMiddleware, (req, res) => {
  const { id } = req.params;
  if (id === req.user.id) return res.status(400).json({ error: 'Cannot delete your own account' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  // נמחקים רק משקים שהמשתמש בעלים בהם ואין בהם בעלים נוסף; ממשקים אחרים הוא רק מוסר
  const farmIds = db.prepare("SELECT farm_id FROM farm_members WHERE user_id = ? AND role = 'owner'").all(id).map(r => r.farm_id)
    .filter(fid => db.prepare("SELECT COUNT(*) c FROM farm_members WHERE farm_id = ? AND role = 'owner' AND user_id != ?").get(fid, id).c === 0);
  deleteFarms(farmIds);

  db.prepare('DELETE FROM farm_members WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ success: true, deleted_farms: farmIds.length });
});

app.get('/api/admin/farms', authMiddleware, adminMiddleware, (req, res) => {
  const farms = db.prepare("SELECT * FROM entities WHERE entity_type = 'farms' ORDER BY created_at DESC").all();
  const result = farms.map(f => {
    const data = JSON.parse(f.data || '{}');
    const entityCount = db.prepare("SELECT COUNT(*) as cnt FROM entities WHERE entity_type != 'farms' AND farm_id = ?").get(f.id).cnt;
    const owner = data.owner_id ? db.prepare('SELECT id, email, full_name FROM users WHERE id = ?').get(data.owner_id) : null;
    const memberCount = db.prepare('SELECT COUNT(*) as cnt FROM farm_members WHERE farm_id = ?').get(f.id).cnt;
    return { id: f.id, name: data.name, owner, entity_count: entityCount, member_count: memberCount, created_at: f.created_at, plan: data.plan || null, trial_ends_at: data.trial_ends_at || null, trial_expired: farmTrialExpired(f.id) };
  });
  res.json(result);
});

// Admin: מסלול משק — הארכת ניסיון (extend_days) או הפעלה מלאה (plan='active')
app.put('/api/admin/farms/:id/plan', authMiddleware, adminMiddleware, (req, res) => {
  const row = db.prepare("SELECT * FROM entities WHERE entity_type='farms' AND id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const data = JSON.parse(row.data || '{}');
  const { plan, extend_days } = req.body || {};
  if (plan === 'active') {
    data.plan = 'active';
  } else if (Number.isInteger(extend_days) && extend_days > 0 && extend_days <= 366) {
    // הארכה חלה רק על משק בניסיון; העברת משק פעיל/ללא מסלול לניסיון — רק במפורש (plan:'trial')
    if (data.plan !== 'trial' && plan !== 'trial') return res.status(400).json({ error: 'המשק אינו בתקופת ניסיון — אין מה להאריך', code: 'not_trial' });
    const base = Math.max(Date.now(), Date.parse(data.trial_ends_at || '') || 0);
    data.plan = 'trial';
    data.trial_ends_at = new Date(base + extend_days * 864e5).toISOString();
  } else {
    return res.status(400).json({ error: 'plan=active or extend_days (1-366) required' });
  }
  db.prepare('UPDATE entities SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(data), NOW(), row.id);
  console.log(`[trial] admin ${req.user.id} farm=${row.id} plan=${data.plan} ends=${data.trial_ends_at || '-'}`);
  res.json({ id: row.id, plan: data.plan, trial_ends_at: data.trial_ends_at || null, trial_expired: farmTrialExpired(row.id) });
});

// Admin: get all sent notifications
app.get('/api/admin/notifications', authMiddleware, adminMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT n.*, u.full_name as sender_name, u.email as sender_email
    FROM notifications n
    LEFT JOIN users u ON n.sent_by = u.id
    ORDER BY n.created_at DESC
    LIMIT 100
  `).all();
  res.json(rows);
});

// ─── IMPORT PESTICIDES FROM MINISTRY OF AGRICULTURE ──────────────────────────
// Shared catalog: pesticides are stored with farm_id = NULL so all users see them.
// Only admins (or any authenticated user) can trigger the import.
app.post('/api/functions/importPesticides', authMiddleware, async (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.json({ data: { success: false, error: 'נדרשת הזדהות' } });
  if (!user.is_admin) return res.status(403).json({ data: { success: false, error: 'ייבוא הקטלוג המשותף — למנהל המערכת בלבד' } });

  const { cropGroups, records: clientRecords } = req.body;

  let allRecords = [];
  const seenKeys = new Set();

  // If the frontend already fetched the records (browser-side fetch), use them directly.
  // Otherwise fall back to server-side fetch from data.gov.il.
  if (Array.isArray(clientRecords) && clientRecords.length > 0) {
    for (const record of clientRecords) {
      const regNum = record['מספר רשיון']?.toString().trim();
      const crop   = (record['גידול'] || '').trim();
      const pest   = (record['נגע']   || '').trim();
      const key    = `${regNum}|${crop}|${pest}`;
      if (regNum && !seenKeys.has(key)) { seenKeys.add(key); allRecords.push(record); }
    }
  } else {
    // Server-side fetch (works if the VM can reach data.gov.il)
    const GOV_API     = 'https://data.gov.il/api/3/action/datastore_search';
    const RESOURCE_ID = 'cffe0c50-6856-4187-9315-51bc113cb718';
    try {
      const groups = (Array.isArray(cropGroups) && cropGroups.length > 0) ? cropGroups : [null];
      for (const group of groups) {
        let offset = 0;
        const limit = 500;
        while (true) {
          let url = `${GOV_API}?resource_id=${RESOURCE_ID}&limit=${limit}&offset=${offset}`;
          if (group) url += `&filters=${encodeURIComponent(JSON.stringify({ 'קבוצת גידולים': group }))}`;
          const govRes = await fetch(url, { headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' } });
          if (!govRes.ok) break;
          const govData = await govRes.json();
          if (!govData.success || !Array.isArray(govData.result?.records)) break;
          for (const record of govData.result.records) {
            const regNum = record['מספר רשיון']?.toString().trim();
            const crop   = (record['גידול'] || '').trim();
            const pest   = (record['נגע']   || '').trim();
            const key    = `${regNum}|${crop}|${pest}`;
            if (regNum && !seenKeys.has(key)) { seenKeys.add(key); allRecords.push(record); }
          }
          if (govData.result.records.length < limit) break;
          offset += limit;
          if (Number.isFinite(govData.result.total) && offset >= govData.result.total) break;
        }
      }
    } catch (fetchErr) {
      return res.json({ data: { success: false, error: `שגיאה בגישה למאגר הממשלתי: ${fetchErr.message}` } });
    }
  }

  if (allRecords.length === 0) {
    return res.json({ data: { success: false, error: 'לא נמצאו רשומות במאגר הממשלתי. ייתכן שהקבוצה שנבחרה אינה קיימת.' } });
  }

  // Load existing shared catalog (farm_id IS NULL) for dedup
  const existingRows = db.prepare("SELECT id, data FROM entities WHERE entity_type = 'pesticides' AND farm_id IS NULL").all();
  const existingMap = new Map(); // key = regNum|crop|pest
  for (const row of existingRows) {
    const d = JSON.parse(row.data || '{}');
    if (d.registration_number) {
      const k = `${d.registration_number}|${d.crop || ''}|${d.pest || ''}`;
      existingMap.set(k, { id: row.id, data: d });
    }
  }

  let newCount = 0, updatedCount = 0, skippedCount = 0;

  // טרנזקציה אחת לכל הבקשה — אלפי INSERT בודדים בלי טרנזקציה איטיים מאוד ב-SQLite
  db.transaction(() => {
  for (const record of allRecords) {
    try {
      // Note: field is 'מספר רשיון' (not 'מספר רישיון') in this dataset
      const regNum = record['מספר רשיון']?.toString().trim();
      const name   = record['שם תכשיר']?.trim();
      if (!regNum || !name) { skippedCount++; continue; }

      // Classify type from activity field
      let type = 'other';
      const act = (record['סוג פעילות'] || '').toLowerCase();
      if (act.includes('פטרי'))                             type = 'fungicide';
      else if (act.includes('חרק') || act.includes('אקרי')) type = 'insecticide';
      else if (act.includes('עשב') || act.includes('צמח'))  type = 'herbicide';

      const crop = (record['גידול'] || '').trim();
      const pest = (record['נגע']   || '').trim();

      const pesticideData = {
        registration_number: regNum,
        product_name:        name,
        product_type:        type,
        manufacturer:        record['בעל רשיון']         || '',  // note: 'רשיון' not 'רישיון'
        active_ingredients:  record['חומר פעיל']         || '',
        concentration:       record['ריכוז חומר פעיל']   || '',
        crop,
        pest,
        dosage:              record['מינון ליישום']       || '',
        volume:              record['נפח ליישום']         || '',
        label_url:           record['תווית']              || '',
        waiting_period:      record['תקופת המתנה']        || '',
        crop_group:          record['קבוצת גידולים']      || '',
      };

      const mapKey = `${regNum}|${crop}|${pest}`;
      const existing = existingMap.get(mapKey);
      if (existing) {
        // Only fill in empty fields — never overwrite user data
        const updates = {};
        for (const [k, v] of Object.entries(pesticideData)) {
          if (k !== 'registration_number' && v && !existing.data[k]?.toString().trim()) updates[k] = v;
        }
        if (Object.keys(updates).length > 0) {
          const merged = { ...existing.data, ...updates };
          db.prepare('UPDATE entities SET data = ?, updated_at = ? WHERE entity_type = ? AND id = ?').run(
            JSON.stringify(merged), NOW(), 'pesticides', existing.id
          );
          updatedCount++;
        } else {
          skippedCount++;
        }
      } else {
        const id = uuidv4();
        const now = NOW();
        // farm_id = NULL → shared catalog, visible to all farms
        db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)').run(
          id, 'pesticides', JSON.stringify(pesticideData), now, now
        );
        existingMap.set(mapKey, { id, data: pesticideData });
        newCount++;
      }
    } catch (_) {
      skippedCount++;
    }
  }
  })();

  return res.json({
    data: {
      success: true,
      message: `הושלם! ${newCount} חדשים, ${updatedCount} עודכנו, ${skippedCount} דולגו`,
      stats: { new: newCount, updated: updatedCount, skipped: skippedCount }
    }
  });
});

// ─── FARM MEMBERS ─────────────────────────────────────────────────────────────

// List members of a farm
app.get('/api/farm-members', authMiddleware, (req, res) => {
  const { farm_id } = req.query;
  const user = getUser(req.user.id);
  if (!farm_id) return res.status(400).json({ error: 'farm_id required' });
  if (!user.farm_ids.includes(farm_id) && !user.is_admin) return res.status(403).json({ error: 'Forbidden' });

  const members = db.prepare(`
    SELECT fm.id, fm.farm_id, fm.user_id, fm.role, fm.invited_by, fm.created_at,
           u.email, u.full_name, u.avatar_url, u.is_active, u.field_worker
    FROM farm_members fm
    JOIN users u ON fm.user_id = u.id
    WHERE fm.farm_id = ?
    ORDER BY CASE fm.role WHEN 'owner' THEN 1 WHEN 'manager' THEN 2 WHEN 'worker' THEN 3 ELSE 4 END, fm.created_at ASC
  `).all(farm_id);
  res.json(members);
});

// Invite (or add existing) user to farm
app.post('/api/farm-members/invite', authMiddleware, async (req, res) => {
  const { farm_id, email, full_name, role, password, field_worker, send_email } = req.body;
  const user = getUser(req.user.id);

  if (!farm_id || !email) return res.status(400).json({ error: 'farm_id and email are required' });

  if (!user.is_admin) {
    if (!user.farm_ids.includes(farm_id)) return res.status(403).json({ error: 'Forbidden' });
    const member = getFarmMember(farm_id, req.user.id);
    if (!member || !['owner', 'manager'].includes(member.role)) {
      return res.status(403).json({ error: 'Only farm owners/managers can invite members' });
    }
  }

  // Field workers are always role 'worker' and default to the Thai reduced UI.
  const isFieldWorker = !!field_worker;
  const callerRole = user.is_admin ? 'owner' : getFarmMember(farm_id, req.user.id)?.role;
  // מנהל יכול להזמין עד דרגת מנהל; בעלים — רק הבעלים
  const validRoles = callerRole === 'owner' ? ['owner', 'manager', 'worker', 'viewer'] : ['manager', 'worker', 'viewer'];
  const assignedRole = isFieldWorker ? 'worker' : (validRoles.includes(role) ? role : 'worker');
  // משתמש "מקומי" למשק — חבר רק במשק הזה ואינו מנהל מערכת/בעלים. רק עבורו המשק רשאי
  // לאפס סיסמה או לשנות מצב עובד שטח (הגדרות גלובליות של החשבון).
  const isFarmLocalUser = (u) => {
    if (!u || u.is_admin) return false;
    const ms = db.prepare('SELECT farm_id, role FROM farm_members WHERE user_id = ?').all(u.id);
    return ms.every(m => m.farm_id === farm_id && m.role !== 'owner');
  };

  // Find or create target user
  let targetUser = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
  let isNewUser = false;

  if (!targetUser) {
    if (!strongPassword(password)) return res.status(400).json({ error: 'סיסמה לחשבון חדש: לפחות 8 תווים עם אות וספרה', code: 'weak_password' });
    const hash = await bcrypt.hash(password, 10);
    const newId = uuidv4();
    const now = NOW();
    db.prepare('INSERT INTO users (id, email, password_hash, full_name, farm_ids, current_farm_id, is_admin, is_active, email_verified, field_worker, language, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 1, 1, ?, ?, ?, ?)').run(
      newId, email.toLowerCase(), hash, full_name || '', JSON.stringify([farm_id]), farm_id, isFieldWorker ? 1 : 0, isFieldWorker ? 'th' : null, now, now
    );
    targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(newId);
    isNewUser = true;
  } else {
    // Add farm to existing user's farm_ids if not already there
    const existingFarmIds = JSON.parse(targetUser.farm_ids || '[]');
    if (!existingFarmIds.includes(farm_id)) {
      existingFarmIds.push(farm_id);
      db.prepare('UPDATE users SET farm_ids = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(existingFarmIds), NOW(), targetUser.id);
    }
    // מצב עובד שטח נועל את כל החשבון — מותר רק למשתמש שאין לו משקים אחרים
    const othersMs = db.prepare('SELECT COUNT(*) c FROM farm_members WHERE user_id = ? AND farm_id != ?').get(targetUser.id, farm_id).c;
    if (isFieldWorker && othersMs === 0 && !targetUser.is_admin) {
      db.prepare('UPDATE users SET field_worker = 1, language = COALESCE(language, ?), updated_at = ? WHERE id = ?').run('th', NOW(), targetUser.id);
    }
  }

  const inviteLink = `${APP_BASE_URL}/login`;

  // שליחת מייל הזמנה (אם התבקש): קודם דרך מערכת המייל (SMTP), ואם אינה זמינה — דרך
  // ה-Gmail המחובר של המזמין. כולל לינק כניסה, האימייל, והסיסמה (אם הוזנה כעת).
  const maybeSendInviteEmail = async () => {
    if (!send_email) return { email_sent: false, email_error: null };
    const farmRow = db.prepare("SELECT data FROM entities WHERE entity_type='farms' AND id=?").get(farm_id);
    const farmName = farmRow ? (JSON.parse(farmRow.data || '{}').name || '') : '';
    // הסיסמה לא נשלחת במייל. חשבון חדש / איפוס ע"י המשק → קישור חד-פעמי לבחירת סיסמה (7 ימים);
    // צירוף משתמש קיים → קישור כניסה רגיל.
    const needsPassword = isNewUser || !!password;
    const setPasswordUrl = needsPassword
      ? `${APP_BASE_URL}/login?reset=${encodeURIComponent(issueAuthToken(targetUser.id, 'reset', 7 * 24 * 3600 * 1000))}`
      : null;
    const actionUrl = setPasswordUrl || inviteLink;
    if (mailer.mailAvailable()) {
      try {
        const { html, text } = mailer.renderEmail({
          title: `הוזמנת למשק${farmName ? ` "${farmName}"` : ''} ב-Farm Flow`,
          intro: `${targetUser.full_name ? `שלום ${targetUser.full_name}, ` : ''}${isNewUser ? 'נפתח לך חשבון' : 'צורפת'} במערכת ניהול המשק. שם המשתמש שלך: ${targetUser.email}.${needsPassword ? ' לחץ על הכפתור כדי לבחור סיסמה ולהיכנס.' : ''}`,
          buttonText: needsPassword ? 'בחירת סיסמה וכניסה' : 'כניסה למערכת',
          url: actionUrl,
          outro: `${needsPassword ? 'הקישור תקף ל-7 ימים ולשימוש אחד. ' : ''}ההזמנה נשלחה על ידי ${user.full_name || user.email}${farmName ? ` מטעם ${farmName}` : ''}.`,
        });
        await mailer.sendMail({ to: targetUser.email, subject: `הוזמנת למשק${farmName ? ` ${farmName}` : ''} ב-Farm Flow`, html, text });
        return { email_sent: true, email_error: null };
      } catch (e) {
        console.error('[invite] system mail failed, trying inviter Gmail:', String(e?.message || e));
      }
    }
    try {
      const conn = getGmailConnectionForUser(farm_id, req.user.id);
      if (!conn) return { email_sent: false, email_error: 'שירות המייל אינו זמין ואין חיבור Gmail — מסור את פרטי הכניסה ידנית' };
      const body = [
        `שלום ${targetUser.full_name || ''}`.trim() + ',',
        '',
        `הוזמנת להצטרף למערכת ניהול המשק${farmName ? ` "${farmName}"` : ''}.`,
        '',
        `כתובת המערכת: ${APP_BASE_URL}`,
        `האימייל שלך לכניסה: ${targetUser.email}`,
        '',
        needsPassword ? `לבחירת סיסמה וכניסה (קישור חד-פעמי, תקף 7 ימים): ${actionUrl}` : `להתחברות: ${inviteLink}`,
        '',
        'בברכה,',
        farmName || 'farm-flow',
      ].filter(l => l !== null).join('\n');
      const subject = `הוזמנת למערכת farm-flow${farmName ? ` — ${farmName}` : ''}`;
      const raw = buildPlainRawEmail({ to: targetUser.email, subject, text: body });
      await sendGmailMessage(farm_id, conn, raw);
      return { email_sent: true, email_error: null };
    } catch (e) {
      const b = String(e?.body || e?.message || e);
      if (e?.status === 403 || /insufficient|scope|ACCESS_TOKEN_SCOPE/i.test(b)) {
        return { email_sent: false, email_error: 'חיבור Gmail ללא הרשאת שליחה — חבר מחדש בהגדרות' };
      }
      return { email_sent: false, email_error: String(e?.message || e).slice(0, 200) };
    }
  };

  // Check if already a member — אם כן, "הזמנה חוזרת": מנפיק מחדש פרטי כניסה
  // (איפוס סיסמה אם נמסרה). התפקיד לא משתנה כאן — לכך יש את תפריט התפקיד הייעודי.
  const existing = getFarmMember(farm_id, targetUser.id);
  if (existing) {
    let passwordReset = false;
    if (password) {
      if (!strongPassword(password)) return res.status(400).json({ error: 'סיסמה חדשה: לפחות 8 תווים עם אות וספרה', code: 'weak_password' });
      // איפוס סיסמה ע"י המשק — רק לעובד שכל החשבון שלו שייך למשק הזה (לא בעלים, לא חבר במשק אחר)
      if (!isFarmLocalUser(targetUser)) {
        return res.status(403).json({ error: 'לא ניתן לאפס סיסמה למשתמש שחבר גם במשק אחר או בעלים. המשתמש יכול לאפס בעצמו דרך "שכחתי סיסמה".' });
      }
      const hash = await bcrypt.hash(password, 10);
      db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(hash, NOW(), targetUser.id);
      bumpTokenVersion(targetUser.id);
      passwordReset = true;
    }
    const mail = await maybeSendInviteEmail();
    return res.json({
      id: existing.id, farm_id, user_id: targetUser.id,
      email: targetUser.email, full_name: targetUser.full_name,
      role: existing.role, is_new_user: false, reinvited: true,
      password_reset: passwordReset, is_active: targetUser.is_active !== 0,
      invite_link: inviteLink, ...mail,
    });
  }

  const memberId = uuidv4();
  db.prepare('INSERT INTO farm_members (id, farm_id, user_id, role, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    memberId, farm_id, targetUser.id, assignedRole, req.user.id, NOW()
  );

  const mail = await maybeSendInviteEmail();
  res.json({
    id: memberId,
    farm_id,
    user_id: targetUser.id,
    email: targetUser.email,
    full_name: targetUser.full_name,
    role: assignedRole,
    is_new_user: isNewUser,
    is_active: targetUser.is_active !== 0,
    invite_link: inviteLink, ...mail,
  });
});

// Update a member: role (owner/admin only) and/or the field_worker flag (owner/manager/admin).
app.put('/api/farm-members/:id', authMiddleware, (req, res) => {
  const { id } = req.params;
  const { role, field_worker } = req.body;
  const user = getUser(req.user.id);

  const membership = db.prepare('SELECT * FROM farm_members WHERE id = ?').get(id);
  if (!membership) return res.status(404).json({ error: 'Membership not found' });

  const myMembership = getFarmMember(membership.farm_id, req.user.id);
  if (!user.is_admin && !myMembership) return res.status(404).json({ error: 'Membership not found' });
  const isOwnerOrAdmin = user.is_admin || myMembership?.role === 'owner';
  const isManagerPlus = user.is_admin || ['owner', 'manager'].includes(myMembership?.role);
  const ownerCount = db.prepare("SELECT COUNT(*) c FROM farm_members WHERE farm_id = ? AND role = 'owner'").get(membership.farm_id).c;
  const isLastOwner = membership.role === 'owner' && ownerCount <= 1;
  const LAST_OWNER_ERR = 'לא ניתן להסיר את הבעלים האחרון של המשק — מנה בעלים נוסף קודם';

  // Validate everything before writing anything.
  if (role !== undefined) {
    if (!isOwnerOrAdmin) return res.status(403).json({ error: 'Only farm owners can change roles' });
    const validRoles = ['owner', 'manager', 'worker', 'viewer'];
    if (!validRoles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
    if (isLastOwner && role !== 'owner') return res.status(400).json({ error: LAST_OWNER_ERR });
  }
  if (field_worker !== undefined) {
    if (!isManagerPlus) return res.status(403).json({ error: 'Forbidden' });
    // Turning field-worker mode on demotes to 'worker' — a manager may only do that to workers/viewers.
    if (field_worker && !isOwnerOrAdmin && ['owner', 'manager'].includes(membership.role)) {
      return res.status(403).json({ error: 'רק בעלי המשק יכולים להעביר מנהל או בעלים למצב עובד שטח' });
    }
    if (field_worker && isLastOwner) return res.status(400).json({ error: LAST_OWNER_ERR });
  }

  if (role !== undefined) {
    db.prepare('UPDATE farm_members SET role = ? WHERE id = ?').run(role, id);
    membership.role = role;
  }

  if (field_worker !== undefined) {
    const others = db.prepare('SELECT COUNT(*) c FROM farm_members WHERE user_id = ? AND farm_id != ?').get(membership.user_id, membership.farm_id).c;
    const target = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(membership.user_id);
    if (field_worker && (others > 0 || target?.is_admin) && !user.is_admin) {
      return res.status(403).json({ error: 'משתמש שחבר במשקים נוספים לא יכול לעבור למצב עובד שטח' });
    }
    if (field_worker) {
      // Enabling field-worker mode also forces the worker role and defaults language to Thai.
      db.prepare('UPDATE users SET field_worker = 1, language = COALESCE(language, ?), updated_at = ? WHERE id = ?').run('th', NOW(), membership.user_id);
      db.prepare("UPDATE farm_members SET role = 'worker' WHERE id = ?").run(id);
      membership.role = 'worker';
    } else {
      db.prepare('UPDATE users SET field_worker = 0, updated_at = ? WHERE id = ?').run(NOW(), membership.user_id);
    }
  }

  const u = db.prepare('SELECT field_worker FROM users WHERE id = ?').get(membership.user_id);
  res.json({ ...membership, field_worker: !!u?.field_worker });
});

// Remove member from farm
app.delete('/api/farm-members/:id', authMiddleware, (req, res) => {
  const { id } = req.params;
  const user = getUser(req.user.id);

  const membership = db.prepare('SELECT * FROM farm_members WHERE id = ?').get(id);
  if (!membership) return res.status(404).json({ error: 'Membership not found' });

  const isSelf = membership.user_id === req.user.id;
  if (!user.is_admin && !isSelf) {
    const myMembership = getFarmMember(membership.farm_id, req.user.id);
    if (!myMembership || myMembership.role !== 'owner') return res.status(403).json({ error: 'Only farm owners can remove members' });
  }
  if (membership.role === 'owner') {
    const owners = db.prepare("SELECT COUNT(*) c FROM farm_members WHERE farm_id = ? AND role = 'owner'").get(membership.farm_id).c;
    if (owners <= 1) return res.status(400).json({ error: 'לא ניתן להסיר את הבעלים האחרון של המשק — מנה בעלים נוסף קודם, או מחק את המשק' });
  }

  // Remove farm from user's farm_ids
  const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(membership.user_id);
  if (targetUser) {
    const updatedFarmIds = JSON.parse(targetUser.farm_ids || '[]').filter(fid => fid !== membership.farm_id);
    const newCurrentFarm = targetUser.current_farm_id === membership.farm_id
      ? (updatedFarmIds[0] || null)
      : targetUser.current_farm_id;
    db.prepare('UPDATE users SET farm_ids = ?, current_farm_id = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(updatedFarmIds), newCurrentFarm, NOW(), membership.user_id
    );
  }

  db.prepare('DELETE FROM farm_members WHERE id = ?').run(id);
  res.json({ success: true });
});

// ─── NOTIFICATIONS ────────────────────────────────────────────────────────────

// Get my notifications (direct + farm-wide + system-wide), excluding dismissed
app.get('/api/notifications', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  // המשתמש כיבה "קבלת התראות" בתפריט המשתמש
  if (user.notifications_enabled === 0) return res.json([]);
  const farmIds = user.farm_ids;

  let rows;
  if (farmIds.length > 0) {
    const ph = farmIds.map(() => '?').join(',');
    rows = db.prepare(`
      SELECT n.*, nr.dismissed, nr.read_at,
             u.full_name as sender_name, u.email as sender_email
      FROM notifications n
      LEFT JOIN notification_reads nr ON n.id = nr.notification_id AND nr.user_id = ?
      LEFT JOIN users u ON n.sent_by = u.id
      WHERE (n.recipient_id = ?
             OR (n.recipient_id IS NULL AND n.farm_id IN (${ph}))
             OR (n.recipient_id IS NULL AND n.farm_id IS NULL))
        AND (nr.dismissed IS NULL OR nr.dismissed = 0)
      ORDER BY n.created_at DESC
      LIMIT 50
    `).all(req.user.id, req.user.id, ...farmIds);
  } else {
    rows = db.prepare(`
      SELECT n.*, nr.dismissed, nr.read_at,
             u.full_name as sender_name, u.email as sender_email
      FROM notifications n
      LEFT JOIN notification_reads nr ON n.id = nr.notification_id AND nr.user_id = ?
      LEFT JOIN users u ON n.sent_by = u.id
      WHERE (n.recipient_id = ? OR (n.recipient_id IS NULL AND n.farm_id IS NULL))
        AND (nr.dismissed IS NULL OR nr.dismissed = 0)
      ORDER BY n.created_at DESC
      LIMIT 50
    `).all(req.user.id, req.user.id);
  }

  res.json(rows.map(n => ({
    id: n.id,
    title: n.title,
    body: n.body,
    type: n.type,
    farm_id: n.farm_id,
    recipient_id: n.recipient_id,
    sent_by: n.sent_by,
    sender_name: n.sender_name,
    is_read: !!n.read_at,
    created_at: n.created_at,
  })));
});

// Send a notification
app.post('/api/notifications', authMiddleware, async (req, res) => {
  const { title, body, type, farm_id, recipient_id } = req.body;
  const user = getUser(req.user.id);

  if (!title) return res.status(400).json({ error: 'Title required' });

  if (!user.is_admin) {
    if (!farm_id) return res.status(403).json({ error: 'Only admins can send system-wide notifications' });
    const member = getFarmMember(farm_id, req.user.id);
    if (!member || !['owner', 'manager'].includes(member.role)) {
      return res.status(403).json({ error: 'Only farm owners/managers can send notifications' });
    }
  }

  if (!user.is_admin && recipient_id && !getFarmMember(farm_id, recipient_id)) {
    return res.status(403).json({ error: 'Recipient is not a member of this farm' });
  }
  const id = uuidv4();
  const validTypes = ['info', 'success', 'warning', 'error'];
  const notifType = validTypes.includes(type) ? type : 'info';

  db.prepare('INSERT INTO notifications (id, recipient_id, farm_id, title, body, type, sent_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, recipient_id || null, farm_id || null, title, body || '', notifType, req.user.id, NOW()
  );

  res.json({ id, title, body: body || '', type: notifType, farm_id: farm_id || null, recipient_id: recipient_id || null, sent_by: req.user.id, created_at: NOW() });
});

// Mark notification as read
app.put('/api/notifications/:id/read', authMiddleware, (req, res) => {
  db.prepare('INSERT OR REPLACE INTO notification_reads (notification_id, user_id, dismissed, read_at) VALUES (?, ?, 0, ?)').run(req.params.id, req.user.id, NOW());
  res.json({ success: true });
});

// Dismiss notification (won't show again)
app.delete('/api/notifications/:id', authMiddleware, (req, res) => {
  db.prepare('INSERT OR REPLACE INTO notification_reads (notification_id, user_id, dismissed, read_at) VALUES (?, ?, 1, ?)').run(req.params.id, req.user.id, NOW());
  res.json({ success: true });
});

// ─── PUSR / MODBUS SENSOR SCANNER ─────────────────────────────────────────────
// (defined here — BEFORE generic /api/:entity routes to avoid route collision)

/** Modbus CRC-16 (polynomial 0xA001) */
function modbusCRC(buf) {
  let crc = 0xFFFF;
  for (const b of buf) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
  }
  return crc;
}

/** Build Modbus RTU FC03 Read Holding Registers frame */
function modbusFC03(addr, regStart, count) {
  const pdu = Buffer.from([addr, 0x03, regStart >> 8, regStart & 0xFF, count >> 8, count & 0xFF]);
  const crc = modbusCRC(pdu);
  return Buffer.concat([pdu, Buffer.from([crc & 0xFF, crc >> 8])]);
}

/**
 * Open ONE TCP connection to PUSR gateway and probe Modbus addresses sequentially.
 * Each address gets up to timeoutMs ms before we move on (marks as not connected).
 */
function scanModbus(host, port, startAddr, endAddr, timeoutMs = 400) {
  return new Promise((resolve) => {
    const total = endAddr - startAddr + 1;
    const results = Array.from({ length: total }, (_, i) => ({ address: startAddr + i, connected: false, registers: [] }));

    const socket = new net.Socket();
    let idx = 0;
    let rxBuf = Buffer.alloc(0);
    let timer = null;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(results);
    };

    const sendNext = () => {
      if (idx >= total) { finish(); return; }
      rxBuf = Buffer.alloc(0);
      const addr = startAddr + idx;
      try { socket.write(modbusFC03(addr, 0, 5)); } catch { finish(); return; }
      timer = setTimeout(() => { idx++; sendNext(); }, timeoutMs);
    };

    socket.setTimeout(timeoutMs * total + 3000);
    socket.on('connect', sendNext);

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const addr = startAddr + idx;
      if (rxBuf.length < 2 || rxBuf[0] !== addr) return;

      if (rxBuf[1] === 0x03 && rxBuf.length >= 3) {
        const need = 3 + rxBuf[2] + 2;
        if (rxBuf.length < need) return;
        clearTimeout(timer);
        const regs = [];
        for (let r = 0; r < rxBuf[2] / 2; r++) regs.push(rxBuf.readUInt16BE(3 + r * 2));
        results[idx] = { address: addr, connected: true, registers: regs };
        idx++;
        setTimeout(sendNext, 30);
      } else if (rxBuf[1] & 0x80) {
        clearTimeout(timer);
        results[idx] = { address: addr, connected: true, registers: [], exception: rxBuf[2] };
        idx++;
        setTimeout(sendNext, 30);
      }
    });

    socket.on('timeout', finish);
    socket.on('error', (err) => { console.error('[PUSR] TCP error:', err.message); finish(); });
    socket.on('close', finish);
    socket.connect(parseInt(port), host);
  });
}

// POST /api/sensors/scan
app.post('/api/sensors/scan', authMiddleware, adminMiddleware, async (req, res) => {
  const { host, port = 8899, start_addr = 1, end_addr = 16 } = req.body;
  if (!host) return res.status(400).json({ error: 'host חסר' });
  const p = parseInt(port), sa = parseInt(start_addr), ea = parseInt(end_addr);
  if (isNaN(p) || p < 1 || p > 65535) return res.status(400).json({ error: 'port לא תקין' });
  if (isNaN(sa) || isNaN(ea) || sa < 1 || ea > 247 || ea < sa) return res.status(400).json({ error: 'טווח כתובות לא תקין' });
  if (ea - sa > 50) return res.status(400).json({ error: 'טווח כתובות גדול מדי (מקסימום 50)' });
  console.log(`[PUSR] scan ${host}:${p} addrs ${sa}-${ea}`);
  try {
    const results = await scanModbus(host, p, sa, ea);
    const connected = results.filter(r => r.connected);
    console.log(`[PUSR] done: ${connected.length}/${results.length} connected`);
    res.json({ success: true, results, connected_count: connected.length });
  } catch (err) {
    console.error('[PUSR] scan error:', String(err));
    res.status(500).json({ error: 'שגיאת סריקה: ' + String(err.message || err) });
  }
});

// GET /api/sensors/config
app.get('/api/sensors/config', authMiddleware, adminMiddleware, (req, res) => {
  const row = db.prepare("SELECT data FROM entities WHERE entity_type = 'pusr_config' LIMIT 1").get();
  res.json(row ? JSON.parse(row.data) : { host: '', port: 8899, start_addr: 1, end_addr: 16, sensors: [] });
});

// POST /api/sensors/config
app.post('/api/sensors/config', authMiddleware, adminMiddleware, (req, res) => {
  const { host = '', port = 8899, start_addr = 1, end_addr = 16, sensors = [] } = req.body;
  const cfg = { host, port: parseInt(port) || 8899, start_addr: parseInt(start_addr) || 1, end_addr: parseInt(end_addr) || 16, sensors };
  const existing = db.prepare("SELECT id FROM entities WHERE entity_type = 'pusr_config' LIMIT 1").get();
  if (existing) {
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='pusr_config' AND id=?")
      .run(JSON.stringify(cfg), NOW(), existing.id);
  } else {
    db.prepare("INSERT INTO entities (id, entity_type, data, created_at, updated_at) VALUES (?, 'pusr_config', ?, ?, ?)")
      .run(uuidv4(), JSON.stringify(cfg), NOW(), NOW());
  }
  res.json({ success: true, config: cfg });
});

// ─── ATTENDANCE / TIME-CLOCK ──────────────────────────────────────────────────
// Machine-to-machine sync from the JB-Clock Python bridge (see farmflow_sync.py).
// Data is stored as generic entities: `attendance_records` (per worker per day) and
// `clock_workers` (active-worker registry, mirrors the old active_workers.json).
function attendanceApiAuth(req, res, next) {
  const farmId = findFarmByAttendanceKey(req.headers['x-api-key']);
  if (!farmId) return res.status(401).json({ error: 'Invalid or missing x-api-key' });
  req.attendanceFarmId = farmId;
  next();
}

app.post('/api/attendance/sync', attendanceApiAuth, (req, res) => {
  const { as_of, workers = {}, records = [] } = req.body || {};
  // המשק נגזר מהמפתח בלבד; farm_id בגוף הבקשה משמש רק לאימות שהגשר מוגדר נכון
  const farm_id = req.attendanceFarmId;
  if (req.body?.farm_id && String(req.body.farm_id) !== farm_id) {
    return res.status(403).json({ error: 'farm_id does not match this API key' });
  }
  const farm = db.prepare("SELECT id FROM entities WHERE entity_type = 'farms' AND id = ?").get(farm_id);
  if (!farm) return res.status(400).json({ error: 'Unknown farm_id' });

  const asOfDate = (as_of && String(as_of).slice(0, 10)) || NOW().slice(0, 10);
  const now = NOW();
  const upsert = db.prepare('INSERT OR REPLACE INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');

  const nameByWorker = {};
  for (const [k, v] of Object.entries(workers)) nameByWorker[String(k)] = v;
  const lastSeenByWorker = {};
  let recCount = 0;

  const tx = db.transaction(() => {
    // 1. Per-worker-per-day records — deterministic id makes re-sync idempotent.
    for (const r of records) {
      const wid = String(r.time_clock_id || '').trim();
      const date = String(r.date || '').slice(0, 10);
      if (!wid || !date) continue;
      const name = r.name || nameByWorker[wid] || '';
      if (name) nameByWorker[wid] = name;
      const data = {
        time_clock_id: wid,
        name,
        date,
        first_in: r.first_in || null,
        last_out: r.last_out || null,
        hours: typeof r.hours === 'number' ? r.hours : (parseFloat(r.hours) || 0),
        punches: Array.isArray(r.punches) ? r.punches : [],
        complete: r.complete !== false,
      };
      upsert.run(`att_${farm_id}_${wid}_${date}`, 'attendance_records', farm_id, JSON.stringify(data), now, now);
      recCount++;
      if (!lastSeenByWorker[wid] || date > lastSeenByWorker[wid]) lastSeenByWorker[wid] = date;
    }

    // 2. Active-worker registry = the monitored base roster. Only workers who have
    //    actually clocked in belong here — names-only entries from the device list are
    //    ignored. A worker who clocks in for the first time is auto-added; previously
    //    tracked workers are refreshed. The manual employee link and an admin removal
    //    (monitored=false) are preserved across syncs.
    const existingWorkerRows = db.prepare("SELECT id, data, created_at FROM entities WHERE entity_type='clock_workers' AND farm_id=?").all(farm_id);
    const existingByWid = {};
    for (const r of existingWorkerRows) {
      try { const d = JSON.parse(r.data || '{}'); if (d.time_clock_id) existingByWid[String(d.time_clock_id)] = { ...d, _created: r.created_at }; } catch { /* skip */ }
    }
    const registryIds = new Set([...Object.keys(lastSeenByWorker), ...Object.keys(existingByWid)]);
    for (const wid of registryIds) {
      const cwId = `cw_${farm_id}_${wid}`;
      const existing = existingByWid[wid] || {};
      const lastSeen = [existing.last_seen, lastSeenByWorker[wid]].filter(Boolean).sort().pop() || null;
      const absentDays = lastSeen ? Math.round((Date.parse(asOfDate) - Date.parse(lastSeen)) / 86400000) : null;
      const data = {
        time_clock_id: wid,
        name: nameByWorker[wid] || existing.name || '',
        last_seen: lastSeen,
        absent_days: absentDays,
        status: absentDays === 0 ? 'present' : 'absent',
        employee_id: existing.employee_id || null,
        // Everyone in the registry has clocked in at least once → in the base roster,
        // unless an admin explicitly removed them.
        monitored: existing.monitored !== false,
      };
      upsert.run(cwId, 'clock_workers', farm_id, JSON.stringify(data), existing._created || now, now);
    }
  });
  tx();

  res.json({ success: true, synced_records: recCount, workers: Object.keys(nameByWorker).length, as_of: asOfDate });
});

// Owner/manager/admin: view / rotate the farm's attendance sync API key (Settings → שעון נוכחות).
function attendanceKeyFarm(req, res) {
  const farmId = req.query.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) { res.status(400).json({ error: 'No farm selected' }); return null; }
  if (!canManageFarmAlerts(req, farmId)) { res.status(403).json({ error: 'Forbidden' }); return null; }
  return farmId;
}
app.get('/api/attendance/apikey', authMiddleware, (req, res) => {
  const farmId = attendanceKeyFarm(req, res); if (!farmId) return;
  res.json({ api_key: getFarmAttendanceKey(farmId), farm_id: farmId, sync_path: '/api/attendance/sync' });
});
app.post('/api/attendance/apikey', authMiddleware, (req, res) => {
  const farmId = attendanceKeyFarm(req, res); if (!farmId) return;
  res.json({ api_key: rotateFarmAttendanceKey(farmId), farm_id: farmId });
});

// ─── Bridge installer download: ZIP with the Python bridge + a config.json prefilled
// for THIS farm (server URL, farm_id, the farm's API key). Store-only ZIP writer, no deps.
const BRIDGE_DIR = path.join(__dirname, 'bridge');
const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function buildZip(entries) {
  const locals = [], centrals = []; let offset = 0;
  const d = new Date(); const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8'); const crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, data); centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, end]);
}
app.get('/api/attendance/installer', authMiddleware, (req, res) => {
  const farmId = attendanceKeyFarm(req, res); if (!farmId) return;
  let bridgeFiles;
  try { bridgeFiles = fs.readdirSync(BRIDGE_DIR).filter(f => /\.(py|vbs|bat|txt)$/i.test(f)); } catch { bridgeFiles = []; }
  if (!bridgeFiles.length) return res.status(500).json({ error: 'Bridge files missing on server' });
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const apiUrl = process.env.APP_BASE_URL || `${proto}://${String(host).split(':')[0]}`;
  const farmRow = db.prepare("SELECT data FROM entities WHERE entity_type = 'farms' AND id = ?").get(farmId);
  let farmName = ''; try { farmName = JSON.parse(farmRow?.data || '{}').name || ''; } catch { /* ignore */ }
  const config = {
    clock: { ip: '192.168.1.166', port: 4370, password: 0, timeout: 10, wrk_folder: 'C:\\jbclock' },
    farmflow: { api_url: apiUrl, api_key: getFarmAttendanceKey(farmId), farm_id: farmId, farm_name: farmName },
    ui: { auto_sync: true, interval_min: 30 },
  };
  const folder = 'FarmFlowSync/';
  const entries = bridgeFiles.map(f => ({ name: folder + f, data: fs.readFileSync(path.join(BRIDGE_DIR, f)) }));
  entries.push({ name: folder + 'config.json', data: Buffer.from(JSON.stringify(config, null, 2), 'utf8') });
  const slug = (farmName || farmId.slice(0, 8)).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'farm';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="farmflow-clock-bridge.zip"; filename*=UTF-8''${encodeURIComponent('farmflow-clock-bridge-' + slug + '.zip')}`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buildZip(entries));
});

// ─── MCP (external AI agents) ─────────────────────────────────────────────────
// Must be mounted before the generic /api/:entity routes (it owns /api/mcp/tokens).
// ─── PESTICIDE STOCK ──────────────────────────────────────────────────────────
// מלאי מחושב: ספירות/קניות/תיקונים (pesticide_stock) פחות שימוש בהדברות. ראה pesticideStock.js
const { computePesticideStock, getPesticidePrices, upsertPesticidePrice } = require('./pesticideStock');
app.get('/api/pesticide-stock', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const farmId = req.query.farm_id || user.current_farm_id;
  if (!farmId || !user.farm_ids.includes(farmId)) return res.status(403).json({ error: 'אין גישה למשק' });
  let products = computePesticideStock(db, farmId, { includeHistory: req.query.history === '1' });
  if (req.query.key) products = products.filter(p => p.key === req.query.key);
  res.json({ farm_id: farmId, products });
});

// עדכונים אחרונים לדשבורד — ראה recentUpdates.js
const { getRecentUpdates, RECENT_TYPES } = require('./recentUpdates');
app.get('/api/recent-updates', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const farmId = req.query.farm_id || user.current_farm_id;
  if (!farmId || !user.farm_ids.includes(farmId)) return res.status(403).json({ error: 'אין גישה למשק' });
  let types = req.query.types ? String(req.query.types).split(',').map(t => t.trim()).filter(Boolean) : null;
  const role = getFarmMember(farmId, user.id)?.role;
  types = (types?.length ? types : RECENT_TYPES).filter(t => canReadEntity(user, role, t));
  if (!types.length) return res.json({ items: [], next: null });
  res.json(getRecentUpdates(db, farmId, { limit: req.query.limit, before: req.query.before || null, types }));
});

// מחיר אחרון לכל מוצר אצל לקוח — למילוי אוטומטי של המחיר בפריט שקילה חדש.
// נגזר מפריטי השקילה של תעודות הלקוח (האחרונה לפי תאריך התעודה, ואז לפי זמן יצירת הפריט).
app.get('/api/weighing/customer-last-prices', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const farmId = req.query.farm_id || user.current_farm_id;
  if (!farmId || !(user.is_admin || user.farm_ids.includes(farmId))) return res.status(403).json({ error: 'אין גישה למשק' });
  const customerId = String(req.query.customer_id || '');
  if (!customerId) return res.json({});
  const rows = db.prepare(`
    SELECT i.data AS item, c.data AS cert
    FROM entities i
    JOIN entities c ON c.entity_type = 'weighing_certificates' AND c.id = json_extract(i.data, '$.certificate_id')
    WHERE i.entity_type = 'weighing_items' AND i.farm_id = ? AND json_extract(c.data, '$.customer_id') = ?
    ORDER BY json_extract(c.data, '$.date') DESC, i.created_at DESC
  `).all(farmId, customerId);
  const out = {};
  for (const r of rows) {
    let it, c;
    try { it = JSON.parse(r.item); c = JSON.parse(r.cert); } catch { continue; }
    if (!it.product_id || out[it.product_id]) continue;
    const price = Number(it.price_per_unit) || 0;
    if (price <= 0) continue;
    out[it.product_id] = {
      price_per_unit: price,
      pricing_method: it.pricing_method || 'per_kg',
      discount_percentage: Number(it.discount_percentage) || 0,
      quality: it.quality || null,
      date: c.date || null,
      certificate_number: c.certificate_number || null,
    };
  }
  res.json(out);
});

// מחירון קנייה של המשק (לא על הקטלוג המשותף)
function pesticidePriceFarm(req, res) {
  const user = getUser(req.user.id);
  if (!user) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  const farmId = req.query.farm_id || req.body?.farm_id || user.current_farm_id;
  if (!farmId || !user.farm_ids.includes(farmId)) { res.status(403).json({ error: 'אין גישה למשק' }); return null; }
  return { user, farmId };
}
app.get('/api/pesticide-prices', authMiddleware, (req, res) => {
  const c = pesticidePriceFarm(req, res); if (!c) return;
  res.json(getPesticidePrices(db, c.farmId));
});
app.put('/api/pesticide-prices', authMiddleware, (req, res) => {
  const c = pesticidePriceFarm(req, res); if (!c) return;
  if (getFarmMember(c.farmId, c.user.id)?.role === 'viewer') return res.status(403).json({ error: 'משתמש בתפקיד צופה — אין הרשאת עדכון' });
  try {
    const { product_name, price, unit, pesticide_id, supplier, source, date } = req.body || {};
    res.json(upsertPesticidePrice(db, c.farmId, { product_name, price, unit, pesticide_id, supplier, source, date, updated_by: c.user.full_name || c.user.email }, { uuidv4, NOW }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// רכש ומכירות: הזמנות ותעודות משלוח (procurement.js). נרשם לפני הראוטים הגנריים /api/:entity
const procurement = require('./procurement').registerProcurementRoutes(app, { db, getUser, authMiddleware, getFarmMember, NOW, uuidv4 });
// תשלומי לקוחות: תשלום אחד שמשויך לתעודות שקילה שהוא סוגר (customerPayments.js). לפני /api/:entity
require('./customerPayments').registerCustomerPaymentRoutes(app, { db, getUser, authMiddleware, getFarmMember, NOW, uuidv4 });
// תשלומים על חשבוניות ספקים + ניפוי/שחזור (supplierInvoices.js). לפני /api/:entity
const supplierInvoices = require('./supplierInvoices').registerSupplierInvoiceRoutes(app, { db, getUser, authMiddleware, getFarmMember, NOW, uuidv4 });
// מכונות מצב בבעלות השרת — הראוטים הגנריים ו-MCP לא קופצים מצבים (stateGuards.js)
const { makeStateGuards, GuardError, deriveInvoicePayments } = require('./stateGuards');
const stateGuards = makeStateGuards({ procurement, NOW });
const guardFail = (res, e) => { if (e instanceof GuardError) { res.status(e.status).json({ error: e.message }); return true; } throw e; };
require('./mcp')(app, { stateGuards, farmTrialExpired, db, listEntities, formatEntity, getUser, getFarmMember, authMiddleware, uuidv4, NOW, syncSeedingDates, computePesticideStock, upsertPesticidePrice, procurement, UPLOADS_DIR, fileLinkSecret: TOKEN_ENC_KEY, canReadEntity });
// Invoice Maven integration (per-farm): settings, customer/supplier pull, item push, documents from weighing certificates
require('./maven').registerMavenRoutes(app, { db, getUser, authMiddleware, getFarmMember, encryptSecret, decryptSecret, httpsRequest, NOW, uuidv4, UPLOADS_DIR, invoiceFileToPdf, fileAuth });
// Leases (שכירויות): payment schedules, meter readings → charges, mark paid, summary, daily reminders
require('./leases').registerLeaseRoutes(app, { db, getUser, authMiddleware, getFarmMember, NOW, uuidv4, attnNow, encryptSecret, decryptSecret, httpsRequest, makeMavenCore: require('./maven').makeMavenCore });
// תיק עובד: תלושי שכר / חוזה / ביטוח רפואי + קישור חתימה ציבורי לעובד (/api/public/sign/:token)
require('./employeeDocs').registerEmployeeDocRoutes(app, { db, getUser, authMiddleware, getFarmMember, NOW, uuidv4, UPLOADS_DIR, imagesToPdf, execFile: (...a) => require('child_process').execFile(...a) });
// ייבוא תלושי שכר מהמייל: PDF חודשי של מנהלת השכר → עמוד לעובד (לפי דרכון/שם) → תיק העובד
require('./payslipImport').registerPayslipImportRoutes(app, { db, getUser, authMiddleware, getFarmMember, NOW, uuidv4, UPLOADS_DIR,
  gmail: { getGmailConnectionForUser, ensureGmailAccessToken, gmailApiGet, b64urlToBuffer, getHeader, collectInvoiceAttachments } });

// ─── ATTENDANCE ABSENCE ALERTS ────────────────────────────────────────────────
// A per-farm scheduled check that flags monitored clock workers with no punch-in
// today and pushes an in-app notification to managers.
const ATTN_ALERT_TZ = 'Asia/Jerusalem';
const ATTN_ALERT_DEFAULTS = {
  enabled: false,
  check_time: '09:00',          // HH:MM local (ATTN_ALERT_TZ)
  work_days: [0, 1, 2, 3, 4],   // 0=Sun … 6=Sat (Israel work week Sun–Thu)
  channel_in_app: true,
  last_run_date: null,          // YYYY-MM-DD guard so it fires once per day
  last_run_at: null,
  last_absentees: [],
};

// Current wall-clock in the alert timezone → { date:'YYYY-MM-DD', time:'HH:MM', dow:0-6 }
function attnNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ATTN_ALERT_TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date()).reduce((a, p) => (a[p.type] = p.value, a), {});
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = parts.hour === '24' ? '00' : parts.hour; // some engines emit 24 at midnight
  const time = `${hour}:${parts.minute}`;
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay(); // noon-UTC avoids DST edges
  return { date, time, dow };
}

function getAttnAlertConfig(farmId) {
  const row = db.prepare("SELECT id, data FROM entities WHERE entity_type='attendance_alert_config' AND farm_id=? LIMIT 1").get(farmId);
  let stored = {};
  if (row) { try { stored = JSON.parse(row.data || '{}'); } catch { stored = {}; } }
  return { id: row?.id || null, ...ATTN_ALERT_DEFAULTS, ...stored };
}

function saveAttnAlertConfig(farmId, cfg) {
  const { id, ...data } = cfg;
  const now = NOW();
  const row = db.prepare("SELECT id FROM entities WHERE entity_type='attendance_alert_config' AND farm_id=? LIMIT 1").get(farmId);
  if (row) {
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE id=?").run(JSON.stringify(data), now, row.id);
  } else {
    db.prepare("INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .run(`attn_alert_${farmId}`, 'attendance_alert_config', farmId, JSON.stringify(data), now, now);
  }
}

// Compute who is monitored but has no punch-in for today (in ATTN_ALERT_TZ).
function runAttendanceAbsenceCheck(farmId) {
  const { date: today } = attnNow();
  const workerRows = db.prepare("SELECT data FROM entities WHERE entity_type='clock_workers' AND farm_id=?").all(farmId);
  const monitored = [];
  for (const r of workerRows) {
    let w; try { w = JSON.parse(r.data || '{}'); } catch { continue; }
    if (w.monitored === false || !w.time_clock_id) continue;
    monitored.push(w);
  }
  const absentees = [];
  for (const w of monitored) {
    const rid = `att_${farmId}_${String(w.time_clock_id)}_${today}`;
    const rec = db.prepare("SELECT data FROM entities WHERE entity_type='attendance_records' AND id=?").get(rid);
    let present = false;
    if (rec) { try { present = !!JSON.parse(rec.data || '{}').first_in; } catch { present = false; } }
    if (!present) absentees.push({ time_clock_id: w.time_clock_id, name: w.name || `#${w.time_clock_id}`, employee_id: w.employee_id || null });
  }
  return { today, absentees, monitored: monitored.length, present: monitored.length - absentees.length };
}

// Push the absence alert over the configured channels. Returns a delivery summary.
async function dispatchAbsenceAlert(farmId, cfg, absentees, today) {
  if (!absentees.length) return { in_app: false };
  const names = absentees.map(a => a.name).join(', ');
  const title = absentees.length === 1 ? 'עובד לא הגיע היום' : `${absentees.length} עובדים לא הגיעו היום`;
  const body = `נכון ל-${today}: ${names}`;
  let inApp = false;

  if (cfg.channel_in_app) {
    db.prepare('INSERT INTO notifications (id, recipient_id, farm_id, title, body, type, sent_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(uuidv4(), null, farmId, title, body, 'warning', null, NOW());
    inApp = true;
  }

  return { in_app: inApp };
}

// Scheduler: once a minute, fire each enabled farm's check when its time arrives.
let attnAlertRunning = false;
async function attendanceAlertTick() {
  if (attnAlertRunning) return;
  attnAlertRunning = true;
  try {
    const { date: today, time, dow } = attnNow();
    const rows = db.prepare("SELECT farm_id, data FROM entities WHERE entity_type='attendance_alert_config'").all();
    for (const row of rows) {
      let cfg; try { cfg = JSON.parse(row.data || '{}'); } catch { continue; }
      if (!cfg.enabled) continue;
      if (!Array.isArray(cfg.work_days) || !cfg.work_days.includes(dow)) continue;
      if (cfg.last_run_date === today) continue;                 // already ran today
      if ((cfg.check_time || '09:00') > time) continue;          // not yet (HH:MM lexicographic)
      try {
        const { absentees } = runAttendanceAbsenceCheck(row.farm_id);
        const res = await dispatchAbsenceAlert(row.farm_id, cfg, absentees, today);
        // מיזוג על הקונפיג העדכני (לא על העותק מתחילת הריצה) — כדי לא לדרוס שמירה שבוצעה בינתיים
        const full = { ...getAttnAlertConfig(row.farm_id), last_run_date: today, last_run_at: NOW(), last_absentees: absentees.map(a => a.name) };
        saveAttnAlertConfig(row.farm_id, full);
        console.log(`[attn-alert] farm=${row.farm_id} absentees=${absentees.length} inApp=${res.in_app}`);
      } catch (err) {
        console.error(`[attn-alert] farm=${row.farm_id} failed:`, String(err?.message || err));
      }
    }
  } finally {
    attnAlertRunning = false;
  }
}
setInterval(attendanceAlertTick, 60 * 1000);
console.log(`[attn-alert] scheduler enabled (tick=60s, tz=${ATTN_ALERT_TZ})`);

// ─── UPLOADS CLEANUP ──────────────────────────────────────────────────────────
// מוחק קבצים ב-uploads שאינם מקושרים לאף רשומה (file_url/pdf_url/photo_url/...)
// ומבוגרים מ-maxAgeDays — כדי שהדיסק לא יתמלא מעותקי PDF/קבצים מהמייל לאורך זמן.
// קבצים מקושרים נשמרים תמיד, ללא תלות בגיל.
function cleanupOldUploads({ maxAgeDays = 14, dryRun = false } = {}) {
  const referenced = new Set();
  try {
    const rows = db.prepare('SELECT data FROM entities').all();
    const re = /\/uploads\/([A-Za-z0-9._-]+)/g;
    for (const r of rows) {
      const s = r.data || '';
      let m;
      while ((m = re.exec(s)) !== null) referenced.add(m[1]);
    }
  } catch (e) {
    console.error('[uploads-cleanup] reference scan failed:', e.message);
    return { error: e.message };
  }
  const cutoff = Date.now() - maxAgeDays * 86400000;
  let deleted = 0, freed = 0, keptReferenced = 0, skippedYoung = 0;
  let files = [];
  try { files = fs.readdirSync(UPLOADS_DIR); } catch { return { deleted: 0, freed_bytes: 0 }; }
  for (const f of files) {
    if (referenced.has(f)) { keptReferenced++; continue; }
    const fp = path.join(UPLOADS_DIR, f);
    let st;
    try { st = fs.statSync(fp); } catch { continue; }
    if (!st.isFile()) continue;
    if (st.mtimeMs > cutoff) { skippedYoung++; continue; } // טרי מדי — אולי בתהליך העלאה
    if (!dryRun) {
      try { fs.unlinkSync(fp); } catch { continue; }
      try { db.prepare("DELETE FROM entities WHERE entity_type = 'uploads' AND id = ?").run(`up_${f}`); } catch { /* ignore */ }
    }
    deleted++; freed += st.size;
  }
  console.log(`[uploads-cleanup]${dryRun ? ' (dry-run)' : ''} deleted=${deleted} freed=${(freed / 1048576).toFixed(1)}MB kept(referenced)=${keptReferenced} skipped(young)=${skippedYoung}`);
  return { deleted, freed_bytes: freed, kept_referenced: keptReferenced, skipped_young: skippedYoung };
}
// ניקוי אוטומטי: דקה אחרי עלייה, ואז כל 24 שעות.
setTimeout(() => cleanupOldUploads(), 60 * 1000);
setInterval(() => cleanupOldUploads(), 24 * 60 * 60 * 1000);
console.log('[uploads-cleanup] scheduler enabled (daily, keeps referenced + files newer than 14d)');

// אדמין: הרצת ניקוי ידנית (כפתור בפאנל). dry_run=true למניין בלבד.
app.post('/api/admin/cleanup-uploads', authMiddleware, adminMiddleware, (req, res) => {
  const result = cleanupOldUploads({
    maxAgeDays: Number(req.body?.max_age_days) || 14,
    dryRun: !!req.body?.dry_run,
  });
  if (result.error) return res.status(500).json({ success: false, error: result.error });
  res.json({ success: true, ...result });
});

// Admin / farm owner-manager may configure and trigger absence alerts.
function canManageFarmAlerts(req, farmId) {
  const user = getUser(req.user.id);
  if (!user) return false;
  if (user.is_admin) return true;
  const m = getFarmMember(farmId, req.user.id);
  return !!(m && ['owner', 'manager'].includes(m.role));
}

app.get('/api/attendance/alert-config', authMiddleware, (req, res) => {
  const farmId = req.query.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) return res.status(400).json({ error: 'No farm selected' });
  if (!canManageFarmAlerts(req, farmId)) return res.status(403).json({ error: 'Forbidden' });
  res.json(getAttnAlertConfig(farmId));
});

app.post('/api/attendance/alert-config', authMiddleware, (req, res) => {
  const b = req.body || {};
  const farmId = b.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) return res.status(400).json({ error: 'No farm selected' });
  if (!canManageFarmAlerts(req, farmId)) return res.status(403).json({ error: 'Forbidden' });
  const cur = getAttnAlertConfig(farmId);
  const cfg = {
    enabled: !!b.enabled,
    check_time: /^([01]\d|2[0-3]):[0-5]\d$/.test(b.check_time) ? b.check_time : cur.check_time,
    work_days: Array.isArray(b.work_days) ? [...new Set(b.work_days.map(Number).filter(d => d >= 0 && d <= 6))].sort() : cur.work_days,
    channel_in_app: b.channel_in_app !== false,
    last_run_date: cur.last_run_date,
    last_run_at: cur.last_run_at,
    last_absentees: cur.last_absentees,
  };
  saveAttnAlertConfig(farmId, cfg);
  res.json(getAttnAlertConfig(farmId));
});

// Run the check on demand (UI "בדוק עכשיו"). notify=true also dispatches the alert.
app.post('/api/attendance/check-absences', authMiddleware, async (req, res) => {
  const farmId = req.body?.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) return res.status(400).json({ error: 'No farm selected' });
  if (!canManageFarmAlerts(req, farmId)) return res.status(403).json({ error: 'Forbidden' });
  const cfg = getAttnAlertConfig(farmId);
  const result = runAttendanceAbsenceCheck(farmId);
  let dispatched = { in_app: false };
  if (req.body?.notify) {
    dispatched = await dispatchAbsenceAlert(farmId, cfg, result.absentees, result.today);
    // התראה ידנית נחשבת כריצת היום — המתזמן לא ישלח שוב את אותה התראה
    if (dispatched.in_app) saveAttnAlertConfig(farmId, { ...getAttnAlertConfig(farmId), last_run_date: result.today, last_run_at: NOW(), last_absentees: result.absentees.map(a => a.name) });
  }
  res.json({ ...result, dispatched });
});

// Reset the monitored base roster: drop all clock_workers for the farm and rebuild
// it from the workers that actually appear in attendance_records (i.e. clocked in).
// Existing employee links and admin removals are preserved by time_clock_id.
app.post('/api/attendance/rebuild-roster', authMiddleware, (req, res) => {
  const farmId = req.body?.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) return res.status(400).json({ error: 'No farm selected' });
  if (!canManageFarmAlerts(req, farmId)) return res.status(403).json({ error: 'Forbidden' });

  // Carry over per-worker manual settings before we delete the rows.
  const prev = {};
  for (const r of db.prepare("SELECT data FROM entities WHERE entity_type='clock_workers' AND farm_id=?").all(farmId)) {
    try { const d = JSON.parse(r.data || '{}'); if (d.time_clock_id) prev[String(d.time_clock_id)] = d; } catch { /* skip */ }
  }

  // Aggregate clock-ins per worker from the attendance records already in the DB.
  const agg = {}; // wid → { name, last_seen }
  for (const r of db.prepare("SELECT data FROM entities WHERE entity_type='attendance_records' AND farm_id=?").all(farmId)) {
    let d; try { d = JSON.parse(r.data || '{}'); } catch { continue; }
    const wid = String(d.time_clock_id || '').trim();
    const date = String(d.date || '').slice(0, 10);
    if (!wid || !date || !d.first_in) continue; // only real clock-ins
    if (!agg[wid]) agg[wid] = { name: d.name || '', last_seen: date };
    if (d.name) agg[wid].name = d.name;
    if (date > agg[wid].last_seen) agg[wid].last_seen = date;
  }

  const today = attnNow().date;
  const now = NOW();
  const upsert = db.prepare('INSERT OR REPLACE INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM entities WHERE entity_type='clock_workers' AND farm_id=?").run(farmId);
    for (const [wid, info] of Object.entries(agg)) {
      const p = prev[wid] || {};
      const absentDays = Math.round((Date.parse(today) - Date.parse(info.last_seen)) / 86400000);
      const data = {
        time_clock_id: wid,
        name: info.name || p.name || '',
        last_seen: info.last_seen,
        absent_days: absentDays,
        status: absentDays === 0 ? 'present' : 'absent',
        employee_id: p.employee_id || null,
        monitored: p.monitored !== false,
      };
      upsert.run(`cw_${farmId}_${wid}`, 'clock_workers', farmId, JSON.stringify(data), now, now);
    }
  });
  tx();

  res.json({ success: true, roster: Object.keys(agg).length });
});

// Normalized name key: ASCII letters only, upper-cased, words sorted — so word order
// ("LAST FIRST" vs "First Last") and stray non-latin chars don't block a match.
function normNameKey(s) {
  return String(s || '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(' ');
}

// Auto-link clock workers to employees by matching normalized names. Only a unique
// exact match is linked (precision over recall); the matched clock id is written back
// onto the employee so the link becomes deterministic. dry_run previews without writing.
app.post('/api/attendance/auto-link', authMiddleware, (req, res) => {
  const farmId = req.body?.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) return res.status(400).json({ error: 'No farm selected' });
  if (!canManageFarmAlerts(req, farmId)) return res.status(403).json({ error: 'Forbidden' });
  const dryRun = !!req.body?.dry_run;

  const employees = db.prepare("SELECT id, data FROM entities WHERE entity_type='employees' AND farm_id=?").all(farmId)
    .map(r => { try { return { id: r.id, ...JSON.parse(r.data || '{}') }; } catch { return null; } })
    .filter(e => e && !e.archived); // עובדים בארכיון לא מקושרים אוטומטית לשעון
  const byKey = {};   // normalized name → employees
  const byTcid = {};  // employee time_clock_id → employees (deterministic key)
  for (const e of employees) {
    const key = normNameKey(e.full_name || `${e.first_name || ''} ${e.last_name || ''}`);
    if (key) (byKey[key] = byKey[key] || []).push(e);
    const t = String(e.time_clock_id || '').trim();
    if (t) (byTcid[t] = byTcid[t] || []).push(e);
  }
  const empLabel = (e) => (e.full_name || `${e.first_name || ''} ${e.last_name || ''}`).trim();

  const cwRows = db.prepare("SELECT id, data FROM entities WHERE entity_type='clock_workers' AND farm_id=?").all(farmId);
  const linked = [], ambiguous = [], unmatched = [], alreadyLinked = [];
  const now = NOW();
  const linkWorker = (rowId, w, emp) => {
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='clock_workers' AND id=?")
      .run(JSON.stringify({ ...w, employee_id: emp.id }), now, rowId);
  };
  const backfillEmpTcid = (emp, tcid) => {
    if (String(emp.time_clock_id || '').trim()) return;
    const eRow = db.prepare("SELECT data FROM entities WHERE entity_type='employees' AND id=?").get(emp.id);
    if (!eRow) return;
    const eData = { ...JSON.parse(eRow.data || '{}'), time_clock_id: String(tcid) };
    db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type='employees' AND id=?").run(JSON.stringify(eData), now, emp.id);
  };
  const tx = db.transaction(() => {
    for (const r of cwRows) {
      let w; try { w = JSON.parse(r.data || '{}'); } catch { continue; }
      if (w.employee_id) { alreadyLinked.push({ time_clock_id: w.time_clock_id, name: w.name }); continue; }

      // 1) Deterministic: an employee already carries this clock number.
      const tcid = String(w.time_clock_id || '').trim();
      const byId = tcid ? (byTcid[tcid] || []) : [];
      if (byId.length === 1) {
        const emp = byId[0];
        linked.push({ time_clock_id: w.time_clock_id, name: w.name, employee_id: emp.id, employee_name: empLabel(emp), matched_by: 'clock_id' });
        if (!dryRun) linkWorker(r.id, w, emp);
        continue;
      }

      // 2) Fall back to a unique normalized-name match, then write the clock number
      //    onto that employee so it becomes deterministic next time.
      const key = normNameKey(w.name);
      const cands = key ? (byKey[key] || []) : [];
      if (cands.length === 1) {
        const emp = cands[0];
        linked.push({ time_clock_id: w.time_clock_id, name: w.name, employee_id: emp.id, employee_name: empLabel(emp), matched_by: 'name' });
        if (!dryRun) { linkWorker(r.id, w, emp); backfillEmpTcid(emp, w.time_clock_id); }
      } else if (cands.length > 1) {
        ambiguous.push({ time_clock_id: w.time_clock_id, name: w.name, candidates: cands.length });
      } else {
        unmatched.push({ time_clock_id: w.time_clock_id, name: w.name });
      }
    }
  });
  tx();

  res.json({
    dry_run: dryRun,
    linked, ambiguous, unmatched,
    counts: { linked: linked.length, ambiguous: ambiguous.length, unmatched: unmatched.length, already_linked: alreadyLinked.length },
  });
});

// One-time backfill of English entity names (name_en) for the field-worker UI.
// Translations are matched by the current Hebrew name; existing values are overwritten.
const NAME_EN_MAP = {
  seedings: {
    'עגבניה צרי שרביט לובלו': 'Cherry Tomato Sharbit Lovlo',
    'תות שדה גבי לביא': 'Strawberry Gabi Lavi',
    'תות שדה דני דרומית אודם': 'Strawberry Dani South Odem',
    'מלפפון לגלי מליון': 'Cucumber Legli Million',
    'עגבניה זינגר רם': 'Tomato Zinger Ram',
    'מלפפון שרביט ריף': 'Cucumber Sharbit Reef',
  },
  varieties: {
    'לובלו': 'Lovlo', 'מתן': 'Matan', 'תמוז': 'Tamuz', 'לביא': 'Lavi', 'אודם': 'Odem',
    'דורינה': 'Dorina', 'פלרמו': 'Palermo', 'סיקסטו': 'Sixto', 'רם': 'Ram', 'מליון': 'Million', 'ריף': 'Reef',
  },
  activity_types: {
    'הכנה': 'Preparation', 'חוטים': 'Wires', 'ליפוף': 'Wrapping', 'גיזום': 'Pruning',
  },
  crops: {
    'מלפפון': 'Cucumber', 'עגבניה': 'Tomato', 'פלפל': 'Pepper', 'תות שדה': 'Strawberry', 'עגבניה צרי': 'Cherry Tomato',
  },
};

app.post('/api/i18n/backfill-names', authMiddleware, (req, res) => {
  const farmId = req.body?.farm_id || getUser(req.user.id)?.current_farm_id;
  if (!farmId) return res.status(400).json({ error: 'No farm selected' });
  if (!canManageFarmAlerts(req, farmId)) return res.status(403).json({ error: 'Forbidden' });

  const now = NOW();
  let updated = 0;
  const byType = {};
  const tx = db.transaction(() => {
    for (const [type, map] of Object.entries(NAME_EN_MAP)) {
      byType[type] = 0;
      for (const r of db.prepare("SELECT id, data FROM entities WHERE entity_type=? AND farm_id=?").all(type, farmId)) {
        let d; try { d = JSON.parse(r.data || '{}'); } catch { continue; }
        const en = map[String(d.name || '').trim()];
        if (!en || d.name_en === en) continue;
        d.name_en = en;
        db.prepare("UPDATE entities SET data=?, updated_at=? WHERE entity_type=? AND id=?").run(JSON.stringify(d), now, type, r.id);
        updated++; byType[type]++;
      }
    }
  });
  tx();
  res.json({ success: true, updated, by_type: byType });
});

// ─── ENTITIES ─────────────────────────────────────────────────────────────────

// רשימת ישויות עם סינון/מיון/עימוד — משותף ל-GET /api/:entity ול-POST /api/batch
// סוגים פנימיים — סודות/הגדרות שמנוהלים רק דרך נתיבים ייעודיים (טוקן בוט, חיבורי Gmail וכו').
// אסור לקרוא/לכתוב אותם דרך ה-API הגנרי.
const INTERNAL_ENTITIES = new Set([
  'admin', 'farm-members', 'notifications', 'sensors', 'telegram', 'users',
  'telegram_config', 'gmail_connections', 'gmail_ignore_rules', 'gmail_dismissed',
  'bookkeeper_settings', 'attendance_alert_config', 'pusr_config', 'mcp_tokens', 'auth_tokens',
  'uploads', 'attendance_api_keys', 'maven_config',
  // תיק עובד — בעלים/מנהל בלבד, דרך employeeDocs.js / payslipImport.js וה-MCP (hrDocs.js)
  'employee_documents', 'payslips', 'employment_contracts', 'medical_insurance_policies',
]);
const roleOf = (farmId, userId) => (farmId ? getFarmMember(farmId, userId)?.role : null) || null;
const canWriteRole = (role) => ['owner', 'manager', 'worker'].includes(role);
const canDeleteRole = (role) => ['owner', 'manager'].includes(role);

// ─── העברת פעילויות / קטיפים / הדברות בין מזרעים ─────────────────────────────
// POST /api/seedings/move-events { target_seeding_id, events: [{ type: 'activity'|'harvest'|'spraying', id }] }
// אותו משק בלבד. החלקה של האירוע נשמרת אם היא שייכת גם למזרע היעד; אחרת — החלקה היחידה של
// היעד, או ריק כשיש לו כמה חלקות. תאריכי וסטטוס המזרעים (שתילה/קטיף ראשון/עקירה) מחושבים
// מחדש גם במקור וגם ביעד, בטרנזקציה אחת.
const MOVE_EVENT_ENTITY = { activity: 'activities', harvest: 'harvests', spraying: 'sprayings' };
function plotForMovedEvent(plotId, targetPlotIds) {
  if (plotId && targetPlotIds.includes(plotId)) return plotId;
  return targetPlotIds.length === 1 ? targetPlotIds[0] : null;
}
app.post('/api/seedings/move-events', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const { target_seeding_id: targetId, events } = req.body || {};
  if (!targetId || !Array.isArray(events) || events.length === 0) return res.status(400).json({ error: 'בחרו מזרע יעד ואירועים להעברה' });
  if (events.length > 500) return res.status(400).json({ error: 'אפשר להעביר עד 500 אירועים בבת אחת' });

  const target = db.prepare("SELECT id, farm_id, data FROM entities WHERE entity_type='seedings' AND id=?").get(targetId);
  if (!target || !user.farm_ids.includes(target.farm_id)) return res.status(404).json({ error: 'מזרע היעד לא נמצא' });
  if (!canWriteRole(roleOf(target.farm_id, req.user.id))) return res.status(403).json({ error: 'אין הרשאת עריכה במשק' });
  const targetPlotIds = db.prepare("SELECT data FROM entities WHERE entity_type='plot_seedings' AND json_extract(data,'$.seeding_id')=?")
    .all(targetId).map(r => { try { return JSON.parse(r.data).plot_id; } catch { return null; } }).filter(Boolean);

  const rows = [];
  for (const ev of events) {
    const entity = MOVE_EVENT_ENTITY[ev?.type];
    if (!entity || !ev.id) return res.status(400).json({ error: 'אירוע לא תקין' });
    const row = db.prepare('SELECT id, farm_id, data FROM entities WHERE entity_type=? AND id=?').get(entity, ev.id);
    // רשומה לא עוברת בין משקים
    if (!row || row.farm_id !== target.farm_id) return res.status(404).json({ error: 'אירוע לא נמצא במשק של מזרע היעד' });
    let data; try { data = JSON.parse(row.data || '{}'); } catch { data = {}; }
    rows.push({ entity, id: row.id, data });
  }

  const by = user.full_name || user.email;
  const now = NOW();
  const sources = new Set();
  let moved = 0, plotChanged = 0;
  const upd = db.prepare('UPDATE entities SET data=?, updated_at=? WHERE entity_type=? AND id=?');
  db.transaction(() => {
    for (const r of rows) {
      if (r.data.seeding_id === targetId) continue;
      if (r.data.seeding_id) sources.add(r.data.seeding_id);
      const plot_id = plotForMovedEvent(r.data.plot_id || null, targetPlotIds);
      if ((r.data.plot_id || null) !== plot_id) plotChanged++;
      const next = { ...r.data, seeding_id: targetId, plot_id, moved_from_seeding_id: r.data.seeding_id || null, moved_at: now, _by: by };
      upd.run(JSON.stringify(next), now, r.entity, r.id);
      moved++;
    }
    for (const s of sources) syncSeedingDates(s);
    syncSeedingDates(targetId);
  })();
  console.log(`[seedings/move-events] farm=${target.farm_id} → ${targetId} moved=${moved} from=${[...sources].join(',')} by=${by}`);
  res.json({ success: true, moved, plot_changed: plotChanged, target_seeding_id: targetId, sources: [...sources] });
});

function listEntities(user, entity, query) {
  if (INTERNAL_ENTITIES.has(entity)) return { status: 404, body: { error: 'Not found' } };
  if (!/^[a-z_]+$/.test(String(entity))) return { status: 400, body: { error: 'Bad entity' } };
  // Reserved query params are handled after loading, not as field filters
  const RESERVED = new Set(['sort', 'limit', 'offset']);
  const REAL_COLUMNS = new Set(['id', 'farm_id', 'created_at', 'updated_at']);
  const fieldFilters = Object.entries(query).filter(([k]) => !RESERVED.has(k));

  let rows;
  // Filters we couldn't push into SQL (exotic field names / non-string values) — applied in JS below
  let jsLeftover = [];

  if (entity === 'farms') {
    if (user.farm_ids.length === 0) return { status: 200, body: [] };
    const ph = user.farm_ids.map(() => '?').join(',');
    rows = db.prepare(`SELECT * FROM entities WHERE entity_type = ? AND id IN (${ph})`).all(entity, ...user.farm_ids);
    jsLeftover = fieldFilters; // tiny table — keep simple JS filtering as before
  } else if (entity === 'users') {
    rows = [];
  } else {
    // Build one SQL WHERE: farm scoping + field filters pushed down (was: load whole
    // table then filter every row in JS). All real-world filters are string-valued
    // (farm_id, status, *_id, date…), so json_extract(...) = ? matches the previous
    // String(x) === String(y) semantics exactly while staying index-friendly.
    const where = ['entity_type = ?'];
    const params = [entity];

    if (entity === 'pesticides') {
      // Shared catalog (farm_id IS NULL) + farm-specific custom entries
      if (user.farm_ids.length > 0) {
        const ph = user.farm_ids.map(() => '?').join(',');
        where.push(`(farm_id IS NULL OR farm_id IN (${ph}))`);
        params.push(...user.farm_ids);
      } else {
        where.push('farm_id IS NULL');
      }
    } else {
      if (user.farm_ids.length === 0) return { status: 200, body: [] };
      const ph = user.farm_ids.map(() => '?').join(',');
      where.push(`farm_id IN (${ph})`);
      params.push(...user.farm_ids);
    }

    for (const [key, val] of fieldFilters) {
      if (key === 'farm_id') {
        // Preserve prior quirk: only narrow when it's a farm the user can access
        if (user.farm_ids.includes(val)) { where.push('farm_id = ?'); params.push(val); }
      } else if (REAL_COLUMNS.has(key)) {
        where.push(`${key} = ?`);
        params.push(String(val));
      } else if (typeof val === 'string' && /^[a-zA-Z0-9_]+$/.test(key)) {
        where.push(`json_extract(data, '$.${key}') = ?`);
        params.push(val);
      } else {
        jsLeftover.push([key, val]); // e.g. {$in:...} objects or array params
      }
    }

    rows = db.prepare(`SELECT * FROM entities WHERE ${where.join(' AND ')}`).all(...params);
  }
  // ההרשאה זהה לכל הרשומות של אותו משק — נבדקת פעם אחת למשק
  const readable = new Map();
  rows = rows.filter((row) => {
    const key = entity === 'farms' ? row.id : row.farm_id;
    if (!readable.has(key)) readable.set(key, canReadRow(user, entity, row));
    return readable.get(key);
  });

  let result = rows.map(formatEntity);

  // Apply any filters that couldn't be pushed to SQL (same semantics as before)
  for (const [key, val] of jsLeftover) {
    if (key === 'farm_id') {
      if (user.farm_ids.includes(val)) result = result.filter(item => item.farm_id === val);
    } else {
      result = result.filter(item => String(item[key]) === String(val));
    }
  }

  // Optional sort: "field" (asc) or "-field" (desc). ISO date strings sort chronologically.
  const sort = query.sort;
  if (sort) {
    const desc = String(sort).startsWith('-');
    const field = desc ? String(sort).slice(1) : String(sort);
    result.sort((a, b) => {
      const av = a[field], bv = b[field];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;   // nulls last
      if (bv == null) return -1;
      if (av < bv) return desc ? 1 : -1;
      if (av > bv) return desc ? -1 : 1;
      return 0;
    });
  }

  // Optional pagination
  const limit = parseInt(query.limit, 10);
  if (Number.isFinite(limit) && limit > 0) {
    const offset = parseInt(query.offset, 10) || 0;
    result = result.slice(offset, offset + limit);
  }

  return { status: 200, body: result };
}

app.get('/api/:entity', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const r = listEntities(user, req.params.entity, req.query);
  res.status(r.status).json(r.body);
});

// טעינה מרוכזת: כמה רשימות/רשומות בבקשת רשת אחת (כל סבב דרך Cloudflare עולה ~0.4 שנ')
// body: { requests: [{ entity, params? , id? }] } → { results: [ {ok:true,data} | {ok:false,error} ] }
app.post('/api/batch', authMiddleware, (req, res) => {
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const reqs = Array.isArray(req.body?.requests) ? req.body.requests : null;
  if (!reqs) return res.status(400).json({ error: 'requests[] required' });
  if (reqs.length > 25) return res.status(400).json({ error: 'Too many requests in batch (max 25)' });
  const results = reqs.map(q => {
    try {
      const entity = String(q?.entity || '');
      if (q?.id) {
        if (!/^[a-z_]+$/.test(entity) || INTERNAL_ENTITIES.has(entity)) return { ok: false, error: 'Bad entity' };
        const row = db.prepare('SELECT * FROM entities WHERE entity_type = ? AND id = ?').get(entity, String(q.id));
        if (!row || !canReadRow(user, entity, row)) return { ok: false, error: 'Not found', status: 404 };
        return { ok: true, data: formatEntity(row) };
      }
      const params = {};
      for (const [k, v] of Object.entries(q?.params || {})) if (v != null) params[k] = typeof v === 'object' ? v : String(v);
      const r = listEntities(user, entity, params);
      return r.status === 200 ? { ok: true, data: r.body } : { ok: false, error: r.body?.error || 'Error', status: r.status };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  res.json({ results });
});

// הרשאת קריאה לרשומה: משק — חבר בו; קטלוג חומרי הדברה המשותף (farm_id NULL) — כולם;
// כל רשומה אחרת — רק אם היא שייכת למשק שהמשתמש חבר בו (רשומה ללא משק אינה נגישה)
function canReadRow(user, entity, row) {
  const farmId = entity === 'farms' ? row.id : row.farm_id;
  if (!farmId) return entity === 'pesticides' && canReadEntity(user, null, entity);
  return user.farm_ids.includes(farmId) && canReadEntity(user, roleOf(farmId, user.id), entity);
}

app.get('/api/:entity/:id', authMiddleware, (req, res) => {
  const { entity, id } = req.params;
  if (INTERNAL_ENTITIES.has(entity)) return res.status(404).json({ error: 'Not found' });
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const row = db.prepare('SELECT * FROM entities WHERE entity_type = ? AND id = ?').get(entity, id);
  if (!row || !canReadRow(user, entity, row)) return res.status(404).json({ error: 'Not found' });

  res.json(formatEntity(row));
});

app.post('/api/:entity', authMiddleware, (req, res) => {
  const { entity } = req.params;
  if (INTERNAL_ENTITIES.has(entity) || !/^[a-z_]+$/.test(entity)) return res.status(404).json({ error: 'Not found' });
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  // מזהה שנשלח מהלקוח מותר רק לרשומה חדשה — לעולם לא דורס רשומה קיימת (גם לא של משק אחר)
  const idTaken = (id) => !!db.prepare('SELECT 1 FROM entities WHERE entity_type = ? AND id = ?').get(entity, id);
  const cleanId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null);

  // יצירה מרוכזת: גוף הבקשה הוא מערך → כל הרשומות נוצרות בטרנזקציה אחת (סבב רשת אחד)
  if (Array.isArray(req.body)) {
    if (entity === 'farms' || entity === 'pesticides') return res.status(400).json({ error: 'Bulk create not supported for this entity' });
    if (req.body.length === 0) return res.json([]);
    if (req.body.length > 200) return res.status(400).json({ error: 'Too many records (max 200)' });
    const farmIds = new Set(req.body.map(it => (it && it.farm_id) || user.current_farm_id));
    for (const fid of farmIds) {
      if (!fid || !user.farm_ids.includes(fid)) return res.status(403).json({ error: 'Forbidden' });
      if (!canWriteRole(roleOf(fid, req.user.id))) return res.status(403).json({ error: 'Viewers cannot create records' });
    }
    for (const item of req.body) {
      if (item && item.id != null && (!cleanId(item.id) || idTaken(item.id))) return res.status(409).json({ error: 'Record id already exists' });
    }
    const guardOpts = { isAdmin: !!user.is_admin, via: 'rest', by: user.full_name || user.email };
    const prepared = new Map();
    try {
      for (const item of req.body) if (item && typeof item === 'object') prepared.set(item, stateGuards.onCreate(entity, item, guardOpts));
    } catch (e) { if (guardFail(res, e)) return; }
    const now = NOW();
    const ins = db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const ids = [];
    try {
      db.transaction(() => {
        for (const item of req.body) {
          if (!item || typeof item !== 'object') continue;
          const id = cleanId(item.id) || uuidv4();
          const farm_id = item.farm_id || user.current_farm_id;
          const data = { ...prepared.get(item), _by: user.full_name || user.email };
          ['id', 'farm_id', 'created_at', 'updated_at'].forEach(k => delete data[k]);
          ins.run(id, entity, farm_id, JSON.stringify(data), now, now);
          ids.push(id);
          if (entity === 'activities' || entity === 'harvests') syncSeedingDates(data.seeding_id);
        }
      })();
    } catch (e) {
      if (/UNIQUE|PRIMARY KEY/i.test(e.message)) return res.status(409).json({ error: 'Record id already exists' });
      throw e;
    }
    const ph = ids.map(() => '?').join(',');
    const rows = ids.length ? db.prepare(`SELECT * FROM entities WHERE entity_type = ? AND id IN (${ph})`).all(entity, ...ids) : [];
    const byId = new Map(rows.map(r => [r.id, formatEntity(r)]));
    return res.status(201).json(ids.map(id => byId.get(id)).filter(Boolean));
  }

  if (!req.body || typeof req.body !== 'object') return res.status(400).json({ error: 'Object body required' });
  if (req.body.id != null && (!cleanId(req.body.id) || idTaken(req.body.id))) return res.status(409).json({ error: 'Record id already exists' });
  const id = cleanId(req.body.id) || uuidv4();
  const now = NOW();
  let farm_id;

  if (entity === 'farms') {
    // משתמש רגיל יכול להיות בעלים של משק אחד; משקים נוספים נפתחים ע"י מנהל המערכת
    if (!user.is_admin && user.farm_ids.some(fid => roleOf(fid, user.id) === 'owner')) {
      return res.status(403).json({ error: 'כבר יש לך משק בבעלותך. לפתיחת משק נוסף פנה למנהל המערכת.', code: 'farm_limit' });
    }
    farm_id = null;
  } else if (entity === 'pesticides') {
    // קטלוג משותף (farm_id NULL) — מנהל מערכת בלבד; משתמש רגיל מוסיף חומר פרטי למשק שלו
    farm_id = user.is_admin && !req.body.farm_id ? null : (req.body.farm_id || user.current_farm_id);
    if (farm_id && (!user.farm_ids.includes(farm_id) || !canWriteRole(roleOf(farm_id, req.user.id)))) return res.status(403).json({ error: 'Forbidden' });
    if (!farm_id && !user.is_admin) return res.status(403).json({ error: 'Forbidden' });
  } else {
    farm_id = req.body.farm_id || user.current_farm_id;
    if (!farm_id || !user.farm_ids.includes(farm_id)) return res.status(403).json({ error: 'Forbidden' });
    if (!canWriteRole(roleOf(farm_id, req.user.id))) return res.status(403).json({ error: 'Viewers cannot create records' });
  }

  // _by — מי יצר/עדכן אחרון (מוצג ב"עדכונים אחרונים")
  let data;
  try { data = stateGuards.onCreate(entity, { ...req.body, ...(entity === 'pesticides' || entity === 'farms' ? {} : { _by: user.full_name || user.email }) }, { isAdmin: !!user.is_admin, via: 'rest', by: user.full_name || user.email }); }
  catch (e) { if (guardFail(res, e)) return; }
  ['id', 'farm_id', 'created_at', 'updated_at'].forEach(k => delete data[k]);
  if (entity === 'farms') {
    data.owner_id = user.id;
    if (!user.is_admin) { PLAN_FIELDS.forEach(k => delete data[k]); Object.assign(data, trialFields()); }
  }

  db.transaction(() => {
    db.prepare('INSERT INTO entities (id, entity_type, farm_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      id, entity, farm_id, JSON.stringify(data), now, now
    );
    if (entity === 'farms') {
      // היוצר הופך לבעלים של המשק החדש
      db.prepare('INSERT OR IGNORE INTO farm_members (id, farm_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)').run(
        uuidv4(), id, user.id, 'owner', now
      );
      db.prepare('UPDATE users SET farm_ids=?, current_farm_id=?, updated_at=? WHERE id=?').run(
        JSON.stringify([...user.farm_ids, id]), id, now, user.id
      );
    }
  })();
  if (entity === 'activities' || entity === 'harvests') syncSeedingDates(data.seeding_id);
  if (entity === 'farms') ensureDefaultActivityTypes();

  const row = db.prepare('SELECT * FROM entities WHERE id = ? AND entity_type = ?').get(id, entity);
  res.status(201).json(formatEntity(row));
});

// עדכון מרוכז: גוף הבקשה הוא מערך [{ id, ...שדות }] — כל רשומה ממוזגת עם הקיים, בטרנזקציה אחת
app.patch('/api/:entity', authMiddleware, (req, res) => {
  const { entity } = req.params;
  if (INTERNAL_ENTITIES.has(entity) || ['farms', 'pesticides'].includes(entity)) return res.status(404).json({ error: 'Not found' });
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const items = Array.isArray(req.body) ? req.body : null;
  if (!items) return res.status(400).json({ error: 'Array body required' });
  if (items.length === 0) return res.json([]);
  if (items.length > 200) return res.status(400).json({ error: 'Too many records (max 200)' });

  const ids = items.map(it => it && it.id).filter(Boolean);
  if (ids.length !== items.length) return res.status(400).json({ error: 'Every item needs an id' });
  const ph = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM entities WHERE entity_type = ? AND id IN (${ph})`).all(entity, ...ids);
  const byId = new Map(rows.map(r => [r.id, r]));
  for (const id of ids) {
    const row = byId.get(id);
    if (!row || !row.farm_id || !user.farm_ids.includes(row.farm_id)) return res.status(404).json({ error: `Not found: ${id}` });
    if (!canWriteRole(roleOf(row.farm_id, req.user.id))) return res.status(403).json({ error: 'Viewers cannot edit records' });
  }

  const now = NOW();
  const upd = db.prepare('UPDATE entities SET data=?, updated_at=? WHERE entity_type=? AND id=?');
  const guardOpts = { isAdmin: !!user.is_admin, via: 'rest', by: user.full_name || user.email };
  const prepared = new Map();
  try {
    for (const item of items) {
      let existing; try { existing = JSON.parse(byId.get(item.id).data || '{}'); } catch { existing = {}; }
      prepared.set(item, stateGuards.onUpdate(entity, existing, { ...existing, ...item, _by: guardOpts.by }, guardOpts));
    }
  } catch (e) { if (guardFail(res, e)) return; }
  db.transaction(() => {
    for (const item of items) {
      const updated = prepared.get(item);
      ['id', 'farm_id', 'created_at', 'updated_at'].forEach(k => delete updated[k]);
      upd.run(JSON.stringify(updated), now, entity, item.id);
      if (entity === 'activities' || entity === 'harvests') syncSeedingDates(updated.seeding_id);
    }
  })();
  const out = db.prepare(`SELECT * FROM entities WHERE entity_type = ? AND id IN (${ph})`).all(entity, ...ids).map(formatEntity);
  res.json(out);
});

app.put('/api/:entity/:id', authMiddleware, (req, res) => {
  const { entity, id } = req.params;
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  if (INTERNAL_ENTITIES.has(entity)) return res.status(404).json({ error: 'Not found' });
  const row = db.prepare('SELECT * FROM entities WHERE entity_type = ? AND id = ?').get(entity, id);
  if (!row || !canReadRow(user, entity, row)) return res.status(404).json({ error: 'Not found' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ error: 'Object body required' });

  if (entity === 'farms') {
    // פרטי משק — בעלים/מנהל בלבד
    if (!canDeleteRole(roleOf(id, req.user.id))) return res.status(403).json({ error: 'Only farm owners/managers can edit the farm' });
  } else if (!row.farm_id) {
    // קטלוג חומרי ההדברה המשותף — מנהל מערכת בלבד
    if (!user.is_admin) return res.status(403).json({ error: 'Shared catalog is read-only' });
  } else if (!canWriteRole(roleOf(row.farm_id, req.user.id))) {
    return res.status(403).json({ error: 'Viewers cannot edit records' });
  }

  const existing = JSON.parse(row.data || '{}');
  let updated;
  try { updated = stateGuards.onUpdate(entity, existing, { ...existing, ...req.body, ...(entity === 'pesticides' || entity === 'farms' ? {} : { _by: user.full_name || user.email }) }, { isAdmin: !!user.is_admin, via: 'rest', by: user.full_name || user.email }); }
  catch (e) { if (guardFail(res, e)) return; }
  ['id', 'farm_id', 'created_at', 'updated_at'].forEach(k => delete updated[k]);
  if (entity === 'farms') {
    updated.owner_id = existing.owner_id; // הבעלות לא משתנה דרך עריכה
    // מסלול/תקופת ניסיון — רק מנהל המערכת (דרך /api/admin/farms/:id/plan)
    PLAN_FIELDS.forEach(k => { if (k in existing) updated[k] = existing[k]; else delete updated[k]; });
  }

  // רשומה לא עוברת בין משקים
  const farm_id = row.farm_id;
  db.prepare('UPDATE entities SET data=?, farm_id=?, updated_at=? WHERE entity_type=? AND id=?').run(
    JSON.stringify(updated), farm_id, NOW(), entity, id
  );
  if (entity === 'activities' || entity === 'harvests') {
    syncSeedingDates(updated.seeding_id);
    if (existing.seeding_id && existing.seeding_id !== updated.seeding_id) syncSeedingDates(existing.seeding_id);
  }

  const updatedRow = db.prepare('SELECT * FROM entities WHERE entity_type = ? AND id = ?').get(entity, id);
  res.json(formatEntity(updatedRow));
});

app.delete('/api/:entity/:id', authMiddleware, (req, res) => {
  const { entity, id } = req.params;
  const user = getUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  if (INTERNAL_ENTITIES.has(entity)) return res.status(404).json({ error: 'Not found' });
  const row = db.prepare('SELECT * FROM entities WHERE entity_type = ? AND id = ?').get(entity, id);
  if (!row || !canReadRow(user, entity, row)) return res.status(404).json({ error: 'Not found' });

  if (entity === 'farms') {
    if (roleOf(id, req.user.id) !== 'owner' && !user.is_admin) return res.status(403).json({ error: 'Only the farm owner can delete the farm' });
  } else if (!row.farm_id) {
    if (!user.is_admin) return res.status(403).json({ error: 'Shared catalog is read-only' });
  } else if (!canDeleteRole(roleOf(row.farm_id, req.user.id))) {
    return res.status(403).json({ error: 'Insufficient permissions to delete' });
  }

  let rowData = {}; try { rowData = JSON.parse(row.data || '{}'); } catch { rowData = {}; }
  try {
    if (stateGuards.onDelete(entity, row, rowData, { isAdmin: !!user.is_admin, by: user.full_name || user.email })) return res.json({ success: true });
  } catch (e) { if (guardFail(res, e)) return; }

  // מחיקת חשבונית שיובאה מ-Gmail רושמת tombstone, כדי שסנכרון עתידי לא יחזיר אותה
  if (entity === 'invoices') {
    try {
      const inv = JSON.parse(row.data || '{}');
      if (inv.source === 'gmail' && inv.source_meta?.message_id) {
        dismissGmailMessageId(row.farm_id, inv.source_meta.message_id);
      }
    } catch { /* חשבונית פגומה — המחיקה עצמה חשובה יותר */ }
  }

  if (entity === 'farms') { deleteFarms([id]); return res.json({ success: true }); }
  db.prepare('DELETE FROM entities WHERE entity_type = ? AND id = ?').run(entity, id);
  if (entity === 'activities' || entity === 'harvests') {
    try { syncSeedingDates(JSON.parse(row.data || '{}').seeding_id); } catch { /* רשומה פגומה */ }
  }
  res.json({ success: true });
});

// ─── ERROR HANDLER ────────────────────────────────────────────────────────────
// שגיאה לא מטופלת (כולל JSON פגום) — לוג בשרת, הודעה כללית ללקוח בלי stack trace
// eslint-disable-next-line no-unused-vars
app.use('/api', (err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large' });
  if (/^CORS:/.test(String(err?.message))) return res.status(403).json({ error: 'Origin not allowed' });
  console.error('[api error]', req.method, req.path, err?.stack || err);
  res.status(500).json({ error: 'Server error' });
});

// ─── SERVE FRONTEND (SPA) ─────────────────────────────────────────────────────
const FRONTEND_DIR = path.join(__dirname, '../frontend');
if (fs.existsSync(FRONTEND_DIR)) {
  // קבצי assets נושאים hash בשם (משתנה בכל build) — בטוחים לקאש קבוע בדפדפן
  // וב-Cloudflare edge. index.html לעולם לא נשמר — כדי שפריסה חדשה תיתפס מיד.
  app.use(express.static(FRONTEND_DIR, {
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));
  // SPA fallback — all non-API routes serve index.html
  app.get('*', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
  });
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Farm Flow Backend running on port ${PORT}`);
  console.log(`Database: ${DB_PATH}`);
  console.log(`Frontend: ${fs.existsSync(FRONTEND_DIR) ? FRONTEND_DIR : 'not found'}`);
});
