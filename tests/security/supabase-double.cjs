// Stand-in for the hosted Supabase client. It records storage and table
// operations and does not open a network connection.
const { state } = require("./harness-state.cjs");

function query(table) {
  const api = {
    update(patch) {
      state.updates.push({ table, patch });
      if (patch && (patch.status === "failed" || patch.status === "completed")) {
        state.pipelineSettled = true;
      }
      return api;
    },
    select() {
      return api;
    },
    eq() {
      return api;
    },
    order() {
      return api;
    },
    insert(rows) {
      const list = Array.isArray(rows) ? rows : [rows];
      if (table === "documents") {
        const stored = list.map((row, index) => ({
          id: row.id ?? `doc-${state.documentInserts.length + index + 1}`,
          ...row,
        }));
        state.documentInserts.push(...stored);
        state.document = stored[0];
        const pending = {
          select() {
            return pending;
          },
          single: async () => ({ data: stored[0], error: null }),
          then(resolve, reject) {
            return Promise.resolve({ data: stored[0], error: null }).then(resolve, reject);
          },
        };
        return pending;
      }
      if (table === "document_chunks") {
        state.chunkInserts.push(list);
        return Promise.resolve({ data: null, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    single() {
      return Promise.resolve({ data: state.document, error: null });
    },
    then(resolve, reject) {
      return Promise.resolve({ data: state.document, error: null }).then(resolve, reject);
    },
  };
  return api;
}

function client() {
  return {
    auth: {
      async getUser() {
        if (!state.user) {
          return { data: { user: null }, error: { message: "no session" } };
        }
        return { data: { user: state.user }, error: null };
      },
    },
    from(table) {
      return query(table);
    },
    storage: {
      from() {
        return {
          async upload(path, file) {
            state.uploads.push({
              path,
              name: file.name,
              type: file.type,
              size: file.size,
            });
            return { error: null };
          },
          async remove(paths) {
            state.removes.push(paths);
            return { error: null };
          },
          async download() {
            state.downloadCalls += 1;
            const bytes = state.downloadBytes ?? Buffer.alloc(0);
            state.bytesDownloaded += bytes.length;
            return { data: new Blob([bytes]), error: null };
          },
        };
      },
    },
  };
}

async function createClient() {
  return client();
}

function createServiceRoleClient() {
  return client();
}

function createClientFromRequest() {
  return {
    client: client(),
    response: { cookies: { getAll: () => [] } },
  };
}

module.exports = {
  createClient,
  createServiceRoleClient,
  createClientFromRequest,
};
