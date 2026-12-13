import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (dir, name) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));

// configDir lets fixtures override sources.json; everything else comes from /config.
export function loadConfig({ env = process.env, profile = "acer", fixturesDir = null, provider = null } = {}) {
  const dir = join(ROOT, "config");
  const cfg = {
    sources: read(fixturesDir ?? dir, "sources"),
    topics: read(dir, "ph_topics"),
    scoring: read(dir, "scoring"),
    llm: read(dir, "llm"),
    templates: read(dir, "templates"),
    stoplist: read(dir, "stoplist"),
    legal: read(dir, "legal"),
    releases: read(dir, "releases"),
    tips: read(dir, "tips"),
  };
  const prov = provider ?? env.NEWS_PROVIDER ?? cfg.llm.provider;
  if (!["anthropic", "ollama"].includes(prov)) throw new Error(`unknown provider "${prov}" (anthropic|ollama)`);
  cfg.llm.provider = prov;
  const p = cfg.llm.profiles[profile];
  if (!p) throw new Error(`unknown profile "${profile}"`);
  cfg.llm = { ...cfg.llm, model: env.NEWS_MODEL || p.model, host: env.OLLAMA_HOST || cfg.llm.host };
  if (!/^https?:\/\//.test(cfg.llm.host)) cfg.llm.host = `http://${cfg.llm.host}`;
  return cfg;
}
