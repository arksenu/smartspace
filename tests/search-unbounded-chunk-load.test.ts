/**
 * Security tests for semantic search when the result count is not an integer.
 *
 * The route under test is the signed-in POST handler at app/api/search/route.ts.
 * These tests fail while a rejected database similarity call causes the server
 * to read and score every stored chunk for the account.
 *
 * The RPC stand-in is the real @supabase/supabase-js / postgrest-js client
 * (the same client createServerClient builds) talking to a local HTTP listener.
 * Whether match_count is a valid integer is decided by PostgreSQL json_to_record,
 * which is the cast PostgREST emits for a JSON RPC body. Chunk reads have no
 * server-side row cap, matching PostgREST when db-max-rows is unset.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mock } from "node:test";
import type { AddressInfo } from "node:net";
import postgres from "postgres";
import { after, before, test } from "node:test";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const QUERY = "quarterly revenue";
const QUERY_EMBEDDING = [1, 0, 0, 0];
const CORPUS_SIZE = 400;

interface StoredChunk {
  id: string;
  document_id: string;
  user_id: string;
  content: string;
  embedding: number[];
  metadata: { index: number };
}

const chunks: StoredChunk[] = [];
let chunkRowsLoaded = 0;

// The embeddings client reads this when its module loads. The tests prime the
// in-memory embedding cache, so this placeholder is never sent anywhere.
process.env.OPENAI_API_KEY = "placeholder";

const sql = postgres({
  host: "/var/run/postgresql",
  database: "postgres",
  username: process.env.USER || "ubuntu",
  max: 1,
  idle_timeout: 1,
});

mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      getAll: () => [],
      set: () => undefined,
    }),
  },
});

mock.module("@/lib/auth/get-user", {
  namedExports: {
    getUser: async () => ({ id: USER_ID }),
  },
});

function resetChunks(): void {
  chunks.length = 0;
  chunkRowsLoaded = 0;
  for (let index = 0; index < CORPUS_SIZE; index += 1) {
    chunks.push({
      id: `chunk-${index}`,
      document_id: "22222222-2222-4222-8222-222222222222",
      user_id: USER_ID,
      content: `stored chunk ${index}`,
      embedding: index % 2 === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0],
      metadata: { index },
    });
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    request.on("error", reject);
  });
}

/**
 * Cast the RPC JSON body the way PostgREST's json_to_record column list does
 * for the integer result count and the other scalar arguments.
 * query_embedding is omitted here because this database has no pgvector type;
 * a failure of match_count still aborts the whole json_to_record call.
 */
async function castRpcArguments(body: unknown): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  try {
    await sql.unsafe(
      `SELECT match_count
         FROM json_to_record($1::json) AS x(
           match_count integer,
           match_threshold double precision,
           user_id uuid,
           document_id_filter uuid
         )`,
      [sql.json(body as postgres.JSONValue)]
    );
    return { ok: true };
  } catch (error) {
    const pgError = error as { code?: string; message?: string };
    return {
      ok: false,
      code: pgError.code || "22000",
      message: pgError.message || "invalid rpc arguments",
    };
  }
}

function filterValue(params: URLSearchParams, column: string, operator: string): string | undefined {
  for (const value of params.getAll(column)) {
    const prefix = `${operator}.`;
    if (value.startsWith(prefix)) {
      return value.slice(prefix.length);
    }
  }
  return undefined;
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const encoded = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(encoded),
  });
  response.end(encoded);
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url || "/", "http://127.0.0.1");

  if (request.method === "POST" && url.pathname === "/rest/v1/rpc/match_document_chunks") {
    const raw = await readBody(request);
    const body = raw ? JSON.parse(raw) : {};
    const cast = await castRpcArguments(body);
    if (!cast.ok) {
      // PostgREST maps SQLSTATE 22P02 (and other unlisted client errors) to HTTP 400.
      sendJson(response, 400, {
        code: cast.code,
        details: null,
        hint: null,
        message: cast.message,
      });
      return;
    }
    sendJson(response, 200, [
      {
        id: "rpc-hit",
        document_id: chunks[0]?.document_id ?? null,
        content: "rpc result",
        similarity: 0.9,
        metadata: {},
      },
    ]);
    return;
  }

  if (request.method === "GET" && url.pathname === "/rest/v1/document_chunks") {
    const userId = filterValue(url.searchParams, "user_id", "eq");
    const documentId = filterValue(url.searchParams, "document_id", "eq");
    let rows = chunks.filter((chunk) => {
      if (userId !== undefined && chunk.user_id !== userId) return false;
      if (documentId !== undefined && chunk.document_id !== documentId) return false;
      if (chunk.embedding == null) return false;
      return true;
    });
    const offset = Number(url.searchParams.get("offset") || "0");
    const limitParam = url.searchParams.get("limit");
    if (Number.isFinite(offset) && offset > 0) {
      rows = rows.slice(offset);
    }
    if (limitParam !== null) {
      const limit = Number(limitParam);
      if (Number.isFinite(limit) && limit >= 0) {
        rows = rows.slice(0, limit);
      }
    }
    chunkRowsLoaded += rows.length;
    sendJson(response, 200, rows);
    return;
  }

  sendJson(response, 404, {
    code: "PGRST204",
    message: `unhandled ${request.method} ${url.pathname}`,
  });
}

let serverUrl = "";
let server: ReturnType<typeof createServer> | undefined;

before(async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  server = createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      sendJson(response, 500, { message: error instanceof Error ? error.message : "listener failed" });
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  serverUrl = `http://127.0.0.1:${address.port}`;
  process.env.NEXT_PUBLIC_SUPABASE_URL = serverUrl;
});

after(() => {
  server?.close();
  void sql.end({ timeout: 1 });
});

async function postSearch(topK: unknown, documentId?: unknown) {
  const { POST } = await import("../app/api/search/route");
  const { NextRequest } = await import("next/server");
  const { embeddingCache } = await import("../lib/embeddings/cache");
  embeddingCache.set(QUERY, QUERY_EMBEDDING);

  const payload: { query: string; topK: unknown; documentId?: unknown } = {
    query: QUERY,
    topK,
  };
  if (documentId !== undefined) {
    payload.documentId = documentId;
  }
  const request = new NextRequest(`${serverUrl}/api/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const response = await POST(request);
  const responseBody = await response.json();
  return { status: response.status, body: responseBody, chunkRowsLoaded };
}

test("a valid integer result count does not read the chunk table", async () => {
  resetChunks();
  const outcome = await postSearch(5);
  assert.equal(outcome.status, 200);
  assert.equal(outcome.chunkRowsLoaded, 0);
  assert.ok(Array.isArray(outcome.body.results));
  assert.ok(outcome.body.results.length >= 1);
});

test("a non-integer result count must not load every stored chunk", async () => {
  resetChunks();
  const outcome = await postSearch("nope");
  assert.ok(
    outcome.chunkRowsLoaded < CORPUS_SIZE,
    `search loaded ${outcome.chunkRowsLoaded} of ${CORPUS_SIZE} chunk rows, including embeddings, after a non-integer result count`
  );
});

test("a fractional result count must not load every stored chunk", async () => {
  resetChunks();
  const outcome = await postSearch(1.5);
  assert.ok(
    outcome.chunkRowsLoaded < CORPUS_SIZE,
    `search loaded ${outcome.chunkRowsLoaded} of ${CORPUS_SIZE} chunk rows, including embeddings, after a fractional result count`
  );
});
