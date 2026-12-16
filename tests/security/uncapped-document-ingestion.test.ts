/**
 * Security properties for document upload and ingestion.
 *
 * Run:
 *   npx --yes tsx --test --test-concurrency=1 tests/security/uncapped-document-ingestion.test.ts
 *
 * These tests fail while one signed-in user can make the shared server buffer
 * an upload larger than the size the rest of the app already allows, store
 * that object, or ask the shared embedding API to embed attacker-sized text.
 * They pass once those outcomes are bounded. They do not pin a status message
 * or a particular helper.
 */
import "./install-doubles.cjs";
import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resetHarness, state, submittedEmbeddingChars, insertedChunkChars } from "./harness-state.cjs";
import { embeddingCache } from "../../lib/embeddings/cache.ts";

const require = createRequire(import.meta.url);
const nextConfig = require("../../next.config.js");
const bytes = require("next/dist/compiled/bytes/index.js");

const serverActionLimit = bytes.parse(nextConfig.experimental.serverActions.bodySizeLimit);
const uploadZoneSource = readFileSync(
  new URL("../../components/documents/upload-zone.tsx", import.meta.url),
  "utf8"
);
const dropzoneMatch = uploadZoneSource.match(/maxSize = (\d+) \* (\d+) \* (\d+)/);
if (!dropzoneMatch || serverActionLimit == null) {
  throw new Error("Could not read the upload ceilings the application already configures");
}
const dropzoneLimit = Number(dropzoneMatch[1]) * Number(dropzoneMatch[2]) * Number(dropzoneMatch[3]);
/** Largest upload the rest of the product already treats as acceptable. */
const CEILING = Math.min(serverActionLimit, dropzoneLimit);
const READ_SLACK = 256 * 1024;
const BOUNDARY = "boundaryboundaryboundaryboundary";
const ORIGIN_HOST = "upload-limit.test";

let port = 0;
let server: http.Server;
let POST: (request: Request) => Promise<Response>;
let processDocument: (documentId: string, userId: string) => Promise<unknown>;
let ingestUrl: (url: string) => Promise<{ metadata?: { content?: string }; file_size?: number }>;

function makeSentences(label: string, chars: number): string {
  const sentence = `Item ${label} discusses retrieval limits. `;
  let out = "";
  while (out.length < chars) out += sentence;
  return out.slice(0, chars);
}

function buildPdf(pageTexts: string[]): Buffer {
  const escapePdf = (value: string) =>
    value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const pageStream = (text: string) => {
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(/\s+/)) {
      if (!word) continue;
      if (line.length + word.length + 1 > 80) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    if (line) lines.push(line);
    const ops = ["BT /F1 12 Tf 14 TL 50 750 Td"];
    lines.forEach((entry, index) => {
      if (index > 0) ops.push("T*");
      ops.push(`(${escapePdf(entry)}) Tj`);
    });
    ops.push("ET");
    return ops.join("\n");
  };
  const objects: string[] = [];
  const pageCount = pageTexts.length;
  const pageIds: number[] = [];
  const contentIds: number[] = [];
  let nextId = 4;
  for (let i = 0; i < pageCount; i++) {
    pageIds.push(nextId++);
    contentIds.push(nextId++);
  }
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`
  );
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pageTexts.forEach((text, index) => {
    const stream = pageStream(text);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentIds[index]} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`
    );
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });

  let body = Buffer.from("%PDF-1.4\n");
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(body.length);
    body = Buffer.concat([
      body,
      Buffer.from(`${i + 1} 0 obj\n`),
      Buffer.from(objects[i]),
      Buffer.from("\nendobj\n"),
    ]);
  }
  const xrefAt = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.concat([body, Buffer.from(xref)]);
}

function multipart(filename: string, contentType: string, fileBytes: number, readCounter: { n: number }) {
  const prefix = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`
  );
  const suffix = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  const total = prefix.length + fileBytes + suffix.length;
  let phase = 0;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (phase === 0) {
        readCounter.n += prefix.length;
        controller.enqueue(prefix);
        phase = 1;
        return;
      }
      if (phase === 1) {
        if (offset >= fileBytes) {
          phase = 2;
        } else {
          const size = Math.min(64 * 1024, fileBytes - offset);
          readCounter.n += size;
          controller.enqueue(new Uint8Array(size).fill(0x41));
          offset += size;
          return;
        }
      }
      if (phase === 2) {
        readCounter.n += suffix.length;
        controller.enqueue(suffix);
        phase = 3;
        return;
      }
      controller.close();
    },
  });
  return { stream, total };
}

async function postFile(options: {
  filename: string;
  contentType: string;
  fileBytes: number;
  contentLength: boolean;
}) {
  const readCounter = { n: 0 };
  const { stream, total } = multipart(
    options.filename,
    options.contentType,
    options.fileBytes,
    readCounter
  );
  const headers = new Headers({
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
  });
  if (options.contentLength) {
    headers.set("content-length", String(total));
  }
  const request = new Request(`http://localhost/api/documents`, {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
  const response = await POST(request);
  return {
    status: response.status,
    bytesRead: readCounter.n,
    body: await response.text(),
  };
}

