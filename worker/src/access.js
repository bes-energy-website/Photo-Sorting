// Sign-in for Photo Organizer: email + password accounts kept in Cloudflare D1 (binding DB),
// the same approach as operations.waysos.com. No third-party login page and no branding.
//
// Passwords: PBKDF2-SHA256, 100,000 rounds, random 16-byte salt per user.
// Sessions:  random token in an HttpOnly cookie, stored hashed in D1, 30 days.
// Lockout:   5 wrong passwords lock the account for 15 minutes.
// First account / forgotten password: needs the Cloudflare secret SETUP_KEY
//   (Worker > Settings > Variables and Secrets > Add > Secret, name SETUP_KEY).
//
//   GET  /api/auth/status                       { users: n }  (is first-time setup needed?)
//   POST /api/auth/setup  {setup_key, email, password}      only while there are no users; becomes admin
//   POST /api/auth/login  {email, password}
//   POST /api/auth/logout
//   POST /api/auth/password {current, password}             change own password
//   POST /api/auth/reset  {setup_key, email, password}      forgotten password
//   POST /api/auth/users  {email, password}                  admin: add a user (must change password at first sign-in)

const COOKIE = "__Host-po_session";
const SESSION_DAYS = 30;
const ROUNDS = 100000; // Workers' PBKDF2 maximum
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, pass TEXT NOT NULL,
     role TEXT NOT NULL DEFAULT 'user', must_change INTEGER NOT NULL DEFAULT 0,
     failed INTEGER NOT NULL DEFAULT 0, locked_until TEXT, last_login TEXT, created TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created TEXT NOT NULL, expires TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
];

const enc = new TextEncoder();
const now = () => new Date().toISOString();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const normEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 160);
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const sha = async (s) => b64(await crypto.subtle.digest("SHA-256", enc.encode(s)));

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function pbkdf2(password, salt, rounds) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, key, 256);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${ROUNDS}$${b64(salt)}$${b64(await pbkdf2(password, salt, ROUNDS))}`;
}

async function checkPassword(password, stored) {
  const [kind, rounds, salt, hash] = String(stored || "").split("$");
  if (kind !== "pbkdf2") return false;
  const got = new Uint8Array(await pbkdf2(password, unb64(salt), Number(rounds)));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

function safeEqual(a, b) {
  a = String(a || "");
  b = String(b || "");
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function passwordProblem(p) {
  if (typeof p !== "string" || p.length < 10) return "Use at least 10 characters.";
  if (p.length > 200) return "That password is too long.";
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) return "Use letters and at least one number.";
  return null;
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  if (!env.DB) throw new Error("D1 database binding DB is not configured");
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  schemaReady = true;
}

function getCookie(request, name) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : "";
}

function sessionCookie(token, maxAge) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function startSession(env, userId) {
  const token = b64(crypto.getRandomValues(new Uint8Array(32)));
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)")
    .bind(await sha(token), userId, now(), expires)
    .run();
  return sessionCookie(token, SESSION_DAYS * 86400);
}

/** The signed-in user for this request, or null. */
export async function currentUser(request, env) {
  const token = getCookie(request, COOKIE);
  if (!token || !env.DB) return null;
  await ensureSchema(env);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.role, u.must_change, s.expires FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`
  )
    .bind(await sha(token))
    .first();
  if (!row || row.expires < now()) return null;
  return { id: row.id, email: row.email, role: row.role, mustChange: Boolean(row.must_change) };
}

function setupKeyOk(env, key) {
  return Boolean(env.SETUP_KEY) && safeEqual(key, env.SETUP_KEY);
}

