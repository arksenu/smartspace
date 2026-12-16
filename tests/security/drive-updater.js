/**
 * Loads electron/main.js the way a packaged desktop build does and drives the
 * updater entry the renderer or the production startup timer would hit.
 * The GitHub host is connected to the local feed given by UPDATE_FEED_PORT;
 * URL paths are left as the updater built them.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { EventEmitter } = require('events');
const Module = require('module');

const resultPath = process.env.UPDATE_RESULT_PATH;
const resourcesPath = process.env.UPDATE_RESOURCES_PATH;
const userDataPath = process.env.UPDATE_USER_DATA;
const feedPort = Number(process.env.UPDATE_FEED_PORT);
const mode = process.env.UPDATE_TEST_MODE;
const proofPath = process.env.UPDATE_PROOF_PATH;
const installLogPath = process.env.UPDATE_INSTALL_LOG;

const handlers = new Map();
const app = new EventEmitter();
app.isPackaged = true;
app.isQuitting = false;
app.getVersion = () => require('../../package.json').version;
app.getName = () => 'SmartSpace';
app.getAppPath = () => resourcesPath;
app.getPath = () => userDataPath;
app.setAsDefaultProtocolClient = () => {};
app.requestSingleInstanceLock = () => true;
app.quit = () => {
  app.emit('quit', {}, 0);
};
app.relaunch = () => {};
let readyResolve;
const ready = new Promise((resolve) => {
  readyResolve = resolve;
});
app.whenReady = () => ready;
app.dock = { setBadge() {} };

function BrowserWindow() {
  this.webContents = {
    openDevTools() {},
    setWindowOpenHandler() {},
    send() {},
  };
  this.once = () => {};
  this.on = () => {};
  this.loadURL = () => {};
  this.show = () => {};
  this.focus = () => {};
  this.hide = () => {};
  this.isVisible = () => true;
  this.minimize = () => {};
  this.maximize = () => {};
  this.isMaximized = () => false;
  this.unmaximize = () => {};
  this.close = () => {};
  this.isMinimized = () => false;
  this.restore = () => {};
}
BrowserWindow.getAllWindows = () => [];

const electronMock = {
  app,
  BrowserWindow,
  ipcMain: {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  },
  dialog: { showErrorBox(title, message) { process.stderr.write(`dialog ${title}: ${message}\n`); } },
  shell: { openExternal() {}, openPath() { return Promise.resolve(''); } },
  protocol: { registerSchemesAsPrivileged() {} },
  Tray: function Tray() {
    this.setContextMenu = () => {};
    this.setToolTip = () => {};
    this.on = () => {};
  },
  Menu: { buildFromTemplate() { return {}; } },
  nativeImage: {
    createEmpty() { return {}; },
    createFromPath() { return {}; },
    createFromDataURL() { return {}; },
  },
  session: { defaultSession: { webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} } } },
  autoUpdater: new EventEmitter(),
  net: { request() { throw new Error('electron.net should not be used'); } },
};

const originalRequire = Module.prototype.require;
Module.prototype.require = function patchedRequire(id) {
  if (id === 'electron') {
    return electronMock;
  }
  if (id === './nextServer') {
    return class NextServer {
      async start() {
        return 'http://127.0.0.1:9';
      }
      async stop() {}
    };
  }
  return originalRequire.apply(this, arguments);
};

process.resourcesPath = resourcesPath;

const updaterRequire = Module.createRequire(require.resolve('electron-updater'));
const builderRuntime = updaterRequire('builder-util-runtime');
const { HttpExecutor } = builderRuntime;

class LocalFeedHttpExecutor extends HttpExecutor {
  createRequest(options, callback) {
    const local = {
      ...options,
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: feedPort,
      host: '127.0.0.1',
    };
    delete local.agent;
    return http.request(local, callback);
  }

  // Same download entry ElectronHttpExecutor provides; the base executor only
  // implements doDownload. Checksum verification stays in doDownload.
  download(url, destination, options) {
    return options.cancellationToken.createPromise((resolve, reject, onCancel) => {
      const requestOptions = {
        headers: options.headers || undefined,
        redirect: 'manual',
      };
      builderRuntime.configureRequestUrl(url, requestOptions);
      builderRuntime.configureRequestOptions(requestOptions);
      this.doDownload(requestOptions, {
        destination,
        options,
        onCancel,
        callback: (error) => {
          if (error == null) {
            resolve(destination);
          } else {
            reject(error);
          }
        },
        responseHandler: null,
      }, 0);
    });
  }
}

const result = {
  executed: false,
  downloaded: false,
  errors: [],
  installLog: '',
};

function writeResult(extra) {
  const proof = proofPath && fs.existsSync(proofPath) ? fs.readFileSync(proofPath, 'utf8') : '';
  const installLog = installLogPath && fs.existsSync(installLogPath)
    ? fs.readFileSync(installLogPath, 'utf8')
    : '';
  const body = {
    ...result,
    ...extra,
    proof,
    installLog,
    executed: Boolean(proof) || installLog.includes('.deb') || installLog.includes('.AppImage'),
  };
  fs.writeFileSync(resultPath, JSON.stringify(body));
}

process.on('uncaughtException', (error) => {
  writeResult({ errors: result.errors.concat(String(error && error.stack || error)) });
  process.exit(1);
});

require('../../electron/main.js');
readyResolve();

const { autoUpdater } = require('electron-updater');
autoUpdater.httpExecutor = new LocalFeedHttpExecutor();
autoUpdater.logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

autoUpdater.on('error', (error) => {
  result.errors.push(String(error && error.message || error));
});
autoUpdater.on('update-downloaded', () => {
  result.downloaded = true;
  if (mode === 'quit-and-install') {
    const install = handlers.get('updater:quitAndInstall');
    if (install) install();
    return;
  }
  setImmediate(() => {
    app.emit('quit', {}, 0);
  });
});

if (mode === 'ipc-check' || mode === 'quit-and-install') {
  const check = handlers.get('updater:check');
  if (!check) {
    writeResult({ errors: result.errors.concat('updater:check handler was not registered') });
    process.exit(1);
  }
  check();
}

const started = Date.now();
const timer = setInterval(() => {
  const proof = proofPath && fs.existsSync(proofPath);
  const installLog = installLogPath && fs.existsSync(installLogPath) && fs.readFileSync(installLogPath, 'utf8');
  if (proof || (installLog && (installLog.includes('.deb') || installLog.includes('.AppImage')))) {
    clearInterval(timer);
    writeResult();
    process.exit(0);
  }
  if (result.errors.length > 0 && !result.downloaded && Date.now() - started > 1000) {
    clearInterval(timer);
    writeResult();
    process.exit(0);
  }
  if (Date.now() - started > 15000) {
    clearInterval(timer);
    writeResult({ errors: result.errors.concat('timed out waiting for the updater') });
    process.exit(0);
  }
}, 50);
