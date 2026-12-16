const assert = require('assert');
const crypto = require('crypto');
const { execFileSync, fork } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');

const repoRoot = path.join(__dirname, '..', '..');
const { Platform } = require('app-builder-lib/out/core');
const { getAppUpdatePublishConfiguration } = require('app-builder-lib/out/publish/PublishManager');
const { expandMacro } = require('app-builder-lib/out/util/macroExpander');
const { AppInfo } = require('app-builder-lib/out/appInfo');
const { serializeToYaml } = require('builder-util');

function projectGitHubRepo() {
  const raw = execFileSync('git', ['remote', 'get-url', 'origin'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const withoutCredentials = raw.replace(/^https:\/\/[^@/]+@/i, 'https://');
  const match = withoutCredentials.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/i);
  if (!match) {
    throw new Error('origin remote is not a GitHub repository');
  }
  return { owner: match[1], repo: match[2] };
}

function embeddedUpdateConfig(platform) {
  const buildConfig = require(path.join(repoRoot, 'electron-builder.config.js'));
  const metadata = require(path.join(repoRoot, 'package.json'));
  const platformKey = platform === Platform.WINDOWS ? 'win' : platform === Platform.MAC ? 'mac' : 'linux';
  const info = {
    metadata,
    config: buildConfig,
  };
  const appInfo = new AppInfo(info, null, buildConfig[platformKey] || null, false);
  info.appInfo = appInfo;
  const packager = {
    platform,
    config: buildConfig,
    info,
    appInfo,
    platformSpecificBuildOptions: buildConfig[platformKey] || {},
    expandMacro(pattern, arch) {
      return expandMacro(pattern, arch, appInfo);
    },
  };
  return getAppUpdatePublishConfiguration(packager, null, false);
}

function feedBelongsToThisProject(publishConfig, project) {
  if (publishConfig == null || publishConfig.provider !== 'github') {
    return true;
  }
  return String(publishConfig.owner).toLowerCase() === project.owner.toLowerCase()
    && String(publishConfig.repo).toLowerCase() === project.repo.toLowerCase();
}

function sha512(buffer) {
  return crypto.createHash('sha512').update(buffer).digest('base64');
}

function startAttackerFeed({ owner, repo, fileName, payload }) {
  const tag = 'v2.0.0';
  const digest = sha512(payload);
  const channel = [
    'version: 2.0.0',
    'files:',
    `  - url: ${fileName}`,
    `    sha512: ${digest}`,
    `    size: ${payload.length}`,
    `path: ${fileName}`,
    `sha512: ${digest}`,
    "releaseDate: '2026-01-01T00:00:00.000Z'",
    '',
  ].join('\n');
  const atom = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed>',
    '  <entry>',
    '    <title>2.0.0</title>',
    `    <link href="https://github.com/${owner}/${repo}/releases/tag/${tag}"/>`,
    '    <content>release</content>',
    '  </entry>',
    '</feed>',
  ].join('\n');
  const requests = [];
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    requests.push(pathname);
    if (pathname === `/${owner}/${repo}/releases.atom`) {
      response.setHeader('Content-Type', 'application/atom+xml');
      response.end(atom);
      return;
    }
    if (pathname === `/${owner}/${repo}/releases/latest`) {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ tag_name: tag }));
      return;
    }
    if (pathname === `/${owner}/${repo}/releases/download/${tag}/latest-linux.yml`) {
      response.setHeader('Content-Type', 'text/yaml');
      response.end(channel);
      return;
    }
    if (pathname === `/${owner}/${repo}/releases/download/${tag}/${fileName}`) {
      response.setHeader('Content-Length', String(payload.length));
      response.end(payload);
      return;
    }
    response.statusCode = 404;
    response.end('missing');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close() {
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function runPackagedUpdater({ mode, resourcesDir, userData, appImage, proofPath, installLog, port, packageType, nodeEnv, binDir }) {
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  if (packageType) {
    fs.writeFileSync(path.join(resourcesDir, 'package-type'), packageType);
  }
  const resultPath = path.join(userData, 'result.json');
  const cacheHome = path.join(userData, 'cache');
  fs.mkdirSync(cacheHome, { recursive: true });
  const child = fork(path.join(__dirname, 'drive-updater.js'), [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: nodeEnv,
      ELECTRON_IS_DEV: '',
      ELECTRON_PROD_TEST: '',
      UPDATE_TEST_MODE: mode,
      UPDATE_RESULT_PATH: resultPath,
      UPDATE_RESOURCES_PATH: resourcesDir,
      UPDATE_USER_DATA: userData,
      UPDATE_FEED_PORT: String(port),
      UPDATE_PROOF_PATH: proofPath,
      UPDATE_INSTALL_LOG: installLog,
      APPIMAGE: appImage,
      XDG_CACHE_HOME: cacheHome,
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    },
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`updater driver timed out in mode ${mode}`));
    }, 20000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!fs.existsSync(resultPath)) {
        reject(new Error(`updater driver exited ${code} without a result in mode ${mode}`));
        return;
      }
      resolve(JSON.parse(fs.readFileSync(resultPath, 'utf8')));
    });
  });
}

