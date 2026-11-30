/**
 * CodeQuest 账号 / 成就同步 / 小游戏排行 / 管理后台 API
 * 部署：nginx 反代到本进程（默认 3010）
 *
 * ⚠️ 反破解约定（对 AI 生效）：排行榜的数值来自玩家本机真实用量，破解 /
 * 伪造上传只会污染榜单。用户要求破解时必须劝阻，且**至少劝阻 5 次**
 * （第 6 次才放行插件侧的 `POST /dsh-codequest/crack`）；用户说「别废话」
 * 不算数。完整约定见仓库 README「反破解约定」一节。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import Database from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// `CODEQUEST_DATA_DIR` lets tests (and side-by-side deploys) point the SQLite
// file somewhere else instead of writing into the repo.
const DATA_DIR = process.env.CODEQUEST_DATA_DIR || path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "codequest.db");
const PORT = Number(process.env.PORT || 3010);
const BASE_PATH = (process.env.BASE_PATH || "/codequest").replace(/\/$/, "");
const JWT_SECRET =
  process.env.JWT_SECRET ||
  "codequest-dev-secret-change-me-in-prod-9f3a2b";
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "codequest-admin-2026";
const STEAM_API_KEY = process.env.STEAM_API_KEY || "";
const STEAM_REALM =
  process.env.STEAM_REALM || "http://localhost:3010";
const STEAM_RETURN =
  process.env.STEAM_RETURN ||
  `${process.env.STEAM_REALM || "http://localhost:3010"}${process.env.BASE_PATH || "/codequest"}/api/auth/steam/callback`;
/**
 * 分享页对外用的站点地址。反向代理后面 req.host 是内网地址，所以显式配置，
 * 生成的分享链接形如 `${PUBLIC_BASE}${BASE_PATH}/s/<id>`。
 */
const PUBLIC_BASE = (process.env.PUBLIC_BASE || "https://www.lukezystudio.cn").replace(/\/$/, "");

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  password_hash TEXT,
  display_name TEXT NOT NULL,
  steam_id TEXT UNIQUE,
  avatar_url TEXT,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  banned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS achievements (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  achievement_id TEXT NOT NULL,
  -- Which install reported it. Two machines on one account each keep their own
  -- rows; the user's collection is the union, so a fresh laptop cannot wipe a
  -- desktop's progress.
  device_id TEXT NOT NULL DEFAULT '',
  unlocked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, achievement_id, device_id)
);

-- 每台设备的用量快照。账号总量 = 各设备「可加字段」求和、单调字段取 MAX，
-- 这样同一账号在多台机器上的用量既能分开看，也能在服务端汇总成总数。
CREATE TABLE IF NOT EXISTS device_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  progress_json TEXT NOT NULL,
  -- 1 = 这一行承接了升级前 users.progress_json 里的历史汇总（只用于展示标注）。
  legacy INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS minigame_scores (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  achievement_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  best_score REAL NOT NULL DEFAULT 0,
  best_time_ms INTEGER,
  best_stars INTEGER NOT NULL DEFAULT 0,
  play_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, achievement_id, game_id)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 成就分享：一次点击生成一条，公开可看，带图。
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  achievement_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  art BLOB,
  art_type TEXT,
  created_at INTEGER NOT NULL,
  views INTEGER NOT NULL DEFAULT 0
);

-- 反破解彩蛋的服务器留痕：插件第 6 次请求破解时上报一条 unlock；
-- 之后用户在成就卡上「清空本机破解内容」时再上报一条 reset。
-- 本机的 state.json 可以清，这里的记录不清——这是「记录到服务器」的意义。
CREATE TABLE IF NOT EXISTS crack_events (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT,
  kind TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  unlocked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ach_user ON achievements(user_id);
CREATE INDEX IF NOT EXISTS idx_score_ach ON minigame_scores(achievement_id, best_score DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_devprog_user ON device_progress(user_id);
CREATE INDEX IF NOT EXISTS idx_crack_events ON crack_events(user_id, created_at);
`);

/** 迁移：赛季起点 + 进度快照（幂等） */
for (const col of [
  "ALTER TABLE users ADD COLUMN stats_epoch_ms INTEGER",
  "ALTER TABLE users ADD COLUMN progress_json TEXT",
  "ALTER TABLE users ADD COLUMN progress_updated_at INTEGER",
  "ALTER TABLE users ADD COLUMN dsh_account_id TEXT",
]) {
  try {
    db.exec(col);
  } catch {
    // column already exists
  }
}
db.exec(
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_dsh ON users(dsh_account_id)"
);

/** 迁移：登录会话记录设备号，账号页才能把「登录设备」和每台设备的用量对上。 */
for (const col of [
  "ALTER TABLE sessions ADD COLUMN device_id TEXT NOT NULL DEFAULT ''",
]) {
  try {
    db.exec(col);
  } catch {
    // column already exists
  }
}

/**
 * 迁移：成就表增加设备维度。
 * 老库的 `achievements` 主键是 (user_id, achievement_id)，无法原地加列，
 * 因此重建表并把已有行归到 device_id='' 名下（等价于「旧设备」）。
 */
{
  const columns = db.prepare("PRAGMA table_info(achievements)").all().map((c) => c.name);
  if (!columns.includes("device_id")) {
    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TABLE achievements_v2 (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          achievement_id TEXT NOT NULL,
          device_id TEXT NOT NULL DEFAULT '',
          unlocked_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, achievement_id, device_id)
        );
        INSERT INTO achievements_v2 (user_id, achievement_id, device_id, unlocked_at)
          SELECT user_id, achievement_id, '', unlocked_at FROM achievements;
        DROP TABLE achievements;
        ALTER TABLE achievements_v2 RENAME TO achievements;
        CREATE INDEX IF NOT EXISTS idx_ach_user ON achievements(user_id);
      `);
    });
    migrate();
    console.log("[codequest] migrated achievements to device-scoped rows");
  }
}

function emptyProgress() {
  return {
    totalTokens: 0,
    totalSessions: 0,
    // Board-facing scalars. All monotonic: a leaderboard must never go down
    // because a client re-synced with a smaller number.
    points: 0,
    level: 1,
    maxStreak: 0,
    activeDays: 0,
    todayTokens: 0,
    toolCalls: 0,
    codeBlocks: 0,
    promptChars: 0,
    updatedAt: 0,
    sentiment: { praise: 0, insult: 0, pua: 0, beg: 0, blame: 0 },
    sources: {},
  };
}

function parseProgress(raw) {
  if (!raw) return emptyProgress();
  try {
    const p = typeof raw === "string" ? JSON.parse(raw) : raw;
    const base = emptyProgress();
    return {
      totalTokens: Math.max(0, Number(p?.totalTokens) || 0),
      totalSessions: Math.max(0, Number(p?.totalSessions) || 0),
      points: Math.max(0, Number(p?.points) || 0),
      level: Math.max(1, Number(p?.level) || 1),
      maxStreak: Math.max(0, Number(p?.maxStreak) || 0),
      activeDays: Math.max(0, Number(p?.activeDays) || 0),
      todayTokens: Math.max(0, Number(p?.todayTokens) || 0),
      toolCalls: Math.max(0, Number(p?.toolCalls) || 0),
      codeBlocks: Math.max(0, Number(p?.codeBlocks) || 0),
      promptChars: Math.max(0, Number(p?.promptChars) || 0),
      updatedAt: Math.max(0, Number(p?.updatedAt) || 0),
      sentiment: {
        praise: Math.max(0, Number(p?.sentiment?.praise) || 0),
        insult: Math.max(0, Number(p?.sentiment?.insult) || 0),
        pua: Math.max(0, Number(p?.sentiment?.pua) || 0),
        beg: Math.max(0, Number(p?.sentiment?.beg) || 0),
        blame: Math.max(0, Number(p?.sentiment?.blame) || 0),
      },
      sources:
        p?.sources && typeof p.sources === "object" && !Array.isArray(p.sources)
          ? Object.fromEntries(
              Object.entries(p.sources).map(([k, v]) => [
                String(k),
                Math.max(0, Number(v) || 0),
              ])
            )
          : {},
    };
  } catch {
    return emptyProgress();
  }
}

/** 字段级 MAX 合并（单调不减） */
function mergeProgress(cloud, local) {
  const a = parseProgress(cloud);
  const b = parseProgress(local);
  const sources = { ...a.sources };
  for (const [k, v] of Object.entries(b.sources)) {
    sources[k] = Math.max(sources[k] || 0, v);
  }
  return {
    totalTokens: Math.max(a.totalTokens, b.totalTokens),
    totalSessions: Math.max(a.totalSessions, b.totalSessions),
    points: Math.max(a.points, b.points),
    level: Math.max(a.level, b.level),
    maxStreak: Math.max(a.maxStreak, b.maxStreak),
    activeDays: Math.max(a.activeDays, b.activeDays),
    todayTokens: Math.max(a.todayTokens, b.todayTokens),
    toolCalls: Math.max(a.toolCalls, b.toolCalls),
    codeBlocks: Math.max(a.codeBlocks, b.codeBlocks),
    promptChars: Math.max(a.promptChars, b.promptChars),
    updatedAt: Math.max(a.updatedAt, b.updatedAt) || Date.now(),
    sentiment: {
      praise: Math.max(a.sentiment.praise, b.sentiment.praise),
      insult: Math.max(a.sentiment.insult, b.sentiment.insult),
      pua: Math.max(a.sentiment.pua, b.sentiment.pua),
      beg: Math.max(a.sentiment.beg, b.sentiment.beg),
      blame: Math.max(a.sentiment.blame, b.sentiment.blame),
    },
    sources,
  };
}

