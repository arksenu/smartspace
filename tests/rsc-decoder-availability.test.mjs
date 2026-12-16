/**
 * Security property: a request an anonymous caller can send to a public App
 * Router page must not stop the process from answering later requests.
 *
 * These tests fail while the shipped server-action decoder hangs the process,
 * and pass once that decoder finishes the request and keeps serving.
 *
 * Prerequisite: a production build of this app (`npx next build`).
 * Run: node --test tests/rsc-decoder-availability.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const boundary = "----RscDecoderAvailability";
const followUpTimeoutMs = 2000;

function multipartBody(fields) {
  const chunks = [];
  for (const [name, value] of fields) {
    chunks.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
        `${value}\r\n`
    );
  }
  chunks.push(`--${boundary}--\r\n`);
  return Buffer.from(chunks.join(""));
}

function unknownActionId() {
  const manifestPath = path.join(
    appRoot,
    ".next",
    "server",
    "server-reference-manifest.json"
  );
  const reserved = new Set();
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const runtime of ["node", "edge"]) {
      for (const id of Object.keys(manifest[runtime] ?? {})) {
        reserved.add(id);
      }
    }
  }
  const candidate = "not-a-registered-action";
  assert.equal(reserved.has(candidate), false);
  return candidate;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function request({ port, method, requestPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        method,
        headers: {
          ...headers,
          ...(body ? { "content-length": body.length } : {}),
        },
        timeout: followUpTimeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("request timed out"));
    });
    req.on("error", reject);
    if (body) req.end(body);
    else req.end();
  });
}

async function waitForServer(port, child) {
  const deadline = Date.now() + 20000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next start exited with code ${child.exitCode}`);
    }
    try {
      const status = await request({ port, method: "GET", requestPath: "/login" });
      if (status > 0) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`server did not answer /login (${lastError?.message ?? "no response"})`);
}

function startServer(port) {
  const child = spawn(
    "npx",
    ["next", "start", "-p", String(port), "-H", "127.0.0.1"],
    {
      cwd: appRoot,
      detached: true,
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "placeholder-anon",
        SUPABASE_SERVICE_ROLE_KEY: "placeholder-service",
        OPENAI_API_KEY: "placeholder",
        GROQ_API_KEY: "placeholder",
        ANTHROPIC_API_KEY: "placeholder",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: "ignore",
    }
  );
  return child;
}

function stopServer(child) {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

async function withServer(fn) {
  if (!fs.existsSync(path.join(appRoot, ".next", "BUILD_ID"))) {
    throw new Error("Missing production build. Run `npx next build` in the app root first.");
  }
  const port = await freePort();
  const child = startServer(port);
  try {
    await waitForServer(port, child);
    await fn(port);
  } finally {
    stopServer(child);
  }
}

function postAction(port, requestPath, fields) {
  return request({
    port,
    method: "POST",
    requestPath,
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "next-action": unknownActionId(),
    },
    body: multipartBody(fields),
  });
}

async function assertStillServing(port, paths) {
  for (const requestPath of paths) {
    const status = await request({ port, method: "GET", requestPath });
    assert.ok(status > 0, `${requestPath} did not answer after the crafted request`);
  }
}

test("login keeps serving after a self-referential server-action body", async () => {
  await withServer(async (port) => {
    await postAction(port, "/login", [["0", '"hello"']]);
    await assertStillServing(port, ["/login"]);

    await postAction(port, "/login", [["0", '"$@0"']]).catch(() => {});
    await assertStillServing(port, ["/login", "/signup", "/"]);
  });
});

test("home keeps serving after a self-referential server-action body", async () => {
  await withServer(async (port) => {
    await postAction(port, "/", [["0", '"$@0"']]).catch(() => {});
    await assertStillServing(port, ["/", "/login"]);
  });
});

test("signup keeps serving after a cross-referenced server-action body", async () => {
  await withServer(async (port) => {
    await postAction(port, "/signup", [
      ["0", '"$@1"'],
      ["1", '"$@0"'],
    ]).catch(() => {});
    await assertStillServing(port, ["/signup", "/login"]);
  });
});
