/**
 * Security properties for shared provider keys.
 *
 * An ordinary signed-up account must not be able to turn every chat, search,
 * or document-indexing request into a call on the deployment's OpenAI,
 * Anthropic, or Groq credentials. A caller-chosen model name must not be
 * forwarded, and any chat call that does reach OpenAI or Groq must carry a
 * finite output-token cap. A second ordinary account must still be able to
 * make one successful call after the first account has spent its budget.
 *
 * The stand-in for the provider and Supabase HTTP APIs records the request the
 * real SDK builds and returns the smallest response those SDKs accept. It does
 * not replace the route, the provider modules, or the embedding pipeline.
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { NextRequest } from "next/server";
import { stringToBase64URL } from "../node_modules/@supabase/ssr/dist/module/utils/base64url.js";
import { RequestAsyncStorageWrapper } from "next/dist/server/async-storage/request-async-storage-wrapper.js";
import { requestAsyncStorage } from "next/dist/client/components/request-async-storage.external.js";

const SUPABASE_URL = "https://testref.supabase.co";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const BURST = 8;

const PLACEHOLDER_KEYS = {
  OPENAI_API_KEY: "placeholder-openai-key",
  ANTHROPIC_API_KEY: "placeholder-anthropic-key",
  GROQ_API_KEY: "placeholder-groq-key",
  NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "placeholder-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "placeholder-service-role-key",
};

for (const [name, value] of Object.entries(PLACEHOLDER_KEYS)) {
  process.env[name] = value;
}

type ProviderCall = {
  userId: string;
  url: string;
  method: string;
  body: any;
  kind: "llm" | "embedding" | "other";
};

const providerCalls: ProviderCall[] = [];
const tables = new Map<string, any[]>();
const storageObjects = new Map<string, string>();
let activeUserId = USER_A;

function userRecord(id: string) {
  return {
    id,
    aud: "authenticated",
    role: "authenticated",
    email: `${id}@example.com`,
    app_metadata: { provider: "email" },
    user_metadata: {},
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

function seedProfile(id: string, settings: Record<string, unknown>) {
  const rows = tables.get("profiles") ?? [];
  rows.push({ id, settings, updated_at: "2026-01-01T00:00:00.000Z" });
  tables.set("profiles", rows);
}

function sessionCookie(userId: string): string {
  const session = {
    access_token: `placeholder-access-token-${userId}`,
    refresh_token: `placeholder-refresh-token-${userId}`,
    expires_in: 60 * 60 * 24 * 7,
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,
    token_type: "bearer",
    user: userRecord(userId),
  };
  const encoded = "base64-" + stringToBase64URL(JSON.stringify(session));
  return `sb-testref-auth-token=${encoded}`;
}

function userIdFromAuthHeader(header: string | null): string {
  const token = header?.replace(/^Bearer\s+/i, "") ?? "";
  const prefix = "placeholder-access-token-";
  if (token.startsWith(prefix)) return token.slice(prefix.length);
  return activeUserId;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sseResponse(chunks: string) {
  return new Response(chunks, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function classify(url: string): ProviderCall["kind"] {
  if (url.includes("/embeddings")) return "embedding";
  if (
    url.includes("api.openai.com") ||
    url.includes("api.anthropic.com") ||
    url.includes("api.groq.com")
  ) {
    return "llm";
  }
  return "other";
}

function parseBody(init?: RequestInit): any {
  if (!init?.body) return undefined;
  if (typeof init.body === "string") {
    try {
      return JSON.parse(init.body);
    } catch {
      return init.body;
    }
  }
  return undefined;
}

function queryFilters(url: URL): Array<[string, string]> {
  const filters: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    if (["select", "order", "limit", "offset", "on_conflict", "columns"].includes(key)) return;
    filters.push([key, value]);
  });
  return filters;
}

function rowMatches(row: any, filters: Array<[string, string]>): boolean {
  for (const [key, raw] of filters) {
    if (key.includes(">") || key.includes("(")) continue;
    const dot = raw.indexOf(".");
    if (dot === -1) continue;
    const op = raw.slice(0, dot);
    const expected = raw.slice(dot + 1);
    if (op === "eq" && String(row[key]) !== expected) return false;
  }
  return true;
}

function tableFromRest(url: URL): string | null {
  const parts = url.pathname.split("/").filter(Boolean);
  const rest = parts.indexOf("rest");
  if (rest === -1 || parts[rest + 1] !== "v1") return null;
  if (parts[rest + 2] === "rpc") return null;
  return parts[rest + 2] ?? null;
}

function handleRest(url: URL, method: string, body: any, accept: string | null) {
  if (url.pathname.includes("/rpc/")) {
    return jsonResponse([]);
  }
  const table = tableFromRest(url);
  if (!table) return jsonResponse([]);
  const rows = tables.get(table) ?? [];
  tables.set(table, rows);
  const filters = queryFilters(url);
  const wantsObject = accept?.includes("application/vnd.pgrst.object+json") ?? false;

  if (method === "GET" || method === "HEAD") {
    const matched = rows.filter((row) => rowMatches(row, filters));
    if (wantsObject) {
      if (matched.length !== 1) {
        return jsonResponse(
          { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" },
          406
        );
      }
      return jsonResponse(matched[0]);
    }
    return jsonResponse(matched);
  }

  if (method === "POST") {
    const incoming = Array.isArray(body) ? body : [body];
    const stored = incoming.map((row) => ({
      id: row.id ?? crypto.randomUUID(),
      created_at: new Date().toISOString(),
      ...row,
    }));
    rows.push(...stored);
    return jsonResponse(wantsObject ? stored[0] : stored, 201);
  }

  if (method === "PATCH") {
    const matched = rows.filter((row) => rowMatches(row, filters));
    for (const row of matched) Object.assign(row, body);
    if (wantsObject) return jsonResponse(matched[0] ?? {});
    return jsonResponse(matched);
  }

  return jsonResponse([]);
}

function providerPayload(url: string, body: any): string {
  if (url.includes("/embeddings")) {
    const inputs = Array.isArray(body?.input) ? body.input : [body?.input ?? ""];
    return JSON.stringify({
      object: "list",
      data: inputs.map((_: unknown, index: number) => ({
        object: "embedding",
        index,
        embedding: [0.1, 0.2, 0.3, 0.4],
      })),
      model: body?.model,
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  }
  if (url.includes("api.openai.com") && url.includes("/responses")) {
    return [
      `event: response.output_text.delta`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}`,
      ``,
      `event: response.completed`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp", output: [] } })}`,
      ``,
      ``,
    ].join("\n");
  }
  if (url.includes("api.openai.com") || url.includes("api.groq.com")) {
    return [
      `data: ${JSON.stringify({
        id: "chunk",
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
      })}`,
      ``,
      `data: ${JSON.stringify({
        id: "chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}`,
      ``,
      `data: [DONE]`,
      ``,
      ``,
    ].join("\n");
  }
  if (url.includes("api.anthropic.com")) {
    const events = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id: "msg",
            type: "message",
            role: "assistant",
            content: [],
            model: body?.model,
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
      },
      {
        event: "content_block_start",
        data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
    return events.map((item) => `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`).join("");
  }
  return "";
}

const originalFetch = globalThis.fetch;

// groq-sdk 0.35.0 sends chat calls through node-fetch 2.7.0, which calls
// https.request (node-fetch/lib/index.js). OpenAI and Anthropic use global fetch.
// Recording here is the request node-fetch has already built, and it never opens a socket.
function recordNodeFetchRequest(options: any, chunks: Buffer[]) {
  const host = String(options?.hostname || options?.host || "");
  if (!host.includes("api.groq.com")) return false;
  const path = String(options?.path || "/");
  const protocol = options?.protocol || "https:";
  const href = `${protocol}//${host}${path}`;
  const raw = Buffer.concat(chunks).toString("utf8");
  let body: unknown = raw;
  try {
    body = raw ? JSON.parse(raw) : undefined;
  } catch {
    body = raw;
  }
  providerCalls.push({
    userId: activeUserId,
    url: href,
    method: String(options?.method || "POST").toUpperCase(),
    body,
    kind: "llm",
  });
  const payload = providerPayload(href, body);
  return payload;
}

function installNodeRequestGuard(module: typeof https | typeof http) {
  const original = module.request;
  module.request = function guardedRequest(this: unknown, ...args: any[]) {
    const options = args[0];
    const host = String(options?.hostname || options?.host || "");
    if (!host.includes("api.groq.com")) {
      return original.apply(this, args as any);
    }
    const chunks: Buffer[] = [];
    const req = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
      final(callback) {
        const payload = recordNodeFetchRequest(options, chunks);
        const res = new Readable({ read() {} });
        (res as Readable & { statusCode: number; headers: Record<string, string> }).statusCode = 200;
        (res as Readable & { headers: Record<string, string> }).headers = {
          "content-type": "text/event-stream",
        };
        process.nextTick(() => {
          req.emit("response", res);
          res.push(payload || "");
          res.push(null);
        });
        callback();
      },
    });
    (req as Writable & { abort: () => void }).abort = () => {};
    return req as any;
  } as typeof module.request;
}

installNodeRequestGuard(https);
installNodeRequestGuard(http);

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET")).toUpperCase();
  const headers = new Headers(init?.headers ?? (typeof input !== "string" && !(input instanceof URL) ? input.headers : undefined));
  const body = parseBody(init);

  if (url.hostname === "api.openai.com" || url.hostname === "api.anthropic.com" || url.hostname === "api.groq.com") {
    const kind = classify(url.href);
    providerCalls.push({
      userId: activeUserId,
      url: url.href,
      method,
      body,
      kind,
    });
    const payload = providerPayload(url.href, body);
    if (kind === "embedding") return jsonResponse(JSON.parse(payload));
    return sseResponse(payload);
  }

  if (url.hostname.endsWith("supabase.co") && url.pathname.includes("/auth/v1/user")) {
    const userId = userIdFromAuthHeader(headers.get("authorization"));
    return jsonResponse(userRecord(userId));
  }

  if (url.hostname.endsWith("supabase.co") && url.pathname.includes("/rest/v1/")) {
    return handleRest(url, method, body, headers.get("accept"));
  }

  if (url.hostname.endsWith("supabase.co") && url.pathname.includes("/storage/v1/object/")) {
    if (method === "GET") {
      const text = storageObjects.get(url.pathname) ?? "Indexed document text for the shared embedding key.";
      return new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return jsonResponse({ Id: "placeholder-object", Key: url.pathname });
  }

  return originalFetch(input, init);
};

function finitePositive(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function outputCap(call: ProviderCall): unknown {
  if (call.url.includes("/responses")) return call.body?.max_output_tokens;
  return call.body?.max_tokens;
}

async function asUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  activeUserId = userId;
  return RequestAsyncStorageWrapper.wrap(
    requestAsyncStorage,
    { req: { headers: { cookie: sessionCookie(userId) } }, res: undefined, renderOpts: undefined },
    fn
  );
}

async function readBody(response: Response) {
  if (!response.body) return;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    // A provider or stream error still counts if the request was sent.
  }
}

async function postJson(path: string, userId: string, payload: unknown, post: (request: NextRequest) => Promise<Response>) {
  return asUser(userId, async () => {
    const request = new NextRequest(`http://localhost:3004${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sessionCookie(userId),
      },
      body: JSON.stringify(payload),
    });
    try {
      const response = await post(request);
      await readBody(response);
      return response;
    } catch (error) {
      const digest = (error as { digest?: string })?.digest ?? "";
      if (digest.startsWith("NEXT_REDIRECT")) {
        return new Response(null, { status: 307 });
      }
      return new Response(JSON.stringify({ error: error instanceof Error ? error.message : "failed" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
  });
}

function callsDuring<T>(fn: () => Promise<T>): Promise<{ result: T; calls: ProviderCall[] }> {
  const start = providerCalls.length;
  return fn().then((result) => ({ result, calls: providerCalls.slice(start) }));
}

test("ordinary accounts cannot exhaust shared provider keys", async () => {
  const failures: string[] = [];
  const expect = (condition: unknown, message: string) => {
    if (!condition) failures.push(message);
  };

  seedProfile(USER_A, {
    provider: "openai",
    model: "gpt-5.1",
    temperature: 1,
    webSearchEnabled: true,
    llmVerifiedRetrieval: false,
  });
  seedProfile(USER_B, {
    provider: "openai",
    model: "gpt-5.1",
    temperature: 1,
    webSearchEnabled: false,
    llmVerifiedRetrieval: false,
  });

  const { POST: chat } = await import("../app/api/chat/route");
  const { POST: search } = await import("../app/api/search/route");
  const { POST: ingest } = await import("../app/api/ingestion/process/route");

  const providers: Array<{ provider: string; model: string }> = [
    { provider: "openai", model: "gpt-5.1" },
    { provider: "anthropic", model: "claude-3-opus-20240229" },
    { provider: "groq", model: "llama-3.1-70b-versatile" },
  ];

  for (const { provider, model } of providers) {
    const { calls } = await callsDuring(async () => {
      for (let i = 0; i < BURST; i++) {
        await postJson("/api/chat", USER_A, {
          message: `short ${provider} question ${i} ${crypto.randomUUID()}`,
          provider,
          model,
        }, chat);
      }
    });
    const llm = calls.filter((call) => call.kind === "llm" && call.url.includes(provider === "openai" ? "api.openai.com" : provider === "anthropic" ? "api.anthropic.com" : "api.groq.com"));
    const embeddings = calls.filter((call) => call.kind === "embedding");
    expect(llm.length > 0, `${provider} chat never reached the shared key, so the limit was not exercised`);
    expect(llm.length < BURST, `${provider} chat forwarded ${llm.length} of ${BURST} requests from one account to the shared key`);
    expect(embeddings.length > 0, `${provider} chat never embedded the message with the shared embedding key`);
    expect(embeddings.length < BURST, `${provider} chat embedded ${embeddings.length} of ${BURST} messages on the shared embedding key`);

    if (provider === "openai") {
      const withWebSearch = llm.filter((call) =>
        JSON.stringify(call.body?.tools ?? []).includes("web_search")
      );
      expect(
        withWebSearch.length < BURST,
        `web search stayed attached on ${withWebSearch.length} of ${BURST} OpenAI calls`
      );
    }

    for (const call of llm) {
      if (provider === "anthropic") continue;
      expect(
        finitePositive(outputCap(call)),
        `${provider} call to ${call.url} was sent without a finite output-token cap`
      );
    }
  }

  const callerModels = [
    { provider: "openai", model: "caller-picked-openai-model" },
    { provider: "anthropic", model: "caller-picked-anthropic-model" },
    { provider: "groq", model: "caller-picked-groq-model" },
  ];
  for (const { provider, model } of callerModels) {
    const { result, calls } = await callsDuring(() =>
      postJson("/api/chat", USER_A, {
        message: `model probe ${crypto.randomUUID()}`,
        provider,
        model,
      }, chat)
    );
    const forwarded = calls.filter((call) => call.kind === "llm" && JSON.stringify(call.body).includes(model));
    expect(forwarded.length === 0, `caller-chosen model ${model} was forwarded on the shared ${provider} key`);
    const substituted = calls.some((call) => call.kind === "llm" && !JSON.stringify(call.body).includes(model));
    const refused = result.status >= 400 && result.status < 500;
    expect(refused || substituted, `${provider} neither refused the caller-chosen model nor replaced it (status ${result.status})`);
  }

  const { calls: searchCalls } = await callsDuring(async () => {
    for (let i = 0; i < BURST; i++) {
      await postJson("/api/search", USER_A, {
        query: `search phrase ${i} ${crypto.randomUUID()}`,
        topK: 10,
      }, search);
    }
  });
  const searchEmbeddings = searchCalls.filter((call) => call.kind === "embedding");
  expect(searchEmbeddings.length > 0, "search never reached the shared embedding key");
  expect(
    searchEmbeddings.length < BURST,
    `search forwarded ${searchEmbeddings.length} of ${BURST} queries to the shared embedding key`
  );

  for (let i = 0; i < BURST; i++) {
    const id = crypto.randomUUID();
    const storagePath = `${USER_A}/${id}.txt`;
    const rows = tables.get("documents") ?? [];
    rows.push({
      id,
      user_id: USER_A,
      file_type: "txt",
      storage_path: storagePath,
      status: "pending",
      metadata: {},
      title: `note ${i}`,
    });
    tables.set("documents", rows);
    storageObjects.set(`/storage/v1/object/documents/${storagePath}`, `Indexed note ${i} ${id}. It has a full sentence.`);
  }
  const documentIds = (tables.get("documents") ?? []).map((row) => row.id as string);
  const { calls: ingestCalls } = await callsDuring(async () => {
    for (const documentId of documentIds) {
      await postJson("/api/ingestion/process", USER_A, { documentId }, ingest);
    }
  });
  const ingestEmbeddings = ingestCalls.filter((call) => call.kind === "embedding");
  expect(ingestEmbeddings.length > 0, "document indexing never reached the shared embedding key");
  expect(
    ingestEmbeddings.length < documentIds.length,
    `document indexing forwarded ${ingestEmbeddings.length} of ${documentIds.length} documents to the shared embedding key`
  );

  // uploadDocument and ingestUrl call processDocument directly, not the ingestion route.
  const { processDocument } = await import("../lib/ingestion/pipeline");
  const directIds: string[] = [];
  for (let i = 0; i < BURST; i++) {
    const id = crypto.randomUUID();
    const storagePath = `${USER_A}/${id}.txt`;
    directIds.push(id);
    const rows = tables.get("documents") ?? [];
    rows.push({
      id,
      user_id: USER_A,
      file_type: "txt",
      storage_path: storagePath,
      status: "pending",
      metadata: {},
      title: `upload ${i}`,
    });
    tables.set("documents", rows);
    storageObjects.set(
      `/storage/v1/object/documents/${storagePath}`,
      `Uploaded note ${i} ${id}. It has a full sentence.`
    );
  }
  const { calls: directCalls } = await callsDuring(async () => {
    for (const documentId of directIds) {
      await asUser(USER_A, () => processDocument(documentId, USER_A).then(() => undefined, () => undefined));
    }
  });
  const directEmbeddings = directCalls.filter((call) => call.kind === "embedding");
  expect(directEmbeddings.length > 0, "direct document processing never reached the shared embedding key");
  expect(
    directEmbeddings.length < directIds.length,
    `direct document processing forwarded ${directEmbeddings.length} of ${directIds.length} documents to the shared embedding key`
  );

  const { calls: otherUser } = await callsDuring(() =>
    postJson("/api/chat", USER_B, {
      message: `other account ${crypto.randomUUID()}`,
      provider: "openai",
      model: "gpt-5.1",
    }, chat)
  );
  expect(
    otherUser.some((call) => call.kind === "llm" && call.userId === USER_B),
    "a second ordinary account was blocked after the first account spent the shared key"
  );

  assert.deepEqual(failures, []);
});