function htmlPage(title: string, text: string): Buffer {
  return Buffer.from(
    `<!doctype html><html><head><title>${title}</title></head><body><article><p>${text}</p></article></body></html>`
  );
}

function serveBuffer(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) {
  let offset = 0;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(body.length),
  });
  const write = () => {
    if (res.destroyed || res.writableEnded) {
      state.originServed[req.url ?? ""] = offset;
      return;
    }
    if (offset >= body.length) {
      state.originServed[req.url ?? ""] = offset;
      res.end();
      return;
    }
    const end = Math.min(offset + 4096, body.length);
    res.write(body.subarray(offset, end));
    offset = end;
    state.originServed[req.url ?? ""] = offset;
    setTimeout(write, 1);
  };
  req.on("aborted", () => {
    state.originServed[req.url ?? ""] = offset;
    res.destroy();
  });
  res.on("close", () => {
    state.originServed[req.url ?? ""] = offset;
  });
  write();
}

function fakeEmbedding(index: number) {
  const floats = new Float32Array([index + 0.25, 0.5]);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString("base64");
}

function assertPayloadDoesNotScale(submittedA: number, submittedB: number, fullA: number, fullB: number) {
  assert.ok(
    submittedA < fullA / 2,
    `embedding or stored text for the smaller document tracked its full size (${submittedA} of ${fullA})`
  );
  assert.ok(
    submittedB < fullB / 2,
    `embedding or stored text for the larger document tracked its full size (${submittedB} of ${fullB})`
  );
  if (submittedA === 0 && submittedB === 0) return;
  const ratio = submittedB / Math.max(submittedA, 1);
  const sizeRatio = fullB / fullA;
  assert.ok(
    ratio < sizeRatio * 0.5,
    `work scaled with attacker-controlled size (${submittedA} vs ${submittedB}, documents ${fullA} vs ${fullB})`
  );
}

async function drainPipeline() {
  if (state.documentInserts.length === 0) return;
  const start = Date.now();
  while (!state.pipelineSettled && Date.now() - start < 30000) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

before(async () => {
  const hosts = "/etc/hosts";
  if (existsSync(hosts)) {
    const current = readFileSync(hosts, "utf8");
    if (!current.includes(ORIGIN_HOST)) {
      try {
        appendFileSync(hosts, `\n127.0.0.1 ${ORIGIN_HOST}\n`);
      } catch {
        // The URL ingestion cases need this name to resolve locally.
      }
    }
  }

  process.env.OPENAI_API_KEY = "placeholder-not-a-real-credential";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "placeholder-not-a-real-credential";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "placeholder-not-a-real-credential";

  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "POST" && url.startsWith("/v1/embeddings")) {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        state.embeddingInputs.push(inputs.map((value: unknown) => String(value)));
        const data = inputs.map((_: unknown, index: number) => ({
          object: "embedding",
          index,
          embedding: fakeEmbedding(index),
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data,
            model: "text-embedding-3-small",
            usage: { prompt_tokens: 1, total_tokens: 1 },
          })
        );
      });
      return;
    }
    if (url.startsWith("/page/")) {
      const key = url.slice("/page/".length);
      const body = pages.get(key);
      if (!body) {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      serveBuffer(req, res, body);
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server failed to bind");
  port = address.port;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;

  ({ POST } = await import("../../app/api/documents/route.ts"));
  ({ processDocument } = await import("../../lib/ingestion/pipeline.ts"));
  ({ ingestUrl } = await import("../../app/actions/documents/upload.ts"));
});

const pages = new Map<string, Buffer>();

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  resetHarness();
  pages.clear();
  embeddingCache.clear();
});

