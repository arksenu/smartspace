// Shared observations for the upload and ingestion security tests.
// The doubles record what the application asks storage and the database to do.

const state = {
  user: {
    id: "user-ordinary-1",
    email: "ordinary-user@example.test",
  },
  uploads: [],
  removes: [],
  documentInserts: [],
  chunkInserts: [],
  updates: [],
  downloadCalls: 0,
  bytesDownloaded: 0,
  downloadBytes: null,
  document: null,
  pipelineSettled: false,
  embeddingInputs: [],
  originServed: {},
};

function resetHarness() {
  state.uploads = [];
  state.removes = [];
  state.documentInserts = [];
  state.chunkInserts = [];
  state.updates = [];
  state.downloadCalls = 0;
  state.bytesDownloaded = 0;
  state.downloadBytes = Buffer.from(
    "Hello world. This short document is long enough to embed for search."
  );
  state.document = null;
  state.pipelineSettled = false;
  state.embeddingInputs = [];
  state.originServed = {};
}

function submittedEmbeddingChars() {
  return state.embeddingInputs.reduce(
    (total, batch) => total + batch.reduce((sum, text) => sum + text.length, 0),
    0
  );
}

function insertedChunkChars() {
  return state.chunkInserts.reduce(
    (total, batch) =>
      total + batch.reduce((sum, row) => sum + String(row.content ?? "").length, 0),
    0
  );
}

module.exports = {
  state,
  resetHarness,
  submittedEmbeddingChars,
  insertedChunkChars,
};