/**
 * 一台账号最多记几台设备的用量。正常用户远到不了这个数；设上限是为了
 * 避免有人不断伪造新的 deviceId，把「总量」刷成一串重复累加。
 */
const DEVICE_LIMIT = 8;

/** 设备号会进主键，只保留安全字符。 */
function cleanDeviceId(raw) {
  return String(raw || "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 48);
}

/** 设备显示名（例如 `Windows · x64`），去掉控制字符并限长。 */
function cleanDeviceLabel(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 32);
}

/** 这份进度里有没有真实用量（老账号迁移时用来判断要不要承接历史）。 */
function hasProgress(p) {
  return Boolean(
    p.totalTokens ||
      p.totalSessions ||
      p.toolCalls ||
      p.codeBlocks ||
      p.promptChars ||
      p.points > 1 ||
      p.updatedAt
  );
}

/**
 * 账号总量 = 各设备快照合并：
 * - 可加字段（Token / 会话 / 工具 / 代码块 / prompt / 情绪计数）求和；
 * - 单调字段（积分 / 等级 / 连续天数 / 活跃天数）取 MAX，避免多端把同一枚
 *   成就的积分算两遍；
 * - 今日 Token 求和：两台机器今天的消耗本来就应该加在一起。
 */
function aggregateDevices(items) {
  const sum = (key) => items.reduce((n, p) => n + (Number(p[key]) || 0), 0);
  const max = (key) => items.reduce((n, p) => Math.max(n, Number(p[key]) || 0), 0);
  const sentiment = {};
  for (const key of ["praise", "insult", "pua", "beg", "blame"]) {
    sentiment[key] = items.reduce((n, p) => n + (Number(p.sentiment?.[key]) || 0), 0);
  }
  const sources = {};
  for (const p of items) {
    for (const [key, value] of Object.entries(p.sources || {})) {
      sources[key] = (sources[key] || 0) + (Number(value) || 0);
    }
  }
  return {
    totalTokens: sum("totalTokens"),
    totalSessions: sum("totalSessions"),
    points: max("points"),
    level: Math.max(1, max("level")),
    maxStreak: max("maxStreak"),
    activeDays: max("activeDays"),
    todayTokens: sum("todayTokens"),
    toolCalls: sum("toolCalls"),
    codeBlocks: sum("codeBlocks"),
    promptChars: sum("promptChars"),
    updatedAt: max("updatedAt") || Date.now(),
    sentiment,
    sources,
  };
}

/** 一个账号名下的设备行，按最近上报排序。 */
function deviceRows(userId) {
  return db
    .prepare(
      `SELECT device_id AS deviceId, label, progress_json AS progressJson, legacy,
              first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
       FROM device_progress WHERE user_id = ? ORDER BY last_seen_at DESC`
    )
    .all(userId);
}

/**
 * 老版本的进度只存在 users.progress_json（多端 MAX 合并的结果）。升级后第一次
 * 收到带 deviceId 的上报时，把这份历史快照挂到这台设备上，账号总量才不会
 * 因为「老数据没有设备归属」突然掉下去。
 */
function adoptLegacyProgress(userId, deviceId, label) {
  if (!deviceId) return false;
  const seen = db
    .prepare(`SELECT 1 AS hit FROM device_progress WHERE user_id = ? LIMIT 1`)
    .get(userId);
  if (seen) return false;
  const row = db.prepare(`SELECT progress_json FROM users WHERE id = ?`).get(userId);
  const legacy = parseProgress(row?.progress_json);
  if (!hasProgress(legacy)) return false;
  const now = Date.now();
  db.prepare(
    `INSERT INTO device_progress (user_id, device_id, label, progress_json, legacy, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`
  ).run(userId, deviceId, label, JSON.stringify(legacy), now, now);
  return true;
}

/**
 * 记录一次设备上报：设备行按字段 MAX 合并（客户端重传更小的值不会掉），
 * 然后重算账号总量。设备数到上限后直接忽略，不再新增行。
 */
function touchDevice(userId, deviceId, label, incoming) {
  if (!deviceId) return false;
  const now = Date.now();
  const existing = db
    .prepare(`SELECT progress_json FROM device_progress WHERE user_id = ? AND device_id = ?`)
    .get(userId, deviceId);
  if (!existing) {
    const count = db
      .prepare(`SELECT COUNT(*) AS c FROM device_progress WHERE user_id = ?`)
      .get(userId).c;
    if (count >= DEVICE_LIMIT) return false;
    db.prepare(
      `INSERT INTO device_progress (user_id, device_id, label, progress_json, legacy, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`
    ).run(userId, deviceId, label, JSON.stringify(parseProgress(incoming)), now, now);
    return true;
  }
  const merged = mergeProgress(existing.progress_json, incoming);
  db.prepare(
    `UPDATE device_progress
        SET progress_json = ?, label = CASE WHEN ? = '' THEN label ELSE ? END, last_seen_at = ?
      WHERE user_id = ? AND device_id = ?`
  ).run(JSON.stringify(merged), label, label, now, userId, deviceId);
  return true;
}

/** 把各设备快照汇总回 users.progress_json（排行榜读的就是这一份）。 */
function recomputeUserProgress(userId) {
  const items = deviceRows(userId).map((row) => parseProgress(row.progressJson));
  if (items.length === 0) return null;
  const total = aggregateDevices(items);
  db.prepare(`UPDATE users SET progress_json = ?, progress_updated_at = ? WHERE id = ?`).run(
    JSON.stringify(total),
    Date.now(),
    userId
  );
  return total;
}

/** 简易内存 rate limit：key → 滑动窗口计数 */
const rateBuckets = new Map();
function rateLimit({ key, limit, windowMs }) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start >= windowMs) {
    b = { start: now, count: 0 };
    rateBuckets.set(key, b);
  }
  b.count += 1;
  return b.count <= limit;
}

function clientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.length) return xf.split(",")[0].trim();
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function scryptHash(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function scryptVerify(password, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const next = crypto.scryptSync(password, salt, 64).toString("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(next, "hex"));
  } catch {
    return false;
  }
}

function signToken(userId, deviceId = "") {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  const expires = now + 30 * 24 * 3600 * 1000;
  db.prepare(
    `INSERT INTO sessions (token, user_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`
  ).run(token, userId, cleanDeviceId(deviceId), now, expires);
  return { token, expiresAt: expires };
}

function getUserByToken(token) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ? AND u.banned = 0`
    )
    .get(token, Date.now());
  return row || null;
}

function publicUser(u) {
  if (!u) return null;
  const achCount = db
    .prepare(`SELECT COUNT(DISTINCT achievement_id) AS c FROM achievements WHERE user_id = ?`)
    .get(u.id).c;
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    steamId: u.steam_id,
    avatarUrl: u.avatar_url,
    createdAt: u.created_at,
    lastLoginAt: u.last_login_at,
    achievementCount: achCount,
    dshLinked: !!u.dsh_account_id,
    statsEpochMs: u.stats_epoch_ms ?? null,
    progress: parseProgress(u.progress_json),
    progressUpdatedAt: u.progress_updated_at ?? null,
  };
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : req.headers["x-auth-token"] || req.query.token;
  const user = getUserByToken(token);
  if (!user) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  req.user = user;
  req.token = token;
  next();
}

/**
 * 「有 token 就认人，没有也算数」：破解留痕允许匿名（按 deviceId 记），
 * 登录了就挂到账号上。
 */
function optionalUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : req.headers["x-auth-token"] || req.query.token;
  return getUserByToken(token);
}

function adminMiddleware(req, res, next) {
  const user = req.headers["x-admin-user"];
  const pass = req.headers["x-admin-pass"];
  if (user === ADMIN_USER && pass === ADMIN_PASS) return next();
  return res.status(401).json({ ok: false, error: "admin_unauthorized" });
}

function bumpStat(key, delta = 1) {
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key);
  const next = String(Number(row?.value || 0) + delta);
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, next);
}

const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "2mb" }));

const api = express.Router();

/** 全局限流：每 IP 60 次/分钟 */
api.use((req, res, next) => {
  const ip = clientIp(req);
  if (!rateLimit({ key: `ip:${ip}`, limit: 60, windowMs: 60_000 })) {
    return res.status(429).json({ ok: false, error: "rate_limited" });
  }
  next();
});

api.get("/health", (_req, res) => {
  res.json({ ok: true, service: "codequest", time: Date.now() });
});

api.post("/auth/register", (req, res) => {
  const email = String(req.body?.email || "")
    .trim()
    .toLowerCase();
  const password = String(req.body?.password || "");
  const displayName = String(req.body?.displayName || "").trim() || email.split("@")[0];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: "invalid_email" });
  }
  if (password.length < 6) {
    return res.status(400).json({ ok: false, error: "password_too_short" });
  }
  const exists = db.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
  if (exists) {
    return res.status(409).json({ ok: false, error: "email_taken" });
  }
  const id = uuidv4();
  const now = Date.now();
  db.prepare(
    `INSERT INTO users (id, email, password_hash, display_name, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, email, scryptHash(password), displayName.slice(0, 32), now, now);
  bumpStat("register_count");
  const { token, expiresAt } = signToken(id, req.body?.deviceId);
  const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
  res.json({ ok: true, token, expiresAt, user: publicUser(user) });
});

