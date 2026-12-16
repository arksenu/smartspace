import assert from "node:assert/strict";
import { mock, after, before, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  allChunks,
  chunksFor,
  embeddingGate,
  enterNextRequest,
  liveCookies,
  resetState,
  seedDocument,
  signIn,
  startHarness,
  stopHarness,
} from "./harness.mjs";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => liveCookies,
    headers() {
      return new Headers();
    },
  },
});

mock.module("next/cache", {
  namedExports: {
    revalidatePath() {},
    revalidateTag() {},
    unstable_noStore() {},
    unstable_cache(fn: (...args: unknown[]) => unknown) {
      return fn;
    },
  },
});

const REPEATS = 5;
const TEXT = [
  "Owned notes about the shared embedding budget.",
  "A second sentence keeps the chunker on the ingestion path.",
  "A third sentence makes the extracted text long enough for a URL document.",
].join(" ");

type ProcessDocument = (documentId: string, userId: string) => Promise<{ success: boolean; chunkCount: number }>;
type ReindexDocument = (documentId: string) => Promise<{ success: boolean }>;
type ProcessRoute = (request: Request) => Promise<Response>;

let processDocument: ProcessDocument;
let reindexDocument: ReindexDocument;
let processRoute: ProcessRoute;
let clearEmbeddingCache: () => void;

before(async () => {
  await startHarness();
  ({ processDocument } = await import("@/lib/ingestion/pipeline"));
  ({ reindexDocument } = await import("@/app/actions/documents/reindex"));
  ({ POST: processRoute } = await import("@/app/api/ingestion/process/route"));
  const cache = await import("@/lib/embeddings/cache");
  clearEmbeddingCache = () => cache.embeddingCache.clear();
});

after(async () => {
  await stopHarness();
});

beforeEach(() => {
  resetState();
  clearEmbeddingCache();
  embeddingGate.hold = false;
  enterNextRequest();
});

function user() {
  return signIn({ id: randomUUID(), email: "member@example.com" });
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settleBurst(limit: number) {
  let last = -1;
  let stable = 0;
  for (let i = 0; i < 80; i++) {
    const seen = embeddingGate.calls.length;
    if (seen >= limit) break;
    if (seen === last) stable += 1;
    else {
      last = seen;
      stable = 0;
    }
    if (stable >= 8 && seen > 0) break;
    await delay(25);
  }
  embeddingGate.hold = false;
  embeddingGate.releaseAll();
  let quiet = 0;
  let marker = -1;
  for (let i = 0; i < 80; i++) {
    if (embeddingGate.waiters.length > 0) embeddingGate.releaseAll();
    const snapshot = embeddingGate.calls.length + allChunks().length + embeddingGate.waiters.length;
    if (snapshot === marker && embeddingGate.waiters.length === 0) quiet += 1;
    else {
      marker = snapshot;
      quiet = 0;
    }
    if (quiet >= 6) return;
    await delay(25);
  }
}

async function indexOnce(documentId: string, userId: string) {
  embeddingGate.hold = false;
  embeddingGate.reset();
  clearEmbeddingCache();
  await processDocument(documentId, userId);
  const rows = chunksFor(documentId).length;
  assert.ok(rows > 0, "a single processing should store the document's chunks");
  embeddingGate.reset();
  return rows;
}

function assertSingleCopy(documentId: string, baselineRows: number, providerCalls: number) {
  const rows = chunksFor(documentId).length;
  assert.equal(
    rows,
    baselineRows,
    `processing the same document again stored ${rows} chunk rows in the shared table after a single copy of ${baselineRows} was already stored`,
  );
  assert.ok(
    providerCalls <= 1,
    `processing the same document again issued ${providerCalls} calls to the shared embedding API`,
  );
}

test("sequential reprocessing keeps one stored copy when the in-memory embedding cache is warm", async () => {
  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "txt", text: TEXT });
  const baseline = await indexOnce(document.id, owner.id);

  for (let i = 0; i < REPEATS; i++) {
    await processDocument(document.id, owner.id).catch(() => undefined);
  }

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
});

test("sequential reprocessing does not spend the shared embedding API once per request when the cache is cold", async () => {
  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "txt", text: TEXT });
  const baseline = await indexOnce(document.id, owner.id);

  for (let i = 0; i < REPEATS; i++) {
    clearEmbeddingCache();
    await processDocument(document.id, owner.id).catch(() => undefined);
  }

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
});

test("parallel reprocessing does not multiply embedding calls or chunk rows for one document", async () => {
  const other = user();
  const otherDocument = seedDocument({ userId: other.id, fileType: "txt", text: TEXT });
  const otherBaseline = await indexOnce(otherDocument.id, other.id);

  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "txt", text: TEXT });
  const baseline = await indexOnce(document.id, owner.id);

  clearEmbeddingCache();
  embeddingGate.hold = true;
  embeddingGate.reset();
  const pending = Promise.all(
    Array.from({ length: REPEATS }, () => processDocument(document.id, owner.id).catch(() => undefined)),
  );
  await settleBurst(REPEATS);
  await pending;

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
  assert.equal(
    chunksFor(otherDocument.id).length,
    otherBaseline,
    "another member's chunks in the same database changed while the first member reprocessed a document",
  );
  assert.equal(allChunks().length, baseline + otherBaseline);
});

test("reprocessing one URL document does not multiply stored copies or embedding calls", async () => {
  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "url", text: TEXT });
  const baseline = await indexOnce(document.id, owner.id);

  clearEmbeddingCache();
  embeddingGate.hold = true;
  embeddingGate.reset();
  const pending = Promise.all(
    Array.from({ length: REPEATS }, () => processDocument(document.id, owner.id).catch(() => undefined)),
  );
  await settleBurst(REPEATS);
  await pending;

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
});

const PDF_BYTES = Buffer.from(`%PDF-1.1
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 68>>stream
BT /F1 12 Tf 20 80 Td (Owned pdf sentence about embeddings. Another sentence follows.) Tj ET
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`);

test("reprocessing one PDF does not multiply stored copies or embedding calls", async () => {
  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "pdf", text: "", bytes: PDF_BYTES });
  const baseline = await indexOnce(document.id, owner.id);

  clearEmbeddingCache();
  embeddingGate.hold = true;
  embeddingGate.reset();
  const pending = Promise.all(
    Array.from({ length: REPEATS }, () => processDocument(document.id, owner.id).catch(() => undefined)),
  );
  await settleBurst(REPEATS);
  await pending;

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
});

test("repeated ingestion API requests for one owned document do not multiply cost", async () => {
  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "txt", text: TEXT });
  const baseline = await indexOnce(document.id, owner.id);

  clearEmbeddingCache();
  embeddingGate.hold = true;
  embeddingGate.reset();
  const pending = Promise.all(
    Array.from({ length: REPEATS }, () =>
      processRoute(new Request("http://app.local/api/ingestion/process", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ documentId: document.id }),
      })).catch(() => undefined),
    ),
  );
  await settleBurst(REPEATS);
  await pending;

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
});

test("repeated reindex actions for one owned document do not multiply cost", async () => {
  const owner = user();
  const document = seedDocument({ userId: owner.id, fileType: "txt", text: TEXT });
  const baseline = await indexOnce(document.id, owner.id);

  clearEmbeddingCache();
  embeddingGate.hold = true;
  embeddingGate.reset();
  const pending = Promise.all(
    Array.from({ length: REPEATS }, () => reindexDocument(document.id).catch(() => undefined)),
  );
  await settleBurst(REPEATS);
  await pending;

  assertSingleCopy(document.id, baseline, embeddingGate.calls.length);
});
