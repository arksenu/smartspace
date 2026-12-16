/**
 * Security properties for the desktop smartspace protocol callback.
 *
 * These tests fail while an unsolicited protocol URL can sign the desktop app
 * into an account the person at the keyboard did not choose. They pass once
 * that URL can no longer change who document uploads are stored under.
 *
 * Run: node --test tests/security/protocol-session-fixation.test.js
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const { _electron: electron } = require('playwright');

const REPO_ROOT = path.join(__dirname, '..', '..');
const MAIN_JS = path.join(REPO_ROOT, 'electron', 'main.js');
const ELECTRON_BINARY = require('electron');

const VICTIM_ID = '11111111-1111-4111-8111-111111111111';
const ATTACKER_ID = '22222222-2222-4222-8222-222222222222';
const PLACEHOLDER_ANON_KEY = 'placeholder-anon-key';
const PLACEHOLDER_SERVICE_ROLE_KEY = 'placeholder-service-role-key';
const STORAGE_KEY = 'sb-127-auth-token';

const documentInserts = [];

let authServer;
let authPort;
let nextProcess;
let electronApp;
let page;

function placeholderJwt(userId) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'none', typ: 'JWT' });
  const payload = encode({
    sub: userId,
    role: 'authenticated',
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 60 * 60,
  });
  const signature = encode('placeholder-signature');
  return `${header}.${payload}.${signature}`;
}

function userRecord(userId) {
  return {
    id: userId,
    aud: 'authenticated',
    role: 'authenticated',
    email: `${userId}@example.test`,
    app_metadata: {},
    user_metadata: {},
    created_at: '2020-01-01T00:00:00.000Z',
  };
}

function sessionFor(userId, refreshToken) {
  const expiresAt = Math.floor(Date.now() / 1000) + 60 * 60;
  return {
    access_token: placeholderJwt(userId),
    refresh_token: refreshToken,
    token_type: 'bearer',
    expires_in: 60 * 60,
    expires_at: expiresAt,
    user: userRecord(userId),
  };
}

function protocolCallback(base, accessToken, refreshToken) {
  const url = new URL(base);
  url.searchParams.set('token', accessToken);
  url.searchParams.set('refresh_token', refreshToken);
  return url.href;
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function userIdFromBearer(header) {
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length);
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

function startAuthServer() {
  authServer = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    const sendJson = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };

    if (request.method === 'GET' && url.pathname === '/auth/v1/user') {
      const userId = userIdFromBearer(request.headers.authorization);
      if (!userId) {
        sendJson(401, { message: 'invalid token', msg: 'invalid token' });
        return;
      }
      sendJson(200, userRecord(userId));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/auth/v1/token') {
      sendJson(400, { message: 'code exchange rejected', msg: 'code exchange rejected' });
      return;
    }

    if (request.method === 'POST' && url.pathname.startsWith('/storage/v1/object/')) {
      sendJson(200, { Id: 'placeholder-object', Key: url.pathname });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/rest/v1/documents') {
      const body = await readJson(request);
      documentInserts.push(body);
      sendJson(201, { id: `document-${documentInserts.length}`, ...body });
      return;
    }

    sendJson(200, {});
  });

  return new Promise((resolve) => {
    authServer.listen(0, '127.0.0.1', () => {
      authPort = authServer.address().port;
      resolve();
    });
  });
}

function startNext() {
  const env = {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${authPort}`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: PLACEHOLDER_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: PLACEHOLDER_SERVICE_ROLE_KEY,
    OPENAI_API_KEY: 'placeholder-openai-key',
  };
  nextProcess = spawn(
    process.execPath,
    [path.join(REPO_ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-p', '3004'],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }
  );
  let logs = '';
  nextProcess.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  nextProcess.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });
  nextProcess.on('exit', (code) => {
    if (code && code !== 0 && !nextProcess.killed) {
      console.error(logs.slice(-4000));
    }
  });

  return waitForHttp('http://127.0.0.1:3004/login');
}

function waitForHttp(url, timeoutMs = 120000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const request = http.get(url, (response) => {
        response.resume();
        if (response.statusCode && response.statusCode < 500) {
          resolve();
          return;
        }
        retry();
      });
      request.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timed out waiting for ${url}`));
        return;
      }
      setTimeout(attempt, 500);
    };
    attempt();
  });
}

async function launchDesktop() {
  electronApp = await electron.launch({
    executablePath: ELECTRON_BINARY,
    cwd: REPO_ROOT,
    args: ['--no-sandbox', '--disable-dev-shm-usage', MAIN_JS],
    env: {
      ...process.env,
      ELECTRON_IS_DEV: '1',
      ELECTRON_PROD_TEST: '1',
    },
  });
  page = await electronApp.firstWindow();
  // Dev startup probes for a free port and may miss the server that is already
  // bound to 3004. Load that server in the window the main process created.
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return win.loadURL('http://localhost:3004/');
  });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(
    () => window.electronAPI && window.electronAPI.isElectron === true,
    null,
    { timeout: 60000 }
  );
  await page.waitForTimeout(1000);
}

function deliverProtocolUrl(protocolUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ELECTRON_BINARY,
      ['--no-sandbox', '--disable-dev-shm-usage', MAIN_JS, protocolUrl],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ELECTRON_IS_DEV: '1',
          ELECTRON_PROD_TEST: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 8000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stderr.on('data', () => {
      if (stderr.includes('Unable to open X display')) {
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(new Error(stderr));
      }
    });
  });
}

async function installSession(userId, refreshToken) {
  const session = sessionFor(userId, refreshToken);
  await page.evaluate(
    ({ key, value }) => {
      localStorage.setItem(key, value);
      document.cookie = `${key}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
    },
    { key: STORAGE_KEY, value: JSON.stringify(session) }
  );
}

async function clearSession() {
  await page.evaluate((key) => {
    localStorage.removeItem(key);
    document.cookie = `${key}=; path=/; max-age=0`;
    document.cookie = 'sb-access-token=; path=/; max-age=0';
    document.cookie = 'sb-refresh-token=; path=/; max-age=0';
  }, STORAGE_KEY);
}

async function storedUserId() {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    try {
      const session = JSON.parse(raw);
      return session.user && session.user.id ? session.user.id : null;
    } catch {
      return null;
    }
  }, STORAGE_KEY);
}

async function uploadDocument() {
  return page.evaluate(async () => {
    const formData = new FormData();
    formData.append('file', new File(['workspace note'], 'note.txt', { type: 'text/plain' }));
    const response = await fetch('/api/documents', { method: 'POST', body: formData });
    let body = {};
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    return {
      status: response.status,
      userId: body.document && body.document.user_id ? body.document.user_id : null,
    };
  });
}

async function waitForStoredUser(expected, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const current = await storedUserId();
    if (current === expected) return current;
    await page.waitForTimeout(250);
  }
  return storedUserId();
}

test.before(async () => {
  await startAuthServer();
  await startNext();
  await launchDesktop();
});

function killPidTree(pid) {
  if (!pid) return;
  let children = '';
  try {
    children = require('node:child_process')
      .execSync(`ps -o pid= --ppid ${pid}`, { encoding: 'utf8' });
  } catch {
    children = '';
  }
  for (const childPid of children.trim().split(/\s+/).filter(Boolean)) {
    killPidTree(Number(childPid));
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already exited
  }
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  killPidTree(child.pid);
}

test.after(async () => {
  killProcessTree(electronApp && electronApp.process());
  killProcessTree(nextProcess);
  if (authServer) {
    if (typeof authServer.closeAllConnections === 'function') {
      authServer.closeAllConnections();
    }
    await new Promise((resolve) => authServer.close(resolve));
  }
});

test('an unsolicited protocol callback does not store later documents under a different account', { timeout: 180000 }, async () => {
  documentInserts.length = 0;
  await clearSession();
  await installSession(VICTIM_ID, 'placeholder-refresh-victim');

  const before = await uploadDocument();
  assert.equal(
    before.userId,
    VICTIM_ID,
    'the signed-in user must be able to upload a document before the protocol callback'
  );

  const attackerAccessToken = placeholderJwt(ATTACKER_ID);
  const attackerRefreshToken = 'placeholder-refresh-attacker';
  const callbackUrls = [
    protocolCallback('smartspace://localhost/auth/callback', attackerAccessToken, attackerRefreshToken),
    protocolCallback('smartspace:///auth/callback', attackerAccessToken, attackerRefreshToken),
  ];

  for (const callbackUrl of callbackUrls) {
    const insertsBefore = documentInserts.length;
    await deliverProtocolUrl(callbackUrl);
    await waitForStoredUser(ATTACKER_ID, 8000);
    const after = await uploadDocument();
    const writtenDuringCallback = documentInserts.slice(insertsBefore);
    assert.equal(
      after.userId,
      VICTIM_ID,
      'a document uploaded after an unsolicited protocol callback must stay with the person already signed in'
    );
    assert.equal(
      writtenDuringCallback.some((row) => row && row.user_id === ATTACKER_ID),
      false,
      'the protocol callback must not create a document row for the account carried in the URL'
    );
    assert.equal(await storedUserId(), VICTIM_ID);
  }
});

test('an unsolicited protocol callback does not open a session for document uploads', { timeout: 180000 }, async () => {
  documentInserts.length = 0;
  await clearSession();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.electronAPI && window.electronAPI.isElectron === true);
  await page.waitForTimeout(1000);
  assert.equal(await storedUserId(), null);

  const callbackUrl = protocolCallback(
    'smartspace://localhost/auth/callback',
    placeholderJwt(ATTACKER_ID),
    'placeholder-refresh-attacker'
  );
  await deliverProtocolUrl(callbackUrl);
  await waitForStoredUser(ATTACKER_ID, 5000);
  const uploaded = await uploadDocument();
  assert.notEqual(uploaded.userId, ATTACKER_ID);
  assert.equal(
    documentInserts.some((row) => row && row.user_id === ATTACKER_ID),
    false
  );
  assert.notEqual(await storedUserId(), ATTACKER_ID);
});