/** Handles /api/auth/*. */
export async function authRoute(request, env, path) {
  await ensureSchema(env);
  const { DB } = env;
  const count = async () => (await DB.prepare("SELECT COUNT(*) AS n FROM users").first()).n;

  if (path === "/api/auth/status" && request.method === "GET") {
    return json({ users: await count(), setupKeyConfigured: Boolean(env.SETUP_KEY) });
  }
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  const b = await readBody(request);

  if (path === "/api/auth/setup") {
    if ((await count()) > 0) return json({ error: "Setup is already done. Please sign in." }, 409);
    if (!env.SETUP_KEY) return json({ error: "Add the SETUP_KEY secret to the Worker first." }, 400);
    if (!setupKeyOk(env, b.setup_key)) return json({ error: "Setup key is not correct." }, 403);
    const email = normEmail(b.email);
    if (!emailOk(email)) return json({ error: "Enter a valid email." }, 400);
    const problem = passwordProblem(b.password);
    if (problem) return json({ error: problem }, 400);
    const r = await DB.prepare("INSERT INTO users (email, pass, role, created) VALUES (?, ?, 'admin', ?)")
      .bind(email, await hashPassword(b.password), now())
      .run();
    return json({ ok: true }, 200, { "set-cookie": await startSession(env, r.meta.last_row_id) });
  }

  if (path === "/api/auth/login") {
    const email = normEmail(b.email);
    const user = await DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
    const generic = json({ error: "Email or password is not correct." }, 401);
    if (!user) {
      await hashPassword(String(b.password || "x")); // similar timing whether or not the user exists
      return generic;
    }
    if (user.locked_until && user.locked_until > now()) {
      return json({ error: `Too many attempts. Try again in ${LOCK_MINUTES} minutes.` }, 429);
    }
    if (!(await checkPassword(String(b.password || ""), user.pass))) {
      const failed = user.failed + 1;
      const lock = failed >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60000).toISOString() : null;
      await DB.prepare("UPDATE users SET failed = ?, locked_until = ? WHERE id = ?").bind(lock ? 0 : failed, lock, user.id).run();
      return generic;
    }
    await DB.prepare("UPDATE users SET failed = 0, locked_until = NULL, last_login = ? WHERE id = ?").bind(now(), user.id).run();
    await DB.prepare("DELETE FROM sessions WHERE user_id = ? AND expires < ?").bind(user.id, now()).run();
    return json({ ok: true, mustChange: Boolean(user.must_change) }, 200, { "set-cookie": await startSession(env, user.id) });
  }

  if (path === "/api/auth/logout") {
    const token = getCookie(request, COOKIE);
    if (token) await DB.prepare("DELETE FROM sessions WHERE token = ?").bind(await sha(token)).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  if (path === "/api/auth/reset") {
    if (!setupKeyOk(env, b.setup_key)) return json({ error: "Setup key is not correct." }, 403);
    const email = normEmail(b.email);
    const user = await DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (!user) return json({ error: "No account with that email." }, 404);
    const problem = passwordProblem(b.password);
    if (problem) return json({ error: problem }, 400);
    await DB.batch([
      DB.prepare("UPDATE users SET pass = ?, must_change = 0, failed = 0, locked_until = NULL WHERE id = ?").bind(await hashPassword(b.password), user.id),
      DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
    ]);
    return json({ ok: true }, 200, { "set-cookie": await startSession(env, user.id) });
  }

  // Signed-in actions below.
  const me = await currentUser(request, env);
  if (!me) return json({ error: "Not logged in" }, 401);

  if (path === "/api/auth/password") {
    const user = await DB.prepare("SELECT pass FROM users WHERE id = ?").bind(me.id).first();
    if (!(await checkPassword(String(b.current || ""), user.pass))) return json({ error: "Current password is not correct." }, 403);
    const problem = passwordProblem(b.password);
    if (problem) return json({ error: problem }, 400);
    await DB.batch([
      DB.prepare("UPDATE users SET pass = ?, must_change = 0 WHERE id = ?").bind(await hashPassword(b.password), me.id),
      DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(me.id),
    ]);
    return json({ ok: true }, 200, { "set-cookie": await startSession(env, me.id) });
  }

  if (path === "/api/auth/users") {
    if (me.role !== "admin") return json({ error: "Only the admin can add users." }, 403);
    const email = normEmail(b.email);
    if (!emailOk(email)) return json({ error: "Enter a valid email." }, 400);
    const problem = passwordProblem(b.password);
    if (problem) return json({ error: `Temporary password: ${problem}` }, 400);
    const exists = await DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (exists) return json({ error: "That email already has an account." }, 409);
    await DB.prepare("INSERT INTO users (email, pass, role, must_change, created) VALUES (?, ?, 'user', 1, ?)")
      .bind(email, await hashPassword(b.password), now())
      .run();
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}
