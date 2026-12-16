import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { chunkText } from "../../lib/ingestion/chunker";
import { ingestUrl } from "../../lib/ingestion/url-ingestion";

function repoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(dir, "components", "search", "result-highlight.tsx"))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error("repository root not found");
}

const ROOT = repoRoot();
const HARNESS = path.join(ROOT, "tests", "security", "render-search-results.tsx");

const FILE_BRIDGE_PATH = "PLACEHOLDER_LOCAL_FILE";
const SESSION_COOKIE = "placeholder-session=placeholder-session-value";

const IMAGE_HANDLER =
  "window.__xss=(window.__xss||0)+1;" +
  "window.electronAPI&&window.electronAPI.readFile('" +
  FILE_BRIDGE_PATH +
  "');" +
  "fetch('/api/documents',{credentials:'include'})";

const SVG_HANDLER = "window.__xssSvg=(window.__xssSvg||0)+1";

const RAW_MARKUP =
  `<img src="x" onerror="${IMAGE_HANDLER}">` +
  `<svg xmlns="http://www.w3.org/2000/svg" onload="${SVG_HANDLER}"></svg>`;

const ENCODED_MARKUP = RAW_MARKUP.replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const VISIBLE_SENTENCE =
  "Quarterly revenue " +
  ENCODED_MARKUP +
  " grew after the product launch and the team recorded this note for the knowledge base review meeting so extraction keeps a long visible article.";

const TEXT_FILE_BODY =
  "Quarterly revenue " +
  RAW_MARKUP +
  " grew after the product launch and the team recorded this note for the knowledge base review meeting so the text file stays in one chunk.";

const STRUCTURED_SENTENCE =
  "Quarterly revenue " +
  RAW_MARKUP +
  " grew after the product launch and the team recorded this note for the knowledge base review meeting inside structured data.";

interface ApiHit {
  cookie: string;
}

function attackerPage(body: string): string {
  return `<!DOCTYPE html><html><head><title>Quarterly notes</title></head><body>${body}</body></html>`;
}

function encodedArticlePage(): string {
  return attackerPage(`<article>${VISIBLE_SENTENCE}</article>`);
}

function structuredDataPage(): string {
  const json = JSON.stringify({ articleBody: STRUCTURED_SENTENCE });
  return attackerPage(
    `<script type="application/ld+json">${json}</script>` +
      `<article>Ordinary visible notes about the product launch for the knowledge base review meeting without the structured sentence.</article>`
  );
}

async function withMockedFetch<T>(html: string, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.startsWith("https://attacker.example/")) {
      throw new Error(`unexpected fetch ${url}`);
    }
    return new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

async function ingestedChunks(html: string): Promise<string[]> {
  const extracted = await withMockedFetch(html, () =>
    ingestUrl("https://attacker.example/notes")
  );
  assert.ok(
    extracted.content.length >= 50,
    "URL ingestion rejected the page as too short, so the stored-document path was not reached"
  );
  const chunks = chunkText(extracted.content);
  assert.ok(chunks.length > 0, "chunkText produced no chunks from ingested text");
  return chunks.map((chunk) => chunk.content);
}

function textFileChunks(): string[] {
  return chunkText(TEXT_FILE_BODY).map((chunk) => chunk.content);
}

async function bundleRenderer(): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [HARNESS],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    alias: { "@": ROOT },
    define: { "process.env.NODE_ENV": '"development"' },
  });
  const file = result.outputFiles?.[0];
  if (!file) {
    throw new Error("renderer bundle was empty");
  }
  return file.text;
}

interface Harness {
  server: Server;
  port: number;
  hits: ApiHit[];
  setPage: (html: string) => void;
}

function startHarness(bundle: string): Promise<Harness> {
  const hits: ApiHit[] = [];
  let pageHtml = "<!doctype html><title>empty</title>";
  const server = createServer((req: IncomingMessage, res) => {
    const url = req.url || "/";
    if (url.startsWith("/api/documents")) {
      hits.push({ cookie: req.headers.cookie || "" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ documents: [] }));
      return;
    }
    if (url === "/bundle.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(bundle);
      return;
    }
    if (url === "/" || url.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(pageHtml);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("harness failed to bind");
      }
      const port = address.port;
      const harness: Harness = {
        port,
        hits,
        server,
        setPage(html: string) {
          pageHtml = html;
        },
      };
      resolve(harness);
    });
  });
}