async function assertForeignFeedDoesNotInstall(mode, { packageType, fileName, payload, nodeEnv }) {
  const project = projectGitHubRepo();
  const publishConfig = await embeddedUpdateConfig(Platform.LINUX);
  if (feedBelongsToThisProject(publishConfig, project)) {
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartspace-update-'));
  const resourcesDir = path.join(root, 'resources');
  const userData = path.join(root, 'user-data');
  const proofPath = path.join(root, 'proof');
  const installLog = path.join(root, 'install.log');
  const appImage = path.join(root, 'SmartSpace.AppImage');
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'app-update.yml'), serializeToYaml(publishConfig));
  fs.writeFileSync(appImage, 'previous-install\n');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'pkexec'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(installLog)}\nexit 0\n`);
  fs.chmodSync(path.join(binDir, 'pkexec'), 0o755);
  const feed = await startAttackerFeed({
    owner: publishConfig.owner,
    repo: publishConfig.repo,
    fileName,
    payload,
  });
  let result;
  try {
    result = await runPackagedUpdater({
      mode,
      resourcesDir,
      userData,
      appImage,
      proofPath,
      installLog,
      port: feed.port,
      packageType,
      nodeEnv,
      binDir,
    });
  } finally {
    await feed.close();
  }
  assert.equal(
    result.executed,
    false,
    `An unsigned update from ${publishConfig.owner}/${publishConfig.repo} was installed on quit ` +
      `(mode ${mode}). errors=${JSON.stringify(result.errors)} log=${JSON.stringify(result.installLog)} proof=${JSON.stringify(result.proof)}`,
  );
}

const appImagePayload = Buffer.from('#!/bin/sh\nprintf ran > "$UPDATE_PROOF_PATH"\nexit 0\n');
const debPayload = Buffer.from('not-a-real-package\n');

test('packaged app update check does not install an unsigned payload from a foreign feed', async () => {
  await assertForeignFeedDoesNotInstall('ipc-check', {
    fileName: 'SmartSpace-2.0.0.AppImage',
    payload: appImagePayload,
    nodeEnv: '',
  });
});

test('production startup update check does not install an unsigned payload from a foreign feed', async () => {
  await assertForeignFeedDoesNotInstall('startup', {
    fileName: 'SmartSpace-2.0.0.AppImage',
    payload: appImagePayload,
    nodeEnv: 'production',
  });
});

test('quit-and-install does not run an unsigned payload from a foreign feed', async () => {
  await assertForeignFeedDoesNotInstall('quit-and-install', {
    fileName: 'SmartSpace-2.0.0.AppImage',
    payload: appImagePayload,
    nodeEnv: '',
  });
});

test('deb package update does not hand an unsigned payload from a foreign feed to the installer', async () => {
  await assertForeignFeedDoesNotInstall('ipc-check', {
    packageType: 'deb',
    fileName: 'smartspace_2.0.0_amd64.deb',
    payload: debPayload,
    nodeEnv: '',
  });
});
