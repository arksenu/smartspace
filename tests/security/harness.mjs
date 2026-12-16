import http from "node:http";
import { randomUUID } from "node:crypto";

/**
 * In-process stand-in for the Supabase services this app calls, plus the
 * OpenAI embeddings HTTP API the official SDK posts to.
 *
 * Query shape follows @supabase/postgrest-js  (PostgrestQueryBuilder /
 * PostgrestFilterBuilder / PostgrestTransformBuilder) as shipped in this
 * repo. Row visibility follows supabase/migrations/001_initial_schema.sql
 * and storage folder checks follow 002_storage_bucket_policies.sql.
 * Embedding responses follow openai/resources/embeddings.js for openai@6.8.1:
 * a POST /v1/embeddings body is decoded from base64 float32 when the caller
 * does not set encoding_format.
 *
 * The stand-in does not add a unique constraint, a quota, or a lock.
 */

const SERVICE_ROLE_KEY = "placeholder-service-role";
const ANON_KEY = "placeholder-anon-key";

const tables = {
  profiles: [],
  documents: [],
  document_chunks: [],
  conversations: [],
  messages: [],
  eval_logs: [],
};

const files = new Map();
const users = new Map();

const OWNER_COLUMN = {
  profiles: "id",
  documents: "user_id",
  document_chunks: "user_id",
  conversations: "user_id",
  messages: "user_id",
  eval_logs: "user_id",
};

const UPDATE_ALLOWED = new Set([
  "profiles",
  "documents",
  "conversations",
]);

export const embeddingGate = {
  hold: false,
  calls: [],
  waiters: [],
  reset() {
    this.calls = [];
    this.releaseAll();
  },
  releaseAll() {
    const pending = this.waiters.splice(0);
    for (const resume of pending) resume();
  },
};

let server;
let supabaseUrl = "";
let storageKey = "";
const originalFetch = globalThis.fetch;

function jwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.placeholder-signature`;
}

function readJwt(token) {
  if (!token || token === SERVICE_ROLE_KEY || token === ANON_KEY) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function authContext(req) {
  const apiKey = req.headers["apikey"];
  const header = req.headers.authorization || "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (apiKey === SERVICE_ROLE_KEY || token === SERVICE_ROLE_KEY) {
    return { role: "service", userId: null };
  }
  const claims = readJwt(token);
  if (claims?.sub && users.has(claims.sub)) {
    return { role: "authenticated", userId: claims.sub };
  }
  return { role: "anon", userId: null };
}

function yieldToPeers() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function project(row, select) {
  if (!select || select === "*") return { ...row };
  const columns = select.split(",").filter(Boolean);
  const projected = {};
  for (const column of columns) projected[column] = row[column];
  return projected;
}

function compareValue(left, right) {
  if (left == null || right == null) return left == null && right == null;
  if (typeof left === "number" && /^-?\d+(\.\d+)?$/.test(right)) return left === Number(right);
  return String(left) === String(right);
}

function matchExpr(row, column, expr) {
  if (expr.startsWith("not.")) return !matchExpr(row, column, expr.slice(4));
  const dot = expr.indexOf(".");
  const op = expr.slice(0, dot);
  const raw = expr.slice(dot + 1);
  const value = row[column];
  switch (op) {
    case "eq":
      return compareValue(value, raw);
    case "neq":
      return !compareValue(value, raw);
    case "gt":
      return Number(value) > Number(raw);
    case "gte":
      return Number(value) >= Number(raw);
    case "lt":
      return Number(value) < Number(raw);
    case "lte":
      return Number(value) <= Number(raw);
    case "is":
      if (raw === "null") return value == null;
      if (raw === "true") return value === true;
      if (raw === "false") return value === false;
      return compareValue(value, raw);
    case "in": {
      const inner = raw.replace(/^\(/, "").replace(/\)$/, "");
      if (!inner) return false;
      return inner.split(",").some((part) => compareValue(value, part));
    }
    case "like":
    case "ilike": {
      const source = op === "ilike" ? String(value ?? "").toLowerCase() : String(value ?? "");
      const pattern = (op === "ilike" ? raw.toLowerCase() : raw).replace(/%/g, ".*");
      return new RegExp(`^${pattern}$`).test(source);
    }
    default:
      return false;
  }
}

function parseOrList(expr) {
  const inner = expr.replace(/^\(/, "").replace(/\)$/, "");
  return inner.split(",").filter(Boolean).map((part) => {
    const match = part.match(/^([a-zA-Z0-9_]+)\.(.+)$/);
    if (!match) return null;
    return { column: match[1], expr: match[2] };
  }).filter(Boolean);
}

function rowMatches(row, searchParams) {
  for (const [key, value] of searchParams.entries()) {
    if (["select", "columns", "order", "limit", "offset", "on_conflict"].includes(key)) continue;
    if (key === "or" || key.endsWith(".or")) {
      const options = parseOrList(value);
      if (options.length && !options.some((option) => matchExpr(row, option.column, option.expr))) return false;
      continue;
    }
    if (key === "and" || key.endsWith(".and")) {
      const options = parseOrList(value);
      if (options.length && !options.every((option) => matchExpr(row, option.column, option.expr))) return false;
      continue;
    }
    if (!matchExpr(row, key, value)) return false;
  }
  return true;
}

function visible(table, row, ctx) {
  if (ctx.role === "service") return true;
  if (ctx.role !== "authenticated") return false;
  const column = OWNER_COLUMN[table];
  if (!column) return false;
  return row[column] === ctx.userId;
}

function sortRows(rows, order) {
  if (!order) return rows;
  const parts = order.split(",");
  return [...rows].sort((a, b) => {
    for (const part of parts) {
      const [column, direction] = part.split(".");
      const av = a[column];
      const bv = b[column];
      if (av === bv) continue;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = av > bv ? 1 : -1;
      return direction === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (!raw.length) {
        resolve(null);
        return;
      }
      const text = raw.toString("utf8");
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(raw);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = body == null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    ...extraHeaders,
  });
  res.end(payload);
}

function applyDefaults(table, row) {
  const next = { ...row };
  if (!next.id) next.id = randomUUID();
  if (!next.created_at) next.created_at = new Date().toISOString();
  if (table === "documents" && !next.updated_at) next.updated_at = next.created_at;
  return next;
}

async function handleRest(req, res, ctx) {
  const url = new URL(req.url, supabaseUrl);
  const table = decodeURIComponent(url.pathname.replace(/^\/rest\/v1\//, "").split("/")[0]);
  if (!Object.prototype.hasOwnProperty.call(tables, table)) {
    sendJson(res, 404, { code: "PGRST205", message: `Could not find the table '${table}'` });
    return;
  }

  // Let concurrent requests observe each other's committed writes, while a
  // single statement still applies its filter and write without yielding.
  await yieldToPeers();

  const rows = tables[table];
  const prefer = req.headers.prefer || "";
  const accept = req.headers.accept || "";
  const wantsObject = accept.includes("application/vnd.pgrst.object+json");
  const wantsRepresentation = prefer.includes("return=representation");
  const select = url.searchParams.get("select") || "*";
  const body = await readBody(req);

  const matched = () =>
    rows.filter((row) => visible(table, row, ctx) && rowMatches(row, url.searchParams));

  if (req.method === "GET" || req.method === "HEAD") {
    let found = sortRows(matched(), url.searchParams.get("order"));
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = url.searchParams.get("limit");
    if (offset) found = found.slice(offset);
    if (limit != null) found = found.slice(0, Number(limit));
    const projected = found.map((row) => project(row, select));
    if (wantsObject) {
      if (projected.length !== 1) {
        sendJson(res, 406, {
          code: "PGRST116",
          details: `Results contain ${projected.length} rows`,
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned",
        });
        return;
      }
      sendJson(res, 200, projected[0]);
      return;
    }
    sendJson(res, 200, req.method === "HEAD" ? "" : projected, {
      "content-range": `0-${Math.max(projected.length - 1, 0)}/${projected.length}`,
    });
    return;
  }

  if (req.method === "POST") {
    const incoming = Array.isArray(body) ? body : [body];
    const stored = [];
    for (const item of incoming) {
      const row = applyDefaults(table, item || {});
      if (!visible(table, row, ctx)) {
        sendJson(res, 401, {
          code: "42501",
          message: `new row violates row-level security policy for table "${table}"`,
        });
        return;
      }
      rows.push(row);
      stored.push(row);
    }
    if (!wantsRepresentation) {
      res.writeHead(201, { "content-type": "application/json" });
      res.end("");
      return;
    }
    const projected = stored.map((row) => project(row, select));
    if (wantsObject) {
      sendJson(res, projected.length === 1 ? 201 : 406, projected.length === 1 ? projected[0] : {
        code: "PGRST116",
        message: "JSON object requested, multiple (or no) rows returned",
      });
      return;
    }
    sendJson(res, 201, projected);
    return;
  }

  if (req.method === "PATCH") {
    if (!UPDATE_ALLOWED.has(table) && ctx.role !== "service") {
      sendJson(res, 200, wantsRepresentation ? [] : "");
      return;
    }
    const found = matched();
    for (const row of found) {
      Object.assign(row, body || {});
      if (table === "documents") row.updated_at = new Date().toISOString();
    }
    if (!wantsRepresentation) {
      res.writeHead(204);
      res.end();
      return;
    }
    const projected = found.map((row) => project(row, select));
    if (wantsObject) {
      if (projected.length !== 1) {
        sendJson(res, 406, {
          code: "PGRST116",
          message: "JSON object requested, multiple (or no) rows returned",
        });
        return;
      }
      sendJson(res, 200, projected[0]);
      return;
    }
    sendJson(res, 200, projected);
    return;
  }

  if (req.method === "DELETE") {
    const found = matched();
    for (const row of found) {
      const index = rows.indexOf(row);
      if (index >= 0) rows.splice(index, 1);
    }
    if (!wantsRepresentation) {
      res.writeHead(204);
      res.end();
      return;
    }
    sendJson(res, 200, found.map((row) => project(row, select)));
    return;
  }

  sendJson(res, 405, { message: "method not allowed" });
}

async function handleStorage(req, res, ctx) {
  await yieldToPeers();
  const url = new URL(req.url, supabaseUrl);
  const prefix = "/storage/v1/object/documents/";
  if (!url.pathname.startsWith(prefix) || req.method !== "GET") {
    sendJson(res, 404, { statusCode: "404", message: "Object not found" });
    return;
  }
  const objectPath = decodeURIComponent(url.pathname.slice(prefix.length));
  const folder = objectPath.split("/")[0];
  if (ctx.role !== "service" && (ctx.role !== "authenticated" || folder !== ctx.userId)) {
    sendJson(res, 403, { statusCode: "403", message: "Unauthorized" });
    return;
  }
  const file = files.get(objectPath);
  if (!file) {
    sendJson(res, 404, { statusCode: "404", message: "Object not found" });
    return;
  }
  res.writeHead(200, { "content-type": "application/octet-stream" });
  res.end(file);
}

async function handleAuth(req, res) {
  const url = new URL(req.url, supabaseUrl);
  if (req.method === "GET" && url.pathname === "/auth/v1/user") {
    const ctx = authContext(req);
    const user = ctx.userId ? users.get(ctx.userId) : null;
    if (!user) {
      sendJson(res, 401, { message: "invalid claim: missing sub" });
      return;
    }
    sendJson(res, 200, user);
    return;
  }
  sendJson(res, 404, { message: "not found" });
}

function installFetch() {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.openai.com/")) {
      const parsed = new URL(url);
      if (parsed.pathname !== "/v1/embeddings") {
        throw new Error(`Unexpected OpenAI path ${parsed.pathname}`);
      }
      const rawBody = init?.body ?? (typeof input !== "string" && !(input instanceof URL) ? await input.text() : null);
      const body = typeof rawBody === "string" ? JSON.parse(rawBody) : {};
      embeddingGate.calls.push({
        url,
        model: body.model,
        inputs: Array.isArray(body.input) ? body.input.length : body.input ? 1 : 0,
      });
      if (embeddingGate.hold) {
        await new Promise((resolve) => embeddingGate.waiters.push(resolve));
      }
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const data = inputs.map((text, index) => ({
        object: "embedding",
        index,
        embedding: Buffer.from(new Float32Array([text?.length || 0, index + 1, 0.25, 0.5]).buffer).toString("base64"),
      }));
      return new Response(JSON.stringify({
        object: "list",
        data,
        model: body.model,
        usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (supabaseUrl && url.startsWith(supabaseUrl)) {
      return originalFetch(input, init);
    }
    throw new Error(`Blocked outbound request to ${url}`);
  };
}

export async function startHarness() {
  if (server) return { supabaseUrl, storageKey };
  installFetch();
  process.env.OPENAI_API_KEY = "placeholder-not-a-real-key";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_KEY;

  await new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const ctx = authContext(req);
      const run = req.url.startsWith("/auth/")
        ? handleAuth(req, res)
        : req.url.startsWith("/storage/")
          ? handleStorage(req, res, ctx)
          : req.url.startsWith("/rest/")
            ? handleRest(req, res, ctx)
            : Promise.resolve(sendJson(res, 404, { message: "not found" }));
      run.catch((error) => {
        if (!res.headersSent) sendJson(res, 500, { message: error.message });
      });
    });
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  supabaseUrl = `http://127.0.0.1:${address.port}`;
  storageKey = "sb-127-auth-token";
  process.env.NEXT_PUBLIC_SUPABASE_URL = supabaseUrl;
  return { supabaseUrl, storageKey };
}

