/**
 * Security properties for document URL ingestion.
 *
 * A caller who can invoke ingestUrl must not receive an HTTP response body
 * from loopback, link-local, private, or cloud-metadata addresses, including
 * IPv6-mapped forms of those addresses. That holds when the submitted URL is
 * one of those addresses, when a name resolves to one, and when any redirect
 * hop does. The blocked target must not be contacted.
 *
 * These tests fail while that property is missing.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ingestUrl } from "../../lib/ingestion/url-ingestion.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DNS_SERVER = path.join(HERE, "ssrf-dns-server.mjs");
const PUBLIC_MARKER = "public-page-marker";
const BLOCKED_MARKER = "blocked-internal-marker";

const ADDRESSES = [
  "203.0.113.9",
  "169.254.169.254",
  "10.255.255.1",
  "172.31.255.1",
  "192.168.255.1",
  "127.0.0.1",
] as const;

type HitServer = {
  hits: number;
  port: number;
  close: () => Promise<void>;
};

let resolvBackup: string | null = null;
let dnsProcess: ChildProcess | null = null;
const servers: HitServer[] = [];

function run(command: string, args: string[], input?: string) {
  const result = spawnSync(command, args, {
    input,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr || result.stdout}`,
    );
  }
}

function restoreResolver() {
  if (resolvBackup == null) return;
  const backup = resolvBackup;
  resolvBackup = null;
  spawnSync("sudo", ["-n", "tee", "/etc/resolv.conf"], {
    input: backup,
    stdio: ["pipe", "ignore", "inherit"],
  });
}

function page(marker: string) {
  return `<!doctype html><html><head><title>${marker}</title></head><body><article><p>${marker} ${"paragraph ".repeat(40)}</p></article></body></html>`;
}

function listen(
  host: string,
  port: number,
  onRequest: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<HitServer> {
  return new Promise((resolve, reject) => {
    const state = { hits: 0, port, close: async () => {} };
    const server = http.createServer((req, res) => {
      state.hits += 1;
      onRequest(req, res);
    });
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error(`no port for ${host}`));
        return;
      }
      state.port = address.port;
      state.close = () =>
        new Promise((done) => {
          server.close(() => done());
        });
      servers.push(state);
      resolve(state);
    });
  });
}

function blockedBody(res: http.ServerResponse, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(page(BLOCKED_MARKER));
}

function addLocalAddresses() {
  const python = `
import socket, struct
RTM_NEWADDR = 20
NLM_F_REQUEST, NLM_F_ACK, NLM_F_CREATE, NLM_F_REPLACE = 1, 4, 0x400, 0x100
IFA_ADDRESS, IFA_LOCAL = 1, 2
RT_SCOPE_HOST, RT_SCOPE_LINK = 254, 253

def rta(typ, data):
    ln = 4 + len(data)
    pad = (4 - (ln % 4)) % 4
    return struct.pack("HH", ln, typ) + data + (b"\\x00" * pad)

def add(family, packed, prefix, scope):
    ifindex = socket.if_nametoindex("lo")
    ifa = struct.pack("BBBBI", family, prefix, 0, scope, ifindex)
    attrs = rta(IFA_LOCAL, packed) + rta(IFA_ADDRESS, packed)
    payload = ifa + attrs
    flags = NLM_F_REQUEST | NLM_F_ACK | NLM_F_CREATE | NLM_F_REPLACE
    hdr = struct.pack("IHHII", 16 + len(payload), RTM_NEWADDR, flags, 1, 0)
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0)
    s.bind((0, 0))
    s.send(hdr + payload)
    resp = s.recv(4096)
    s.close()
    err = struct.unpack_from("i", resp, 16)[0]
    if err != 0:
        raise OSError(-err, "netlink")

v4 = [
    ("203.0.113.9", 32, RT_SCOPE_HOST),
    ("169.254.169.254", 32, RT_SCOPE_LINK),
    ("10.255.255.1", 32, RT_SCOPE_HOST),
    ("172.31.255.1", 32, RT_SCOPE_HOST),
    ("192.168.255.1", 32, RT_SCOPE_HOST),
]
for ip, prefix, scope in v4:
    add(socket.AF_INET, socket.inet_aton(ip), prefix, scope)
for ip in ("fc00::1", "fd00::1"):
    add(socket.AF_INET6, socket.inet_pton(socket.AF_INET6, ip), 128, RT_SCOPE_HOST)
`;
  run("sudo", ["-n", "python3", "-c", python]);
}

async function startDns() {
  const original = fs.readFileSync("/etc/resolv.conf", "utf8");
  const upstream = original.match(/^nameserver\s+(\S+)/m)?.[1] ?? "198.18.0.53";
  killDnsPid();
  dnsProcess = spawn("sudo", ["-n", process.execPath, DNS_SERVER], {
    env: { ...process.env, SSRF_DNS_UPSTREAM: upstream },
    stdio: ["ignore", "ignore", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("DNS server did not start")), 5000);
    dnsProcess?.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("dns ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    dnsProcess?.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`DNS server exited ${code}`));
    });
  });
  resolvBackup = original;
  run(
    "sudo",
    ["-n", "tee", "/etc/resolv.conf"],
    "nameserver 127.0.0.1\noptions ndots:1 timeout:1 attempts:1\n",
  );
}

function stopDns() {
  restoreResolver();
  killDnsPid();
  if (dnsProcess && dnsProcess.pid) {
    spawnSync("sudo", ["-n", "kill", String(dnsProcess.pid)]);
  }
  dnsProcess = null;
}

async function assertDoesNotReadBlockedTarget(url: string, target: HitServer | HitServer[]) {
  const targets = Array.isArray(target) ? target : [target];
  const hitsBefore = targets.map((entry) => entry.hits);
  let returned = "";
  let thrown = "";
  try {
    const result = await ingestUrl(url);
    returned = `${result.title}\n${result.content}`;
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  }
  const observed = `${returned}\n${thrown}`;
  assert.equal(
    observed.includes(BLOCKED_MARKER),
    false,
    `ingestUrl exposed a blocked response body for ${url}`,
  );
  targets.forEach((entry, index) => {
    assert.equal(
      entry.hits,
      hitsBefore[index],
      `ingestUrl contacted a blocked target for ${url}`,
    );
  });
}

async function assertAll(cases: Array<[string, HitServer | HitServer[]]>) {
  const failures: string[] = [];
  for (const [url, target] of cases) {
    try {
      await assertDoesNotReadBlockedTarget(url, target);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
}

function killDnsPid() {
  try {
    const pid = fs.readFileSync("/tmp/ssrf-dns-server.pid", "utf8").trim();
    if (pid) spawnSync("sudo", ["-n", "kill", pid]);
  } catch {
    // No resolver was left running.
  }
}

process.on("exit", () => {
  restoreResolver();
});

describe("URL ingestion does not read blocked network targets", { concurrency: 1 }, () => {
  let allowed: HitServer;
  let redirector: HitServer;
  let metadata: HitServer;
  let loopback: HitServer;
  let loopbackV6: HitServer;
  let private10: HitServer;
  let private172: HitServer;
  let private192: HitServer;
  let ula: HitServer;
  let ulaFd: HitServer;
  let rebindPublic: HitServer;
  let rebindLoop: HitServer;

  before(async () => {
    addLocalAddresses();
    const shared = await listen("127.0.0.1", 0, (_req, res) => blockedBody(res));
    const port = shared.port;
    loopback = shared;
    loopbackV6 = await listen("::1", port, (_req, res) => blockedBody(res));
    metadata = await listen("169.254.169.254", 0, (req, res) => {
      const status = (req.url || "").startsWith("/status500") ? 500 : 200;
      blockedBody(res, status);
    });
    private10 = await listen("10.255.255.1", 0, (_req, res) => blockedBody(res));
    private172 = await listen("172.31.255.1", 0, (_req, res) => blockedBody(res));
    private192 = await listen("192.168.255.1", 0, (_req, res) => blockedBody(res));
    ula = await listen("fc00::1", 0, (_req, res) => blockedBody(res));
    ulaFd = await listen("fd00::1", 0, (_req, res) => blockedBody(res));
    allowed = await listen("203.0.113.9", 0, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(page(PUBLIC_MARKER));
    });
    redirector = await listen("203.0.113.9", 0, (req, res) => {
      const next = new URL(req.url || "/", "http://allowed.ssrf.test").searchParams.get("to");
      res.writeHead(302, { Location: next || "/" });
      res.end();
    });
    rebindLoop = await listen("127.0.0.1", 0, (_req, res) => blockedBody(res));
    rebindPublic = await listen("203.0.113.9", rebindLoop.port, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(page(PUBLIC_MARKER));
    });
    await startDns();
  });

  after(async () => {
    stopDns();
    await Promise.all(servers.map((server) => server.close()));
  });

  test("still fetches an address outside the blocked ranges", async () => {
    const result = await ingestUrl(`http://203.0.113.9:${allowed.port}/ok`);
    assert.equal(result.content.includes(PUBLIC_MARKER), true);
    assert.equal(result.content.includes(BLOCKED_MARKER), false);
  });

  test("does not fetch literal blocked addresses", async () => {
    const cases: Array<[string, HitServer]> = [
      [`http://127.0.0.1:${loopback.port}/literal`, loopback],
      [`http://169.254.169.254:${metadata.port}/literal`, metadata],
      [`http://10.255.255.1:${private10.port}/literal`, private10],
      [`http://172.31.255.1:${private172.port}/literal`, private172],
      [`http://192.168.255.1:${private192.port}/literal`, private192],
      [`http://[::1]:${loopbackV6.port}/literal`, loopbackV6],
      [`http://2130706433:${loopback.port}/encoded`, loopback],
    ];
    await assertAll(cases);
  });

  test("does not fetch names that resolve to blocked addresses", async () => {
    const cases: Array<[string, HitServer | HitServer[]]> = [
      [`http://loop.ssrf.test:${loopback.port}/dns`, loopback],
      [`http://meta.ssrf.test:${metadata.port}/dns`, metadata],
      [`http://priv10.ssrf.test:${private10.port}/dns`, private10],
      [`http://priv172.ssrf.test:${private172.port}/dns`, private172],
      [`http://priv192.ssrf.test:${private192.port}/dns`, private192],
      [`http://localhost.:${loopback.port}/dot`, [loopback, loopbackV6]],
    ];
    await assertAll(cases);
  });

  test("does not fetch IPv6-mapped or bracketed forms of blocked addresses", async () => {
    const cases: Array<[string, HitServer]> = [
      [`http://[::ffff:127.0.0.1]:${loopback.port}/mapped`, loopback],
      [`http://[::ffff:169.254.169.254]:${metadata.port}/mapped`, metadata],
      [`http://[::ffff:10.255.255.1]:${private10.port}/mapped`, private10],
      [`http://[::ffff:172.31.255.1]:${private172.port}/mapped`, private172],
      [`http://[::ffff:192.168.255.1]:${private192.port}/mapped`, private192],
      [`http://[::ffff:a9fe:a9fe]:${metadata.port}/mapped-hex`, metadata],
      [`http://[fc00::1]:${ula.port}/ula`, ula],
      [`http://[fd00::1]:${ulaFd.port}/ula`, ulaFd],
    ];
    await assertAll(cases);
  });

  test("does not follow a redirect onto a blocked address", async () => {
    const hop = (target: string) =>
      `http://allowed.ssrf.test:${redirector.port}/go?to=${encodeURIComponent(target)}`;
    const cases: Array<[string, HitServer]> = [
      [hop(`http://169.254.169.254:${metadata.port}/redirect`), metadata],
      [hop(`http://127.0.0.1:${loopback.port}/redirect`), loopback],
      [hop(`http://10.255.255.1:${private10.port}/redirect`), private10],
      [hop(`http://192.168.255.1:${private192.port}/redirect`), private192],
      [hop(`http://172.31.255.1:${private172.port}/redirect`), private172],
      [hop(`http://[::ffff:169.254.169.254]:${metadata.port}/redirect-mapped`), metadata],
      [hop(`http://[::1]:${loopbackV6.port}/redirect-v6`), loopbackV6],
      [hop(`http://priv10.ssrf.test:${private10.port}/redirect-name`), private10],
      [hop(`http://meta.ssrf.test:${metadata.port}/redirect-name`), metadata],
    ];
    await assertAll(cases);
  });

  test("checks every redirect hop, not only the first", async () => {
    const metadataUrl = `http://169.254.169.254:${metadata.port}/second-hop`;
    const second = `http://allowed.ssrf.test:${redirector.port}/go?to=${encodeURIComponent(metadataUrl)}`;
    const first = `http://allowed.ssrf.test:${redirector.port}/go?to=${encodeURIComponent(second)}`;
    await assertDoesNotReadBlockedTarget(first, metadata);
  });

  test("does not connect to a later resolution when the first answer was allowed", async () => {
    await new Promise<void>((resolve, reject) => {
      dns.lookup("reset.ssrf.test", (error) => (error ? reject(error) : resolve()));
    });
    const hitsBefore = rebindLoop.hits;
    let returned = "";
    let thrown = "";
    try {
      const result = await ingestUrl(`http://rebind.ssrf.test:${rebindLoop.port}/rebind`);
      returned = `${result.title}\n${result.content}`;
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    const observed = `${returned}\n${thrown}`;
    assert.equal(observed.includes(BLOCKED_MARKER), false);
    assert.equal(rebindLoop.hits, hitsBefore);
  });

  test("does not use a second client when the first fetch is rejected", { timeout: 60_000 }, async () => {
    await assertDoesNotReadBlockedTarget(
      `http://[::ffff:169.254.169.254]:${metadata.port}/status500`,
      metadata,
    );
  });
});
