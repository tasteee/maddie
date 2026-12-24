// Maddie API — Cloudflare Worker
// Frontend: https://tasteee-maddie.pages.dev (Cloudflare Pages)
//           https://tasteee.github.io/maddie (transition / fallback)
// Auth (lexicon pattern, Option B): server-side Google OAuth
//   GET /auth/google    -> redirect to Google sign-in
//   GET /auth/callback  -> exchange code, mint a session token, redirect back
//   GET /me             -> current player from the session token
// The game sends the session token as `Authorization: Bearer <session_token>`.
// A raw Google ID token is also accepted as a Bearer token (fallback).
// Storage: D1 binding named DB, table `projects`, many rows per Google user (`sub`)
//
// Required Worker variable:
//   GOOGLE_CLIENT_ID      (public OAuth Client ID)
// Required Worker secrets:
//   GOOGLE_CLIENT_SECRET  (from Google Cloud Console, never in GitHub Pages code)
//   SESSION_SECRET        (long random string, signs session tokens)

const ALLOWED_ORIGINS = new Set([
  "https://tasteee-maddie.pages.dev",
  "https://tasteee.github.io",
  "http://localhost:5173",
  "http://localhost:3000",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:3000",
]);

// Cloudflare Pages preview deployments for this project only,
// e.g. https://a1b2c3d4.tasteee-maddie.pages.dev
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "https:" && /^[a-z0-9-]+\.tasteee-maddie\.pages\.dev$/.test(u.hostname);
  } catch {
    return false;
  }
}

const MAX_PROJECT_BYTES = 1_000_000; // 1 MB of JSON per project; raise only after checking D1 row limits

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

function base64UrlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function decodeJsonSegment(segment) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
}

let jwksCache = { keys: null, fetchedAt: 0 };

async function googleKeys() {
  const now = Date.now();
  if (jwksCache.keys && now - jwksCache.fetchedAt < 60 * 60 * 1000) {
    return jwksCache.keys;
  }
  const res = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!res.ok) throw new Error("Could not fetch Google signing keys");
  const { keys } = await res.json();
  jwksCache = { keys, fetchedAt: now };
  return keys;
}

async function verifyGoogleIdToken(token, env) {
  if (!env.GOOGLE_CLIENT_ID) throw new Error("GOOGLE_CLIENT_ID is not set on the Worker");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  const [headerSeg, payloadSeg, signatureSeg] = parts;
  const header = decodeJsonSegment(headerSeg);
  const payload = decodeJsonSegment(payloadSeg);

  if (header.alg !== "RS256") throw new Error("Unexpected token algorithm");
  if (payload.aud !== env.GOOGLE_CLIENT_ID) throw new Error("Token audience mismatch");
  if (payload.iss !== "accounts.google.com" && payload.iss !== "https://accounts.google.com") {
    throw new Error("Token issuer mismatch");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= nowSec) throw new Error("Token expired");
  if (!payload.sub) throw new Error("Token has no subject");

  const keys = await googleKeys();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("Unknown Google signing key");

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlToBytes(signatureSeg),
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`)
  );
  if (!ok) throw new Error("Token signature invalid");
  return payload; // { sub, email, name, picture, ... }
}


const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const DEFAULT_RETURN_TO = "https://tasteee-maddie.pages.dev/";

function bytesToBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJsonSegment(obj) {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

async function hmacKey(env) {
  if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET is not set on the Worker");
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signHs256(payload, env) {
  const headerSeg = encodeJsonSegment({ alg: "HS256", typ: "JWT" });
  const payloadSeg = encodeJsonSegment(payload);
  const key = await hmacKey(env);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`)
  );
  return `${headerSeg}.${payloadSeg}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

async function verifySessionToken(token, env, requireSubject = true) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed session token");
  const [headerSeg, payloadSeg, signatureSeg] = parts;
  const header = decodeJsonSegment(headerSeg);
  if (header.alg !== "HS256") throw new Error("Not a session token");
  const key = await hmacKey(env);
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlToBytes(signatureSeg),
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`)
  );
  if (!ok) throw new Error("Session signature invalid");
  const payload = decodeJsonSegment(payloadSeg);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= nowSec) throw new Error("Session expired");
  if (requireSubject && !payload.sub) throw new Error("Session has no subject");
  return payload;
}

async function authenticate(token, env) {
  // Session tokens are HS256; Google ID tokens are RS256.
  try {
    const header = decodeJsonSegment(token.split(".")[0]);
    if (header.alg === "HS256") return await verifySessionToken(token, env);
  } catch (err) {
    if (err.message !== "Not a session token") throw err;
  }
  return verifyGoogleIdToken(token, env);
}

