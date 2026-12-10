import { fetchLimited } from "./net.mjs";

const AGENT = "arqagents-dailynewsbot";
const DENY = [{ allow: false, pat: "", anchored: false, len: 0 }];
const MAX_RULES = 1000, MAX_PATTERN = 200, MAX_PATH = 2000;

// Linear-ish robots glob: "*" = any run, a trailing "$" anchors the end, otherwise prefix match. Greedy two-pointer, no regex.
function globMatch(p, s, anchored) {
  let pi = 0, si = 0, star = -1, mark = 0;
  for (;;) {
    if (pi === p.length) { if (!anchored || si === s.length) return true; }
    else if (p[pi] === "*") { star = pi++; mark = si; continue; }
    else if (si < s.length && p[pi] === s[si]) { pi++; si++; continue; }
    if (star < 0 || mark >= s.length) return false;
    pi = star + 1; si = ++mark;
  }
}

const rule = (allow, v) => {
  const anchored = v.endsWith("$");
  return { allow, pat: (anchored ? v.slice(0, -1) : v).replace(/\*+/g, "*"), anchored, len: v.length };
};

// robots.txt -> rules of the group naming us, else the "*" group (RFC 9309; longest match wins, allow wins ties).
// A file with more than MAX_RULES rules or an over-long pattern is not trusted: it reads as disallow-all.
export function parseRobots(text) {
  const groups = [];
  let cur = null, sawRule = false, count = 0;
  for (const line of String(text).split(/\r\n|\r|\n/)) {
    const m = line.replace(/#.*/, "").match(/^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2];
    if (k === "user-agent") {
      if (!cur || sawRule) { cur = { agents: [], rules: [] }; groups.push(cur); sawRule = false; }
      cur.agents.push(v.toLowerCase());
    } else if ((k === "allow" || k === "disallow") && cur) {
      sawRule = true;
      if (++count > MAX_RULES || v.length > MAX_PATTERN) return DENY;
      if (v) cur.rules.push(rule(k === "allow", v));
    }
  }
  const ours = (a) => a === AGENT || AGENT.startsWith(a + "-");
  const mine = groups.filter((g) => g.agents.some(ours));
  return (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
}

export function pathAllowed(rules, path) {
  if (path.length > MAX_PATH) return false;
  let best = null;
  for (const r of rules) if (globMatch(r.pat, path, r.anchored) && (!best || r.len > best.len || (r.len === best.len && r.allow))) best = r;
  return best ? best.allow : true;
}

// One robots.txt fetch per host per run. 404/410 and other plain 4xx = no rules. 401/403/429, 5xx, a non-text answer
// (WAF page), a cross-host redirect or any network/guard failure = disallowed (RFC 9309 for 429/5xx).
// A transient failure (network error, 5xx, 429) is retried once after retryMs before the deny is cached.
export function makeRobots(net, { retryMs = 700 } = {}) {
  const cache = new Map();
  const attempt = async (host, domains) => {
    try {
      const r = await fetchLimited(`https://${host}/robots.txt`, { net, domains, kind: "feed", timeoutMs: 8000, maxBytes: 500_000, retries: 0, sameHost: true });
      if (r.status === 200) return { rules: parseRobots(r.text) };
      if (r.status === 429 || r.status >= 500) return { rules: DENY, transient: true };
      return { rules: r.status >= 400 && r.status < 500 && ![401, 403].includes(r.status) ? [] : DENY };
    } catch (e) { return { rules: DENY, transient: !e.rejected }; }
  };
  const load = async (host, domains) => {
    let r = await attempt(host, domains);
    if (r.transient) { await new Promise((ok) => setTimeout(ok, retryMs)); r = await attempt(host, domains); }
    return r.rules;
  };
  return {
    async allowed(url, domains) {
      const u = new URL(url);
      if (!cache.has(u.hostname)) cache.set(u.hostname, load(u.hostname, domains));
      return pathAllowed(await cache.get(u.hostname), u.pathname + u.search);
    },
  };
}
