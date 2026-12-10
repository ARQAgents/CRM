const TRACKING = /^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$|ref_url$|cmp$|cid$|ncid$|taid$|ito$|source$|guccounter$|guce_)/i;

// Canonical form used for exact-URL clustering and ledger matching.
export function canonicalize(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  let host = u.hostname.toLowerCase().replace(/^(www|m|amp|mobile)\./, "");
  let path = u.pathname.replace(/\/amp\/?$/i, "").replace(/\/+$/, "");
  const keep = [...u.searchParams].filter(([k]) => !TRACKING.test(k) && k !== "amp" && k !== "output");
  keep.sort(([a], [b]) => a.localeCompare(b));
  const q = keep.length ? "?" + keep.map(([k, v]) => `${k}=${v}`).join("&") : "";
  return `${host}${path}${q}`;
}

// The URL itself minus tracking parameters (utm_*, fbclid, ...) and #fragment; keeps the real host and path.
export function cleanUrl(raw) {
  const u = new URL(raw);
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k) || k === "amp" || k === "output") u.searchParams.delete(k);
  u.hash = "";
  return u.href;
}
