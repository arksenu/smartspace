/**
 * Cross-account disclosure through performance_stats_hourly and
 * performance_stats_daily (supabase/migrations/006_performance_metrics.sql).
 *
 * The analytics page reads performance_metrics through getStats, which keeps
 * only the signed-in user's rows (lib/analytics/performance.ts). These views
 * aggregate every account and, as created, run with their owner's rights, so
 * row security on the base table does not apply to them. Supabase grants
 * anon and authenticated access to new public relations, and PostgREST exposes
 * those views on the REST API.
 *
 * This test applies that migration on a database with those grants, stores
 * metrics the same way the tracker flush does (operation, duration_ms,
 * metadata, recorded_at, user_id), then reads the views as PostgREST does:
 * set_config('role', ...) and set_config('request.jwt.claims', ...).
 * It fails while another account's operation names, counts, or latencies
 * come back, and passes once they do not. Row security on the base table is
 * not added here: the views must keep other accounts hidden on their own.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrationPath = path.join(repoRoot, "supabase/migrations/006_performance_metrics.sql");

const USER_A = "11111111-1111-1111-1111-111111111111";
const USER_B = "22222222-2222-2222-2222-222222222222";
const DB_NAME = "ss_perf_stats_disclosure";

const ACCOUNT_A = {
  id: USER_A,
  operation: "embedding_generation",
  durationMs: 10,
  rows: 2,
};
const ACCOUNT_B = {
  id: USER_B,
  operation: "vector_search",
  durationMs: 5000,
  rows: 1,
};

function psqlArgs(database, extra = []) {
  return ["-v", "ON_ERROR_STOP=1", "-d", database, ...extra];
}

let psqlCommand;

function connectionFailure(error) {
  const text = `${error?.stderr || ""}${error?.stdout || ""}${error?.message || ""}`;
  return (
    error?.code === "ENOENT" ||
    /peer authentication|password authentication|role .* does not exist|could not connect|connection to server|command not found|No such file/i.test(
      text
    )
  );
}

function resolvePsqlCommand() {
  if (psqlCommand) return psqlCommand;
  const candidates = [
    ["psql"],
    ["sudo", ["-u", "postgres", "psql"]],
  ];
  let lastError;
  for (const [cmd, prefix] of candidates) {
    const args = [...(prefix ?? []), "-d", "postgres", "-At", "-c", "SELECT 1"];
    try {
      execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      psqlCommand = prefix ? [cmd, prefix] : [cmd, []];
      return psqlCommand;
    } catch (error) {
      lastError = error;
      if (!connectionFailure(error)) break;
    }
  }
  const stderr = lastError?.stderr ? String(lastError.stderr) : "";
  throw new Error(stderr.trim() || "psql is not available");
}

function runPsql(database, sql, { tuplesOnly = false } = {}) {
  const [cmd, prefix] = resolvePsqlCommand();
  const extra = tuplesOnly ? ["-At"] : [];
  try {
    return execFileSync(cmd, [...prefix, ...psqlArgs(database, extra)], {
      encoding: "utf8",
      input: sql,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr) : "";
    const stdout = error?.stdout ? String(error.stdout) : "";
    const wrapped = new Error(`${stderr}\n${stdout}`.trim() || error?.message || "psql failed");
    wrapped.cause = error;
    throw wrapped;
  }
}

function admin(sql) {
  return runPsql("postgres", sql);
}

function db(sql, options) {
  return runPsql(DB_NAME, sql, options);
}

function isHiddenFromApi(message) {
  const text = message.toLowerCase();
  return (
    text.includes("permission denied") ||
    text.includes("insufficient_privilege") ||
    (text.includes("does not exist") && text.includes("performance_stats_"))
  );
}

function readStats(role, userId) {
  const claims = JSON.stringify({ sub: userId ?? "", role }).replaceAll("'", "''");
  const sql = `
BEGIN;
SELECT set_config('role', '${role}', true);
SELECT set_config('request.jwt.claims', '${claims}', true);
SELECT json_build_object(
  'probe', true,
  'hourly', COALESCE((SELECT json_agg(to_jsonb(h)) FROM performance_stats_hourly h), '[]'::json),
  'daily', COALESCE((SELECT json_agg(to_jsonb(d)) FROM performance_stats_daily d), '[]'::json)
)::text;
COMMIT;
`;
  try {
    const out = db(sql, { tuplesOnly: true });
    const line = out
      .split("\n")
      .map((row) => row.trim())
      .find((row) => row.startsWith('{"probe"'));
    if (!line) {
      throw new Error(`No stats payload returned:\n${out}`);
    }
    return { denied: false, payload: JSON.parse(line) };
  } catch (error) {
    if (isHiddenFromApi(error.message)) {
      return { denied: true, payload: null };
    }
    throw error;
  }
}

function disclosesOtherAccount(rows, other) {
  return rows.some((row) => {
    const serialized = JSON.stringify(row);
    if (serialized.includes(other.operation)) return true;
    return Object.values(row).some((value) => Number(value) === other.durationMs);
  });
}

function assertIsolated(result, other) {
  if (result.denied) return;
  for (const view of ["hourly", "daily"]) {
    const rows = result.payload[view] ?? [];
    assert.equal(
      disclosesOtherAccount(rows, other),
      false,
      `performance_stats_${view} disclosed ${other.operation} usage (${other.durationMs}ms) to another account: ${JSON.stringify(rows)}`
    );
  }
}

test("performance stats views do not disclose another account's usage", () => {
  admin(`
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid();
    DROP DATABASE IF EXISTS ${DB_NAME};
    CREATE DATABASE ${DB_NAME};
  `);

  try {
    db(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;

      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          CREATE ROLE anon NOLOGIN NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN NOINHERIT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
        END IF;
      END
      $$;

      GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY
      );
      CREATE OR REPLACE FUNCTION auth.uid()
      RETURNS uuid
      LANGUAGE sql
      STABLE
      AS $fn$
        SELECT coalesce(
          nullif(current_setting('request.jwt.claim.sub', true), ''),
          (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
        )::uuid
      $fn$;
      GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
      GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;

      INSERT INTO auth.users (id) VALUES ('${USER_A}'), ('${USER_B}')
      ON CONFLICT (id) DO NOTHING;
    `);

    db(readFileSync(migrationPath, "utf8"));

    db(`
      INSERT INTO performance_metrics (operation, duration_ms, metadata, recorded_at, user_id)
      SELECT '${ACCOUNT_A.operation}', ${ACCOUNT_A.durationMs}, '{}'::jsonb, now(), '${ACCOUNT_A.id}'
      FROM generate_series(1, ${ACCOUNT_A.rows});
      INSERT INTO performance_metrics (operation, duration_ms, metadata, recorded_at, user_id)
      SELECT '${ACCOUNT_B.operation}', ${ACCOUNT_B.durationMs}, '{}'::jsonb, now(), '${ACCOUNT_B.id}'
      FROM generate_series(1, ${ACCOUNT_B.rows});
    `);

    const accountA = readStats("authenticated", USER_A);
    assertIsolated(accountA, ACCOUNT_B);

    const accountB = readStats("authenticated", USER_B);
    assertIsolated(accountB, ACCOUNT_A);

    const anon = readStats("anon", null);
    if (!anon.denied) {
      for (const view of ["hourly", "daily"]) {
        const rows = anon.payload[view] ?? [];
        assert.deepEqual(
          rows,
          [],
          `performance_stats_${view} disclosed workspace usage to the anon role: ${JSON.stringify(rows)}`
        );
      }
    }
  } finally {
    admin(`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid();
      DROP DATABASE IF EXISTS ${DB_NAME};
    `);
  }
});
