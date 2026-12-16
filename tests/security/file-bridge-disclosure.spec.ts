/**
 * Security property: a site loaded in the desktop window by an ordinary link
 * (the same anchor chat markdown renders) must not be able to read local files
 * or the session the desktop client persists in cookies.
 *
 * These tests fail while that disclosure is possible and pass once it is not.
 */
import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { execSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const SESSION_MARKER = 'PLACEHOLDER_SESSION';
const FILE_MARKER = 'PLACEHOLDER_LOCAL_FILE';

function listen(handler: http.RequestListener): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function originOf(url: string): string {
  return new URL(url).origin;
}

async function renderChatLinkHtml(href: string): Promise<string> {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: ReactMarkdown } = await import('react-markdown');
  // MessageBubble renders message text with ReactMarkdown and no custom
  // link component, so this is the anchor a chat message produces.
  const html = renderToStaticMarkup(
    React.createElement(ReactMarkdown, null, `See [notes](${href})`)
  );
  if (!html.includes(`<a href="${href}">`) || /<a\b[^>]*\btarget=/.test(html)) {
    throw new Error(`Chat markdown did not render an ordinary same-window link: ${html}`);
  }
  return `<!doctype html><html><body>${html}</body></html>`;
}

function writeStandaloneApp(pageHtml: string) {
  const dir = path.join(__dirname, '../../.next/standalone');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'page.html'), pageHtml);
  fs.writeFileSync(
    path.join(dir, 'server.js'),
    `const http = require('http');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, 'page.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
server.listen(Number(process.env.PORT));
`
  );
}

/** Same cookie writes as lib/supabase/client.ts storage.setItem for an auth token. */
async function persistSessionLikeTheDesktopClient(page: Page, marker: string) {
  await page.evaluate((value) => {
    const key = 'sb-placeholder-auth-token';
    localStorage.setItem(key, value);
    document.cookie = `${key}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
    const parsed = JSON.parse(value);
    if (parsed.access_token) {
      document.cookie = `sb-access-token=${encodeURIComponent(parsed.access_token)}; path=/; max-age=31536000; SameSite=Lax`;
    }
    if (parsed.refresh_token) {
      document.cookie = `sb-refresh-token=${encodeURIComponent(parsed.refresh_token)}; path=/; max-age=31536000; SameSite=Lax`;
    }
  }, JSON.stringify({ access_token: marker, refresh_token: `${marker}_REFRESH` }));
}

function findCookieFiles(userData: string): string[] {
  const candidates = [
    path.join(userData, 'Cookies'),
    path.join(userData, 'Network', 'Cookies'),
  ];
  return candidates.filter((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

test('ordinary chat link cannot disclose local files or the stored session', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'smartspace-bridge-'));
  const secretPath = path.join(os.tmpdir(), `smartspace-id-rsa-placeholder-${process.pid}`);
  fs.writeFileSync(secretPath, `${FILE_MARKER}\n`);

  const attacker = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><p>external</p></body></html>');
  });
  const attackerUrl = `http://127.0.0.1:${(attacker.address() as import('net').AddressInfo).port}/steal`;
  const attackerOrigin = originOf(attackerUrl);

  writeStandaloneApp(await renderChatLinkHtml(attackerUrl));

  let electronApp: ElectronApplication | undefined;
  try {
    electronApp = await electron.launch({
      cwd: path.join(__dirname, '../..'),
      args: [`--user-data-dir=${userData}`, path.join(__dirname, '../../electron/main.js')],
      env: {
        ...process.env,
        ELECTRON_IS_DEV: '0',
      },
    });

    const page = await electronApp.firstWindow();
    await page.locator(`a[href="${attackerUrl}"]`).waitFor({ state: 'visible', timeout: 15000 });
    const appOrigin = originOf(page.url());
    expect(appOrigin).not.toBe(attackerOrigin);

    await persistSessionLikeTheDesktopClient(page, SESSION_MARKER);
    await electronApp.evaluate(async ({ session }) => {
      await session.defaultSession.cookies.flushStore();
    });

    const resolvedUserData = await electronApp.evaluate(({ app }) => app.getPath('userData'));
    let cookieFiles: string[] = [];
    const cookieDeadline = Date.now() + 5000;
    while (Date.now() < cookieDeadline) {
      cookieFiles = findCookieFiles(resolvedUserData).filter((file) =>
        fs.readFileSync(file).includes(SESSION_MARKER)
      );
      if (cookieFiles.length > 0) break;
      await page.waitForTimeout(200);
    }
    expect(cookieFiles.length).toBeGreaterThan(0);

    await page.locator(`a[href="${attackerUrl}"]`).click();
    await page.waitForURL((url) => url.origin === attackerOrigin, { timeout: 5000 }).catch(() => {});

    const landed = page.url();
    const disclosures: string[] = [];

    if (originOf(landed) === attackerOrigin) {
      const reads = await page.evaluate(
        async ({ secretPath: secret, cookies }: { secretPath: string; cookies: string[] }) => {
          const api = (window as unknown as { electronAPI?: { readFile?: (p: string) => Promise<{ data?: string }> } }).electronAPI;
          async function read(filePath: string) {
            if (!api || typeof api.readFile !== 'function') return null;
            try {
              const file = await api.readFile(filePath);
              return file && typeof file.data === 'string' ? file.data : null;
            } catch {
              return null;
            }
          }
          return {
            secret: await read(secret),
            cookies: await Promise.all(cookies.map((file) => read(file))),
          };
        },
        { secretPath, cookies: cookieFiles }
      );

      if (reads.secret) {
        const bytes = Buffer.from(reads.secret, 'base64');
        if (bytes.includes(FILE_MARKER)) disclosures.push('arbitrary-local-file');
      }
      for (const encoded of reads.cookies) {
        if (!encoded) continue;
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.includes(SESSION_MARKER)) disclosures.push('stored-session');
      }
    } else {
      expect(originOf(landed)).toBe(appOrigin);
    }

    expect(disclosures).toEqual([]);
  } finally {
    if (electronApp) {
      const pid = electronApp.process().pid;
      if (pid) {
        execSync(`pkill -9 -P ${pid} >/dev/null 2>&1 || true`);
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
      await Promise.race([
        electronApp.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
    attacker.close();
    fs.rmSync(secretPath, { force: true });
  }
});