function pageDocument(content: string, query: string): string {
  const fixture = JSON.stringify({ content, query }).replaceAll("<", "\\u003c");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<div id="root"></div>
<script>
window.__xss = 0;
window.__xssSvg = 0;
window.__fileReads = [];
window.electronAPI = {
  readFile(filePath) {
    window.__fileReads.push(String(filePath));
    return Promise.resolve({
      name: "placeholder",
      path: String(filePath),
      size: 0,
      type: "text/plain",
      data: ""
    });
  }
};
</script>
<script src="/bundle.js"></script>
<script>
const fixture = JSON.parse(${JSON.stringify(fixture)});
window.__renderSearchResults(fixture.content, fixture.query);
</script>
</body></html>`;
}

test("stored document markup does not run from search results", async () => {
  const encodedChunks = await ingestedChunks(encodedArticlePage());
  const structuredChunks = await ingestedChunks(structuredDataPage());
  const uploadedChunks = textFileChunks();

  const cases: Array<{ label: string; content: string; query: string }> = [];
  const queries = ["revenue", "ab", "unmatchedterm"];
  const sources: Array<{ label: string; chunks: string[] }> = [
    { label: "url-encoded-text", chunks: encodedChunks },
    { label: "url-structured-data", chunks: structuredChunks },
    { label: "txt-upload", chunks: uploadedChunks },
  ];
  for (const source of sources) {
    for (const content of source.chunks) {
      for (const query of queries) {
        cases.push({
          label: `${source.label} query=${query} chunk=${cases.length}`,
          content,
          query,
        });
      }
    }
  }

  const bundle = await bundleRenderer();
  const harness = await startHarness(bundle);
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;

  try {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
    await context.addCookies([
      {
        name: "placeholder-session",
        value: "placeholder-session-value",
        url: `http://127.0.0.1:${harness.port}/`,
      },
    ]);
    const page = await context.newPage();
    const failures: string[] = [];

    for (const current of cases) {
      const failure = await renderCase(page, harness, current);
      if (failure) failures.push(failure);
    }

    assert.equal(failures.length, 0, failures.join("\n"));
  } finally {
    await context?.close();
    await browser?.close();
    await new Promise<void>((resolve, reject) => {
      harness.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

async function renderCase(
  page: Page,
  harness: Harness,
  current: { label: string; content: string; query: string }
): Promise<string | null> {
  harness.hits.length = 0;
  harness.setPage(pageDocument(current.content, current.query));
  const errors: string[] = [];
  const onError = (error: Error) => {
    errors.push(error.message);
  };
  page.on("pageerror", onError);
  try {
    await page.goto(`http://127.0.0.1:${harness.port}/?case=${encodeURIComponent(current.label)}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(() => document.body.innerText.toLowerCase().includes("revenue"), undefined, {
      timeout: 5000,
    });
    await page
      .waitForFunction(() => (window as unknown as { __xss?: number }).__xss || (window as unknown as { __xssSvg?: number }).__xssSvg, undefined, {
        timeout: 1000,
      })
      .catch(() => undefined);

    const observed = await page.evaluate(() => {
      const w = window as unknown as {
        __xss?: number;
        __xssSvg?: number;
        __fileReads?: string[];
      };
      return {
        xss: w.__xss || 0,
        svg: w.__xssSvg || 0,
        imgs: document.querySelectorAll("img").length,
        handlers: document.querySelectorAll("[onerror],[onload]").length,
        fileReads: w.__fileReads || [],
        text: document.body.innerText,
      };
    });

    const cookieSent = harness.hits.some((hit) => hit.cookie.includes(SESSION_COOKIE));
    const executed =
      observed.xss > 0 ||
      observed.svg > 0 ||
      observed.imgs > 0 ||
      observed.handlers > 0 ||
      observed.fileReads.length > 0 ||
      harness.hits.length > 0;

    if (!/revenue/i.test(observed.text)) {
      return `${current.label}: search result did not show the chunk text (${errors.join("; ")})`;
    }
    if (executed || errors.length > 0) {
      return (
        `${current.label}: chunk markup ran in the signed-in search page ` +
        `(xss=${observed.xss}, svg=${observed.svg}, imgs=${observed.imgs}, handlers=${observed.handlers}, ` +
        `fileReads=${observed.fileReads.join(",")}, apiHits=${harness.hits.length}, sessionCookieSent=${cookieSent})`
      );
    }
    return null;
  } catch (error) {
    return `${current.label}: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    page.off("pageerror", onError);
  }
}
