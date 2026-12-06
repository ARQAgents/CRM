import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Secrets live in a .env on the G7, outside any git checkout. Refuse to read one that sits inside a repo.
// ceiling: stop looking for .git above this dir (tests only; production walks to the drive root).
export function loadEnvFile(path, { ceiling = null } = {}) {
  const abs = resolve(path);
  for (let d = dirname(abs); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) throw new Error(`refusing to read ${abs}: it is inside a git checkout (${d}). Keep .env next to, not inside, the code.`);
    if (dirname(d) === d || (ceiling && d === resolve(ceiling))) break;
  }
  const env = {};
  for (const line of readFileSync(abs, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith("#")) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}
