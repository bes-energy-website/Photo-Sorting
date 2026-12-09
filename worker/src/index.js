/**
 * Photo Organizer – Cloudflare Worker backend
 *
 * Routes
 *   GET    /api/health                      liveness check
 *   GET    /api/config                      public config for the frontend (Google client ID, flags)
 *   POST   /api/score                       Claude scoring of up to 8 small photos
 *   POST   /api/caption                     Claude captions + hashtags (kind: post | story | reel)
 *   POST   /api/gphotos/sessions            create a Google Photos Picker session
 *   GET    /api/gphotos/sessions/:id        poll a Picker session
 *   DELETE /api/gphotos/sessions/:id        delete a Picker session
 *   GET    /api/gphotos/media-items         list picked media items (?sessionId=&pageToken=)
 *   GET    /api/gphotos/file                stream a picked photo (?u=<baseUrl>&s=<size>)
 *   /api/auth/*                              sign-in, sign-out, passwords (see access.js)
 *   GET    /api/me                          the signed-in user
 *   GET    /api/library/list                list the user's saved files (?prefix=&cursor=)
 *   GET    /api/library/file?path=          download one saved file
 *   PUT    /api/library/file?path=          save one file (body = file bytes)
 *   DELETE /api/library/file?path=          delete one saved file
 *
 * Deployment: one Worker serves the static site (public/, via the ASSETS binding) and
 * /api/*. Sign-in is the app's own email + password (worker/src/access.js, users in D1);
 * every page except /login/ and every /api/* call needs a signed-in session.
 *
 * Secrets / variables (set in the Cloudflare dashboard or with `wrangler secret put`):
 *   ANTHROPIC_API_KEY   (secret, optional)  Claude API key; without it the Workers AI binding (AI) is used
 *   GOOGLE_CLIENT_ID    (var, required for Google Photos) OAuth 2.0 Web client ID
 *   SETUP_KEY           (secret, required)  creates the first account and resets forgotten passwords
 *   ALLOWED_ORIGINS     (var, optional)     extra origins allowed to call /api (CORS)
 *   APP_ACCESS_CODE     (secret, optional)  if set, the frontend must send it as X-Access-Code
 *   CLAUDE_MODEL_SCORE  (var, optional)     default claude-haiku-5-5
 *   CLAUDE_MODEL_CAPTION(var, optional)     default claude-sonnet-5-5
 * Bindings:
 *   DB                  (D1, required)      users and sessions
 *   AI                  (Workers AI)        fallback scoring/captions when there is no ANTHROPIC_API_KEY
 *   SCORE_CACHE         (KV, optional)      server-side score cache so no photo is scored twice
 *   LIBRARY             (R2, required for "My library") saved photos, per user
 */

import { currentUser, authRoute } from "./access.js";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const PICKER_API = "https://photospicker.googleapis.com/v1";

