import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { PostgrestClient } from "@supabase/postgrest-js";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Largest result count the search screen can request.
export const MAX_RESULTS = 50;
export const LIBRARY_SIZE = MAX_RESULTS + 30;
export const USER_ID = "00000000-0000-4000-8000-000000000001";
export const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";
export const DOCUMENT_ID = "00000000-0000-4000-8000-0000000000a1";
export const OTHER_DOCUMENT_ID = "00000000-0000-4000-8000-0000000000a2";
export const QUERY_EMBEDDING = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));

const databaseUrl =
  process.env.SEARCH_LIMIT_TEST_DATABASE_URL ??
  "postgres://postgres@127.0.0.1:5432/smartspace_search_test";

export const state = {
  sql: null,
  rpcMatchCounts: [],
  tableReadCounts: [],
  materializedRows: 0,
};

export function resetObservations() {
  state.rpcMatchCounts = [];
  state.tableReadCounts = [];
  state.materializedRows = 0;
}

function vectorLiteral(values) {
  return `[${values.join(",")}]`;
}

function ident(name) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`unexpected column ${name}`);
  }
  return `"${name}"`;
}

export async function handleDatabaseFetch(url, init = {}) {
  const parsed = new URL(url);
  const sql = state.sql;

  if (parsed.pathname.endsWith("/rpc/match_document_chunks")) {
    const args = JSON.parse(init.body);
    state.rpcMatchCounts.push(args.match_count);
    try {
      const rows = await sql.unsafe(
        `SELECT id, document_id, content, similarity, metadata
         FROM match_document_chunks($1::vector, $2::float8, $3::int, $4::uuid, $5::uuid)`,
        [
          vectorLiteral(args.query_embedding),
          args.match_threshold,
          args.match_count,
          args.user_id,
          args.document_id_filter,
        ]
      );
      state.materializedRows += rows.length;
      return Response.json(rows);
    } catch (error) {
      return Response.json(
        { message: error.message, code: error.code ?? "P0001", details: null, hint: null },
        { status: 400 }
      );
    }
  }

  if (parsed.pathname.endsWith("/document_chunks")) {
    const conditions = [];
    const params = [];
    let limit = null;
    let offset = null;

    for (const [key, value] of parsed.searchParams) {
      if (key === "select" || key === "order") continue;
      if (key === "limit") {
        limit = Number(value);
        continue;
      }
      if (key === "offset") {
        offset = Number(value);
        continue;
      }
      if (value === "not.is.null") {
        conditions.push(`${ident(key)} IS NOT NULL`);
        continue;
      }
      if (value.startsWith("eq.")) {
        params.push(value.slice(3));
        conditions.push(`${ident(key)} = $${params.length}`);
        continue;
      }
      throw new Error(`unhandled database filter ${key}=${value}`);
    }

    let query = "SELECT * FROM document_chunks";
    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(" AND ")}`;
    }
    if (limit !== null && Number.isFinite(limit)) {
      query += ` LIMIT ${limit}`;
    }
    if (offset !== null && Number.isFinite(offset)) {
      query += ` OFFSET ${offset}`;
    }

    const rows = await sql.unsafe(query, params);
    state.tableReadCounts.push(rows.length);
    state.materializedRows += rows.length;
    return Response.json(rows);
  }

  return Response.json({ message: `unexpected database URL ${parsed.pathname}` }, { status: 404 });
}

export async function createSearchClient() {
  return new PostgrestClient("http://127.0.0.1:54321/rest/v1", {
    fetch: handleDatabaseFetch,
  });
}

async function installMatchFunction(sql) {
  await sql.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
  await sql.unsafe(`
    DO $$ BEGIN
      CREATE ROLE authenticated;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
  await sql.unsafe("DROP TABLE IF EXISTS document_chunks CASCADE");
  await sql.unsafe(`
    CREATE TABLE document_chunks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id UUID NOT NULL,
      user_id UUID NOT NULL,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      content_tokens INTEGER,
      embedding vector(1536),
      metadata JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
    )
  `);

  const migrationPaths = ["supabase/migrations/004_add_match_document_chunks_rpc.sql"];

  for (const relativePath of migrationPaths) {
    const source = readFileSync(path.join(root, relativePath), "utf8");
    await sql.unsafe(source);
  }

  // Apply any later migration that replaces the match function.
  const { readdirSync } = await import("node:fs");
  const later = readdirSync(path.join(root, "supabase/migrations"))
    .filter((name) => name.endsWith(".sql") && !name.endsWith("_down.sql") && name > "004_add_match_document_chunks_rpc.sql")
    .sort();
  for (const name of later) {
    const source = readFileSync(path.join(root, "supabase/migrations", name), "utf8");
    if (source.includes("match_document_chunks")) {
      await sql.unsafe(source);
    }
  }
}

export async function setupDatabase() {
  if (!state.sql) {
    state.sql = postgres(databaseUrl, { max: 1, prepare: false });
  }
  const sql = state.sql;
  await installMatchFunction(sql);

  const embedding = vectorLiteral(QUERY_EMBEDDING);
  await sql.unsafe(
    `INSERT INTO document_chunks (document_id, user_id, chunk_index, content, embedding)
     SELECT $1, $2, g, 'owned chunk ' || g, $3::vector
     FROM generate_series(1, $4) g`,
    [DOCUMENT_ID, USER_ID, embedding, LIBRARY_SIZE]
  );
  await sql.unsafe(
    `INSERT INTO document_chunks (document_id, user_id, chunk_index, content, embedding)
     SELECT $1, $2, g, 'other user chunk ' || g, $3::vector
     FROM generate_series(1, 5) g`,
    [OTHER_DOCUMENT_ID, OTHER_USER_ID, embedding]
  );
  await sql.unsafe(
    `INSERT INTO document_chunks (document_id, user_id, chunk_index, content, embedding)
     SELECT $1, $2, g, 'other document chunk ' || g, $3::vector
     FROM generate_series(1, 5) g`,
    [OTHER_DOCUMENT_ID, USER_ID, embedding]
  );
}

export async function callMatchFunction(matchCount) {
  return state.sql.unsafe(
    `SELECT id, document_id, content, similarity, metadata
     FROM match_document_chunks($1::vector, 0.005::float8, $2::int, $3::uuid, NULL::uuid)`,
    [vectorLiteral(QUERY_EMBEDDING), matchCount, USER_ID]
  );
}
