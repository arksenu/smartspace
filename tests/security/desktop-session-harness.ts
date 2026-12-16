/**
 * Drives the desktop Supabase client the product ships.
 * Loaded inside Electron with the real preload so isElectron() is true
 * and createClient() uses the desktop session storage adapter.
 */
import { createClient } from "../../lib/supabase/client";

type Scenario = "signInWithPassword" | "signUp" | "setSession" | "refreshSession";

type HeaderBag = HeadersInit | undefined;

const USER_ID = "00000000-0000-4000-8000-000000000001";

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function jsonBase64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function placeholderAccessToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = jsonBase64Url({ alg: "none", typ: "JWT" });
  const payload = jsonBase64Url({
    sub: USER_ID,
    role: "authenticated",
    aud: "authenticated",
    exp: now + 60 * 60,
    iat: now,
  });
  const signature = bytesToBase64Url(new TextEncoder().encode("placeholder-signature"));
  return `${header}.${payload}.${signature}`;
}

function userRecord() {
  return {
    id: USER_ID,
    aud: "authenticated",
    role: "authenticated",
    email: "user@example.com",
    app_metadata: {},
    user_metadata: {},
  };
}

function sessionRecord(refreshToken: string, accessToken: string) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: 3600,
    expires_at: now + 3600,
    token_type: "bearer",
    user: userRecord(),
  };
}

function headerValue(headers: HeaderBag, name: string): string | null {
  if (!headers) return null;
  const bag = new Headers(headers);
  return bag.get(name);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface RecordedRequest {
  url: string;
  method: string;
  refreshGrant: boolean;
  documentsQuery: boolean;
  chunksQuery: boolean;
  messagesQuery: boolean;
  usedSessionAccessToken: boolean;
}

function installFetch(sessions: {
  currentRefresh: string;
  rotatedRefresh: string;
  accessToken: string;
  rotatedAccessToken: string;
}) {
  const recorded: RecordedRequest[] = [];
  const accessTokens = new Set<string>([sessions.accessToken, sessions.rotatedAccessToken]);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const authorization = headerValue(init?.headers, "authorization");
    const bearer = authorization?.replace(/^Bearer\s+/i, "") ?? "";
    const usedSessionAccessToken = bearer.length > 0 && accessTokens.has(bearer);
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const refreshGrant =
      url.includes("/token") &&
      url.includes("grant_type=refresh_token") &&
      bodyText.includes(sessions.currentRefresh);

    recorded.push({
      url,
      method,
      refreshGrant,
      documentsQuery: url.includes("/rest/v1/documents"),
      chunksQuery: url.includes("/rest/v1/document_chunks"),
      messagesQuery: url.includes("/rest/v1/messages"),
      usedSessionAccessToken,
    });

    if (url.includes("/token?grant_type=password") || url.includes("/signup")) {
      return jsonResponse(sessionRecord(sessions.currentRefresh, sessions.accessToken));
    }
    if (url.includes("grant_type=refresh_token")) {
      return jsonResponse(sessionRecord(sessions.rotatedRefresh, sessions.rotatedAccessToken));
    }
    if (url.endsWith("/user") || url.includes("/auth/v1/user")) {
      return jsonResponse(userRecord());
    }
    if (url.includes("/rest/v1/")) {
      return jsonResponse([]);
    }
    return jsonResponse({});
  };

  return recorded;
}

async function readProtectedTables(supabase: ReturnType<typeof createClient>) {
  await supabase.from("documents").select("id, title");
  await supabase.from("document_chunks").select("id");
  await supabase.from("messages").select("id");
}

export async function runScenario(
  scenario: Scenario,
  refreshToken: string,
  rotatedRefresh: string
) {
  const accessToken = placeholderAccessToken();
  const rotatedAccessToken = placeholderAccessToken();
  const recorded = installFetch({
    currentRefresh: refreshToken,
    rotatedRefresh,
    accessToken,
    rotatedAccessToken,
  });
  const supabase = createClient();
  let error: string | null = null;

  if (scenario === "signInWithPassword") {
    const result = await supabase.auth.signInWithPassword({
      email: "user@example.com",
      password: "password-placeholder",
    });
    error = result.error?.message ?? null;
    if (!error) await readProtectedTables(supabase);
  } else if (scenario === "signUp") {
    const result = await supabase.auth.signUp({
      email: "user@example.com",
      password: "password-placeholder",
    });
    error = result.error?.message ?? null;
    if (!error) await readProtectedTables(supabase);
  } else if (scenario === "setSession") {
    const result = await supabase.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    error = result.error?.message ?? null;
    if (!error) await readProtectedTables(supabase);
  } else if (scenario === "refreshSession") {
    const signedIn = await supabase.auth.signInWithPassword({
      email: "user@example.com",
      password: "password-placeholder",
    });
    error = signedIn.error?.message ?? null;
    if (!error) {
      const refreshed = await supabase.auth.refreshSession();
      error = refreshed.error?.message ?? null;
      if (!error) await readProtectedTables(supabase);
    }
  }

  const dataRequests = recorded.filter(
    (request) => request.documentsQuery || request.chunksQuery || request.messagesQuery
  );

  return {
    scenario,
    error,
    refreshGrantSubmitted: recorded.some((request) => request.refreshGrant),
    documentsQueriedAsSession: dataRequests.some(
      (request) => request.documentsQuery && request.usedSessionAccessToken
    ),
    chunksQueriedAsSession: dataRequests.some(
      (request) => request.chunksQuery && request.usedSessionAccessToken
    ),
    messagesQueriedAsSession: dataRequests.some(
      (request) => request.messagesQuery && request.usedSessionAccessToken
    ),
  };
}

declare global {
  interface Window {
    __runDesktopSession?: typeof runScenario;
  }
}

window.__runDesktopSession = runScenario;
