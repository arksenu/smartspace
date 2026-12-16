import assert from "node:assert/strict";
import { register } from "node:module";
import { after, before, describe, test } from "node:test";
import {
  DOCUMENT_ID,
  LIBRARY_SIZE,
  MAX_RESULTS,
  USER_ID,
  callMatchFunction,
  resetObservations,
  setupDatabase,
  state,
} from "./search-limit-state.mjs";

register(new URL("./alias-hooks.mjs", import.meta.url), {
  parentURL: import.meta.url,
});

const { POST } = await import("../app/api/search/route.ts");
const { retrieveTopKChunks } = await import("../lib/vector/retrieval.ts");

function searchRequest(body) {
  return new Request("http://localhost:3004/api/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function postSearch(body) {
  resetObservations();
  const response = await POST(searchRequest(body));
  const payload = await response.json();
  return { response, payload };
}

function assertBoundedPage(payload) {
  const results = Array.isArray(payload.results) ? payload.results : [];
  assert.ok(
    results.length <= MAX_RESULTS,
    `response serialized ${results.length} chunks`
  );
  assert.ok(
    state.materializedRows <= MAX_RESULTS,
    `search held ${state.materializedRows} chunks in memory`
  );
  for (const matchCount of state.rpcMatchCounts) {
    assert.ok(
      Number.isInteger(matchCount) && matchCount >= 1 && matchCount <= MAX_RESULTS,
      `database match count was ${matchCount}`
    );
  }
  for (const readCount of state.tableReadCounts) {
    assert.ok(readCount <= MAX_RESULTS, `fallback query loaded ${readCount} chunks`);
  }
  return results;
}

describe("semantic search result count", { concurrency: false }, () => {
  before(async () => {
    await setupDatabase();
  });

  after(async () => {
    await state.sql?.end({ timeout: 1 });
  });

  test("a result count the search screen offers returns that many owned chunks", async () => {
    const { response, payload } = await postSearch({ query: "owned chunk", topK: 10 });
    assert.equal(response.status, 200);
    const results = assertBoundedPage(payload);
    assert.equal(results.length, 10);
    assert.ok(results.every((result) => result.chunkId && result.content && result.documentId));
  });

  test("the largest result count the search screen offers is accepted", async () => {
    const { response, payload } = await postSearch({ query: "owned chunk", topK: MAX_RESULTS });
    assert.equal(response.status, 200);
    const results = assertBoundedPage(payload);
    assert.equal(results.length, MAX_RESULTS);
  });

  test("the default result count stays within the same bound", async () => {
    const { response, payload } = await postSearch({ query: "owned chunk" });
    assert.equal(response.status, 200);
    const results = assertBoundedPage(payload);
    assert.ok(results.length >= 1 && results.length <= 10);
  });

  test("a 32-bit result count cannot return or load the caller's whole library", async () => {
    const { payload } = await postSearch({ query: "owned chunk", topK: 2147483647 });
    const results = assertBoundedPage(payload);
    assert.ok(results.length < LIBRARY_SIZE);
    assert.ok(!state.rpcMatchCounts.includes(2147483647));
  });

  test("a result count above the screen maximum cannot widen the page", async () => {
    const { payload } = await postSearch({ query: "owned chunk", topK: MAX_RESULTS + 1 });
    const results = assertBoundedPage(payload);
    assert.ok(results.length <= MAX_RESULTS);
  });

  test("a non-integer result count cannot load the library", async () => {
    for (const topK of [1e20, 10.5, "2147483647", -1, 0, null]) {
      const { payload } = await postSearch({ query: "owned chunk", topK });
      const results = assertBoundedPage(payload);
      assert.ok(results.length <= MAX_RESULTS, `topK ${topK} serialized ${results.length}`);
    }
  });

  test("a document filter does not bypass the result cap", async () => {
    const { payload } = await postSearch({
      query: "owned chunk",
      topK: 2147483647,
      documentId: DOCUMENT_ID,
    });
    const results = assertBoundedPage(payload);
    assert.ok(results.every((result) => result.documentId === DOCUMENT_ID));
  });

  test("verified retrieval does not load the caller's whole library", async () => {
    resetObservations();
    const results = await retrieveTopKChunks("owned chunk", USER_ID);
    assert.ok(results.length <= MAX_RESULTS, `verified retrieval returned ${results.length}`);
    assert.ok(
      state.materializedRows <= MAX_RESULTS,
      `verified retrieval held ${state.materializedRows} chunks in memory`
    );
  });

  test("the match function itself refuses an uncapped page", async () => {
    let rows;
    try {
      rows = await callMatchFunction(2147483647);
    } catch (error) {
      assert.fail(
        `match_document_chunks did not return a page of at most ${MAX_RESULTS} rows: ${error.message}`
      );
    }
    assert.ok(rows.length >= 1 && rows.length <= MAX_RESULTS, `function returned ${rows.length} rows`);
  });

  test("the match function treats a null count as a bounded page", async () => {
    let rows;
    try {
      rows = await callMatchFunction(null);
    } catch (error) {
      assert.fail(
        `match_document_chunks did not return a page of at most ${MAX_RESULTS} rows: ${error.message}`
      );
    }
    assert.ok(rows.length >= 1 && rows.length <= MAX_RESULTS, `function returned ${rows.length} rows`);
  });
});
