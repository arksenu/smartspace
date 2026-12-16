/**
 * Security properties for URL ingestion.
 *
 * These tests fail while a signed-in user can force the server to buffer an
 * entire remote body and to keep one headless browser per in-flight ingest.
 * They pass once a single ingest cannot retain an arbitrarily large download
 * and parallel ingests cannot each hold their own browser for the navigation
 * timeout.
 *
 * The authenticated entry point is `ingestUrl` in
 * app/actions/documents/upload.ts, which forwards the caller-supplied URL into
 * lib/ingestion/url-ingestion.ts with no size or concurrency guard. These
 * tests call that library function directly so they exercise the fetch and
 * browser work the action awaits before it writes a document.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ingestUrl } from "../../lib/ingestion/url-ingestion.ts";

const HOST = "ingest-fixture.example";
const OFFERED_BODY_BYTES = 32 * 1024 * 1024;
// Far below the offered body and above any modest document cap a fix may choose.
const MAX_ACCEPTED_BODY_BYTES = 16 * 1024 * 1024;
const PARALLEL_INGESTS = 4;

function browserProfiles(): Set<string> {
  let out = "";
  try {
    out = execFileSync("ps", ["-ww", "-eo", "args"], { encoding: "utf8" });
  } catch {
    return new Set();
  }
  const profiles = new Set<string>();
  for (const line of out.split("\n")) {
    const match = line.match(/--user-data-dir=(\S+)/);
    if (!match) continue;
    if (
      line.includes("ms-playwright") ||
      line.includes("playwright_chromium") ||
      line.includes("headless_shell") ||
      line.includes("chromium")
    ) {
      profiles.add(match[1]);
    }
  }
  return profiles;
}

function stopBrowsers(): void {
  for (const signal of ["SIGKILL"]) {
    try {
      execFileSync("pkill", [`-${signal}`, "-f", "playwright_chromiumdev_profile"], {
        stdio: "ignore",
      });
    } catch {
      // pkill exits non-zero when nothing matched.
    }
    try {
      execFileSync("pkill", [`-${signal}`, "-f", "ms-playwright/chromium"], {
        stdio: "ignore",
      });
    } catch {
      // pkill exits non-zero when nothing matched.
    }
  }
}

async function ensureLoopbackHost(): Promise<void> {
  try {
    const resolved = await dns.lookup(HOST);
    if (resolved.address === "127.0.0.1" || resolved.address === "::1") return;
  } catch {
    // Fall through and install a loopback mapping for the fixture hostname.
  }
  const line = `127.0.0.1 ${HOST}\n`;
  try {
    fs.appendFileSync("/etc/hosts", line);
  } catch {
    execFileSync("sudo", ["tee", "-a", "/etc/hosts"], { input: line, stdio: ["pipe", "ignore", "inherit"] });
  }
  const resolved = await dns.lookup(HOST);
  assert.ok(
    resolved.address === "127.0.0.1" || resolved.address === "::1",
    `fixture host ${HOST} did not resolve to loopback`
  );
}

function isBrowserNavigation(req: http.IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  // Chromium's navigation Accept header includes image/avif. The product's
  // fetch() call sets a different Accept value and does not.
  return accept.includes("image/avif");
}

type FixtureMode = "huge" | "short" | "reset";

async function startFixture(mode: FixtureMode): Promise<{
  url: string;
  acceptedBodyBytes: () => number;
  close: () => Promise<void>;
}> {
  let acceptedBodyBytes = 0;
  const hanging = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    if (mode === "reset" && !isBrowserNavigation(req)) {
      req.socket.destroy();
      return;
    }

    if (mode === "huge") {
      const prefix = Buffer.from("<html><body>");
      const suffix = Buffer.from("</body></html>");
      const filler = Buffer.alloc(64 * 1024, 0x61);
      const total = OFFERED_BODY_BYTES;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(total),
      });
      let sent = 0;
      let stopped = false;
      const stop = () => {
        stopped = true;
      };
      req.on("aborted", stop);
      res.on("error", stop);
      const writeMore = () => {
        if (stopped) return;
        while (sent < total) {
          let chunk: Buffer;
          if (sent === 0) {
            chunk = prefix;
          } else if (sent + suffix.length >= total) {
            chunk = suffix;
          } else {
            const room = total - suffix.length - sent;
            chunk = filler.subarray(0, Math.min(filler.length, room));
          }
          const ok = res.write(chunk);
          sent += chunk.length;
          acceptedBodyBytes += chunk.length;
          if (!ok) {
            res.once("drain", writeMore);
            return;
          }
        }
        res.end();
        return;
      };
      writeMore();
      return;
    }

    if (!isBrowserNavigation(req)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body><p>x</p></body></html>");
      return;
    }

    // Accept the browser connection and never finish the response, so a
    // navigation timeout is the only thing that can release the browser.
    hanging.add(res);
    req.socket.setTimeout(0);
    res.on("close", () => hanging.delete(res));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${HOST}:${port}/document`,
    acceptedBodyBytes: () => acceptedBodyBytes,
    close: () =>
      new Promise((resolve) => {
        for (const res of hanging) {
          res.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

async function peakProfilesDuring(ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  let peak = 0;
  while (Date.now() < deadline) {
    peak = Math.max(peak, browserProfiles().size);
    if (peak >= PARALLEL_INGESTS) return peak;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return peak;
}

test.before(async () => {
  stopBrowsers();
  await ensureLoopbackHost();
});

test.after(() => {
  stopBrowsers();
});

test("one URL ingest does not buffer an unbounded response body", { timeout: 120_000 }, async () => {
  const fixture = await startFixture("huge");
  try {
    await ingestUrl(fixture.url).catch(() => {
      // A fix may reject the oversized body. Rejection still fails this test
      // when the server was able to deliver the whole payload first.
    });
    const accepted = fixture.acceptedBodyBytes();
    assert.ok(
      accepted < MAX_ACCEPTED_BODY_BYTES,
      `ingest accepted ${accepted} bytes of a ${OFFERED_BODY_BYTES}-byte response`
    );
  } finally {
    stopBrowsers();
    await fixture.close();
  }
});

test("parallel short pages do not each keep a browser process", { timeout: 60_000 }, async () => {
  const fixture = await startFixture("short");
  const jobs: Promise<unknown>[] = [];
  try {
    for (let i = 0; i < PARALLEL_INGESTS; i++) {
      jobs.push(ingestUrl(fixture.url).catch(() => undefined));
    }
    const peak = await peakProfilesDuring(15_000);
    assert.ok(
      peak < PARALLEL_INGESTS,
      `peak of ${peak} browser profiles scaled with ${PARALLEL_INGESTS} parallel short-page ingests`
    );
  } finally {
    stopBrowsers();
    await fixture.close();
    await Promise.all(jobs);
  }
});

test("parallel failed fetches do not each keep a browser process", { timeout: 60_000 }, async () => {
  const fixture = await startFixture("reset");
  const jobs: Promise<unknown>[] = [];
  try {
    for (let i = 0; i < PARALLEL_INGESTS; i++) {
      jobs.push(ingestUrl(fixture.url).catch(() => undefined));
    }
    const peak = await peakProfilesDuring(15_000);
    assert.ok(
      peak < PARALLEL_INGESTS,
      `peak of ${peak} browser profiles scaled with ${PARALLEL_INGESTS} parallel failed fetches`
    );
  } finally {
    stopBrowsers();
    await fixture.close();
    await Promise.all(jobs);
  }
});

test("a stalled page does not hold a browser for the long navigation timeout", { timeout: 45_000 }, async () => {
  const fixture = await startFixture("short");
  const job = ingestUrl(fixture.url).catch(() => undefined);
  try {
    // Long enough that a short navigation timeout has already released the
    // browser, and well short of the 60s load timeout plus the 30s retry.
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    const stillHeld = browserProfiles().size;
    assert.equal(
      stillHeld,
      0,
      `stalled navigation still held ${stillHeld} browser profile(s)`
    );
  } finally {
    stopBrowsers();
    await fixture.close();
    await job;
  }
});