const DEFAULT_SCORE_MODEL = "claude-haiku-5-5";
const DEFAULT_CAPTION_MODEL = "claude-sonnet-5-5";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_SCORE_BATCH = 8;
const MAX_CAPTION_BATCH = 10; // a reel caption may look at up to 10 frames
const MAX_IMAGE_B64 = 900 * 1024; // ~650 KB JPEG per image; the frontend sends ~512 px images
const SCORE_CACHE_VERSION = "v1";
const ID_RE = /^[A-Za-z0-9:_\-]{1,100}$/;

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }
    if (!cors) return json({ error: "Origin not allowed" }, 403, {});

    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "");

      if (path === "/api/health") return json({ ok: true }, 200, cors);

      // Block cross-site state changes (cookie-based sign-in): a browser always sends Origin on these.
      const origin = request.headers.get("Origin");
      if (request.method !== "GET" && request.method !== "HEAD" && origin && origin !== url.origin) {
        return json({ error: "Cross-site request blocked" }, 403, cors);
      }

      if (path.startsWith("/api/auth/")) return await authRoute(request, env, path);

      const user = await currentUser(request, env);
      const email = user?.email || "";

      // Pages: everything except /login/ needs a signed-in user.
      if (!path.startsWith("/api/")) {
        const isLogin = path === "/login" || path.startsWith("/login/");
        if (!user && !isLogin) {
          const next = encodeURIComponent(url.pathname + url.search);
          return Response.redirect(`${url.origin}/login/?next=${next}`, 302);
        }
        if (user && isLogin && !user.mustChange) return Response.redirect(`${url.origin}/`, 302);
        return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
      }
      if (!user) return json({ error: "Not logged in" }, 401, cors);

      if (path === "/api/me") {
        return json({ email: user.email, role: user.role, mustChange: user.mustChange, library: Boolean(env.LIBRARY) }, 200, cors);
      }
      if (path.startsWith("/api/library/")) return await handleLibrary(request, env, url, path, cors, email);
      if (path === "/api/config" && request.method === "GET") {
        return json(
          {
            googleClientId: env.GOOGLE_CLIENT_ID || "",
            requiresAccessCode: Boolean(env.APP_ACCESS_CODE),
            aiConfigured: Boolean(aiProvider(env)),
            aiProvider: aiProvider(env),
          },
          200,
          cors
        );
      }

      // Everything below is protected by the optional access code.
      if (!checkAccessCode(request, env)) {
        return json({ error: "Invalid or missing access code" }, 401, cors);
      }

      if (path === "/api/score" && request.method === "POST") return await handleScore(request, env, ctx, cors);
      if (path === "/api/caption" && request.method === "POST") return await handleCaption(request, env, cors);
      if (path.startsWith("/api/gphotos/")) return await handleGooglePhotos(request, url, path, cors);

      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      return json({ error: err.message || "Server error" }, status, cors);
    }
  },
};

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const base = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, authorization, x-access-code",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (!origin) return base; // same-origin or non-browser request
  if (allowed.length === 0 || allowed.includes("*") || allowed.includes(origin)) {
    return { ...base, "Access-Control-Allow-Origin": origin };
  }
  return null;
}

function checkAccessCode(request, env) {
  const expected = env.APP_ACCESS_CODE;
  if (!expected) return true;
  const given = request.headers.get("x-access-code") || "";
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

async function readJsonBody(request) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY_BYTES) throw new HttpError(413, "Request too large");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "Request too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

function validateImages(photos, max) {
  if (!Array.isArray(photos) || photos.length === 0) throw new HttpError(400, "photos[] required");
  if (photos.length > max) throw new HttpError(400, `At most ${max} photos per request`);
  for (const p of photos) {
    if (!p || typeof p.id !== "string" || !ID_RE.test(p.id)) throw new HttpError(400, "Invalid photo id");
    if (typeof p.image !== "string" || p.image.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=]+$/.test(p.image)) {
      throw new HttpError(400, `Invalid or oversized image for ${p.id}`);
    }
  }
}