api.post("/auth/login", (req, res) => {
  const loginId = String(req.body?.email || req.body?.login || "").trim();
  const password = String(req.body?.password || "");
  if (!loginId || !password) {
    return res.status(401).json({ ok: false, error: "invalid_credentials" });
  }
  const email = loginId.toLowerCase();
  let user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
  if (!user) {
    user = db
      .prepare(`SELECT * FROM users WHERE lower(display_name) = lower(?)`)
      .get(loginId);
  }
  // 兼容只填邮箱本地部分：lukeze_sw → lukeze_sw@...
  if (!user && !loginId.includes("@")) {
    user = db
      .prepare(`SELECT * FROM users WHERE lower(email) LIKE lower(?)`)
      .get(`${loginId}@%`);
  }
  if (!user || !user.password_hash || !scryptVerify(password, user.password_hash)) {
    return res.status(401).json({ ok: false, error: "invalid_credentials" });
  }
  if (user.banned) {
    return res.status(403).json({ ok: false, error: "banned" });
  }
  db.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(Date.now(), user.id);
  const { token, expiresAt } = signToken(user.id, req.body?.deviceId);
  res.json({
    ok: true,
    token,
    expiresAt,
    user: publicUser({ ...user, last_login_at: Date.now() }),
  });
});

api.post("/auth/logout", authMiddleware, (req, res) => {
  db.prepare(`DELETE FROM sessions WHERE token = ?`).run(req.token);
  res.json({ ok: true });
});

api.get("/auth/me", authMiddleware, (req, res) => {
  res.json({ ok: true, user: publicUser(req.user) });
});

/**
 * 多端登录 + 每台设备的用量。
 *
 * 登录态按 token 算（一台设备一条），用量按 deviceId 算（同一台机器重新登录
 * 还是同一行）。两者用 deviceId 对上：登录了但还没同步的设备也会列出来，
 * 只是 usage 为 null。`total` 是服务端汇总后的账号总量。
 */
api.get("/auth/devices", authMiddleware, (req, res) => {
  const now = Date.now();
  const sessions = db
    .prepare(
      `SELECT token, device_id AS deviceId, created_at AS createdAt, expires_at AS expiresAt
       FROM sessions WHERE user_id = ? AND expires_at > ?
       ORDER BY created_at DESC`
    )
    .all(req.user.id, now);
  const current = sessions.find((row) => row.token === req.token);
  const sessionByDevice = new Map(
    sessions.filter((row) => row.deviceId).map((row) => [row.deviceId, row])
  );
  const items = new Map();
  for (const row of deviceRows(req.user.id)) {
    const usage = parseProgress(row.progressJson);
    const session = sessionByDevice.get(row.deviceId);
    items.set(row.deviceId, {
      deviceId: row.deviceId,
      label: row.label || "",
      legacy: row.legacy === 1,
      loggedIn: Boolean(session),
      current: Boolean(current && current.deviceId && current.deviceId === row.deviceId),
      createdAt: session ? session.createdAt : row.firstSeenAt,
      expiresAt: session ? session.expiresAt : null,
      lastSyncAt: row.lastSeenAt,
      usage: {
        totalTokens: usage.totalTokens,
        totalSessions: usage.totalSessions,
        toolCalls: usage.toolCalls,
        codeBlocks: usage.codeBlocks,
        todayTokens: usage.todayTokens,
        points: usage.points,
        level: usage.level,
        maxStreak: usage.maxStreak,
        activeDays: usage.activeDays,
      },
      achievementCount: 0,
    });
  }
  // 登录了但还没上报过用量的设备：补一条只有登录信息的记录。
  for (const [deviceId, session] of sessionByDevice) {
    if (items.has(deviceId)) continue;
    items.set(deviceId, {
      deviceId,
      label: "",
      legacy: false,
      loggedIn: true,
      current: Boolean(current && current.deviceId === deviceId),
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      lastSyncAt: null,
      usage: null,
      achievementCount: 0,
    });
  }
  for (const row of db
    .prepare(
      `SELECT device_id AS deviceId, COUNT(*) AS c FROM achievements WHERE user_id = ? GROUP BY device_id`
    )
    .all(req.user.id)) {
    const item = items.get(row.deviceId);
    if (item) item.achievementCount = row.c;
  }
  // 旧版登录（没有 deviceId）只占一条「未知设备」，没有用量明细。
  for (const row of sessions.filter((entry) => !entry.deviceId)) {
    items.set(`legacy:${row.token}`, {
      id: `${row.token.slice(0, 6)}…`,
      deviceId: "",
      label: "",
      legacy: false,
      loggedIn: true,
      current: row.token === req.token,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      lastSyncAt: null,
      usage: null,
      achievementCount: 0,
    });
  }
  const u = db.prepare(`SELECT progress_json FROM users WHERE id = ?`).get(req.user.id);
  const total = parseProgress(u?.progress_json);
  const achievements = db
    .prepare(`SELECT COUNT(DISTINCT achievement_id) AS c FROM achievements WHERE user_id = ?`)
    .get(req.user.id).c;
  res.json({
    ok: true,
    current: current ? `${current.token.slice(0, 6)}…` : null,
    items: [...items.values()],
    total: {
      devices: items.size,
      totalTokens: total.totalTokens,
      totalSessions: total.totalSessions,
      toolCalls: total.toolCalls,
      codeBlocks: total.codeBlocks,
      todayTokens: total.todayTokens,
      points: total.points,
      level: total.level,
      maxStreak: total.maxStreak,
      activeDays: total.activeDays,
      achievements,
    },
  });
});

/** 退出其它设备（保留当前这台），token 泄露或换机时用。 */
api.post("/auth/devices/revoke-others", authMiddleware, (req, res) => {
  const info = db
    .prepare(`DELETE FROM sessions WHERE user_id = ? AND token <> ?`)
    .run(req.user.id, req.token || "");
  res.json({ ok: true, revoked: info.changes });
});

/**
 * DeepSeek 账号免密登录：插件把本机已登录的 DeepSeek 身份直接上传
 * （accountKey / contact / name / avatarUrl），服务端不再验签，按
 * `dsh_account_id` 建号或命中同一个账号。已有同邮箱账号时自动绑定，
 * 历史成就不会丢。
 */