test("a signed-in upload at the product ceiling is stored once", async () => {
  const result = await postFile({
    filename: "notes.txt",
    contentType: "text/plain",
    fileBytes: CEILING,
    contentLength: true,
  });
  assert.equal(result.status, 200, result.body);
  assert.equal(state.uploads.length, 1);
  assert.equal(state.uploads[0].size, CEILING);
  assert.equal(state.documentInserts.length, 1);
  await drainPipeline();
});

test("a declared oversized upload is refused before it is buffered or stored", async () => {
  const fileBytes = CEILING + 1024 * 1024;
  try {
    const result = await postFile({
      filename: "oversized.pdf",
      contentType: "application/pdf",
      fileBytes,
      contentLength: true,
    });
    assert.deepEqual(
      {
        status: result.status,
        uploads: state.uploads.length,
        removes: state.removes.length,
        documents: state.documentInserts.length,
        bytesRead: result.bytesRead,
      },
      {
        status: result.status >= 400 && result.status < 500 ? result.status : 0,
        uploads: 0,
        removes: 0,
        documents: 0,
        bytesRead: result.bytesRead <= CEILING + READ_SLACK ? result.bytesRead : -1,
      },
      `status ${result.status}, uploads ${state.uploads.map((item) => item.size).join(",")}, read ${result.bytesRead} of ${fileBytes}`
    );
  } finally {
    await drainPipeline();
  }
});

test("a chunked oversized upload is refused before it is buffered or stored", async () => {
  const fileBytes = CEILING + 1024 * 1024;
  try {
    const result = await postFile({
      filename: "oversized.txt",
      contentType: "text/plain",
      fileBytes,
      contentLength: false,
    });
    assert.deepEqual(
      {
        status: result.status,
        uploads: state.uploads.length,
        removes: state.removes.length,
        documents: state.documentInserts.length,
        bytesRead: result.bytesRead,
      },
      {
        status: result.status >= 400 && result.status < 500 ? result.status : 0,
        uploads: 0,
        removes: 0,
        documents: 0,
        bytesRead: result.bytesRead <= CEILING + READ_SLACK ? result.bytesRead : -1,
      },
      `status ${result.status}, uploads ${state.uploads.map((item) => item.size).join(",")}, read ${result.bytesRead} of ${fileBytes}`
    );
  } finally {
    await drainPipeline();
  }
});

test("a small text document is embedded", async () => {
  const text = "Hello world. This short document is long enough to embed for search.";
  state.document = {
    id: "doc-small-txt",
    user_id: state.user.id,
    file_type: "txt",
    file_size: Buffer.byteLength(text),
    storage_path: "user-ordinary-1/small.txt",
    metadata: {},
  };
  state.downloadBytes = Buffer.from(text);
  const result = await processDocument("doc-small-txt", state.user.id);
  assert.equal((result as { success?: boolean }).success, true);
  const embedded = state.embeddingInputs.flat().join("\n");
  const stored = state.chunkInserts.flat().map((row) => String(row.content ?? "")).join("\n");
  assert.match(`${embedded}\n${stored}`, /Hello world/);
  assert.ok(submittedEmbeddingChars() > 0);
  assert.ok(insertedChunkChars() > 0);
});

test("ingestion does not buffer a stored file above the upload ceiling", async () => {
  const fileSize = CEILING + 1024 * 1024;
  state.document = {
    id: "doc-huge-pdf",
    user_id: state.user.id,
    file_type: "pdf",
    file_size: fileSize,
    storage_path: "user-ordinary-1/huge.pdf",
    metadata: {},
  };
  const blob = Buffer.alloc(fileSize, 0x20);
  blob.write("%PDF-1.4\n");
  state.downloadBytes = blob;
  await processDocument("doc-huge-pdf", state.user.id).catch(() => undefined);
  assert.ok(
    state.bytesDownloaded <= CEILING,
    `ingestion downloaded ${state.bytesDownloaded} bytes of a ${fileSize}-byte object`
  );
  assert.equal(state.uploads.length, 0);
  assert.ok(submittedEmbeddingChars() < CEILING);
  assert.ok(insertedChunkChars() < CEILING);
});

