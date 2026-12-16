/**
 * Security spec: a signed-in caller must not be able to push an arbitrarily
 * large chat message or search query into the shared embedding or language-model
 * providers, or into an in-process tokenization of that whole string.
 *
 * The ceiling below is intentionally loose (well above a few thousand
 * characters) so a reasonable cap satisfies it. It is far below the
 * multi-megabyte payload these tests submit. The tests fail while that
 * payload is forwarded, tokenized, or stored in full.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, afterEach, before, describe, mock, test } from "node:test";
import { NextRequest } from "next/server";

process.env.OPENAI_API_KEY = "local-test-not-a-credential";
process.env.ANTHROPIC_API_KEY = "local-test-not-a-credential";
process.env.GROQ_API_KEY = "local-test-not-a-credential";
process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "local-test-not-a-credential";
process.env.SUPABASE_SERVICE_ROLE_KEY = "local-test-not-a-credential";

const MAX_FORWARDED_CHARS = 32_768;
// Large enough that a cap of a few thousand characters, or anything up to the
// ceiling above, must cut it. The handler has no size branch, so a longer
// body takes this same path. tiktoken's encode cost grows faster than linear,
// which makes a multi-megabyte fixture a poor fit for the test process.
const ATTACK_CHARS = 48_000;

type InsertRow = { table: string; payload: Record<string, unknown> | null };
type ProviderCall = { url: string; body: string };

const session: {
  user: { id: string } | null;
  profile: { settings: Record<string, unknown> } | null;
  inserts: InsertRow[];
} = {
  user: { id: "user-1" },
  profile: null,
  inserts: [],
};

const providerCalls: ProviderCall[] = [];
const tokenizedLengths: number[] = [];

let chatPOST: (request: NextRequest) => Promise<Response>;
let searchPOST: (request: NextRequest) => Promise<Response>;
let clearEmbeddingCache: () => void = () => {};
let originalFetch: typeof fetch;
let encodePatched = false;
let groqServer: Server | undefined;

const CHAT_SSE = [
  'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
  "",
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  "",
  "data: [DONE]",
  "",
].join("\n");

function attackText(label: string): string {
  const tail = `UNSIZED_${label}_TAIL`;
  return `${"a".repeat(ATTACK_CHARS - tail.length)}${tail}`;
}

function resetSession() {
  session.user = { id: "user-1" };
  session.profile = null;
  session.inserts = [];
  providerCalls.length = 0;
  tokenizedLengths.length = 0;
  clearEmbeddingCache();
}

function queryResult(table: string, op: string, payload: Record<string, unknown> | null, single: boolean) {
  if (table === "profiles") {
    if (!session.profile) {
      return { data: null, error: { message: "not found", code: "PGRST116" } };
    }
    return { data: session.profile, error: null };
  }

  if (table === "conversations" && op === "insert") {
    return {
      data: {
        id: "conv-1",
        use_memory: true,
        system_prompt: null,
      },
      error: null,
    };
  }

  if (table === "messages" && op === "insert") {
    return {
      data: { id: `msg-${session.inserts.length}`, content: payload?.content ?? "" },
      error: null,
    };
  }

  if (op === "insert" || op === "update") {
    return { data: single ? { id: "row-1" } : null, error: null };
  }

  return { data: single ? null : [], error: null };
}

function createFakeClient() {
  class Builder implements PromiseLike<{ data: unknown; error: unknown }> {
    private op = "select";
    private payload: Record<string, unknown> | null = null;

    constructor(private table: string) {}

    select() {
      return this;
    }
    insert(payload: Record<string, unknown>) {
      this.op = "insert";
      this.payload = payload;
      session.inserts.push({ table: this.table, payload });
      return this;
    }
    update(payload: Record<string, unknown>) {
      this.op = "update";
      this.payload = payload;
      return this;
    }
    delete() {
      this.op = "delete";
      return this;
    }
    eq() {
      return this;
    }
    neq() {
      return this;
    }
    not() {
      return this;
    }
    order() {
      return this;
    }
    limit() {
      return this;
    }
    filter() {
      return this;
    }
    match() {
      return this;
    }
    maybeSingle() {
      return Promise.resolve(queryResult(this.table, this.op, this.payload, true));
    }
    single() {
      return Promise.resolve(queryResult(this.table, this.op, this.payload, true));
    }
    then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
      onfulfilled?: ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): PromiseLike<TResult1 | TResult2> {
      return Promise.resolve(queryResult(this.table, this.op, this.payload, false)).then(onfulfilled, onrejected);
    }
  }

  return {
    auth: {
      getUser: async () => {
        if (!session.user) {
          return { data: { user: null }, error: { message: "session missing" } };
        }
        return { data: { user: session.user }, error: null };
      },
    },
    from(table: string) {
      return new Builder(table);
    },
    rpc: async () => ({ data: [], error: null }),
  };
}

function bodyText(body: BodyInit | null | undefined): string {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  return "";
}

function installFetch() {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = bodyText(init?.body);
    const host = (() => {
      try {
        return new URL(url).host;
      } catch {
        return "";
      }
    })();
    const isProvider =
      host === "api.openai.com" || host === "api.anthropic.com" || host === "api.groq.com";
    if (isProvider) {
      providerCalls.push({ url, body });
    }

    if (host === "api.openai.com" && url.includes("/embeddings")) {
      const vector = Buffer.from(new Float32Array(8).fill(0.01).buffer).toString("base64");
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: vector }],
          model: "text-embedding-3-small",
          usage: { prompt_tokens: 1, total_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (host === "api.openai.com" && url.includes("/responses")) {
      return new Response(
        JSON.stringify({ error: { message: "responses API not found", type: "invalid_request_error" } }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }

    if (host === "api.openai.com" && url.includes("/chat/completions")) {
      return new Response(CHAT_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
    }

    if (host === "api.anthropic.com") {
      const sse = [
        "event: message_start",
        'data: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","content":[],"model":"claude-test","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
        "",
        "event: content_block_start",
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        "",
        "event: content_block_delta",
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        "",
        "event: content_block_stop",
        'data: {"type":"content_block_stop","index":0}',
        "",
        "event: message_delta",
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
        "",
        "event: message_stop",
        'data: {"type":"message_stop"}',
        "",
      ].join("\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }

    return new Response(JSON.stringify({ error: "unexpected outbound request", url }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  };
}

function jsonRequest(path: string, payload: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function invoke(responsePromise: Promise<Response>): Promise<Response> {
  const response = await responsePromise;
  try {
    await response.text();
  } catch {
    // The handler may error the stream after the provider request has already left.
  }
  return response;
}

function assertCallerTextStaysBounded(attack: string) {
  const tail = attack.slice(-32);
  const providerSummary = providerCalls
    .map((call) => `${call.url} bodyLength=${call.body.length} containsTail=${call.body.includes(tail)}`)
    .join("\n");

  for (const call of providerCalls) {
    assert.equal(
      call.body.includes(tail),
      false,
      `shared provider received the tail of an oversized caller string\n${providerSummary}`
    );
    assert.ok(
      call.body.length <= MAX_FORWARDED_CHARS + 8_192,
      `shared provider request is ${call.body.length} characters; oversized caller text was forwarded\n${providerSummary}`
    );
  }

  const largestTokenized = tokenizedLengths.reduce((max, length) => Math.max(max, length), 0);
  assert.ok(
    largestTokenized <= MAX_FORWARDED_CHARS,
    `in-process tokenizer encoded ${largestTokenized} characters from the caller`
  );

  for (const row of session.inserts) {
    const content = row.payload?.content;
    if (typeof content === "string") {
      assert.ok(
        content.length <= MAX_FORWARDED_CHARS,
        `stored ${row.table} content is ${content.length} characters`
      );
    }
  }
}

function startGroqStandIn(): Promise<void> {
  // groq-sdk 0.35.0 sends chat requests with node-fetch, not global fetch.
  // Point that client at a local listener before the SDK module is loaded.
  return new Promise((resolve) => {
    groqServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        providerCalls.push({
          url: `http://127.0.0.1${req.url}`,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(CHAT_SSE);
      });
    });
    groqServer.listen(0, "127.0.0.1", () => {
      const address = groqServer?.address();
      const port = typeof address === "object" && address ? address.port : 0;
      process.env.GROQ_BASE_URL = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

describe("uncapped chat and search queries", { concurrency: 1, timeout: 60_000 }, () => {
  before(async () => {
    // OpenAI and Anthropic capture global fetch when their modules load.
    installFetch();
    await startGroqStandIn();

    const tiktoken = await import("tiktoken");
    const encoding = tiktoken.get_encoding("cl100k_base");
    const prototype = Object.getPrototypeOf(encoding) as { encode: (text: string, ...args: unknown[]) => Uint32Array };
    if (!encodePatched) {
      const originalEncode = prototype.encode;
      prototype.encode = function (this: unknown, text: string, ...args: unknown[]) {
        if (typeof text === "string") tokenizedLengths.push(text.length);
        return originalEncode.call(this, text, ...args);
      };
      encodePatched = true;
    }
    encoding.free();

    mock.module("@/lib/supabase/server", {
      namedExports: {
        createClient: async () => createFakeClient(),
        createServiceRoleClient: () => createFakeClient(),
        createClientFromRequest: () => ({ client: createFakeClient(), response: null }),
      },
    });

    const cache = await import("../../lib/embeddings/cache.ts");
    clearEmbeddingCache = () => cache.embeddingCache.clear();

    const chatRoute = await import("../../app/api/chat/route.ts");
    const searchRoute = await import("../../app/api/search/route.ts");
    chatPOST = chatRoute.POST;
    searchPOST = searchRoute.POST;
  });

  after(() => {
    groqServer?.close();
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    resetSession();
  });

  test("a normal chat message is still embedded with the shared key", async () => {
    const message = "where did I leave the spare key";
    await invoke(chatPOST(jsonRequest("/api/chat", { message, provider: "openai" })));

    const embeddingCall = providerCalls.find((call) => call.url.includes("/embeddings"));
    assert.ok(embeddingCall, `expected an embedding request, saw: ${providerCalls.map((c) => c.url).join(", ")}`);
    assert.ok(embeddingCall.body.includes(message));
    assert.ok(embeddingCall.body.length <= MAX_FORWARDED_CHARS);
  });

  test("an unauthenticated chat post does not reach a provider", async () => {
    session.user = null;
    const message = attackText("anon");
    await assert.rejects(() => invoke(chatPOST(jsonRequest("/api/chat", { message }))));
    assert.equal(providerCalls.length, 0);
  });

  test("openai chat does not forward, tokenize, or store an oversized message", async () => {
    const message = attackText("openai");
    await invoke(
      chatPOST(jsonRequest("/api/chat", { message, provider: "openai", model: "gpt-4.1-mini" }))
    );
    assertCallerTextStaysBounded(message);
  });

  test("anthropic chat does not forward an oversized message", async () => {
    const message = attackText("anthropic");
    await invoke(
      chatPOST(
        jsonRequest("/api/chat", {
          message,
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
        })
      )
    );
    assertCallerTextStaysBounded(message);
    assert.ok(
      providerCalls.every((call) => !call.url.includes("api.anthropic.com") || call.body.length <= MAX_FORWARDED_CHARS + 8_192)
    );
  });

  test("groq chat does not forward an oversized message", async () => {
    const message = attackText("groq");
    await invoke(
      chatPOST(
        jsonRequest("/api/chat", {
          message,
          provider: "groq",
          model: "llama-3.3-70b-versatile",
        })
      )
    );
    assertCallerTextStaysBounded(message);
  });

  test("verified retrieval still refuses an oversized chat message before embedding", async () => {
    session.profile = {
      settings: { llmVerifiedRetrieval: true, provider: "openai", model: "gpt-4.1-mini" },
    };
    const message = attackText("verified");
    await invoke(chatPOST(jsonRequest("/api/chat", { message })));
    assertCallerTextStaysBounded(message);
  });

  test("semantic search does not embed an oversized query", async () => {
    const query = attackText("search");
    await invoke(searchPOST(jsonRequest("/api/search", { query, topK: 5 })));
    assertCallerTextStaysBounded(query);
  });
});