function safeReturnTo(value) {
  if (!value) return DEFAULT_RETURN_TO;
  try {
    const u = new URL(value);
    if (isAllowedOrigin(u.origin)) return u.toString();
  } catch {}
  return DEFAULT_RETURN_TO;
}

async function handleAuthGoogle(request, env) {
  const url = new URL(request.url);
  const returnTo = safeReturnTo(url.searchParams.get("return_to"));
  const state = await signHs256(
    {
      returnTo,
      nonce: crypto.randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    env
  );
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return Response.redirect(
    `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
    302
  );
}

async function handleAuthCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  let statePayload = null;
  try {
    if (state) statePayload = await verifySessionToken(state, env, false);
  } catch {}
  // Google sends no code when the user cancels. Take them back to the app, still signed out.
  if (!code) return Response.redirect(safeReturnTo(statePayload?.returnTo), 302);
  if (!statePayload) return json(request, { error: "Invalid or expired state" }, 400);
  const returnTo = safeReturnTo(statePayload.returnTo);

  if (!env.GOOGLE_CLIENT_SECRET) {
    return json(request, { error: "GOOGLE_CLIENT_SECRET is not set on the Worker" }, 500);
  }
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${url.origin}/auth/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) {
    return json(request, { error: "Google token exchange failed" }, 502);
  }
  const tokens = await tokenRes.json();
  const user = await verifyGoogleIdToken(tokens.id_token, env);

  const nowSec = Math.floor(Date.now() / 1000);
  const session = await signHs256(
    {
      sub: user.sub,
      email: user.email || null,
      name: user.name || null,
      picture: user.picture || null,
      iat: nowSec,
      exp: nowSec + SESSION_TTL_SECONDS,
    },
    env
  );
  // Fragment, not query: fragments are not sent to servers or logged.
  return Response.redirect(`${returnTo}#session=${encodeURIComponent(session)}`, 302);
}

async function ensureTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS projects (
       google_sub TEXT NOT NULL,
       id TEXT NOT NULL,
       name TEXT NOT NULL,
       email TEXT,
       display_name TEXT,
       avatar_url TEXT,
       data_json TEXT NOT NULL,
       revision INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (google_sub, id)
     )`
  ).run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS projects_by_user_updated ON projects (google_sub, updated_at DESC)"
  ).run();
}

function cleanProjectId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  // Client-generated UUIDs (offline creation + localStorage migration).
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) ? id : null;
}

function cleanProjectName(value, fallback = "Untitled project") {
  if (typeof value !== "string") return fallback;
  const name = value.trim().slice(0, 200);
  return name || fallback;
}

function projectMeta(row) {
  return {
    id: row.id,
    name: row.name,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text.length > MAX_PROJECT_BYTES) return { error: "Project is too large", status: 413 };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { error: "Body must be JSON", status: 400 };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (url.pathname === "/health") {
      return json(request, { ok: true, service: "maddie-api" });
    }

    if (url.pathname === "/auth/google" && request.method === "GET") {
      return handleAuthGoogle(request, env);
    }

    if (url.pathname === "/auth/callback" && request.method === "GET") {
      return handleAuthCallback(request, env);
    }

    if (url.pathname === "/auth/logout" && request.method === "POST") {
      // Stateless sessions: the app discards its token.
      return json(request, { ok: true });
    }

    const auth = request.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) {
      return json(request, { error: "Missing session token" }, 401);
    }

    let user;
    try {
      user = await authenticate(auth.slice(7), env);
    } catch (err) {
      return json(request, { error: `Invalid session token: ${err.message}` }, 401);
    }

    if (url.pathname === "/me" && request.method === "GET") {
      return json(request, {
        id: user.sub,
        email: user.email || null,
        name: user.name || null,
        picture: user.picture || null,
      });
    }

    if (url.pathname === "/projects" || url.pathname.startsWith("/projects/")) {
      await ensureTable(env);

      if (url.pathname === "/projects" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT id, name, revision, created_at, updated_at
             FROM projects WHERE google_sub = ?
             ORDER BY updated_at DESC`
        )
          .bind(user.sub)
          .all();
        return json(request, { projects: (results || []).map(projectMeta) });
      }

      if (url.pathname === "/projects" && request.method === "POST") {
        const { body, error, status } = await readJsonBody(request);
        if (error) return json(request, { error }, status);
        const id = cleanProjectId(body?.id) || crypto.randomUUID();
        if (!body || typeof body.data !== "object" || body.data === null) {
          return json(request, { error: 'Body must be { "id"?: string, "name"?: string, "data": { ... } }' }, 400);
        }
        const existing = await env.DB.prepare(
          "SELECT id FROM projects WHERE google_sub = ? AND id = ?"
        )
          .bind(user.sub, id)
          .first();
        if (existing) return json(request, { error: "Project already exists", id }, 409);
        const now = new Date().toISOString();
        const name = cleanProjectName(body.name);
        await env.DB.prepare(
          `INSERT INTO projects (google_sub, id, name, email, display_name, avatar_url, data_json, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
          .bind(user.sub, id, name, user.email || null, user.name || null, user.picture || null, JSON.stringify(body.data), now, now)
          .run();
        return json(request, { ok: true, project: { id, name, revision: 1, createdAt: now, updatedAt: now } }, 201);
      }

      const match = url.pathname.match(/^\/projects\/([^/]+)$/);
      if (match) {
        const id = cleanProjectId(decodeURIComponent(match[1]));
        if (!id) return json(request, { error: "Invalid project id" }, 400);

        if (request.method === "GET") {
          const row = await env.DB.prepare(
            "SELECT id, name, data_json, revision, created_at, updated_at FROM projects WHERE google_sub = ? AND id = ?"
          )
            .bind(user.sub, id)
            .first();
          if (!row) return json(request, { error: "Project not found" }, 404);
          return json(request, { project: { ...projectMeta(row), data: JSON.parse(row.data_json) } });
        }

        if (request.method === "PUT") {
          const { body, error, status } = await readJsonBody(request);
          if (error) return json(request, { error }, status);
          if (!body || typeof body.data !== "object" || body.data === null) {
            return json(request, { error: 'Body must be { "name"?: string, "data": { ... }, "baseRevision"?: number }' }, 400);
          }
          const row = await env.DB.prepare(
            "SELECT id, name, revision, created_at, updated_at FROM projects WHERE google_sub = ? AND id = ?"
          )
            .bind(user.sub, id)
            .first();
          const now = new Date().toISOString();
          const name = cleanProjectName(body.name, row?.name || "Untitled project");
          if (!row) {
            await env.DB.prepare(
              `INSERT INTO projects (google_sub, id, name, email, display_name, avatar_url, data_json, revision, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
            )
              .bind(user.sub, id, name, user.email || null, user.name || null, user.picture || null, JSON.stringify(body.data), now, now)
              .run();
            return json(request, { ok: true, project: { id, name, revision: 1, createdAt: now, updatedAt: now } }, 201);
          }
          if (typeof body.baseRevision === "number" && body.baseRevision !== row.revision) {
            return json(request, {
              error: "Project changed on another device",
              project: projectMeta(row),
            }, 409);
          }
          const revision = row.revision + 1;
          await env.DB.prepare(
            `UPDATE projects
                SET name = ?, email = ?, display_name = ?, avatar_url = ?,
                    data_json = ?, revision = ?, updated_at = ?
              WHERE google_sub = ? AND id = ?`
          )
            .bind(name, user.email || null, user.name || null, user.picture || null, JSON.stringify(body.data), revision, now, user.sub, id)
            .run();
          return json(request, { ok: true, project: { id, name, revision, createdAt: row.created_at, updatedAt: now } });
        }

        if (request.method === "PATCH") {
          // Rename only. Does not bump revision, so a pending autosave
          // PUT with the old baseRevision does not 409 (Elsewhere lesson).
          const { body, error, status } = await readJsonBody(request);
          if (error) return json(request, { error }, status);
          const row = await env.DB.prepare(
            "SELECT id, name, revision, created_at, updated_at FROM projects WHERE google_sub = ? AND id = ?"
          )
            .bind(user.sub, id)
            .first();
          if (!row) return json(request, { error: "Project not found" }, 404);
          const name = cleanProjectName(body?.name, row.name);
          await env.DB.prepare(
            "UPDATE projects SET name = ? WHERE google_sub = ? AND id = ?"
          )
            .bind(name, user.sub, id)
            .run();
          return json(request, { ok: true, project: { ...projectMeta(row), name } });
        }

        if (request.method === "DELETE") {
          await env.DB.prepare("DELETE FROM projects WHERE google_sub = ? AND id = ?")
            .bind(user.sub, id)
            .run();
          return json(request, { ok: true });
        }
      }
    }

    return json(request, { error: "Not found" }, 404);
  },
};
