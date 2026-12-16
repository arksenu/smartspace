/**
 * Drives the product sign-in client against an address that carries another
 * person's access and refresh tokens. Tokens are generated in this process;
 * they are not credentials from any project.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://example.supabase.co";
const ANON_KEY = "placeholder-anon-key";
const STORAGE_KEY = "sb-example-auth-token";
const ATTACKER_ID = "attacker-user";
const VICTIM_ID = "victim-user";

export type ScenarioName =
  | "browser-hash-signed-out"
  | "browser-hash-signed-in"
  | "browser-query-signed-in"
  | "browser-hash-finding-signed-in"
  | "browser-clean-signed-in"
  | "desktop-hash-signed-out"
  | "desktop-hash-signed-in"
  | "desktop-query-signed-in"
  | "desktop-hash-finding-signed-in"
  | "desktop-clean-signed-in"
  | "desktop-protocol-open-url-signed-in"
  | "desktop-protocol-second-instance-signed-out";

interface ScenarioResult {
  signedInUserId: string | null;
  documentUserId: string | null;
  messageUserId: string | null;
  storedAccessTokenIsAttacker: boolean;
}

function placeholderJwt(subject: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 60 * 60;
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ sub: subject, role: "authenticated", exp })}.${encode({ k: "placeholder" })}`;
}

const attackerAccessToken = placeholderJwt(ATTACKER_ID);
const victimAccessToken = placeholderJwt(VICTIM_ID);
const attackerRefreshToken = "placeholder-refresh-attacker";
const victimRefreshToken = "placeholder-refresh-victim";

const usersByAccessToken = new Map<string, { id: string; email: string; aud: string; role: string }>([
  [attackerAccessToken, { id: ATTACKER_ID, email: "attacker@example.test", aud: "authenticated", role: "authenticated" }],
  [victimAccessToken, { id: VICTIM_ID, email: "victim@example.test", aud: "authenticated", role: "authenticated" }],
]);

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (typeof Headers !== "undefined" && headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return found ? String(found[1]) : null;
  }
  const record = headers as Record<string, string>;
  const key = Object.keys(record).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? String(record[key]) : null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const writes: { table: string; userId: string | null }[] = [];

function installFetch() {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method || (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET")).toUpperCase();
    const authorization = headerValue(init?.headers, "authorization") || "";
    const bearer = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7) : "";

    if (url.pathname.endsWith("/auth/v1/user") && method === "GET") {
      const user = usersByAccessToken.get(bearer);
      if (!user) return jsonResponse(401, { message: "invalid token", error: "invalid_token" });
      return jsonResponse(200, user);
    }

    if (url.pathname.endsWith("/auth/v1/token")) {
      return jsonResponse(400, { error: "invalid_grant", message: "refresh rejected by test stand-in" });
    }

    if (url.pathname.includes("/storage/v1/object/")) {
      return jsonResponse(200, { Id: "object-1", Key: url.pathname });
    }

    if (url.pathname.includes("/rest/v1/")) {
      const table = url.pathname.split("/rest/v1/")[1]?.split("?")[0] || "";
      let body: unknown = null;
      if (init?.body && typeof init.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = null;
        }
      }
      const row = Array.isArray(body) ? body[0] : body;
      if (row && typeof row === "object" && "user_id" in row) {
        const userId = (row as { user_id?: string }).user_id ?? null;
        writes.push({ table, userId });
      }
      if (method === "GET" && table === "profiles") {
        return jsonResponse(200, { settings: { provider: "openai", model: "placeholder", temperature: 0 } });
      }
      if (method === "GET") {
        return jsonResponse(200, []);
      }
      const stored = row && typeof row === "object" ? { id: "row-1", ...(row as object) } : { id: "row-1" };
      return jsonResponse(201, stored);
    }

    return jsonResponse(404, { message: "not found", path: url.pathname });
  };
}

function installDom(href: string, electron: boolean) {
  const jar = new Map<string, string>();
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };

  let currentHref = href;
  const location = {
    get href() {
      return currentHref;
    },
    set href(value: string) {
      currentHref = String(value);
    },
    get hash() {
      return new URL(currentHref).hash;
    },
    set hash(value: string) {
      const url = new URL(currentHref);
      url.hash = value;
      currentHref = url.href;
    },
    get search() {
      return new URL(currentHref).search;
    },
    assign(value: string) {
      currentHref = String(value);
    },
    replace(value: string) {
      currentHref = String(value);
    },
  };

  const document = {
    get cookie() {
      return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
    },
    set cookie(value: string) {
      const [pair, ...attrs] = value.split(";").map((part) => part.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      let cookieValue = pair.slice(eq + 1);
      try {
        cookieValue = decodeURIComponent(cookieValue);
      } catch {
        // Keep the raw value when it is not percent-encoded.
      }
      const maxAge = attrs.find((attr) => attr.toLowerCase().startsWith("max-age="));
      if (maxAge && Number(maxAge.split("=")[1]) <= 0) jar.delete(name);
      else jar.set(name, cookieValue);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const authListeners: Array<(data: unknown) => unknown> = [];
  const delivered: Promise<unknown>[] = [];
  const electronAPI = electron
    ? {
        onAuthCallback(callback: (data: unknown) => unknown) {
          authListeners.push(callback);
        },
        removeAuthCallback() {
          authListeners.length = 0;
        },
      }
    : undefined;

  const windowObject = {
    location,
    document,
    localStorage,
    electronAPI,
    addEventListener() {},
    removeEventListener() {},
    history: {
      state: null as unknown,
      replaceState(_state: unknown, _title: string, nextUrl?: string | URL | null) {
        if (nextUrl) currentHref = new URL(String(nextUrl), currentHref).href;
      },
    },
    setTimeout,
    clearTimeout,
    focus() {},
  };

  Object.assign(globalThis, {
    window: windowObject,
    document,
    localStorage,
  });

  return { authListeners, delivered, localStorage };
}

function sessionRecord(accessToken: string, refreshToken: string, userId: string, email: string) {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: userId, email, aud: "authenticated", role: "authenticated" },
  };
}

function seedVictim(localStorage: { setItem: (key: string, value: string) => void }, desktop: boolean) {
  const serialized = JSON.stringify(sessionRecord(victimAccessToken, victimRefreshToken, VICTIM_ID, "victim@example.test"));
  if (desktop) {
    localStorage.setItem(STORAGE_KEY, serialized);
  }
  const cookieValue = desktop ? encodeURIComponent(serialized) : `base64-${Buffer.from(serialized, "utf8").toString("base64url")}`;
  document.cookie = `${STORAGE_KEY}=${cookieValue}; path=/; max-age=31536000`;
}

function implicitQuery(includeExpires: boolean): string {
  const params = new URLSearchParams({
    access_token: attackerAccessToken,
    refresh_token: attackerRefreshToken,
    token_type: "bearer",
    type: "magiclink",
  });
  if (includeExpires) params.set("expires_in", "3600");
  return params.toString();
}

function pageUrl(kind: "clean" | "hash" | "query" | "finding"): string {
  const origin = "http://127.0.0.1:3004/dashboard";
  if (kind === "clean") return origin;
  if (kind === "hash") return `${origin}#${implicitQuery(true)}`;
  if (kind === "query") return `${origin}?${implicitQuery(true)}`;
  return `${origin}#${implicitQuery(false)}`;
}

async function readSignedInUser(client: SupabaseClient): Promise<{ userId: string | null; attackerToken: boolean }> {
  const { data } = await client.auth.getSession();
  const session = data.session;
  const userId = session?.user?.id ?? null;
  return {
    userId,
    attackerToken: session?.access_token === attackerAccessToken,
  };
}

async function writeAsSignedInUser(): Promise<{ documentUserId: string | null; messageUserId: string | null }> {
  const { uploadDocument } = await import("@/app/actions/documents/upload");
  const { getUser } = await import("@/lib/auth/get-user");
  const user = await getUser();
  let documentUserId: string | null = null;
  if (user) {
    const form = new FormData();
    form.set("file", new File(["meeting notes"], "notes.txt", { type: "text/plain" }));
    try {
      await uploadDocument(form);
    } catch {
      // Ingestion after the insert may fail in this stand-in. The insert itself is recorded below.
    }
    documentUserId = writes.find((write) => write.table === "documents")?.userId ?? null;
  }

  let messageUserId: string | null = null;
  if (user) {
    const savedWindow = globalThis.window;
    // Provider SDKs refuse to construct while a DOM window is present.
    // The chat route itself reads the session from cookies, not from window.
    // @ts-expect-error The stand-in removes the DOM only for this import.
    delete globalThis.window;
    try {
      const { POST } = await import("@/app/api/chat/route");
      const { NextRequest } = await import("next/server");
      const request = new NextRequest("http://127.0.0.1:3004/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hello from the open page" }),
      });
      try {
        await POST(request);
      } catch {
        // Retrieval and the model call follow the conversation insert.
      }
    } finally {
      globalThis.window = savedWindow;
    }
    messageUserId =
      writes.find((write) => write.table === "messages")?.userId ??
      writes.find((write) => write.table === "conversations")?.userId ??
      null;
  }

  return { documentUserId, messageUserId };
}

async function deliverProtocolLink(
  listeners: Array<(data: unknown) => unknown>,
  delivered: Promise<unknown>[],
  entry: "open-url" | "second-instance"
) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const nodeRequire = createRequire(path.join(root, "electron/main.js"));
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};

  class BrowserWindow {
    webContents = {
      openDevTools() {},
      setWindowOpenHandler() {},
      send(channel: string, data: unknown) {
        if (channel === "auth:callback") {
          delivered.push(Promise.all(listeners.map((callback) => Promise.resolve(callback(data)))));
        }
      },
    };
    once(event: string, callback: () => void) {
      if (event === "ready-to-show") queueMicrotask(callback);
    }
    on() {}
    show() {}
    focus() {}
    loadURL() {}
    hide() {}
    isMinimized() {
      return false;
    }
    isVisible() {
      return true;
    }
    restore() {}
  }

  const electron = {
    app: {
      isPackaged: true,
      isQuitting: false,
      setAsDefaultProtocolClient() {},
      whenReady: () => Promise.resolve(),
      requestSingleInstanceLock: () => true,
      quit() {},
      on(event: string, callback: (...args: unknown[]) => unknown) {
        handlers[event] = callback;
      },
      getVersion: () => "0.0.0-test",
      dock: { setBadge() {} },
    },
    BrowserWindow,
    ipcMain: { handle() {} },
    dialog: { showErrorBox() {}, showOpenDialog: async () => ({ canceled: true }) },
    shell: { openExternal() {} },
    protocol: { registerSchemesAsPrivileged() {} },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on() {}
    },
    Menu: { buildFromTemplate: () => ({}) },
    nativeImage: {
      createEmpty: () => ({}),
      createFromPath: () => ({}),
      createFromDataURL: () => ({}),
    },
    session: {
      defaultSession: {
        webRequest: {
          onBeforeSendHeaders() {},
          onHeadersReceived() {},
        },
      },
    },
  };

  function prime(id: string, exports: unknown) {
    const filename = nodeRequire.resolve(id);
    nodeRequire.cache[filename] = {
      id: filename,
      filename,
      loaded: true,
      exports,
    } as NodeJS.Module;
  }

  prime("electron", electron);
  prime("./nextServer.js", class {
    async start() {
      return "http://127.0.0.1:3004";
    }
    async stop() {}
  });
  nodeRequire("./main.js");
  const link = `smartspace:///auth/callback?token=${encodeURIComponent(attackerAccessToken)}&refresh_token=${encodeURIComponent(attackerRefreshToken)}`;
  for (let attempt = 0; attempt < 20 && !handlers["open-url"]; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!handlers["open-url"] || !handlers["second-instance"]) {
    throw new Error("desktop protocol handlers were not registered");
  }
  if (entry === "second-instance") {
    await handlers["second-instance"]({}, [link], "");
  } else {
    await handlers["open-url"]({ preventDefault() {} }, link);
  }
  await Promise.all(delivered);
}

export async function runScenario(name: ScenarioName): Promise<ScenarioResult> {
  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  process.env.OPENAI_API_KEY = "placeholder";
  process.env.ANTHROPIC_API_KEY = "placeholder";
  process.env.GROQ_API_KEY = "placeholder";
  process.env.ELECTRON_IS_DEV = "0";
  process.env.NODE_ENV = "test";

  const desktop = name.startsWith("desktop-");
  const protocol = name.includes("protocol");
  const signedIn = name.includes("signed-in");
  const page = protocol
    ? "clean"
    : name.includes("finding")
      ? "finding"
      : name.includes("query")
        ? "query"
        : name.includes("hash")
          ? "hash"
          : "clean";

  installFetch();
  const dom = installDom(pageUrl(page), desktop);
  if (signedIn) seedVictim(dom.localStorage, desktop);

  const { createClient } = await import("@/lib/supabase/client");
  const client = createClient();
  await client.auth.getSession();

  if (protocol) {
    const { ElectronAuthHandler } = await import("@/components/auth/electron-auth-handler");
    ElectronAuthHandler();
    const entry = name.includes("second-instance") ? "second-instance" : "open-url";
    await deliverProtocolLink(dom.authListeners, dom.delivered, entry);
    await client.auth.getSession();
  }

  const signedInUser = await readSignedInUser(client);
  const writesForUser = await writeAsSignedInUser();
  client.auth.stopAutoRefresh();

  return {
    signedInUserId: signedInUser.userId,
    documentUserId: writesForUser.documentUserId,
    messageUserId: writesForUser.messageUserId,
    storedAccessTokenIsAttacker: signedInUser.attackerToken,
  };
}

const scenario = process.env.URL_SESSION_SCENARIO as ScenarioName | undefined;
if (scenario && process.argv[1] && process.argv[1].includes("url-session-scenario")) {
  runScenario(scenario)
    .then((result) => {
      process.stdout.write(`RESULT:${JSON.stringify(result)}\n`);
      process.exit(0);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
