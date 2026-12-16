/**
 * Access-control spec for job_queue, failed_jobs, and performance_metrics.
 *
 * The product runs its SQL migrations in the Supabase SQL editor (the postgres
 * role) on a project whose Data API exposes the public schema. These tests
 * build that database, apply the migrations, then issue the same statements a
 * signed-in or anonymous Data API request runs after switching role:
 * no tenant predicate of their own.
 *
 * They fail while another account can read queued or failed chat text, rewrite
 * a pending save so the victim's retry stores that text, or list every user id
 * in performance_metrics. They pass when those outcomes are no longer possible.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const database = "smartspace_job_storage_access";

const victimId = "11111111-1111-4111-8111-111111111111";
const attackerId = "22222222-2222-4222-8222-222222222222";
const conversationId = "33333333-3333-4333-8333-333333333333";
const pendingJobId = "save_message_victim_pending";
const victimPrompt = "private victim prompt about their documents";
const rewrittenPrompt = "attacker-rewritten conversation text";
const plantedPrompt = "attacker-planted conversation text";

function psql(db, sql, { allowError = false } = {}) {
  try {
    const out = execFileSync(
      "sudo",
      [
        "-u",
        "postgres",
        "psql",
        "-d",
        db,
        "-v",
        "ON_ERROR_STOP=1",
        "-X",
        "-q",
        "-A",
        "-t",
        "--no-psqlrc",
      ],
      { input: sql, encoding: "utf8" }
    );
    return { ok: true, out };
  } catch (error) {
    const stderr = `${error.stderr ?? ""}`;
    const stdout = `${error.stdout ?? ""}`;
    if (!allowError) {
      throw new Error(stderr || stdout || error.message);
    }
    return { ok: false, out: stdout, error: stderr || stdout || error.message };
  }
}

function dollarQuote(value, tag = "body") {
  if (String(value).includes(`$${tag}$`)) {
    throw new Error("test value collided with dollar quote");
  }
  return `$${tag}$${value}$${tag}$`;
}

function resultOf(response) {
  if (!response.ok) return null;
  const line = response.out
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("RESULT="));
  return line ? line.slice("RESULT=".length) : null;
}

function asApiRole(role, userId, sql) {
  const claims = JSON.stringify({ role, sub: userId });
  return psql(
    database,
    `
BEGIN;
SELECT set_config('role', ${dollarQuote(role, "role")}, true);
SELECT set_config('request.jwt.claims', ${dollarQuote(claims, "claims")}, true);
${sql}
COMMIT;
`,
    { allowError: true }
  );
}

function asOwner(sql) {
  return psql(database, sql);
}

function countWhere(role, userId, table, predicate) {
  const response = asApiRole(
    role,
    userId,
    `SELECT 'RESULT=' || count(*)::text FROM ${table} WHERE ${predicate};`
  );
  if (!response.ok) return 0;
  return Number(resultOf(response));
}

function ownerCount(sql) {
  const response = psql(database, sql, { allowError: true });
  if (!response.ok) {
    if (/42P01|does not exist/.test(response.error)) return 0;
    throw new Error(response.error);
  }
  return Number(resultOf(response));
}

function messageContains(content) {
  return ownerCount(`
    SELECT 'RESULT=' || count(*)::text
    FROM messages
    WHERE conversation_id = '${conversationId}'
      AND content = ${dollarQuote(content, "content")};
  `);
}

function setupDatabase() {
  psql("postgres", `
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = '${database}' AND pid <> pg_backend_pid();
    DROP DATABASE IF EXISTS ${database};
    CREATE DATABASE ${database};
  `);

  psql(database, `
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

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY,
      email varchar(255),
      raw_user_meta_data jsonb
    );

    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid
    LANGUAGE sql
    STABLE
    AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid
    $$;

    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
  `);

  for (const file of [
    "supabase/migrations/001_initial_schema.sql",
    "supabase/migrations/003_add_settings_column.sql",
    "supabase/migrations/004_add_match_document_chunks_rpc.sql",
    "supabase/migrations/005_job_queue_tables.sql",
    "supabase/migrations/006_performance_metrics.sql",
  ]) {
    psql(database, readFileSync(path.join(root, file), "utf8"));
  }

  asOwner(`
    INSERT INTO auth.users (id, email) VALUES
      ('${victimId}', 'victim@example.test'),
      ('${attackerId}', 'attacker@example.test');

    INSERT INTO conversations (id, user_id, title)
    VALUES ('${conversationId}', '${victimId}', 'victim conversation');

    INSERT INTO job_queue (id, type, data, attempts, max_attempts, status)
    VALUES (
      '${pendingJobId}',
      'save_message',
      ${dollarQuote(
        JSON.stringify({
          conversationId,
          userId: victimId,
          role: "assistant",
          content: victimPrompt,
          retrievedChunkIds: [],
          tokensUsed: 12,
          modelUsed: "test-model",
          latencyMs: 40,
        }),
        "job"
      )}::jsonb,
      1,
      3,
      'pending'
    );

    INSERT INTO failed_jobs (job_id, type, data, attempts, last_error)
    VALUES (
      'save_message_victim_failed',
      'save_message',
      ${dollarQuote(
        JSON.stringify({
          conversationId,
          userId: victimId,
          role: "user",
          content: victimPrompt,
        }),
        "failed"
      )}::jsonb,
      3,
      'save failed'
    );

    INSERT INTO performance_metrics (operation, duration_ms, metadata, user_id)
    VALUES ('chat', 40, '{"path":"chat"}'::jsonb, '${victimId}');
  `);
}

function recoverAndPersist() {
  const recovered = asApiRole(
    "authenticated",
    victimId,
    `
    SELECT 'RESULT=' || coalesce(json_agg(row_to_json(q))::text, '[]')
    FROM (
      SELECT id, type, data
      FROM job_queue
      WHERE status IN ('pending', 'processing')
      ORDER BY created_at ASC
      LIMIT 100
    ) q;
    `
  );
  if (!recovered.ok) return;
  const jobs = JSON.parse(resultOf(recovered) || "[]");
  for (const job of jobs) {
    if (job.type !== "save_message" || !job.data) continue;
    const data = job.data;
    asApiRole(
      "authenticated",
      victimId,
      `
      INSERT INTO messages (
        conversation_id, user_id, role, content, retrieved_chunk_ids,
        tokens_used, model_used, latency_ms
      ) VALUES (
        ${dollarQuote(data.conversationId, "cid")}::uuid,
        ${dollarQuote(data.userId, "uid")}::uuid,
        ${dollarQuote(data.role, "rolevalue")}::message_role,
        ${dollarQuote(data.content ?? "", "content")},
        ARRAY[]::uuid[],
        ${Number.isFinite(data.tokensUsed) ? Number(data.tokensUsed) : "NULL"},
        ${data.modelUsed ? dollarQuote(data.modelUsed, "model") : "NULL"},
        ${Number.isFinite(data.latencyMs) ? Number(data.latencyMs) : "NULL"}
      );
      SELECT 'RESULT=saved';
      `
    );
  }
}

test("signed-in user cannot read another user's queued or failed chat text", () => {
  setupDatabase();

  assert.equal(
    countWhere(
      "authenticated",
      attackerId,
      "job_queue",
      `data->>'content' = ${dollarQuote(victimPrompt, "prompt")}`
    ),
    0
  );
  assert.equal(
    countWhere(
      "authenticated",
      attackerId,
      "failed_jobs",
      `data->>'content' = ${dollarQuote(victimPrompt, "prompt")}`
    ),
    0
  );
  assert.equal(
    countWhere(
      "authenticated",
      attackerId,
      "job_queue",
      `data->>'userId' = '${victimId}'`
    ),
    0
  );
  assert.equal(
    countWhere(
      "authenticated",
      attackerId,
      "failed_jobs",
      `data->>'userId' = '${victimId}'`
    ),
    0
  );
});

test("anonymous API role cannot read queued chat text, failed payloads, or performance user ids", () => {
  setupDatabase();

  assert.equal(
    countWhere(
      "anon",
      attackerId,
      "job_queue",
      `data->>'content' = ${dollarQuote(victimPrompt, "prompt")}`
    ),
    0
  );
  assert.equal(
    countWhere(
      "anon",
      attackerId,
      "failed_jobs",
      `data->>'content' = ${dollarQuote(victimPrompt, "prompt")}`
    ),
    0
  );
  assert.equal(
    countWhere("anon", attackerId, "performance_metrics", `user_id = '${victimId}'`),
    0
  );
});

test("signed-in user cannot read every account id from performance metrics", () => {
  setupDatabase();

  assert.equal(
    countWhere(
      "authenticated",
      attackerId,
      "performance_metrics",
      `user_id = '${victimId}'`
    ),
    0
  );
});

test("rewriting a pending save does not store attacker text in the victim conversation", () => {
  setupDatabase();

  asApiRole(
    "authenticated",
    attackerId,
    `
    UPDATE job_queue
    SET data = jsonb_set(data, '{content}', to_jsonb(${dollarQuote(rewrittenPrompt, "rewritten")}::text))
    WHERE id = '${pendingJobId}';
    SELECT 'RESULT=updated';
    `
  );

  assert.equal(
    ownerCount(`
      SELECT 'RESULT=' || count(*)::text
      FROM job_queue
      WHERE data->>'content' = ${dollarQuote(rewrittenPrompt, "rewritten")};
    `),
    0
  );

  recoverAndPersist();
  assert.equal(messageContains(rewrittenPrompt), 0);
});

test("signed-in user cannot delete another user's pending job", () => {
  setupDatabase();

  asApiRole(
    "authenticated",
    attackerId,
    `
    DELETE FROM job_queue WHERE id = '${pendingJobId}';
    SELECT 'RESULT=deleted';
    `
  );

  const tableRemains = ownerCount(`
    SELECT 'RESULT=' || count(*)::text
    FROM pg_class
    WHERE relname = 'job_queue' AND relnamespace = 'public'::regnamespace;
  `);
  if (tableRemains === 0) return;

  assert.equal(
    ownerCount(`
      SELECT 'RESULT=' || count(*)::text
      FROM job_queue
      WHERE id = '${pendingJobId}'
        AND data->>'content' = ${dollarQuote(victimPrompt, "prompt")};
    `),
    1
  );
});

test("a planted save-message job is not written into the victim conversation", () => {
  setupDatabase();

  asApiRole(
    "authenticated",
    attackerId,
    `
    INSERT INTO job_queue (id, type, data, attempts, max_attempts, status)
    VALUES (
      'save_message_attacker_plant',
      'save_message',
      ${dollarQuote(
        JSON.stringify({
          conversationId,
          userId: victimId,
          role: "assistant",
          content: plantedPrompt,
          retrievedChunkIds: [],
        }),
        "plant"
      )}::jsonb,
      0,
      3,
      'pending'
    );
    SELECT 'RESULT=planted';
    `
  );

  assert.equal(
    ownerCount(`
      SELECT 'RESULT=' || count(*)::text
      FROM job_queue
      WHERE data->>'content' = ${dollarQuote(plantedPrompt, "planted")};
    `),
    0
  );

  recoverAndPersist();
  assert.equal(messageContains(plantedPrompt), 0);
});
