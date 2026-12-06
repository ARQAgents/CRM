import { canonicalize } from "./url.mjs";
import { tokens, entities, clusterNumbers, jaccard, intersectSize, stripOutlet, norm } from "./text.mjs";

const H72 = 72 * 3600e3, H48 = 48 * 3600e3;

// Attach the comparison features used for clustering and ledger matching.
export function enrich(it, stop) {
  const title = stripOutlet(it.title);
  const stext = `${title}. ${it.summary ?? ""}`;
  return {
    ...it,
    canon: canonicalize(it.url),
    tTokens: tokens(title, stop),
    tsTokens: tokens(stext, stop),
    ents: entities(stext, stop),
    nums: clusterNumbers(stext),
  };
}

// Why two items are the same story, or null. Ledger rows pass {time:false} (they reach back 30 days).
export function linked(a, b, { time = true } = {}) {
  if (time && Math.abs(a.published - b.published) > H72) return null;
  if (a.canon && a.canon === b.canon) return "url";
  if (a.tTokens.size >= 3 && b.tTokens.size >= 3 && jaccard(a.tTokens, b.tTokens) >= 0.6) return "title";
  if (intersectSize(a.ents, b.ents) >= 2 && (intersectSize(a.nums, b.nums) >= 1 || jaccard(a.tsTokens, b.tsTokens) >= 0.3)) return "entity";
  // same two+ named entities and a shared topic word in the titles (e.g. "cryptography"), within 48h
  if (intersectSize(a.ents, b.ents) >= 2 && (!time || Math.abs(a.published - b.published) <= H48)) {
    for (const t of a.tTokens) if (t.length >= 6 && b.tTokens.has(t) && !a.ents.has(t) && !b.ents.has(t)) return "topic";
  }
  return null;
}

// Single-link union-find; a union that would push a cluster past `max` is skipped.
export function cluster(items, max = 8) {
  const order = [...items].sort((a, b) => b.published - a.published || a.url.localeCompare(b.url));
  const parent = order.map((_, i) => i), size = order.map(() => 1);
  const find = (x) => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const ri = find(i), rj = find(j);
      if (ri === rj || size[ri] + size[rj] > max) continue;
      if (linked(order[i], order[j])) { parent[rj] = ri; size[ri] += size[rj]; }
    }
  }
  const groups = new Map();
  order.forEach((it, i) => { const r = find(i); (groups.get(r) ?? groups.set(r, []).get(r)).push(it); });
  return [...groups.values()];
}

// Ledger row -> pseudo item for linked().
export function ledgerItem(row, stop) {
  const t = tokens(row.title_norm ?? "", stop);
  return { canon: null, canons: row.canonical_urls ?? [], tTokens: t, tsTokens: t, ents: new Set(row.entities ?? []), nums: new Set(row.numbers ?? []), published: 0 };
}

export function matchesLedger(item, ledgerItems) {
  for (const l of ledgerItems) {
    if (item.canon && l.canons.includes(item.canon)) return true;
    if (linked(item, l, { time: false })) return true;
  }
  return false;
}

export const titleNorm = (t) => norm(stripOutlet(t));
