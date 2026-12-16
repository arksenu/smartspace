/**
 * Security property: after the desktop app persists a Supabase session, the
 * refresh token must not be recoverable from the desktop profile files.
 *
 * Run from the repository root:
 *   npx electron tests/security/plaintext-refresh-token.electron.js
 *
 * The process exits non-zero while the refresh token is still stored in plaintext.
 */
const { app, BrowserWindow, session } = require("electron");
const esbuild = require("esbuild");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const assert = require("assert");

const repoRoot = path.resolve(__dirname, "../..");
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "smartspace-auth-test-"));
const userDataDir = path.join(workDir, "user-data");
const bundlePath = path.join(workDir, "harness.js");

const SCENARIOS = [
  {
    name: "signInWithPassword",
    refreshToken: "placeholder-refresh-signin",
    rotatedRefresh: "placeholder-refresh-signin",
    expectRefreshGrant: false,
  },
  {
    name: "signUp",
    refreshToken: "placeholder-refresh-signup",
    rotatedRefresh: "placeholder-refresh-signup",
    expectRefreshGrant: false,
  },
  {
    name: "setSession",
    refreshToken: "placeholder-refresh-setsession",
    rotatedRefresh: "placeholder-refresh-setsession",
    expectRefreshGrant: false,
  },
  {
    name: "refreshSession",
    refreshToken: "placeholder-refresh-before-rotation",
    rotatedRefresh: "placeholder-refresh-after-rotation",
    expectRefreshGrant: true,
  },
];

app.setPath("userData", userDataDir);
app.commandLine.appendSwitch("disable-gpu");
app.on("window-all-closed", () => {});
process.on("unhandledRejection", (error) => {
  process.stderr.write(`[unhandled] ${error && error.stack ? error.stack : error}\n`);
});

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkFiles(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function fileContains(filePath, needle) {
  const data = fs.readFileSync(filePath);
  return data.includes(Buffer.from(needle, "utf8")) || data.includes(Buffer.from(needle, "utf16le"));
}

function profileHits(needle) {
  return walkFiles(userDataDir)
    .filter((filePath) => {
      try {
        return fileContains(filePath, needle);
      } catch {
        return false;
      }
    })
    .map((filePath) => path.relative(userDataDir, filePath));
}

async function buildHarness() {
  await esbuild.build({
    entryPoints: [path.join(__dirname, "desktop-session-harness.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    outfile: bundlePath,
    absWorkingDir: repoRoot,
    alias: { "@": repoRoot },
    define: {
      "process.env.NEXT_PUBLIC_SUPABASE_URL": JSON.stringify("https://example.supabase.co"),
      "process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY": JSON.stringify("public-anon-key-placeholder"),
      "process.env.NODE_ENV": JSON.stringify("test"),
    },
    logLevel: "silent",
  });
}

function startHarnessServer() {
  const html = "<!doctype html><html><body><script src=\"/harness.js\"></script></body></html>";
  const server = http.createServer((req, res) => {
    if (req.url === "/harness.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" });
      fs.createReadStream(bundlePath).pipe(res);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function openPartition(origin, partition) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition,
      preload: path.join(repoRoot, "electron", "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  });
  let finished = false;
  const loaded = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out loading ${origin}`)), 15000);
    win.webContents.once("did-finish-load", () => {
      finished = true;
      clearTimeout(timer);
      resolve();
    });
  });
  win.loadURL(origin).catch((error) => {
    if (!finished) process.stderr.write(`[loadURL reject] ${error}\n`);
  });
  await loaded;
  return win;
}

async function runScenario(origin, scenario) {
  const partition = `persist:${scenario.name}`;
  const win = await openPartition(origin, partition);
  const ready = await win.webContents.executeJavaScript(
    "typeof window.electronAPI !== 'undefined' && window.electronAPI.isElectron === true && typeof window.__runDesktopSession === 'function'"
  );
  assert.strictEqual(ready, true, `${scenario.name} did not load the desktop client`);

  const result = await win.webContents.executeJavaScript(
    `window.__runDesktopSession(${JSON.stringify(scenario.name)}, ${JSON.stringify(scenario.refreshToken)}, ${JSON.stringify(scenario.rotatedRefresh)})`
  );
  const ses = session.fromPartition(partition);
  if (typeof ses.flushStorageData === "function") ses.flushStorageData();
  if (ses.cookies && typeof ses.cookies.flushStore === "function") {
    await ses.cookies.flushStore();
  }
  win.destroy();
  return result;
}

async function main() {
  await buildHarness();
  await app.whenReady();
  const { server, origin } = await startHarnessServer();

  const results = [];
  for (const scenario of SCENARIOS) {
    const result = await runScenario(origin, scenario);
    const hits = [
      ...profileHits(scenario.refreshToken),
      ...(scenario.rotatedRefresh === scenario.refreshToken ? [] : profileHits(scenario.rotatedRefresh)),
    ];
    results.push({ ...result, hits: [...new Set(hits)] });
  }

  const failures = [];
  for (const scenario of SCENARIOS) {
    const result = results.find((item) => item.scenario === scenario.name);
    if (result.error) {
      failures.push(`${scenario.name} failed before storage could be checked: ${result.error}`);
      continue;
    }
    if (scenario.expectRefreshGrant && result.refreshGrantSubmitted !== true) {
      failures.push(`${scenario.name} did not submit the stored refresh token to the token endpoint`);
    }
    if (result.documentsQueriedAsSession !== true || result.chunksQueriedAsSession !== true || result.messagesQueriedAsSession !== true) {
      failures.push(`${scenario.name} did not query documents, chunks, and messages with the session access token`);
    }
    if (result.hits.length > 0) {
      failures.push(
        `${scenario.name} left a refresh token readable in the desktop profile: ${result.hits.join(", ")}`
      );
    }
  }
  assert.deepStrictEqual(failures, []);
  server.close();
}

main()
  .then(() => {
    app.exit(0);
  })
  .catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
    app.exit(1);
  });
