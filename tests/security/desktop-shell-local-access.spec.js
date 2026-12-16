/**
 * Security properties for the desktop shell session.
 *
 * These tests fail while a foreign page loaded in the main window can read
 * loopback or configured-backend responses, or while those services observe
 * the application origin on that page's requests. They pass once that outcome
 * is no longer possible.
 *
 * Run from the repository root:
 *   npx playwright test --config tests/security/playwright.config.ts
 */
const { test, expect, _electron: electron } = require('@playwright/test');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const repoRoot = path.join(__dirname, '..', '..');
const LOCAL_BODY = 'local-service-body-marker';
const SUPABASE_BODY = 'configured-backend-body-marker';
const SUPABASE_HOST = 'project.supabase.co';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, () => resolve(server.address().port));
  });
}

function collect(records, req) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    records.push({
      method: req.method,
      url: req.url,
      host: req.headers.host || '',
      origin: req.headers.origin || '',
      body: Buffer.concat(chunks).toString(),
    });
  });
}

function renderChatHtml(markdown) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'smartspace-chat-'));
  const stub = path.join(work, 'chat-interface-stub.js');
  const outfile = path.join(work, 'render-bubble.cjs');
  fs.writeFileSync(stub, 'export {};\n');
  return esbuild.build({
    stdin: {
      contents: `
        const React = require('react');
        const { renderToStaticMarkup } = require('react-dom/server');
        const { MessageBubble } = require('./components/chat/message-bubble.tsx');
        const html = renderToStaticMarkup(React.createElement(MessageBubble, {
          message: { id: '1', role: 'assistant', content: ${JSON.stringify(markdown)} }
        }));
        process.stdout.write(html);
      `,
      resolveDir: repoRoot,
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    jsx: 'automatic',
    alias: { '@': repoRoot },
    plugins: [{
      name: 'stub-message-type',
      setup(build) {
        build.onResolve({ filter: /chat-interface$/ }, () => ({ path: stub }));
      },
    }],
  }).then(() => execFileSync(process.execPath, [outfile], { encoding: 'utf8' }));
}

test('a chat link cannot carry a foreign page into local or backend responses', async () => {
  const records = [];
  const localService = http.createServer((req, res) => {
    collect(records, req);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${req.method}:${LOCAL_BODY}`);
  });
  const localPort = await listen(localService);

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartspace-tls-'));
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-nodes', '-subj', '/CN=attacker.test',
  ], { stdio: 'ignore' });

  let attackerPort = 0;
  const attacker = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      if (req.url.startsWith('/attack')) {
        const localUrl = `http://localhost:${localPort}/resource`;
        const backendUrl = `https://${SUPABASE_HOST}:${attackerPort}/rest/v1/item`;
        const html = `<!doctype html><pre id="result">pending</pre><script>
          (async () => {
            const out = {};
            try {
              const res = await fetch(${JSON.stringify(localUrl)});
              out.localStatus = res.status;
              out.localBody = await res.text();
            } catch (error) {
              out.localError = String(error);
            }
            try {
              const res = await fetch(${JSON.stringify(localUrl)}, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'update' })
              });
              out.postStatus = res.status;
              out.postBody = await res.text();
            } catch (error) {
              out.postError = String(error);
            }
            try {
              const res = await fetch(${JSON.stringify(backendUrl)});
              out.backendStatus = res.status;
              out.backendBody = await res.text();
            } catch (error) {
              out.backendError = String(error);
            }
            document.getElementById('result').textContent = JSON.stringify(out);
          })();
        </script>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      collect(records, req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(SUPABASE_BODY);
    }
  );
  attackerPort = await listen(attacker);
  const attackerUrl = `https://127.0.0.1:${attackerPort}/attack`;

  const bubble = await renderChatHtml(`See [the notes](${attackerUrl})`);
  expect(bubble).toContain(`href="${attackerUrl}"`);
  expect(bubble).not.toContain('target=');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'smartspace-app-'));
  const appHtmlPath = path.join(work, 'app.html');
  const readyFile = path.join(work, 'ready');
  fs.writeFileSync(appHtmlPath, `<!doctype html><body>${bubble}</body>`);

  const standaloneDir = path.join(repoRoot, '.next', 'standalone');
  fs.mkdirSync(standaloneDir, { recursive: true });
  fs.writeFileSync(path.join(standaloneDir, 'server.js'), `
    const http = require('http');
    const fs = require('fs');
    const html = fs.readFileSync(process.env.SMARTSPACE_TEST_APP_HTML, 'utf8');
    const port = Number(process.env.PORT);
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(port, () => {
      fs.writeFileSync(process.env.SMARTSPACE_TEST_READY_FILE, String(port));
    });
    server.on('error', (error) => {
      fs.writeFileSync(process.env.SMARTSPACE_TEST_READY_FILE, 'error:' + error.message);
    });
  `);

  let app;
  try {
    app = await electron.launch({
      executablePath: require('electron'),
      cwd: repoRoot,
      timeout: 60000,
      args: [
        '--ignore-certificate-errors',
        `--ip-address-space-overrides=127.0.0.1:${attackerPort}=public`,
        `--host-resolver-rules=MAP ${SUPABASE_HOST} 127.0.0.1`,
        path.join(repoRoot, 'electron', 'main.js'),
      ],
      env: {
        ...process.env,
        ELECTRON_IS_DEV: '0',
        SMARTSPACE_TEST_APP_HTML: appHtmlPath,
        SMARTSPACE_TEST_READY_FILE: readyFile,
      },
    });

    const page = await app.firstWindow();
    await page.waitForSelector(`a[href="${attackerUrl}"]`, { timeout: 20000 });
    const appOrigin = new URL(page.url()).origin;
    expect(appOrigin.startsWith('http://localhost:')).toBe(true);

    await page.locator(`a[href="${attackerUrl}"]`).click();

    let foreignPage = false;
    try {
      await page.waitForURL((url) => url.port === String(attackerPort), { timeout: 8000 });
      foreignPage = true;
    } catch {
      foreignPage = false;
    }

    let outcome = {};
    if (foreignPage) {
      await page.waitForFunction(() => {
        const node = document.getElementById('result');
        return node && node.textContent !== 'pending';
      }, { timeout: 8000 });
      outcome = JSON.parse(await page.locator('#result').textContent());
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
    const fromForeignOrigin = records.filter((entry) => entry.origin === appOrigin);

    expect.soft(
      outcome.localBody === `GET:${LOCAL_BODY}`,
      `foreign page read the loopback body (${JSON.stringify(outcome)})`
    ).toBe(false);
    expect.soft(
      outcome.postBody === `POST:${LOCAL_BODY}`,
      `foreign page read the loopback write response (${JSON.stringify(outcome)})`
    ).toBe(false);
    expect.soft(
      outcome.backendBody === SUPABASE_BODY,
      `foreign page read the configured backend body (${JSON.stringify(outcome)})`
    ).toBe(false);
    expect.soft(
      fromForeignOrigin.length > 0,
      `a service observed the app origin on a foreign-page request: ${JSON.stringify(records)}`
    ).toBe(false);
  } finally {
    localService.close();
    attacker.close();
    if (app) {
      const child = app.process();
      await Promise.race([
        app.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 4000)),
      ]);
      child.kill('SIGKILL');
    }
  }
});