async function callClaude(env, { model, system, content, tool, maxTokens }) {
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(500, "ANTHROPIC_API_KEY is not configured on the Worker");
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      tools: [tool],
      tool_choice: { type: "tool", name: tool.name },
      messages: [{ role: "user", content }],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const status = res.status === 429 || res.status === 529 ? 503 : 502;
    throw new HttpError(status, `Claude API error ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  const block = (data.content || []).find((b) => b.type === "tool_use" && b.name === tool.name);
  if (!block) throw new HttpError(502, "Claude returned no structured result");
  return block.input;
}

/* ------------------------------------------------------------------ */
/* AI provider: Claude when ANTHROPIC_API_KEY is set, otherwise        */
/* Cloudflare Workers AI (binding AI, no key, free daily allowance).   */
/* ------------------------------------------------------------------ */

const WORKERS_AI_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";

function aiProvider(env) {
  if (env.ANTHROPIC_API_KEY) return "claude";
  if (env.AI) return "workers-ai";
  return null;
}

/** Pull a JSON object out of a Workers AI response (object, JSON string, or text containing JSON). */
function parseAiJson(res) {
  const r = res?.response ?? res;
  if (r && typeof r === "object") return r;
  const text = String(r || "");
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        /* fall through */
      }
    }
  }
  return null;
}

/** One Workers AI vision call: system prompt + images + text, JSON output following `schema`. */
async function workersAiJson(env, { system, images, text, schema, maxTokens = 400 }) {
  const content = [
    ...images.map((b64) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } })),
    { type: "text", text: `${text}\nReply with JSON only.` },
  ];
  let res;
  try {
    res = await env.AI.run(WORKERS_AI_MODEL, {
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
      guided_json: schema,
      max_tokens: maxTokens,
      temperature: 0.2,
    });
  } catch (err) {
    throw new HttpError(502, `Cloudflare AI error: ${String(err?.message || err).slice(0, 200)}`);
  }
  const out = parseAiJson(res);
  if (!out) throw new HttpError(502, "Cloudflare AI returned no usable result");
  return out;
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

/* ------------------------------------------------------------------ */
/* /api/library – each user's saved photos in R2                       */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/;
// Year/Month/Format/... paths produced by the frontend, e.g. "2024/07 - July/Posts/x_4x5.jpg"
const LIB_PATH_RE = /^(?!.*\.\.)[A-Za-z0-9 _\-()./]{1,300}$/;
const LIB_TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8" };
const MAX_LIB_FILE = 25 * 1024 * 1024;

async function handleLibrary(request, env, url, path, cors, email) {
  if (!env.LIBRARY) throw new HttpError(500, "R2 bucket binding LIBRARY is not configured");
  if (!email || !EMAIL_RE.test(email)) throw new HttpError(401, "Not logged in");
  const root = `users/${email}/`;

  if (path === "/api/library/list" && request.method === "GET") {
    const prefix = url.searchParams.get("prefix") || "";
    if (prefix && !LIB_PATH_RE.test(prefix)) throw new HttpError(400, "Invalid prefix");
    const cursor = url.searchParams.get("cursor") || undefined;
    const res = await env.LIBRARY.list({ prefix: root + prefix, cursor, limit: 1000 });
    return json(
      {
        files: res.objects.map((o) => ({ path: o.key.slice(root.length), size: o.size, uploaded: o.uploaded })),
        cursor: res.truncated ? res.cursor : null,
      },
      200,
      cors
    );
  }

  if (path === "/api/library/file") {
    const rel = url.searchParams.get("path") || "";
    if (!LIB_PATH_RE.test(rel) || rel.startsWith("/")) throw new HttpError(400, "Invalid path");
    const ext = (rel.split(".").pop() || "").toLowerCase();
    const key = root + rel;

    if (request.method === "GET") {
      const obj = await env.LIBRARY.get(key);
      if (!obj) throw new HttpError(404, "Not found");
      return new Response(obj.body, {
        status: 200,
        headers: { ...cors, "content-type": LIB_TYPES[ext] || "application/octet-stream", "cache-control": "private, max-age=3600", etag: obj.httpEtag },
      });
    }
    if (request.method === "PUT") {
      if (!LIB_TYPES[ext]) throw new HttpError(400, "Only .jpg, .txt, .csv and .json files can be saved");
      const len = Number(request.headers.get("content-length") || 0);
      if (len > MAX_LIB_FILE) throw new HttpError(413, "File too large");
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_LIB_FILE) throw new HttpError(413, "File too large");
      await env.LIBRARY.put(key, body, { httpMetadata: { contentType: LIB_TYPES[ext] } });
      return json({ ok: true, path: rel, size: body.byteLength }, 200, cors);
    }
    if (request.method === "DELETE") {
      await env.LIBRARY.delete(key);
      return json({ ok: true }, 200, cors);
    }
  }
  throw new HttpError(404, "Not found");
}

/* ------------------------------------------------------------------ */
/* /api/score                                                         */
/* ------------------------------------------------------------------ */

const SCORE_TOOL = {
  name: "record_scores",
  description: "Record an Instagram suitability assessment for every photo provided.",
  input_schema: {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "The photo id exactly as given." },
            composition: { type: "integer", minimum: 1, maximum: 10 },
            lighting: { type: "integer", minimum: 1, maximum: 10 },
            subject: { type: "integer", minimum: 1, maximum: 10 },
            appeal: { type: "integer", minimum: 1, maximum: 10 },
            score: { type: "integer", minimum: 1, maximum: 10, description: "Overall Instagram suitability." },
            exclude: { type: "boolean", description: "True if the photo must never be posted." },
            exclude_reason: {
              type: "string",
              enum: ["none", "receipt", "document", "screenshot", "private", "other"],
            },
            note: { type: "string", description: "Max 12 words describing the photo." },
          },
          required: ["id", "composition", "lighting", "subject", "appeal", "score", "exclude", "exclude_reason", "note"],
        },
      },
    },
    required: ["results"],
  },
};

const SCORE_SYSTEM = `You are a photo editor choosing images for a personal Instagram feed.
For each photo, rate 1-10 on: composition (framing, balance, horizon, clutter), lighting (exposure, colour, mood), subject (clear, interesting focal point), appeal (would people stop scrolling).
"score" is your overall Instagram suitability rating (1 = never post, 10 = feed highlight). Use the full range and be discerning: ordinary snapshots are 3-5.
Set exclude=true and the matching exclude_reason for: receipts, invoices, documents, forms, whiteboards, notes, screenshots or screen photos ("screenshot"), ID cards, bank or medical information, photos showing addresses or other personal data, nudity or intimate moments, and children in a state of undress ("private"). Use "other" for accidental shots (pocket photos, floor, finger over lens). Otherwise exclude=false, exclude_reason="none".
Return exactly one result per photo id given.`;

async function handleScore(request, env, ctx, cors) {
  const body = await readJsonBody(request);
  validateImages(body.photos, MAX_SCORE_BATCH);
  const photos = body.photos;
  const results = {};

  // 1. Server-side cache
  const provider = aiProvider(env);
  if (!provider) throw new HttpError(500, "No AI configured: add ANTHROPIC_API_KEY or the Workers AI binding");
  const cacheKey = (id) => `score:${SCORE_CACHE_VERSION}:${provider === "claude" ? "" : "wai:"}${id}`;
  const kv = env.SCORE_CACHE;
  if (kv) {
    await Promise.all(
      photos.map(async (p) => {
        const hit = await kv.get(cacheKey(p.id), "json");
        if (hit) results[p.id] = { ...hit, cached: true };
      })
    );
  }
  const todo = photos.filter((p) => !results[p.id]);

  const clean = (r) => {
    const reasons = SCORE_TOOL.input_schema.properties.results.items.properties.exclude_reason.enum;
    const c = {
      composition: clampInt(r.composition, 1, 10),
      lighting: clampInt(r.lighting, 1, 10),
      subject: clampInt(r.subject, 1, 10),
      appeal: clampInt(r.appeal, 1, 10),
      score: clampInt(r.score, 1, 10),
      exclude: Boolean(r.exclude),
      excludeReason: reasons.includes(r.exclude_reason) ? r.exclude_reason : "other",
      note: String(r.note || "").slice(0, 120),
      provider,
    };
    if (!c.exclude) c.excludeReason = "none";
    return c;
  };

  // 2a. Cloudflare Workers AI: one photo per call (parallel), JSON guided by the same schema.
  if (todo.length && provider === "workers-ai") {
    const itemSchema = SCORE_TOOL.input_schema.properties.results.items;
    const schema = { ...itemSchema, required: itemSchema.required.filter((k) => k !== "id"), properties: { ...itemSchema.properties } };
    delete schema.properties.id;
    await Promise.all(
      todo.map(async (p) => {
        try {
          const r = await workersAiJson(env, {
            system: SCORE_SYSTEM.replace("Return exactly one result per photo id given.", "Assess the single photo given."),
            images: [p.image],
            text: "Assess this photo for Instagram.",
            schema,
            maxTokens: 300,
          });
          results[p.id] = clean(r);
          if (kv) ctx.waitUntil(kv.put(cacheKey(p.id), JSON.stringify(results[p.id])));
        } catch (err) {
          console.warn("workers-ai score failed", p.id, err.message);
        }
      })
    );
  }

  // 2b. Claude for the rest
  if (todo.length && provider === "claude") {
    const content = [];
    todo.forEach((p) => {
      content.push({ type: "text", text: `Photo id: ${p.id}` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: p.image } });
    });
    content.push({ type: "text", text: `Assess all ${todo.length} photos above and call record_scores.` });

    const out = await callClaude(env, {
      model: env.CLAUDE_MODEL_SCORE || DEFAULT_SCORE_MODEL,
      system: SCORE_SYSTEM,
      content,
      tool: SCORE_TOOL,
      maxTokens: 300 + 160 * todo.length,
    });

    const wanted = new Set(todo.map((p) => p.id));
    for (const r of out.results || []) {
      if (!r || !wanted.has(r.id)) continue;
      results[r.id] = clean(r);
      if (kv) ctx.waitUntil(kv.put(cacheKey(r.id), JSON.stringify(results[r.id])));
    }
  }

  // Any id Claude skipped is reported as missing so the client can retry it.
  const missing = photos.filter((p) => !results[p.id]).map((p) => p.id);
  return json({ results, missing }, 200, cors);
}

/* ------------------------------------------------------------------ */
/* /api/caption                                                       */
/* ------------------------------------------------------------------ */

const CAPTION_TOOL = {
  name: "record_captions",
  description: "Record one Instagram caption and its hashtags for every photo provided.",
  input_schema: {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            caption: { type: "string", description: "Caption text without hashtags." },
            hashtags: { type: "array", items: { type: "string" }, description: "Hashtags, each starting with #." },
          },
          required: ["id", "caption", "hashtags"],
        },
      },
    },
    required: ["results"],
  },
};

async function handleCaption(request, env, cors) {
  const body = await readJsonBody(request);
  validateImages(body.photos, MAX_CAPTION_BATCH);
  const style = body.style || {};
  const tone = String(style.tone || "warm, natural and concise").slice(0, 120);
  const hashtagCount = clampInt(style.hashtagCount ?? 8, 0, 30);
  const language = String(style.language || "English").slice(0, 40);
  const emoji = style.emoji === false ? "Do not use emoji." : "At most one or two emoji, only where natural.";
  const accountNote = String(style.accountNote || "").slice(0, 400);
  const always = String(style.alwaysHashtags || "")
    .split(/[\s,]+/)
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => (h.startsWith("#") ? h : `#${h}`))
    .slice(0, 10);

  // kind: "post" (one caption per photo), "story" (short text line per photo),
  // "reel" (all photos are frames of ONE reel; one caption returned under reelId).
  const kind = ["post", "story", "reel"].includes(body.kind) ? body.kind : "post";
  const reelId = kind === "reel" ? String(body.reelId || "") : "";
  if (kind === "reel" && !ID_RE.test(reelId)) throw new HttpError(400, "reelId required for kind=reel");
  const tagCount = kind === "story" ? Math.min(hashtagCount, 3) : hashtagCount;

  const formatRules = {
    post: `Format: Instagram feed post. Caption: 1-2 short sentences (max 220 characters), specific to what is visible in the photo.`,
    story: `Format: Instagram Story. Caption: one short text line to overlay on the story (max 60 characters).`,
    reel: `Format: Instagram Reel built from the photos below, shown in order as a slideshow. Write ONE caption for the whole reel (1-2 short sentences, max 220 characters) that ties the moments together.`,
  }[kind];

  const system = `You write Instagram captions for a personal account.
Tone: ${tone}. Language: ${language}. ${emoji}
${formatRules}
No clichés like "living my best life"; no questions to the audience unless natural.
Never invent facts: do not name places, people, events or brands unless they are unmistakable in the image or given in the context. Use the month and year only as light context.
Hashtags: exactly ${tagCount} relevant hashtags${kind === "reel" ? " for the reel" : " per photo"}, mixing broad and specific tags, lowercase, no spaces, no banned or spammy tags.${
    accountNote ? `\nAbout the account: ${accountNote}` : ""
  }
${kind === "reel" ? `Return exactly one result with id "${reelId}".` : "Return exactly one result per photo id given."}`;

  const content = [];
  for (const p of body.photos) {
    const ctxBits = [];
    if (p.date) ctxBits.push(`taken ${String(p.date).slice(0, 40)}`);
    if (p.note) ctxBits.push(`editor note: ${String(p.note).slice(0, 200)}`);
    if (p.previous && kind !== "reel") ctxBits.push(`write something different from: "${String(p.previous).slice(0, 300)}"`);
    content.push({ type: "text", text: `Photo id: ${p.id}${ctxBits.length ? ` (${ctxBits.join("; ")})` : ""}` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: p.image } });
  }
  if (kind === "reel" && body.previous) {
    content.push({ type: "text", text: `Write something different from: "${String(body.previous).slice(0, 300)}"` });
  }
  content.push({
    type: "text",
    text:
      kind === "reel"
        ? `Write one reel caption for these ${body.photos.length} frames (id "${reelId}") and call record_captions.`
        : `Write captions for all ${body.photos.length} photos and call record_captions.`,
  });

  const provider = aiProvider(env);
  if (!provider) throw new HttpError(500, "No AI configured: add ANTHROPIC_API_KEY or the Workers AI binding");
  let out;
  if (provider === "claude") {
    out = await callClaude(env, {
      model: env.CLAUDE_MODEL_CAPTION || DEFAULT_CAPTION_MODEL,
      system,
      content,
      tool: CAPTION_TOOL,
      maxTokens: kind === "reel" ? 600 : 300 + 260 * body.photos.length,
    });
  } else {
    // Cloudflare Workers AI: one call per photo (or one call per reel), same rules and schema.
    const one = {
      type: "object",
      properties: { caption: { type: "string" }, hashtags: { type: "array", items: { type: "string" } } },
      required: ["caption", "hashtags"],
    };
    const sys = system.replace(/Return exactly one result[^\n]*/, "Return the caption and hashtags.");
    const describe = (p) =>
      [p.date ? `taken ${String(p.date).slice(0, 40)}` : "", p.previous ? `write something different from: "${String(p.previous).slice(0, 300)}"` : ""]
        .filter(Boolean)
        .join("; ");
    out = { results: [] };
    if (kind === "reel") {
      const frames = body.photos.slice(0, 4).map((p) => p.image);
      const text = `These are ${body.photos.length} frames of one reel${body.previous ? `; write something different from: "${String(body.previous).slice(0, 300)}"` : ""}. Write the reel caption.`;
      let r;
      try {
        r = await workersAiJson(env, { system: sys, images: frames, text, schema: one });
      } catch {
        r = await workersAiJson(env, { system: sys, images: frames.slice(0, 1), text, schema: one }); // single-image fallback
      }
      out.results.push({ id: reelId, ...r });
    } else {
      await Promise.all(
        body.photos.map(async (p) => {
          try {
            const extra = describe(p);
            const r = await workersAiJson(env, {
              system: sys,
              images: [p.image],
              text: `Write the ${kind === "story" ? "story text" : "caption"} for this photo${extra ? ` (${extra})` : ""}.`,
              schema: one,
            });
            out.results.push({ id: p.id, ...r });
          } catch (err) {
            console.warn("workers-ai caption failed", p.id, err.message);
          }
        })
      );
    }
  }

  const wanted = new Set(kind === "reel" ? [reelId] : body.photos.map((p) => p.id));
  const results = {};
  for (const r of out.results || []) {
    if (!r || !wanted.has(r.id)) continue;
    const tags = (Array.isArray(r.hashtags) ? r.hashtags : [])
      .map((h) => String(h).trim().replace(/\s+/g, ""))
      .filter(Boolean)
      .map((h) => (h.startsWith("#") ? h : `#${h}`).toLowerCase());
    const merged = [...new Set([...always.map((h) => h.toLowerCase()), ...tags])];
    results[r.id] = { caption: String(r.caption || "").trim().slice(0, 600), hashtags: merged.slice(0, 30) };
  }
  const missing = [...wanted].filter((id) => !results[id]);
  return json({ results, missing }, 200, cors);
}