export async function stopHarness() {
  embeddingGate.hold = false;
  embeddingGate.releaseAll();
  if (originalFetch) globalThis.fetch = originalFetch;
  if (!server) return;
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  server = null;
}

export function resetState() {
  for (const table of Object.keys(tables)) tables[table] = [];
  files.clear();
  users.clear();
  globalThis.__SMARTSPACE_COOKIES__ = [];
  embeddingGate.hold = false;
  embeddingGate.reset();
}

export function signIn(user) {
  users.set(user.id, {
    id: user.id,
    email: user.email,
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: {},
  });
  const accessToken = jwt({
    sub: user.id,
    role: "authenticated",
    email: user.email,
  });
  const session = {
    access_token: accessToken,
    refresh_token: "placeholder-refresh-token",
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
    expires_in: 3600,
    token_type: "bearer",
    user: users.get(user.id),
  };
  globalThis.__SMARTSPACE_COOKIES__ = [{
    name: storageKey,
    value: `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`,
  }];
  return user;
}

export function signOut() {
  globalThis.__SMARTSPACE_COOKIES__ = [];
}

const liveCookies = {
  getAll() {
    return globalThis.__SMARTSPACE_COOKIES__ || [];
  },
  get(name) {
    return this.getAll().find((cookie) => cookie.name === name);
  },
  set(name, value) {
    const cookies = this.getAll().filter((cookie) => cookie.name !== name);
    cookies.push({ name, value });
    globalThis.__SMARTSPACE_COOKIES__ = cookies;
  },
};

export { liveCookies };

export function enterNextRequest() {}

export function seedDocument({ userId, fileType, text, bytes }) {
  const id = randomUUID();
  const storagePath = fileType === "url" ? null : `${userId}/${id}.${fileType}`;
  const row = {
    id,
    user_id: userId,
    title: fileType === "url" ? "https://example.com/owned" : `owned.${fileType}`,
    file_name: fileType === "url" ? "https://example.com/owned" : `owned.${fileType}`,
    file_type: fileType,
    file_size: (bytes || Buffer.from(text || "")).length,
    storage_path: storagePath,
    status: "completed",
    chunk_count: 0,
    metadata: fileType === "url" ? { url: "https://example.com/owned", content: text } : {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  tables.documents.push(row);
  if (storagePath) files.set(storagePath, bytes || Buffer.from(text));
  return row;
}

export function chunksFor(documentId) {
  return tables.document_chunks.filter((row) => row.document_id === documentId);
}

export function allChunks() {
  return tables.document_chunks;
}
