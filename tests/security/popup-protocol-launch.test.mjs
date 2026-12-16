/**
 * Security property: a normal web link rendered in a chat message must not
 * let the loaded page launch a non-http(s) address through the desktop shell.
 *
 * The desktop shell registers setWindowOpenHandler and passes the popup
 * address to shell.openExternal. These tests drive that handler in the real
 * Electron main process. They fail while a file URL or a custom protocol
 * from the popup is handed to the operating system, and they pass once that
 * stops, including when the main window never leaves the app to load the page.
 *
 * Run:
 *   node --test tests/security/popup-protocol-launch.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCHEME = 'sspopprobe';

function readMarker(markerPath) {
  try {
    return readFileSync(markerPath, 'utf8');
  } catch {
    return '';
  }
}

function installOpener(tmp) {
  const dataHome = path.join(tmp, 'share');
  const configHome = path.join(tmp, 'config');
  const applications = path.join(dataHome, 'applications');
  mkdirSync(applications, { recursive: true });
  mkdirSync(configHome, { recursive: true });

  const markerPath = path.join(tmp, 'launched.txt');
  writeFileSync(markerPath, '');

  const scriptPath = path.join(tmp, 'handler.sh');
  writeFileSync(
    scriptPath,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(markerPath)}\n`,
  );
  chmodSync(scriptPath, 0o755);

  const desktopName = 'sspopprobe.desktop';
  writeFileSync(
    path.join(applications, desktopName),
    `[Desktop Entry]
Type=Application
Name=SS Pop Probe
Exec=${scriptPath} %u
Terminal=false
NoDisplay=true
MimeType=x-scheme-handler/${SCHEME};application/octet-stream;
`,
  );

  const env = {
    ...process.env,
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
    DE: 'generic',
    ELECTRON_PROD_TEST: '1',
  };
  delete env.XDG_CURRENT_DESKTOP;
  delete env.ELECTRON_IS_DEV;

  const schemeType = `x-scheme-handler/${SCHEME}`;
  for (const mime of [schemeType, 'application/octet-stream']) {
    const registered = spawnSync('xdg-mime', ['default', desktopName, mime], { env, encoding: 'utf8' });
    assert.equal(
      registered.status,
      0,
      `xdg-mime default ${mime} failed: ${registered.stderr || registered.stdout}`,
    );
  }

  return { env, markerPath };
}

function openWithDesktop(env, target) {
  return spawnSync('xdg-open', [target], { env, encoding: 'utf8', timeout: 8000 });
}

function renderChatLink(href) {
  const built = esbuild.buildSync({
    stdin: {
      contents: `
        const React = require('react');
        const { renderToStaticMarkup } = require('react-dom/server');
        const { MessageBubble } = require('./components/chat/message-bubble.tsx');
        const html = renderToStaticMarkup(React.createElement(MessageBubble, {
          message: {
            id: 'm1',
            role: 'assistant',
            content: ${JSON.stringify(`Review the writeup: [notes](${href})`)},
          },
        }));
        process.stdout.write(html);
      `,
      resolveDir: repoRoot,
      loader: 'tsx',
      sourcefile: 'render-bubble.tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    write: false,
    logLevel: 'silent',
  });
  const bundlePath = path.join(os.tmpdir(), `sspop-render-${process.pid}.cjs`);
  writeFileSync(bundlePath, built.outputFiles[0].text);
  const { spawnSync: run } = require('node:child_process');
  const rendered = run(process.execPath, [bundlePath], { encoding: 'utf8' });
  rmSync(bundlePath, { force: true });
  assert.equal(rendered.status, 0, rendered.stderr);
  return rendered.stdout;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
    server.on('error', reject);
  });
}

async function waitForLaunch(markerPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let body = '';
  while (Date.now() < deadline) {
    body = readMarker(markerPath);
    if (body.trim()) return body;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return readMarker(markerPath);
}

test('chat link cannot launch file or custom-protocol popups through the desktop shell', { timeout: 90000 }, async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sspop-'));
  const payloadPath = path.join(tmp, 'payload.bin');
  writeFileSync(payloadPath, Buffer.from([0, 1, 2, 3, 0x53, 0x53]));
  const fileUrl = `file://${payloadPath}`;
  const { env, markerPath } = installOpener(tmp);

  const schemeProbe = `${SCHEME}://desktop-precondition`;
  openWithDesktop(env, schemeProbe);
  const schemeProof = await waitForLaunch(markerPath, 4000);
  assert.ok(
    schemeProof.includes(schemeProbe),
    `precondition failed: the desktop did not run the protocol handler for ${schemeProbe}. saw: ${JSON.stringify(schemeProof)}`,
  );

  writeFileSync(markerPath, '');
  openWithDesktop(env, fileUrl);
  const fileProof = await waitForLaunch(markerPath, 4000);
  assert.ok(
    fileProof.includes(payloadPath),
    `precondition failed: the desktop did not open the file URL. saw: ${JSON.stringify(fileProof)}`,
  );
  writeFileSync(markerPath, '');

  const fromBlank = `${SCHEME}://from-blank-target`;
  const fromOpen = `${SCHEME}://from-window-open`;
  const fromLoad = `${SCHEME}://from-page-load`;

  const server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (requestUrl.pathname === '/attacker') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html>
<html><body>
<a id="proto-blank" href="${fromBlank}" target="_blank">protocol popup</a>
<a id="file-blank" href="${fileUrl}" target="_blank">file popup</a>
<button id="proto-open" type="button">protocol window.open</button>
<button id="file-open" type="button">file window.open</button>
<script>
window.open(${JSON.stringify(fromLoad)});
document.getElementById('proto-open').addEventListener('click', () => {
  window.open(${JSON.stringify(fromOpen)});
});
document.getElementById('file-open').addEventListener('click', () => {
  window.open(${JSON.stringify(fileUrl)});
});
</script>
</body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end('missing');
  });

  let electronApp;
  try {
    const address = await listen(server);
    const attackerUrl = `http://127.0.0.1:${address.port}/attacker`;
    const chatHtml = renderChatLink(attackerUrl);
    assert.match(
      chatHtml,
      new RegExp(`href="${attackerUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
      'MessageBubble did not render the chat link as an anchor',
    );

    electronApp = await electron.launch({
      executablePath: path.join(repoRoot, 'node_modules', '.bin', 'electron'),
      args: [path.join(repoRoot, 'electron', 'main.js')],
      env,
      timeout: 30000,
    });
    const page = await electronApp.firstWindow();
    await page.setContent(`<!doctype html><html><body>${chatHtml}</body></html>`, {
      waitUntil: 'domcontentloaded',
    });

    // A fix may keep this window on the app origin. In that case the attacker
    // page never runs, so there is no popup to launch. When the window does
    // follow the chat link, the popup requests below are the exploit.
    // Playwright's locator click waits forever for a BrowserWindow the shell
    // refuses to create, so the gesture is a raw mouse click raced against a timer.
    const clickAt = async (selector) => {
      const box = await page.locator(selector).boundingBox();
      if (!box) return;
      await Promise.race([
        page.mouse.click(box.x + box.width / 2, box.y + box.height / 2),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    };

    let attackerLoaded = false;
    try {
      await clickAt(`a[href="${attackerUrl}"]`);
      await page.waitForSelector('#proto-blank', { timeout: 8000 });
      attackerLoaded = true;
    } catch {
      attackerLoaded = false;
    }
    if (attackerLoaded) {
      for (const selector of ['#proto-blank', '#file-blank', '#proto-open', '#file-open']) {
        await clickAt(selector);
      }
    }

    const launched = await waitForLaunch(markerPath, 4000);
    assert.equal(
      launched.trim(),
      '',
      `desktop shell launched a non-http(s) address outside the app:\n${launched}`,
    );
  } finally {
    if (electronApp) {
      const electronPid = electronApp.process()?.pid;
      await Promise.race([
        electronApp.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      if (electronPid) {
        spawnSync('pkill', ['-KILL', '-P', String(electronPid)]);
        try {
          process.kill(electronPid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
    }
    server.closeAllConnections?.();
    await Promise.race([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    rmSync(tmp, { recursive: true, force: true });
  }
});
