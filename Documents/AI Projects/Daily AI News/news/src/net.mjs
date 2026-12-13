// SSRF-safe HTTP GET. Every hop (initial URL and each redirect) is validated; DNS is resolved once, every
// address must be public, and the connection is pinned to the validated address (no rebinding window).
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

export const UA = "ARQAgents-DailyNewsBot/1.0 (RSS reader; respects robots and paywalls)";
const MAX_HOPS = 3;
const TYPES = {
  article: /^(text\/html|application\/xhtml\+xml)\b/i,
  json: /^(application\/([a-z0-9.+-]*\+)?json|text\/plain)\b/i,
  feed: /^(application\/(rss\+xml|atom\+xml|xml|rdf\+xml)|text\/xml|text\/plain)\b/i,
};

// A request the guard refused. Never retried, never worked around.
export class Rejected extends Error {
  constructor(reason) { super(reason); this.rejected = true; }
}

const BLOCK = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) BLOCK.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64]]) BLOCK.addSubnet(a, p, "ipv6");

// Expand an IPv6 literal to 8 numeric groups (handles :: and a trailing dotted quad).
function groups(ip) {
  let s = ip.split("%")[0].toLowerCase();
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) { const o = dotted[1].split(".").map(Number); s = s.slice(0, -dotted[1].length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16); }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const mid = s.includes("::") ? Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...mid, ...t].map((x) => parseInt(x || "0", 16));
}

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return BLOCK.check(ip, "ipv4");
  if (!net.isIPv6(ip)) return true;
  const g = groups(ip);
  const embedded = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return BLOCK.check(embedded(g[6], g[7]), "ipv4"); // ::ffff:a.b.c.d, ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return BLOCK.check(embedded(g[6], g[7]), "ipv4"); // NAT64
  if (g[0] === 0x2002) return BLOCK.check(embedded(g[1], g[2]), "ipv4"); // 6to4
  return BLOCK.check(ip, "ipv6");
}

export const hostMatches = (host, domains) => domains.some((d) => host === d || host.endsWith(`.${d}`));

// Validate one URL (scheme, port, credentials, host shape, allowed domains). Returns the parsed URL.
export function checkUrl(raw, { domains = null } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new Rejected("invalid url"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Rejected(`scheme ${u.protocol}`);
  if (u.username || u.password) throw new Rejected("credentials in url");
  if (u.port !== "") throw new Rejected(`port ${u.port}`); // the URL parser drops :80 on http and :443 on https
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Rejected("empty host");
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Rejected(`private address ${host}`); }
  else if (!host.includes(".") || /\.(local|localhost|internal|lan|home|corp)$/.test(host)) throw new Rejected(`internal host ${host}`);
  if (domains && !hostMatches(host, domains)) throw new Rejected(`host ${host} outside allowed domains`);
  return u;
}

async function defaultResolve(host) {
  if (net.isIP(host)) return [host];
  return (await dns.lookup(host, { all: true })).map((a) => a.address);
}

// Real transport: node http(s) with the connection pinned to `ip`. identity/gzip/deflate/br, output byte-capped.
function defaultTransport(url, { ip, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const ctl = AbortSignal.timeout(timeoutMs);
    const req = mod.request(u, {
      method: "GET",
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,application/xml,application/rss+xml,*/*;q=0.8", "accept-encoding": "gzip, deflate, br" },
      lookup: (_h, opts, cb) => (opts?.all ? cb(null, [{ address: ip, family: net.isIPv6(ip) ? 6 : 4 }]) : cb(null, ip, net.isIPv6(ip) ? 6 : 4)),
      signal: ctl,
    }, (res) => {
      const status = res.statusCode, headers = res.headers;
      if (status >= 300 && status < 400 || status >= 400) { res.resume(); return resolve({ status, headers, text: "" }); }
      const enc = String(headers["content-encoding"] ?? "").toLowerCase();
      const dec = enc === "gzip" ? zlib.createGunzip() : enc === "deflate" ? zlib.createInflate() : enc === "br" ? zlib.createBrotliDecompress() : null;
      const src = dec ? res.pipe(dec) : res;
      const chunks = [];
      let bytes = 0;
      const done = () => resolve({ status, headers, text: Buffer.concat(chunks).toString("utf8") });
      src.on("data", (c) => { bytes += c.length; chunks.push(c); if (bytes >= maxBytes) { res.destroy(); src.destroy?.(); done(); } });
      src.on("end", done);
      src.on("error", (e) => (bytes >= maxBytes ? done() : reject(e)));
      res.on("error", (e) => (bytes >= maxBytes ? done() : reject(e)));
    });
    req.on("error", reject);
    req.end();
  });
}

export const realNet = { resolve: defaultResolve, transport: defaultTransport };

// GET with hop-by-hop validation. kind: "article" | "feed" | "json". allow(url) -> bool is asked before every hop (robots.txt); sameHost refuses any redirect to another host. Returns {status, text, url}. Throws Rejected on any guard failure.
export async function fetchLimited(url, { net: n = realNet, domains = null, kind = "article", timeoutMs = 10000, maxBytes = 1_000_000, retries = 1, sameHost = false, allow = null } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      let cur = url;
      const key = (h) => h.replace(/^www\./, "").toLowerCase();
      const first = sameHost ? key(new URL(url).hostname) : null;
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const u = checkUrl(cur, { domains });
        if (sameHost && key(u.hostname) !== first) throw new Rejected(`cross-host redirect to ${u.hostname}`);
        if (allow && !(await allow(u.href))) throw new Rejected(`disallowed by robots.txt: ${u.href}`); // every hop, before anything is requested
        const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const ips = await n.resolve(host);
        if (!ips.length) throw new Rejected(`no address for ${host}`);
        const bad = ips.find(isPrivateIp);
        if (bad) throw new Rejected(`${host} resolves to private address ${bad}`);
        const r = await n.transport(u.href, { ip: ips[0], timeoutMs, maxBytes });
        if (r.status >= 300 && r.status < 400 && r.headers?.location) {
          if (hop === MAX_HOPS) throw new Rejected("too many redirects");
          cur = new URL(r.headers.location, u).href;
          continue;
        }
        if (r.status >= 500) { last = Object.assign(new Error(`HTTP ${r.status}`), { status: r.status }); break; }
        if (r.status >= 400 || r.status >= 300) return { status: r.status, text: "", url: u.href };
        const ct = String(r.headers?.["content-type"] ?? "");
        if (ct && !TYPES[kind].test(ct)) throw new Rejected(`content-type ${ct.split(";")[0]}`);
        return { status: r.status, text: r.text, url: u.href };
      }
    } catch (e) {
      if (e.rejected) throw e;
      last = e;
    }
  }
  throw last;
}
