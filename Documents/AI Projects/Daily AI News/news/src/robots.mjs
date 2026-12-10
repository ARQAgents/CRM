import { fetchLimited } from "./net.mjs";

const AGENT = "arqagents-dailynewsbot";
const DENY = [{ allow: false, re: /^/ }];

const rule = (allow, pat) => {
  const re = new RegExp("^" + pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
  return { allow, re, len: pat.length };
};

// robots.txt -> rules of the group naming us, else the "*" group (RFC 9309; longest match wins, allow wins ties).
export function parseRobots(text) {
  const groups = [];
  let cur = null, sawRule = false;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.replace(/#.*/, "").match(/^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2];
    if (k === "user-agent") {
      if (!cur || sawRule) { cur = { agents: [], rules: [] }; groups.push(cur); sawRule = false; }
      cur.agents.push(v.toLowerCase());
    } else if ((k === "allow" || k === "disallow") && cur) {
      sawRule = true;
      if (v) cur.rules.push(rule(k === "allow", v));
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && AGENT.includes(a)));
  return (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
}

export function pathAllowed(rules, path) {
  let best = null;
  for (const r of rules) if (r.re.test(path) && (!best || r.len > best.len || (r.len === best.len && r.allow))) best = r;
  return best ? best.allow : true;
}

// One robots.txt fetch per host per run. 4xx or a non-text answer = no rules; anything else (5xx, network, guard) = treat as disallowed.
export function makeRobots(net) {
  const cache = new Map();
  const load = async (host, domains) => {
    try {
      const r = await fetchLimited(`https://${host}/robots.txt`, { net, domains, kind: "feed", timeoutMs: 8000, maxBytes: 500_000, retries: 0 });
      if (r.status === 200) return parseRobots(r.text);
      return r.status >= 400 && r.status < 500 ? [] : DENY;
    } catch (e) { return e.rejected && /content-type/.test(e.message) ? [] : DENY; }
  };
  return {
    async allowed(url, domains) {
      const u = new URL(url);
      if (!cache.has(u.hostname)) cache.set(u.hostname, load(u.hostname, domains));
      return pathAllowed(await cache.get(u.hostname), u.pathname + u.search);
    },
  };
}