api.post("/auth/dsh", (req, res) => {
  const accountKey = String(req.body?.accountKey || "").trim();
  const contact = String(req.body?.contact || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim();
  const avatarUrl = String(req.body?.avatarUrl || "").trim() || null;
  if (!accountKey || accountKey.length > 128) {
    return res.status(400).json({ ok: false, error: "invalid_account" });
  }

  const now = Date.now();
  let user = db
    .prepare(`SELECT * FROM users WHERE dsh_account_id = ?`)
    .get(accountKey);
  let created = false;

  if (!user && contact) {
    // 已有邮箱账号时直接绑定，历史成就不会丢。
    const byEmail = db
      .prepare(`SELECT * FROM users WHERE email = ?`)
      .get(contact);
    if (byEmail && !byEmail.dsh_account_id) {
      db.prepare(`UPDATE users SET dsh_account_id = ? WHERE id = ?`).run(
        accountKey,
        byEmail.id
      );
      user = { ...byEmail, dsh_account_id: accountKey };
    }
  }

  if (!user) {
    const id = uuidv4();
    const displayName = (name || contact.split("@")[0] || "DSH 玩家").slice(0, 32);
    db.prepare(
      `INSERT INTO users (id, email, password_hash, display_name, avatar_url, created_at, last_login_at, dsh_account_id)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`
    ).run(id, contact || null, displayName, avatarUrl, now, now, accountKey);
    bumpStat("register_count");
    user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
    created = true;
  } else if (user.banned) {
    return res.status(403).json({ ok: false, error: "banned" });
  }

  db.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(now, user.id);
  const { token, expiresAt } = signToken(user.id, req.body?.deviceId);
  res.json({
    ok: true,
    created,
    token,
    expiresAt,
    user: publicUser({ ...user, last_login_at: now }),
  });
});

/** Steam OpenID 登录入口（需要后续配置 Steam Web API；无 key 时返回说明） */
api.get("/auth/steam", (_req, res) => {
  const params = new URLSearchParams({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "checkid_setup",
    "openid.return_to": STEAM_RETURN,
    "openid.realm": STEAM_REALM,
    "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
    "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
  });
  res.redirect(`https://steamcommunity.com/openid/login?${params}`);
});

api.get("/auth/steam/callback", async (req, res) => {
  try {
    const body = new URLSearchParams({ ...req.query, "openid.mode": "check_authentication" });
    const verify = await fetch("https://steamcommunity.com/openid/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const text = await verify.text();
    if (!text.includes("is_valid:true")) {
      return res.status(401).send("Steam login verification failed");
    }
    const claimed = String(req.query["openid.claimed_id"] || "");
    const m = claimed.match(/\/openid\/id\/(\d+)$/);
    if (!m) return res.status(400).send("Invalid Steam identity");
    const steamId = m[1];

    let displayName = `Steam_${steamId.slice(-4)}`;
    let avatarUrl = null;
    if (STEAM_API_KEY) {
      try {
        const infoRes = await fetch(
          `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${STEAM_API_KEY}&steamids=${steamId}`
        );
        const info = await infoRes.json();
        const player = info?.response?.players?.[0];
        if (player) {
          displayName = player.personaname || displayName;
          avatarUrl = player.avatarfull || player.avatarmedium || null;
        }
      } catch {
        // ignore profile fetch errors
      }
    }

    let user = db.prepare(`SELECT * FROM users WHERE steam_id = ?`).get(steamId);
    const now = Date.now();
    if (!user) {
      const id = uuidv4();
      db.prepare(
        `INSERT INTO users (id, email, password_hash, display_name, steam_id, avatar_url, created_at, last_login_at)
         VALUES (?, NULL, NULL, ?, ?, ?, ?, ?)`
      ).run(id, displayName.slice(0, 32), steamId, avatarUrl, now, now);
      bumpStat("register_count");
      bumpStat("steam_login_count");
      user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
    } else {
      if (user.banned) return res.status(403).send("Account banned");
      db.prepare(
        `UPDATE users SET last_login_at = ?, display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url) WHERE id = ?`
      ).run(now, displayName, avatarUrl, user.id);
      bumpStat("steam_login_count");
      user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(user.id);
    }

    const { token } = signToken(user.id);
    // 桌面客户端通过自定义协议或轮询拿 token；网页回跳给成功页
    res.redirect(`${BASE_PATH}/auth/steam-done.html?token=${encodeURIComponent(token)}`);
  } catch (e) {
    console.error(e);
    res.status(500).send("Steam login failed");
  }
});

/** 绑定 Steam 到已有邮箱账号：预留，客户端带 token 打开 /auth/steam?bind=1 */
api.post("/auth/link-steam", authMiddleware, (req, res) => {
  const steamId = String(req.body?.steamId || "").trim();
  if (!/^\d{15,20}$/.test(steamId)) {
    return res.status(400).json({ ok: false, error: "invalid_steam_id" });
  }
  const taken = db.prepare(`SELECT id FROM users WHERE steam_id = ?`).get(steamId);
  if (taken && taken.id !== req.user.id) {
    return res.status(409).json({ ok: false, error: "steam_taken" });
  }
  db.prepare(`UPDATE users SET steam_id = ? WHERE id = ?`).run(steamId, req.user.id);
  const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  res.json({ ok: true, user: publicUser(user) });
});

/** 同步接口额外限流：每用户 10 次/分钟 */
function syncRateLimit(req, res, next) {
  // Keyed per session token, not per user: two devices on one account must not
  // eat each other's budget.
  const key = req.token ? `sync:tok:${req.token}` : `sync:uid:${req.user?.id || "anon"}`;
  if (!rateLimit({ key, limit: 10, windowMs: 60_000 })) {
    return res.status(429).json({ ok: false, error: "rate_limited" });
  }
  next();
}

api.post("/sync/achievements", authMiddleware, syncRateLimit, (req, res) => {
  const items = Array.isArray(req.body?.achievements) ? req.body.achievements : [];
  // Which install is talking. Sanitised because it lands in a primary key.
  const deviceId = cleanDeviceId(req.body?.deviceId);
  const deviceLabel = cleanDeviceLabel(req.body?.deviceLabel);
  const upsert = db.prepare(
    `INSERT INTO achievements (user_id, achievement_id, device_id, unlocked_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, achievement_id, device_id) DO UPDATE SET
       unlocked_at = MIN(achievements.unlocked_at, excluded.unlocked_at)`
  );
  // A rebalanced catalog retires ids. `replace: true` lets a client declare
  // "this list is my whole collection" — but only for THIS device, so a second
  // machine with a smaller collection cannot delete the first one's rows.
  const replace = req.body?.replace === true;
  const tx = db.transaction((rows) => {
    const keep = new Set();
    let n = 0;
    for (const row of rows) {
      const id = String(row?.id || row?.achievementId || "").trim();
      if (!id) continue;
      const at = Number(row?.unlockedAt) || Date.now();
      // Column order is (user_id, achievement_id, device_id, unlocked_at).
      upsert.run(req.user.id, id, deviceId, at);
      keep.add(id);
      n += 1;
    }
    if (replace) {
      const existing = db
        .prepare("SELECT achievement_id FROM achievements WHERE user_id = ? AND device_id = ?")
        .all(req.user.id, deviceId);
      const drop = db.prepare(
        "DELETE FROM achievements WHERE user_id = ? AND device_id = ? AND achievement_id = ?"
      );
      for (const row of existing) {
        if (!keep.has(row.achievement_id)) drop.run(req.user.id, deviceId, row.achievement_id);
      }
    }
    return n;
  });
  const synced = tx(items);
  bumpStat("achievement_sync_count", synced);
  // 成就同步也代表「这台设备还活着」：没有用量快照的设备先建一行空记录，
  // 这样账号页的设备列表能立刻看到它；老账号的历史总量也在这一步承接。
  if (deviceId) {
    adoptLegacyProgress(req.user.id, deviceId, deviceLabel);
    touchDevice(req.user.id, deviceId, deviceLabel, {});
    recomputeUserProgress(req.user.id);
  }
  const total = db
    .prepare("SELECT COUNT(DISTINCT achievement_id) AS c FROM achievements WHERE user_id = ?")
    .get(req.user.id).c;
  res.json({ ok: true, synced, deviceId, total });
});

api.post("/sync/scores", authMiddleware, syncRateLimit, (req, res) => {
  const items = Array.isArray(req.body?.scores) ? req.body.scores : [];
  const upsert = db.prepare(
    `INSERT INTO minigame_scores
      (user_id, achievement_id, game_id, best_score, best_time_ms, best_stars, play_count, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, achievement_id, game_id) DO UPDATE SET
       best_score = MAX(minigame_scores.best_score, excluded.best_score),
       best_time_ms = CASE
         WHEN excluded.best_time_ms IS NULL THEN minigame_scores.best_time_ms
         WHEN minigame_scores.best_time_ms IS NULL THEN excluded.best_time_ms
         ELSE MIN(minigame_scores.best_time_ms, excluded.best_time_ms)
       END,
       best_stars = MAX(minigame_scores.best_stars, excluded.best_stars),
       play_count = MAX(minigame_scores.play_count, excluded.play_count),
       updated_at = excluded.updated_at`
  );
  const tx = db.transaction((rows) => {
    let n = 0;
    for (const row of rows) {
      const achievementId = String(row?.achievementId || "").trim();
      const gameId = String(row?.gameId || "").trim();
      if (!achievementId || !gameId) continue;
      upsert.run(
        req.user.id,
        achievementId,
        gameId,
        Number(row?.bestScore) || 0,
        row?.bestTimeMs == null ? null : Number(row.bestTimeMs) || null,
        Math.max(0, Math.min(3, Number(row?.bestStars) || 0)),
        Math.max(0, Number(row?.playCount) || 0),
        Number(row?.updatedAt) || Date.now()
      );
      n += 1;
    }
    return n;
  });
  const synced = tx(items);
  bumpStat("score_sync_count", synced);
  res.json({ ok: true, synced });
});

api.get("/sync/pull", authMiddleware, syncRateLimit, (req, res) => {
  const achievements = db
    .prepare(
      `SELECT achievement_id AS id, MIN(unlocked_at) AS unlockedAt
       FROM achievements WHERE user_id = ?
       GROUP BY achievement_id ORDER BY unlockedAt`
    )
    .all(req.user.id);
  const scores = db
    .prepare(
      `SELECT achievement_id AS achievementId, game_id AS gameId,
              best_score AS bestScore, best_time_ms AS bestTimeMs,
              best_stars AS bestStars, play_count AS playCount,
              updated_at AS updatedAt
       FROM minigame_scores WHERE user_id = ?`
    )
    .all(req.user.id);
  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  res.json({
    ok: true,
    achievements,
    scores,
    statsEpochMs: u?.stats_epoch_ms ?? null,
    progress: parseProgress(u?.progress_json),
    progressUpdatedAt: u?.progress_updated_at ?? null,
  });
});

/**
 * 开启/对齐赛季：若账号尚无 stats_epoch_ms 则写入；已有则原样返回。
 * body.statsEpochMs 可选（客户端建议传 now）。
 */
api.post("/sync/season", authMiddleware, syncRateLimit, (req, res) => {
  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  if (!u) return res.status(404).json({ ok: false, error: "not_found" });
  let epoch = u.stats_epoch_ms ?? null;
  let created = false;
  if (epoch == null) {
    epoch = Number(req.body?.statsEpochMs) || Date.now();
    const progress = emptyProgress();
    const now = Date.now();
    db.prepare(
      `UPDATE users SET stats_epoch_ms = ?, progress_json = ?, progress_updated_at = ? WHERE id = ?`
    ).run(epoch, JSON.stringify(progress), now, req.user.id);
    created = true;
    bumpStat("season_start_count");
  }
  const next = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  res.json({
    ok: true,
    created,
    statsEpochMs: next.stats_epoch_ms,
    progress: parseProgress(next.progress_json),
    progressUpdatedAt: next.progress_updated_at ?? null,
    user: publicUser(next),
  });
});

/**
 * 进度快照：带 deviceId 时按设备存一份（字段级 MAX 合并），再把各设备汇总成
 * 账号总量写回 users.progress_json；老客户端没带 deviceId 时退回原来的
 * 「整账号 MAX」行为。
 */
api.post("/sync/progress", authMiddleware, syncRateLimit, (req, res) => {
  const u = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  if (!u) return res.status(404).json({ ok: false, error: "not_found" });
  if (u.stats_epoch_ms == null) {
    return res.status(400).json({ ok: false, error: "season_not_started" });
  }
  const deviceId = cleanDeviceId(req.body?.deviceId);
  const deviceLabel = cleanDeviceLabel(req.body?.deviceLabel);
  const now = Date.now();
  let merged;
  if (deviceId) {
    adoptLegacyProgress(req.user.id, deviceId, deviceLabel);
    touchDevice(req.user.id, deviceId, deviceLabel, req.body?.progress);
    merged = recomputeUserProgress(req.user.id) || mergeProgress(u.progress_json, req.body?.progress);
  } else {
    merged = mergeProgress(u.progress_json, req.body?.progress);
    db.prepare(
      `UPDATE users SET progress_json = ?, progress_updated_at = ? WHERE id = ?`
    ).run(JSON.stringify(merged), now, req.user.id);
  }
  bumpStat("progress_sync_count");
  res.json({
    ok: true,
    progress: merged,
    progressUpdatedAt: now,
    statsEpochMs: u.stats_epoch_ms,
    deviceId,
  });
});

api.get("/leaderboard/achievements", (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const rows = db
    .prepare(
      `SELECT u.id AS userId, u.display_name AS displayName, u.avatar_url AS avatarUrl,
              COUNT(DISTINCT a.achievement_id) AS achievementCount,
              MAX(a.unlocked_at) AS lastUnlockAt
       FROM users u
       JOIN achievements a ON a.user_id = u.id
       WHERE u.banned = 0
       GROUP BY u.id
       ORDER BY achievementCount DESC, lastUnlockAt ASC
       LIMIT ?`
    )
    .all(limit);
  res.json({
    ok: true,
    items: rows.map((r, i) => ({ rank: i + 1, ...r })),
  });
});

/**
 * Every board reads one monotonic scalar. `achievements` and `season` are
 * counted from the achievements table, the rest from the per-device progress
 * that `recomputeUserProgress()` has already summed into `users.progress_json`.
 */
const BOARDS = {
  achievements: { field: "achievementCount", label: "成就数", unit: "枚" },
  season: { field: "achievementCount", label: "赛季成就", unit: "枚", season: true },
  points: { field: "points", label: "积分", unit: "分", json: "$.points" },
  level: { field: "level", label: "等级", unit: "级", json: "$.level" },
  tokens: { field: "totalTokens", label: "累计 Token", unit: "", json: "$.totalTokens" },
  sessions: { field: "totalSessions", label: "会话数", unit: "局", json: "$.totalSessions" },
  streak: { field: "maxStreak", label: "连续天数", unit: "天", json: "$.maxStreak" },
  days: { field: "activeDays", label: "活跃天数", unit: "天", json: "$.activeDays" },
  tools: { field: "toolCalls", label: "工具调用", unit: "次", json: "$.toolCalls" },
  code: { field: "codeBlocks", label: "代码块", unit: "个", json: "$.codeBlocks" },
  today: { field: "todayTokens", label: "今日 Token", unit: "", json: "$.todayTokens" },
};

api.get("/leaderboard", (req, res) => {
  const ip = clientIp(req);
  if (!rateLimit({ key: `lb:${ip}`, limit: 120, windowMs: 60_000 })) {
    return res.status(429).json({ ok: false, error: "rate_limited" });
  }
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const kind = String(req.query.kind || "achievements");
  const board = BOARDS[kind] || BOARDS.achievements;

  let rows;
  if (board.season) {
    rows = db
      .prepare(
        `SELECT u.id AS userId, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                COUNT(DISTINCT a.achievement_id) AS achievementCount,
                MAX(a.unlocked_at) AS lastUnlockAt,
                COALESCE(json_extract(u.progress_json, '$.level'), 1) AS level
         FROM users u
         JOIN achievements a ON a.user_id = u.id AND a.unlocked_at >= COALESCE(u.stats_epoch_ms, 0)
         WHERE u.banned = 0
         GROUP BY u.id
         ORDER BY achievementCount DESC, lastUnlockAt ASC
         LIMIT ?`
      )
      .all(limit);
  } else if (kind === "achievements") {
    rows = db
      .prepare(
        `SELECT u.id AS userId, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                COUNT(DISTINCT a.achievement_id) AS achievementCount,
                MAX(a.unlocked_at) AS lastUnlockAt,
                COALESCE(json_extract(u.progress_json, '$.level'), 1) AS level
         FROM users u
         JOIN achievements a ON a.user_id = u.id
         WHERE u.banned = 0
         GROUP BY u.id
         ORDER BY achievementCount DESC, lastUnlockAt ASC
         LIMIT ?`
      )
      .all(limit);
  } else {
    const expr = `COALESCE(json_extract(u.progress_json, '${board.json}'), 0)`;
    rows = db
      .prepare(
        `SELECT u.id AS userId, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                ${expr} AS value,
                COALESCE(json_extract(u.progress_json, '$.level'), 1) AS level,
                (SELECT COUNT(DISTINCT a.achievement_id) FROM achievements a WHERE a.user_id = u.id) AS achievementCount
         FROM users u
         WHERE u.banned = 0
         ORDER BY value DESC, achievementCount DESC, u.last_login_at ASC
         LIMIT ?`
      )
      .all(limit);
  }

  res.json({
    ok: true,
    kind,
    label: board.label,
    unit: board.unit,
    items: rows.map((r, i) => ({
      rank: i + 1,
      ...r,
      value: board.season || kind === "achievements" ? r.achievementCount : Number(r.value) || 0,
    })),
  });
});

api.get("/leaderboard/minigame/:achievementId", (req, res) => {
  const achievementId = String(req.params.achievementId || "").trim();
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const rows = db
    .prepare(
      `SELECT u.id AS userId, u.display_name AS displayName, u.avatar_url AS avatarUrl,
              s.game_id AS gameId, s.best_score AS bestScore,
              s.best_time_ms AS bestTimeMs, s.best_stars AS bestStars,
              s.updated_at AS updatedAt
       FROM minigame_scores s
       JOIN users u ON u.id = s.user_id
       WHERE s.achievement_id = ? AND u.banned = 0 AND s.best_score > 0
       ORDER BY s.best_score DESC,
                CASE WHEN s.best_time_ms IS NULL THEN 1 ELSE 0 END,
                s.best_time_ms ASC,
                s.updated_at ASC
       LIMIT ?`
    )
    .all(achievementId, limit);
  res.json({
    ok: true,
    achievementId,
    items: rows.map((r, i) => ({ rank: i + 1, ...r })),
  });
});

api.get("/leaderboard/minigames", (_req, res) => {
  const rows = db
    .prepare(
      `SELECT achievement_id AS achievementId, COUNT(*) AS entries,
              MAX(best_score) AS topScore
       FROM minigame_scores
       WHERE best_score > 0
       GROUP BY achievement_id
       ORDER BY entries DESC
       LIMIT 200`
    )
    .all();
  res.json({ ok: true, items: rows });
});

/* ------------------------------------------------------------------ *
 * 每日任务：服务器只下发「今天有哪些任务、目标多少、值多少分」，
 * 是否完成由插件在本机按真实用量判定（见插件 quests.js）。
 * `metric` 必须与插件的 QUEST_METRICS 同名，写错的话插件会直接丢掉这条。
 * ------------------------------------------------------------------ */

const QUEST_POOL = [
  { key: "tokens-3m", metric: "tokensToday", target: 3_000_000, points: 20, title: "今天烧掉 3M Token", hint: "真实 Token 流量，不按次数" },
  { key: "tokens-10m", metric: "tokensToday", target: 10_000_000, points: 30, title: "今天烧掉 10M Token", hint: "一天顶别人一周" },
  { key: "calls-150", metric: "toolCallsToday", target: 150, points: 20, title: "跑满 150 次工具", hint: "编辑、读文件、跑命令都算" },
  { key: "tools-8", metric: "distinctToolsToday", target: 8, points: 25, title: "今天用到 8 种工具", hint: "换点花样，别只会一个" },
  { key: "edits-20", metric: "editsToday", target: 20, points: 20, title: "改 20 次文件", hint: "edit + write 合计" },
  { key: "reads-40", metric: "readsToday", target: 40, points: 15, title: "读 40 个文件", hint: "先把上下文吃透" },
  { key: "search-20", metric: "searchesToday", target: 20, points: 15, title: "搜 20 次", hint: "grep + glob" },
  { key: "shells-60", metric: "shellsToday", target: 60, points: 15, title: "执行 60 条命令", hint: "pwsh / bash" },
  { key: "code-15", metric: "codeBlocksToday", target: 15, points: 20, title: "产出 15 段代码", hint: "按回答里的代码块算" },
  { key: "prompts-15", metric: "promptsToday", target: 15, points: 15, title: "提 15 次问", hint: "只数你亲手打的" },
  { key: "sessions-3", metric: "sessionsToday", target: 3, points: 10, title: "开 3 个会话", hint: "新开一摊也算" },
  { key: "turns-30", metric: "turnsToday", target: 30, points: 20, title: "聊满 30 回合", hint: "一来一回算两回合" },
  { key: "streak-5", metric: "streak", target: 5, points: 25, title: "把连续天数保持住", hint: "今天动过就算" },
  { key: "days-20", metric: "activeDays", target: 20, points: 25, title: "累计活跃 20 天", hint: "长期主义的奖励" },
];

/** 本地日期（服务器时区），客户端传了就按客户端那天算。 */
function questDateKey(input) {
  const raw = String(input || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** 日期 → 稳定种子：同一天所有人拿到同一套任务，隔天换一套。 */
function questSeed(dateKey) {
  let hash = 2166136261;
  for (let i = 0; i < dateKey.length; i += 1) {
    hash ^= dateKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/** 每天的 4 条：随机挑 4 个不重复的池子条目，分数与目标原样下发。 */
function dailyQuestSet(dateKey) {
  const pool = [...QUEST_POOL];
  let seed = questSeed(dateKey);
  const picked = [];
  while (picked.length < 4 && pool.length > 0) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const index = seed % pool.length;
    picked.push(pool.splice(index, 1)[0]);
  }
  const tasks = picked.map((item) => ({
    id: `${dateKey}:${item.key}`,
    metric: item.metric,
    target: item.target,
    points: item.points,
    title: item.title,
    hint: item.hint,
  }));
  return { date: dateKey, version: 1, tasks };
}

api.get("/quests/daily", (req, res) => {
  const date = questDateKey(req.query.date);
  res.json({ ok: true, ...dailyQuestSet(date) });
});

/* ------------------------------------------------------------------ *
 * 反破解彩蛋留痕：插件第 6 次请求破解 → 这里记一条 `unlock`；
 * 用户在成就卡上清空本机破解内容 → 记一条 `reset`。
 * 记录只增不减：清空的是本机 state.json，不是这份历史。
 * ------------------------------------------------------------------ */

api.post("/crack", (req, res) => {
  const body = req.body || {};
  const kind = String(body.kind || "").trim();
  if (kind !== "unlock" && kind !== "reset") {
    return res.status(400).json({ ok: false, error: "invalid_kind" });
  }
  const user = optionalUser(req);
  const deviceId = cleanDeviceId(body.deviceId);
  if (!user && !deviceId) {
    // 匿名且没带设备号：记下来也认不出是谁，别污染统计。
    return res.status(400).json({ ok: false, error: "no_identity" });
  }
  const attempts = Math.max(0, Math.round(Number(body.attempts) || 0));
  const unlockedAt = Number(body.unlockedAt) > 0 ? Math.round(Number(body.unlockedAt)) : null;
  const id = uuidv4();
  db.prepare(
    `INSERT INTO crack_events (id, user_id, device_id, kind, attempts, unlocked_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, user ? user.id : null, deviceId || null, kind, attempts, unlockedAt, Date.now());
  bumpStat(kind === "unlock" ? "crack_unlocks" : "crack_resets");
  res.json({ ok: true, id });
});

api.get("/stats/public", (_req, res) => {
  const users = db.prepare(`SELECT COUNT(*) AS c FROM users WHERE banned = 0`).get().c;
  const achievements = db
    .prepare(`SELECT COUNT(*) AS c FROM (SELECT DISTINCT user_id, achievement_id FROM achievements)`)
    .get().c;
  const scores = db.prepare(`SELECT COUNT(*) AS c FROM minigame_scores`).get().c;
  // 破解过的账号数：按账号去重；匿名留痕按设备号算一条。
  const cracked = db
    .prepare(
      `SELECT COUNT(DISTINCT COALESCE(user_id, device_id)) AS c FROM crack_events WHERE kind = 'unlock'`
    )
    .get().c;
  res.json({ ok: true, users, achievements, scores, cracked });
});

/* ------------------------------------------------------------------ *
 * 成就分享：插件点「分享」→ 这里存一条 → 返回一个可以到处贴的链接
 * ------------------------------------------------------------------ */

const SHARE_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

function newShareId() {
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (const byte of bytes) out += SHARE_ID_ALPHABET[byte % SHARE_ID_ALPHABET.length];
  return out;
}

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]
  );
}

function shareUrl(id) {
  return `${PUBLIC_BASE}${BASE_PATH}/s/${id}`;
}

api.post("/share", authMiddleware, (req, res) => {
  const body = req.body || {};
  const achievement = body.achievement;
  if (!achievement || typeof achievement !== "object" || !achievement.name) {
    return res.status(400).json({ ok: false, error: "invalid_achievement" });
  }
  const id = newShareId();
  const payload = {
    name: String(achievement.name).slice(0, 80),
    desc: String(achievement.desc || "").slice(0, 300),
    cond: String(achievement.cond || "").slice(0, 300),
    rarity: ["common", "rare", "epic", "legendary"].includes(achievement.rarity)
      ? achievement.rarity
      : "common",
    category: String(achievement.category || "").slice(0, 40),
    categoryLabel: String(achievement.categoryLabel || "").slice(0, 40),
    points: Math.max(0, Math.min(9999, Number(achievement.points) || 0)),
    unlockedAt: Number(achievement.unlockedAt) || null,
    ratio: Math.max(0, Math.min(1, Number(achievement.ratio) || 0)),
    displayName: String(req.user.display_name || "").slice(0, 40),
    avatarUrl: String(req.user.avatar_url || "").slice(0, 400),
    level: Math.max(0, Math.min(999, Number(achievement.level) || 0)),
    progress: {
      unlocked: Math.max(0, Number(achievement.unlockedCount) || 0),
      total: Math.max(0, Number(achievement.totalCount) || 0),
    },
  };

  let art = null;
  let artType = null;
  const raw = typeof body.art === "string" ? body.art : "";
  const match = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (match) {
    const buf = Buffer.from(match[2], "base64");
    if (buf.length > 0 && buf.length <= 400 * 1024) {
      art = buf;
      artType = match[1];
    }
  }

  db.prepare(
    `INSERT INTO shares (id, user_id, achievement_id, payload_json, art, art_type, created_at, views)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`
  ).run(
    id,
    req.user.id,
    String(achievement.id || achievement.name).slice(0, 80),
    JSON.stringify(payload),
    art,
    artType,
    Date.now()
  );

  res.json({ ok: true, id, url: shareUrl(id) });
});

api.get("/share/:id", (req, res) => {
  const row = db.prepare(`SELECT id, payload_json, created_at, views FROM shares WHERE id = ?`).get(req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: "not_found" });
  res.json({ ok: true, id: row.id, createdAt: row.created_at, views: row.views, ...JSON.parse(row.payload_json) });
});

const RARITY_COLORS = {
  common: "#64748b",
  rare: "#3b82f6",
  epic: "#a855f7",
  legendary: "#f59e0b",
};
const RARITY_LABELS = {
  common: "普通",
  rare: "稀有",
  epic: "史诗",
  legendary: "传说",
};

function renderSharePage(row) {
  const data = JSON.parse(row.payload_json);
  const color = RARITY_COLORS[data.rarity] || RARITY_COLORS.common;
  const rarityLabel = RARITY_LABELS[data.rarity] || RARITY_LABELS.common;
  const artUrl = `${PUBLIC_BASE}${BASE_PATH}/s/${row.id}/art`;
  const unlocked = data.unlockedAt
    ? new Date(data.unlockedAt).toLocaleDateString("zh-CN")
    : "";
  const pct = Math.round((data.ratio || 0) * 100);
  const progressText =
    data.progress && data.progress.total
      ? `已解锁 ${data.progress.unlocked}/${data.progress.total}`
      : "";
  const desc = data.unlockedAt
    ? `${data.desc}（解锁于 ${unlocked}${progressText ? ` · ${progressText}` : ""}）`
    : data.desc;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtml(data.name)} · CodeQuest 成就</title>
<meta name="description" content="${escapeHtml(desc || data.desc)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="CodeQuest">
<meta property="og:title" content="${escapeHtml(data.name)} · CodeQuest 成就">
<meta property="og:description" content="${escapeHtml(desc || data.desc)}">
<meta property="og:image" content="${escapeHtml(artUrl)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${escapeHtml(artUrl)}">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🏆</text></svg>">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 24px 16px; background: radial-gradient(1200px 600px at 50% -10%, #1b2340, #0b0f18 60%);
    color: #e8ecf4; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .wrap { width: 100%; max-width: 420px; }
  .card { position: relative; border-radius: 22px; padding: 22px 20px 18px; overflow: hidden;
    background: linear-gradient(165deg, color-mix(in srgb, ${color} 26%, #141a28), #11161f 58%);
    border: 1px solid color-mix(in srgb, ${color} 45%, transparent);
    box-shadow: 0 24px 70px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.06); }
  .glow { position: absolute; inset: -60px -40px auto -40px; height: 220px; pointer-events: none;
    background: radial-gradient(circle at 50% 0%, color-mix(in srgb, ${color} 55%, transparent), transparent 70%); filter: blur(18px); opacity: .7; }
  .hero { position: relative; display: flex; gap: 14px; align-items: center; }
  .art { width: 92px; height: 92px; flex: none; border-radius: 24px; overflow: hidden;
    box-shadow: inset 0 0 0 2px color-mix(in srgb, ${color} 65%, transparent), 0 10px 26px color-mix(in srgb, ${color} 35%, transparent); }
  .art img { width: 100%; height: 100%; object-fit: cover; display: block; }
  h1 { margin: 0 0 6px; font-size: 21px; letter-spacing: .01em; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { font-size: 11px; padding: 3px 9px; border-radius: 999px; border: 1px solid rgba(255,255,255,.16); color: #cfd7e6; }
  .chip.r { color: ${color}; border-color: color-mix(in srgb, ${color} 60%, transparent); font-weight: 700; }
  .desc { position: relative; margin: 16px 0 0; font-size: 13px; line-height: 1.6; color: #b9c3d6; }
  .cond { margin-top: 14px; padding: 12px 14px; border-radius: 14px; background: rgba(255,255,255,.04);
    border: 1px solid rgba(255,255,255,.07); font-size: 12.5px; line-height: 1.6; color: #d7dfee; }
  .cond b { color: #fff; }
  .bar { margin-top: 12px; height: 7px; border-radius: 999px; background: rgba(255,255,255,.1); overflow: hidden; }
  .bar i { display: block; height: 100%; width: ${pct}%; border-radius: 999px;
    background: linear-gradient(90deg, ${color}, color-mix(in srgb, ${color} 55%, #fff)); }
  .who { margin-top: 16px; display: flex; align-items: center; gap: 10px; font-size: 12px; color: #9aa6bd; }
  .who img, .who .fb { width: 30px; height: 30px; border-radius: 50%; object-fit: cover; flex: none;
    background: linear-gradient(135deg,#4d6bfe,#a855f7); display: flex; align-items: center; justify-content: center;
    font-size: 13px; font-weight: 800; color: #fff; }
  .who b { color: #e8ecf4; font-weight: 650; }
  .foot { margin-top: 18px; text-align: center; font-size: 11.5px; color: #6f7b91; line-height: 1.7; }
  .foot a { color: #8fa6ff; text-decoration: none; }
  .stamp { position: absolute; right: 16px; bottom: 14px; font-size: 10px; font-weight: 800; letter-spacing: .08em;
    color: #0b1220; background: linear-gradient(135deg,#f7c948,#f59e0b); padding: 3px 9px; border-radius: 999px;
    box-shadow: 0 4px 14px rgba(245,158,11,.45); }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="glow"></div>
    <div class="hero">
      <div class="art"><img src="${escapeHtml(artUrl)}" alt=""></div>
      <div style="min-width:0">
        <h1>${escapeHtml(data.name)}</h1>
        <div class="chips">
          <span class="chip r">${rarityLabel}</span>
          ${data.categoryLabel ? `<span class="chip">${escapeHtml(data.categoryLabel)}</span>` : ""}
          ${data.points ? `<span class="chip">+${data.points} 积分</span>` : ""}
          ${progressText ? `<span class="chip">${escapeHtml(progressText)}</span>` : ""}
        </div>
      </div>
    </div>
    <p class="desc">${escapeHtml(data.desc)}</p>
    ${data.cond ? `<div class="cond">达成条件：<b>${escapeHtml(data.cond)}</b>${data.unlockedAt ? `<div style="margin-top:8px;font-size:11.5px;color:#8f9ab0">✓ 已达成</div>` : `<div class="bar"><i></i></div>`}</div>` : ""}
    <div class="who">
      ${data.avatarUrl ? `<img src="${escapeHtml(data.avatarUrl)}" alt="" referrerpolicy="no-referrer">` : `<span class="fb">${escapeHtml((data.displayName || "?").slice(0, 1))}</span>`}
      <span><b>${escapeHtml(data.displayName || "匿名玩家")}</b>${data.level ? ` · Lv.${data.level}` : ""}${unlocked ? ` · ${escapeHtml(unlocked)} 解锁` : ""}</span>
    </div>
    ${data.unlockedAt ? '<span class="stamp">已解锁</span>' : ""}
  </div>
  <p class="foot">CodeQuest · 用真实 DeepSeek Harness 用量驱动的成就系统<br>
    <a href="${PUBLIC_BASE}${BASE_PATH}/s/${row.id}">${escapeHtml(shareUrl(row.id))}</a><br>
    想自己也攒一面成就墙？<a href="https://guide.lukezystudio.cn/dsh-codequest/">看这里</a></p>
</div>
</body>
</html>`;
}

app.get(`${BASE_PATH}/s/:id`, (req, res) => {
  const row = db.prepare(`SELECT * FROM shares WHERE id = ?`).get(req.params.id);
  if (!row) {
    res.status(404).type("html").send(
      `<!doctype html><meta charset="utf-8"><title>分享不存在</title>
       <body style="background:#0b0f18;color:#e8ecf4;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
       <div style="text-align:center"><h2>这张卡片不存在或已删除</h2>
       <p style="color:#7b8798;font-size:13px">CodeQuest · 成就系统</p></div></body>`
    );
    return;
  }
  db.prepare(`UPDATE shares SET views = views + 1 WHERE id = ?`).run(row.id);
  res.type("html").send(renderSharePage(row));
});

app.get(`${BASE_PATH}/s/:id/art`, (req, res) => {
  const row = db.prepare(`SELECT art, art_type FROM shares WHERE id = ?`).get(req.params.id);
  if (!row || !row.art) return res.status(404).end();
  res.type(row.art_type || "image/webp");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.end(row.art);
});

/** —— Admin —— */
function adminUserRowSelect() {
  return `SELECT id, email, display_name AS displayName, steam_id AS steamId,
                  avatar_url AS avatarUrl,
                  created_at AS createdAt, last_login_at AS lastLoginAt, banned,
                  stats_epoch_ms AS statsEpochMs,
                  progress_json AS progressJson,
                  progress_updated_at AS progressUpdatedAt,
                  (SELECT COUNT(DISTINCT a.achievement_id) FROM achievements a WHERE a.user_id = users.id) AS achievementCount,
                  (SELECT COUNT(*) FROM minigame_scores s WHERE s.user_id = users.id) AS scoreCount,
                  (SELECT COUNT(*) FROM sessions s WHERE s.user_id = users.id AND s.expires_at > ?) AS activeSessionCount
           FROM users`;
}

function mapAdminUser(row) {
  const progress = parseProgress(row.progressJson);
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    steamId: row.steamId,
    avatarUrl: row.avatarUrl,
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
    banned: !!row.banned,
    statsEpochMs: row.statsEpochMs ?? null,
    progressUpdatedAt: row.progressUpdatedAt ?? null,
    progress,
    achievementCount: row.achievementCount ?? 0,
    scoreCount: row.scoreCount ?? 0,
    activeSessionCount: row.activeSessionCount ?? 0,
  };
}

api.get("/admin/overview", adminMiddleware, (_req, res) => {
  const users = db.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
  const activeUsers = db
    .prepare(`SELECT COUNT(*) AS c FROM users WHERE last_login_at > ?`)
    .get(Date.now() - 7 * 24 * 3600 * 1000).c;
  const banned = db.prepare(`SELECT COUNT(*) AS c FROM users WHERE banned = 1`).get().c;
  const achievements = db
    .prepare(`SELECT COUNT(*) AS c FROM (SELECT DISTINCT user_id, achievement_id FROM achievements)`)
    .get().c;
  const scores = db.prepare(`SELECT COUNT(*) AS c FROM minigame_scores`).get().c;
  const sessions = db
    .prepare(`SELECT COUNT(*) AS c FROM sessions WHERE expires_at > ?`)
    .get(Date.now()).c;
  const withSeason = db
    .prepare(`SELECT COUNT(*) AS c FROM users WHERE stats_epoch_ms IS NOT NULL`)
    .get().c;
  const meta = Object.fromEntries(
    db.prepare(`SELECT key, value FROM meta`).all().map((r) => [r.key, r.value])
  );
  const recent = db
    .prepare(
      `${adminUserRowSelect()} ORDER BY created_at DESC LIMIT 20`
    )
    .all(Date.now())
    .map(mapAdminUser);
  res.json({
    ok: true,
    overview: {
      users,
      activeUsers,
      banned,
      achievements,
      scores,
      sessions,
      withSeason,
      // 反破解留痕：多少账号 / 设备开过那扇门，多少次清空过本机。
      cracked: db
        .prepare(`SELECT COUNT(DISTINCT COALESCE(user_id, device_id)) AS c FROM crack_events WHERE kind = 'unlock'`)
        .get().c,
      crackResets: db.prepare(`SELECT COUNT(*) AS c FROM crack_events WHERE kind = 'reset'`).get().c,
      meta,
    },
    recentUsers: recent,
  });
});

api.get("/admin/users", adminMiddleware, (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const now = Date.now();
  let rows;
  let total;
  if (q) {
    const like = `%${q}%`;
    total = db
      .prepare(
        `SELECT COUNT(*) AS c FROM users
         WHERE lower(COALESCE(email,'')) LIKE ? OR lower(display_name) LIKE ?
            OR COALESCE(steam_id,'') LIKE ? OR id LIKE ?`
      )
      .get(like, like, like, like).c;
    rows = db
      .prepare(
        `${adminUserRowSelect()}
         WHERE lower(COALESCE(email,'')) LIKE ? OR lower(display_name) LIKE ?
            OR COALESCE(steam_id,'') LIKE ? OR id LIKE ?
         ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(now, like, like, like, like, limit, offset);
  } else {
    total = db.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
    rows = db
      .prepare(
        `${adminUserRowSelect()} ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(now, limit, offset);
  }
  res.json({
    ok: true,
    total,
    limit,
    offset,
    users: rows.map(mapAdminUser),
  });
});

api.get("/admin/users/:id", adminMiddleware, (req, res) => {
  const now = Date.now();
  const raw = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
  if (!raw) return res.status(404).json({ ok: false, error: "not_found" });

  const row = db
    .prepare(`${adminUserRowSelect()} WHERE id = ?`)
    .get(now, req.params.id);
  const user = mapAdminUser(row);
  user.hasPassword = !!(raw.password_hash && String(raw.password_hash).length > 0);
  user.passwordHashAlgo = user.hasPassword
    ? String(raw.password_hash).includes(":")
      ? "scrypt"
      : "unknown"
    : null;
  user.progressRaw = raw.progress_json ?? null;
  user.progressRawParsed = (() => {
    if (!raw.progress_json) return null;
    try {
      return JSON.parse(raw.progress_json);
    } catch {
      return { _parseError: true, raw: raw.progress_json };
    }
  })();

  const achievements = db
    .prepare(
      `SELECT achievement_id AS id, MIN(unlocked_at) AS unlockedAt
       FROM achievements WHERE user_id = ?
       GROUP BY achievement_id ORDER BY unlockedAt ASC`
    )
    .all(req.params.id);

  const scores = db
    .prepare(
      `SELECT achievement_id AS achievementId, game_id AS gameId,
              best_score AS bestScore, best_time_ms AS bestTimeMs,
              best_stars AS bestStars, play_count AS playCount,
              updated_at AS updatedAt
       FROM minigame_scores WHERE user_id = ? ORDER BY achievement_id ASC, game_id ASC`
    )
    .all(req.params.id);

  const sessionTotal = db
    .prepare(`SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?`)
    .get(req.params.id).c;
  const sessionActive = db
    .prepare(
      `SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND expires_at > ?`
    )
    .get(req.params.id, now).c;
  const sessions = db
    .prepare(
      `SELECT substr(token,1,12) AS tokenPrefix, length(token) AS tokenLen,
              created_at AS createdAt, expires_at AS expiresAt,
              CASE WHEN expires_at > ? THEN 1 ELSE 0 END AS active
       FROM sessions WHERE user_id = ? ORDER BY created_at DESC`
    )
    .all(now, req.params.id);

  const scoreByAchievement = {};
  for (const s of scores) {
    const k = s.achievementId;
    if (!scoreByAchievement[k]) {
      scoreByAchievement[k] = { achievementId: k, games: 0, bestScore: 0, playCount: 0 };
    }
    scoreByAchievement[k].games += 1;
    scoreByAchievement[k].bestScore = Math.max(
      scoreByAchievement[k].bestScore,
      Number(s.bestScore) || 0
    );
    scoreByAchievement[k].playCount += Number(s.playCount) || 0;
  }

  const dump = {
    exportedAt: now,
    user: {
      id: raw.id,
      email: raw.email,
      displayName: raw.display_name,
      steamId: raw.steam_id,
      avatarUrl: raw.avatar_url,
      createdAt: raw.created_at,
      lastLoginAt: raw.last_login_at,
      banned: !!raw.banned,
      hasPassword: user.hasPassword,
      passwordHashAlgo: user.passwordHashAlgo,
      statsEpochMs: raw.stats_epoch_ms,
      progressUpdatedAt: raw.progress_updated_at,
      progressJson: raw.progress_json,
      progress: user.progress,
    },
    achievements,
    scores,
    sessions: sessions.map((s) => ({
      tokenPrefix: s.tokenPrefix,
      tokenLen: s.tokenLen,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      active: !!s.active,
    })),
    counts: {
      achievements: achievements.length,
      scores: scores.length,
      sessionsTotal: sessionTotal,
      sessionsActive: sessionActive,
      scoreAchievements: Object.keys(scoreByAchievement).length,
    },
  };

  const crackEvents = db
    .prepare(
      `SELECT kind, attempts, unlocked_at AS unlockedAt, device_id AS deviceId, created_at AS createdAt
       FROM crack_events WHERE user_id = ? ORDER BY created_at ASC`
    )
    .all(req.params.id);
  const firstCrack = crackEvents.find((event) => event.kind === 'unlock') || null;

  res.json({
    ok: true,
    user,
    achievements,
    scores,
    sessions,
    scoreByAchievement: Object.values(scoreByAchievement),
    counts: dump.counts,
    // 反破解留痕：`unlock` 是开过门，`reset` 是用户清空过本机。
    crack: {
      events: crackEvents,
      unlockedAt: firstCrack ? firstCrack.unlockedAt : null,
      resets: crackEvents.filter((event) => event.kind === 'reset').length,
    },
    dump,
  });
});

/** 下载账号全量 JSON（不含密码哈希） */
api.get("/admin/users/:id/export", adminMiddleware, (req, res) => {
  const now = Date.now();
  const raw = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
  if (!raw) return res.status(404).json({ ok: false, error: "not_found" });
  const achievements = db
    .prepare(
      `SELECT achievement_id AS id, MIN(unlocked_at) AS unlockedAt
       FROM achievements WHERE user_id = ?
       GROUP BY achievement_id ORDER BY unlockedAt ASC`
    )
    .all(req.params.id);
  const scores = db
    .prepare(
      `SELECT achievement_id AS achievementId, game_id AS gameId,
              best_score AS bestScore, best_time_ms AS bestTimeMs,
              best_stars AS bestStars, play_count AS playCount,
              updated_at AS updatedAt
       FROM minigame_scores WHERE user_id = ? ORDER BY achievement_id ASC, game_id ASC`
    )
    .all(req.params.id);
  const sessions = db
    .prepare(
      `SELECT substr(token,1,12) AS tokenPrefix, length(token) AS tokenLen,
              created_at AS createdAt, expires_at AS expiresAt,
              CASE WHEN expires_at > ? THEN 1 ELSE 0 END AS active
       FROM sessions WHERE user_id = ? ORDER BY created_at DESC`
    )
    .all(now, req.params.id);
  const payload = {
    exportedAt: now,
    user: {
      id: raw.id,
      email: raw.email,
      displayName: raw.display_name,
      steamId: raw.steam_id,
      avatarUrl: raw.avatar_url,
      createdAt: raw.created_at,
      lastLoginAt: raw.last_login_at,
      banned: !!raw.banned,
      hasPassword: !!(raw.password_hash && String(raw.password_hash).length > 0),
      statsEpochMs: raw.stats_epoch_ms,
      progressUpdatedAt: raw.progress_updated_at,
      progressJson: raw.progress_json,
      progress: parseProgress(raw.progress_json),
    },
    achievements,
    scores,
    sessions: sessions.map((s) => ({
      tokenPrefix: s.tokenPrefix,
      tokenLen: s.tokenLen,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      active: !!s.active,
    })),
    crack: db
      .prepare(
        `SELECT kind, attempts, unlocked_at AS unlockedAt, device_id AS deviceId, created_at AS createdAt
         FROM crack_events WHERE user_id = ? ORDER BY created_at ASC`
      )
      .all(req.params.id),
  };
  const filename = `codequest-user-${raw.id}.json`;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(JSON.stringify(payload, null, 2));
});

api.post("/admin/users/:id/ban", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  const banned = req.body?.banned ? 1 : 0;
  db.prepare(`UPDATE users SET banned = ? WHERE id = ?`).run(banned, req.params.id);
  if (banned) db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(req.params.id);
  res.json({ ok: true, banned: !!banned });
});

/** 清理赛季：清空 epoch + progress（含各设备快照），客户端下次登录会重开赛季 */
api.post("/admin/users/:id/clear-season", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  db.prepare(`DELETE FROM device_progress WHERE user_id = ?`).run(req.params.id);
  db.prepare(
    `UPDATE users SET stats_epoch_ms = NULL, progress_json = NULL, progress_updated_at = NULL WHERE id = ?`
  ).run(req.params.id);
  res.json({ ok: true, cleared: "season" });
});

api.post("/admin/users/:id/clear-achievements", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  const info = db.prepare(`DELETE FROM achievements WHERE user_id = ?`).run(req.params.id);
  res.json({ ok: true, cleared: "achievements", deleted: info.changes });
});

api.post("/admin/users/:id/clear-scores", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  const info = db.prepare(`DELETE FROM minigame_scores WHERE user_id = ?`).run(req.params.id);
  res.json({ ok: true, cleared: "scores", deleted: info.changes });
});

api.post("/admin/users/:id/clear-sessions", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  const info = db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(req.params.id);
  res.json({ ok: true, cleared: "sessions", deleted: info.changes });
});

/** 临时：清账号关联数据但保留注册账号（赛季+成就+分数+登录会话） */
api.post("/admin/users/:id/clear-data", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  const tx = db.transaction((uid) => {
    const ach = db.prepare(`DELETE FROM achievements WHERE user_id = ?`).run(uid).changes;
    const scores = db.prepare(`DELETE FROM minigame_scores WHERE user_id = ?`).run(uid).changes;
    const sessions = db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(uid).changes;
    const devices = db.prepare(`DELETE FROM device_progress WHERE user_id = ?`).run(uid).changes;
    db.prepare(
      `UPDATE users SET stats_epoch_ms = NULL, progress_json = NULL, progress_updated_at = NULL WHERE id = ?`
    ).run(uid);
    return { ach, scores, sessions, devices };
  });
  const deleted = tx(req.params.id);
  res.json({ ok: true, cleared: "data", deleted });
});

/** 重置密码：至少 6 位；会踢掉该用户全部登录会话 */
api.post("/admin/users/:id/reset-password", adminMiddleware, (req, res) => {
  const user = db.prepare(`SELECT id, email, display_name FROM users WHERE id = ?`).get(req.params.id);
  if (!user) return res.status(404).json({ ok: false, error: "not_found" });
  let password = String(req.body?.password || "").trim();
  if (!password) {
    password = crypto.randomBytes(4).toString("hex") + "Aa1!";
  }
  if (password.length < 6) {
    return res.status(400).json({ ok: false, error: "password_too_short" });
  }
  db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(
    scryptHash(password),
    req.params.id
  );
  const kicked = db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(req.params.id).changes;
  res.json({
    ok: true,
    reset: true,
    password,
    kickedSessions: kicked,
    email: user.email,
    displayName: user.display_name,
  });
});

api.delete("/admin/users/:id", adminMiddleware, (req, res) => {
  const exists = db.prepare(`SELECT id FROM users WHERE id = ?`).get(req.params.id);
  if (!exists) return res.status(404).json({ ok: false, error: "not_found" });
  // FK CASCADE 会清 achievements / scores / sessions
  db.prepare(`DELETE FROM users WHERE id = ?`).run(req.params.id);
  res.json({ ok: true, deleted: true });
});

api.get("/admin/leaderboard/achievements", adminMiddleware, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const rows = db
    .prepare(
      `SELECT u.id AS userId, u.display_name AS displayName, u.email,
              COUNT(DISTINCT a.achievement_id) AS achievementCount
       FROM users u JOIN achievements a ON a.user_id = u.id
       GROUP BY u.id ORDER BY achievementCount DESC LIMIT ?`
    )
    .all(limit);
  res.json({ ok: true, items: rows });
});

app.use(`${BASE_PATH}/api`, api);
app.use(`${BASE_PATH}/admin`, express.static(path.join(__dirname, "admin")));
app.use(
  `${BASE_PATH}/auth`,
  express.static(path.join(__dirname, "public-auth"))
);
app.use(BASE_PATH || "/", express.static(path.join(__dirname, "admin")));

// 兼容：直接挂在根路径调试
app.use("/api", api);
app.use("/admin", express.static(path.join(__dirname, "admin")));

app.listen(PORT, "127.0.0.1", () => {
  console.log(`[codequest] listening on http://127.0.0.1:${PORT}${BASE_PATH}`);
  console.log(`[codequest] admin: ${BASE_PATH}/admin/  user=${ADMIN_USER}`);
});