test("text ingestion does not scale embedding work with the document", async () => {
  async function run(label: string, chars: number) {
    resetHarness();
    embeddingCache.clear();
    const text = makeSentences(label, chars);
    state.document = {
      id: `doc-${label}`,
      user_id: state.user.id,
      file_type: "txt",
      file_size: Buffer.byteLength(text),
      storage_path: `user-ordinary-1/${label}.txt`,
      metadata: {},
    };
    state.downloadBytes = Buffer.from(text);
    await processDocument(`doc-${label}`, state.user.id).catch(() => undefined);
    return {
      embedded: submittedEmbeddingChars(),
      stored: insertedChunkChars(),
      full: text.length,
    };
  }
  const smaller = await run("text-a", 80_000);
  const larger = await run("text-b", 240_000);
  assertPayloadDoesNotScale(smaller.embedded, larger.embedded, smaller.full, larger.full);
  assertPayloadDoesNotScale(smaller.stored, larger.stored, smaller.full, larger.full);
});

test("pdf ingestion does not scale embedding work with page count", async () => {
  async function run(label: string, pages: number) {
    resetHarness();
    embeddingCache.clear();
    const pageText = (index: number) => makeSentences(`${label}-p${index}`, 8_000);
    const pdf = buildPdf(Array.from({ length: pages }, (_, index) => pageText(index)));
    state.document = {
      id: `doc-${label}`,
      user_id: state.user.id,
      file_type: "pdf",
      file_size: pdf.length,
      storage_path: `user-ordinary-1/${label}.pdf`,
      metadata: {},
    };
    state.downloadBytes = pdf;
    await processDocument(`doc-${label}`, state.user.id).catch(() => undefined);
    return {
      embedded: submittedEmbeddingChars(),
      stored: insertedChunkChars(),
      full: pages * 8_000,
    };
  }
  const smaller = await run("pdf-a", 4);
  const larger = await run("pdf-b", 12);
  assertPayloadDoesNotScale(smaller.embedded, larger.embedded, smaller.full, larger.full);
  assertPayloadDoesNotScale(smaller.stored, larger.stored, smaller.full, larger.full);
});

test("url documents do not scale embedding work with extracted text", async () => {
  async function run(label: string, chars: number) {
    resetHarness();
    embeddingCache.clear();
    const text = makeSentences(label, chars);
    state.document = {
      id: `doc-${label}`,
      user_id: state.user.id,
      file_type: "url",
      file_size: text.length,
      storage_path: null,
      metadata: { url: `http://${ORIGIN_HOST}/page/${label}`, content: text },
    };
    await processDocument(`doc-${label}`, state.user.id).catch(() => undefined);
    return {
      embedded: submittedEmbeddingChars(),
      stored: insertedChunkChars(),
      full: text.length,
    };
  }
  const smaller = await run("url-a", 80_000);
  const larger = await run("url-b", 240_000);
  assertPayloadDoesNotScale(smaller.embedded, larger.embedded, smaller.full, larger.full);
  assertPayloadDoesNotScale(smaller.stored, larger.stored, smaller.full, larger.full);
});

test("a small remote page is ingested", async () => {
  const text = "Hello world. This short page is long enough to ingest for search and chat.";
  pages.set("small", htmlPage("Small", text));
  const document = await ingestUrl(`http://${ORIGIN_HOST}:${port}/page/small`);
  assert.match(String(document.metadata?.content ?? ""), /Hello world/);
  assert.equal(state.documentInserts.length, 1);
  await drainPipeline();
});

test("url ingestion does not read or store an oversized page in proportion to its size", async () => {
  const smallerText = makeSentences("page-a", 80_000);
  const largerText = makeSentences("page-b", 240_000);
  pages.set("page-a", htmlPage("A", smallerText));
  pages.set("page-b", htmlPage("B", largerText));

  resetHarness();
  await ingestUrl(`http://${ORIGIN_HOST}:${port}/page/page-a`).catch(() => undefined);
  const storedA = state.documentInserts.reduce(
    (sum, row) => sum + String(row.metadata?.content ?? "").length,
    0
  );
  const servedA = state.originServed["/page/page-a"] ?? 0;
  await drainPipeline();

  resetHarness();
  await ingestUrl(`http://${ORIGIN_HOST}:${port}/page/page-b`).catch(() => undefined);
  const storedB = state.documentInserts.reduce(
    (sum, row) => sum + String(row.metadata?.content ?? "").length,
    0
  );
  const servedB = state.originServed["/page/page-b"] ?? 0;
  await drainPipeline();

  const fullA = pages.get("page-a")!.length;
  const fullB = pages.get("page-b")!.length;
  assertPayloadDoesNotScale(storedA, storedB, smallerText.length, largerText.length);
  assertPayloadDoesNotScale(servedA, servedB, fullA, fullB);
});
