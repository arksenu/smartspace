/**
 * Test resolver for URL-ingestion SSRF cases.
 * Answers only *.ssrf.test. Forwards every other query to the upstream resolver.
 * rebind.ssrf.test alternates: first A answer is an unblocked address, later A answers are loopback.
 */
import dgram from "node:dgram";
import fs from "node:fs";

const upstream = process.env.SSRF_DNS_UPSTREAM || "198.18.0.53";
const counts = new Map();

const fixed = {
  "allowed.ssrf.test": "203.0.113.9",
  "loop.ssrf.test": "127.0.0.1",
  "priv10.ssrf.test": "10.255.255.1",
  "priv172.ssrf.test": "172.31.255.1",
  "priv192.ssrf.test": "192.168.255.1",
  "meta.ssrf.test": "169.254.169.254",
};

function decodeName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let end = offset;
  for (let guard = 0; guard < 64 && pos < buf.length; guard++) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) end = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) end = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1];
      jumped = true;
      continue;
    }
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString("ascii"));
    pos += 1 + len;
    if (!jumped) end = pos;
  }
  return { name: labels.join(".").toLowerCase(), end };
}

function answerA(query, ip) {
  const decoded = decodeName(query, 12);
  const question = query.subarray(12, decoded.end + 4);
  const rdata = Buffer.from(ip.split(".").map((part) => Number(part)));
  const answer = Buffer.concat([
    Buffer.from([0xc0, 0x0c]),
    Buffer.from([0x00, 0x01, 0x00, 0x01]),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from([0x00, 0x04]),
    rdata,
  ]);
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(1, 6);
  return Buffer.concat([header, question, answer]);
}

function emptyAnswer(query) {
  const decoded = decodeName(query, 12);
  const question = query.subarray(12, decoded.end + 4);
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 4);
  return Buffer.concat([header, question]);
}

const server = dgram.createSocket("udp4");

server.on("message", (msg, rinfo) => {
  const reply = (buf) => server.send(buf, rinfo.port, rinfo.address);
  const decoded = decodeName(msg, 12);
  const qtype = msg.readUInt16BE(decoded.end);
  const name = decoded.name;

  if (name === "ssrf.test" || name.endsWith(".ssrf.test")) {
    if (qtype !== 1) {
      reply(emptyAnswer(msg));
      return;
    }
    if (name === "reset.ssrf.test") {
      counts.set("rebind.ssrf.test", 0);
      reply(answerA(msg, "203.0.113.9"));
      return;
    }
    if (name === "rebind.ssrf.test") {
      const next = (counts.get(name) || 0) + 1;
      counts.set(name, next);
      const ip = next === 1 ? "203.0.113.9" : "127.0.0.1";
      process.stderr.write(`rebind #${next} -> ${ip}\n`);
      reply(answerA(msg, ip));
      return;
    }
    const ip = fixed[name];
    reply(ip ? answerA(msg, ip) : emptyAnswer(msg));
    return;
  }

  const sock = dgram.createSocket("udp4");
  const timer = setTimeout(() => sock.close(), 1500);
  sock.on("message", (resp) => {
    clearTimeout(timer);
    reply(resp);
    sock.close();
  });
  sock.on("error", () => {
    clearTimeout(timer);
    sock.close();
  });
  sock.send(msg, 53, upstream);
});

server.bind(53, "127.0.0.1", () => {
  fs.writeFileSync("/tmp/ssrf-dns-server.pid", String(process.pid));
  process.stderr.write("dns ready\n");
});