/* ------------------------------------------------------------------ */
/* Google Photos Picker API proxy                                     */
/* The browser obtains a user access token with Google Identity       */
/* Services; the Worker only relays it and never stores it.           */
/* ------------------------------------------------------------------ */

async function handleGooglePhotos(request, url, path, cors) {
  const auth = request.headers.get("authorization") || "";
  if (!/^Bearer [A-Za-z0-9._\-~+/]+=*$/.test(auth)) throw new HttpError(401, "Missing Google access token");
  const gHeaders = { Authorization: auth };

  const relay = async (res) => {
    const text = await res.text();
    return new Response(text || "{}", {
      status: res.status,
      headers: { ...cors, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  };

  if (path === "/api/gphotos/sessions" && request.method === "POST") {
    const res = await fetch(`${PICKER_API}/sessions`, {
      method: "POST",
      headers: { ...gHeaders, "content-type": "application/json" },
      body: JSON.stringify({ pickingConfig: { maxItemCount: "2000" } }), // Google's maximum per pick; press Done before the session deadline
    });
    return relay(res);
  }

  const sessionMatch = path.match(/^\/api\/gphotos\/sessions\/([A-Za-z0-9_\-]{1,200})$/);
  if (sessionMatch) {
    const id = sessionMatch[1];
    if (request.method === "GET") return relay(await fetch(`${PICKER_API}/sessions/${id}`, { headers: gHeaders }));
    if (request.method === "DELETE") {
      return relay(await fetch(`${PICKER_API}/sessions/${id}`, { method: "DELETE", headers: gHeaders }));
    }
  }

  if (path === "/api/gphotos/media-items" && request.method === "GET") {
    const sessionId = url.searchParams.get("sessionId") || "";
    const pageToken = url.searchParams.get("pageToken") || "";
    if (!/^[A-Za-z0-9_\-]{1,200}$/.test(sessionId)) throw new HttpError(400, "Invalid sessionId");
    const q = new URLSearchParams({ sessionId, pageSize: "100" });
    if (pageToken) q.set("pageToken", pageToken);
    return relay(await fetch(`${PICKER_API}/mediaItems?${q}`, { headers: gHeaders }));
  }

  if (path === "/api/gphotos/file" && request.method === "GET") {
    const base = url.searchParams.get("u") || "";
    const size = url.searchParams.get("s") || "w2560-h2560";
    let target;
    try {
      target = new URL(base);
    } catch {
      throw new HttpError(400, "Invalid media URL");
    }
    // Only Google's media hosts may be fetched – this is not an open proxy.
    if (target.protocol !== "https:" || !/(^|\.)googleusercontent\.com$/.test(target.hostname)) {
      throw new HttpError(400, "Media URL host not allowed");
    }
    if (!/^(d|w\d{2,4}-h\d{2,4}(-c)?)$/.test(size)) throw new HttpError(400, "Invalid size");
    const res = await fetch(`${target.toString()}=${size}`, { headers: gHeaders });
    if (!res.ok) throw new HttpError(res.status, `Google media fetch failed (${res.status})`);
    return new Response(res.body, {
      status: 200,
      headers: {
        ...cors,
        "content-type": res.headers.get("content-type") || "image/jpeg",
        "cache-control": "private, no-store",
      },
    });
  }

  throw new HttpError(404, "Not found");
}
