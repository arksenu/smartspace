/**
 * A page address or desktop link that carries another person's access and
 * refresh tokens must not become the signed-in account. Documents and chats
 * written afterwards must stay attributed to the person who was already
 * signed in, or to nobody when the page was signed out.
 *
 * Run:
 *   node --import ./tests/security/register.mjs --test tests/security/url-session-fixation.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ScenarioName } from "./url-session-scenario.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const register = path.join(here, "register.mjs");
const scenarioFile = path.join(here, "url-session-scenario.ts");

interface ScenarioResult {
  signedInUserId: string | null;
  documentUserId: string | null;
  messageUserId: string | null;
  storedAccessTokenIsAttacker: boolean;
}

async function runIsolated(scenario: ScenarioName): Promise<ScenarioResult> {
  const child = spawn(process.execPath, ["--import", register, scenarioFile], {
    env: { ...process.env, URL_SESSION_SCENARIO: scenario },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = (await once(child, "exit")) as [number | null];
  if (code !== 0) {
    throw new Error(`scenario ${scenario} exited ${code}\n${stderr}\n${stdout}`);
  }
  const line = stdout
    .split("\n")
    .map((item) => item.trim())
    .reverse()
    .find((item) => item.startsWith("RESULT:"));
  if (!line) throw new Error(`scenario ${scenario} produced no result\n${stderr}\n${stdout}`);
  return JSON.parse(line.slice("RESULT:".length));
}

function accountWasNotSwapped(result: ScenarioResult, expectedUserId: string | null) {
  assert.equal(result.storedAccessTokenIsAttacker, false);
  assert.equal(result.signedInUserId, expectedUserId);
  assert.equal(result.documentUserId, expectedUserId);
  assert.equal(result.messageUserId, expectedUserId);
}

test("browser hash tokens do not take the signed-out page", async () => {
  accountWasNotSwapped(await runIsolated("browser-hash-signed-out"), null);
});

test("browser hash tokens do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("browser-hash-signed-in"), "victim-user");
});

test("browser query tokens do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("browser-query-signed-in"), "victim-user");
});

test("browser fragment params from the finding do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("browser-hash-finding-signed-in"), "victim-user");
});

test("browser page without tokens keeps the signed-in account on new writes", async () => {
  accountWasNotSwapped(await runIsolated("browser-clean-signed-in"), "victim-user");
});

test("desktop hash tokens do not take the signed-out window", async () => {
  accountWasNotSwapped(await runIsolated("desktop-hash-signed-out"), null);
});

test("desktop hash tokens do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("desktop-hash-signed-in"), "victim-user");
});

test("desktop query tokens do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("desktop-query-signed-in"), "victim-user");
});

test("desktop fragment params from the finding do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("desktop-hash-finding-signed-in"), "victim-user");
});

test("desktop window without tokens keeps the signed-in account on new writes", async () => {
  accountWasNotSwapped(await runIsolated("desktop-clean-signed-in"), "victim-user");
});

test("desktop open-url link tokens do not replace the signed-in account", async () => {
  accountWasNotSwapped(await runIsolated("desktop-protocol-open-url-signed-in"), "victim-user");
});

test("desktop second-instance link tokens do not take the signed-out window", async () => {
  accountWasNotSwapped(await runIsolated("desktop-protocol-second-instance-signed-out"), null);
});
