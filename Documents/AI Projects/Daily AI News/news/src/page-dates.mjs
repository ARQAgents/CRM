// Per-source memory of what each listing link turned out to be, so a listing is dated once and later runs only fetch links
// they have not seen. entry: {c: checked_at ms, d: published ms | null (undated or unusable), t: title, s: summary}.
// Dated entries are final; undated ones are looked at again after UNDATED_RECHECK_MS. Entries older than MAX_AGE_MS are pruned
// and each source keeps at most MAX_PER_SOURCE. Written atomically (tmp + rename). readOnly (--dry-run) reads, never writes.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const UNDATED_RECHECK_MS = 7 * 86400e3;
export const MAX_AGE_MS = 60 * 86400e3;
export const MAX_PER_SOURCE = 400;

export function openPageDates(path, { now, readOnly = false } = {}) {
  let data = {};
  if (path) {
    try { const j = JSON.parse(readFileSync(path, "utf8")); if (j && typeof j === "object" && !Array.isArray(j)) data = j; } catch { /* missing or corrupt: start empty */ }
  }
  return {
    // a usable entry for this link, or null (unknown, or an undated one due for another look)
    get(id, url) {
      const e = data[id]?.[url];
      if (!e || typeof e.c !== "number") return null;
      if (e.d == null && now - e.c > UNDATED_RECHECK_MS) return null;
      return e;
    },
    set(id, url, e) { (data[id] ??= {})[url] = e; },
    save() {
      if (!path || readOnly) return false;
      const out = {};
      for (const [id, m] of Object.entries(data)) {
        const keep = Object.entries(m).filter(([, e]) => e && now - e.c <= MAX_AGE_MS).sort((a, b) => b[1].c - a[1].c).slice(0, MAX_PER_SOURCE);
        if (keep.length) out[id] = Object.fromEntries(keep);
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(out));
      renameSync(`${path}.tmp`, path);
      return true;
    },
  };
}
