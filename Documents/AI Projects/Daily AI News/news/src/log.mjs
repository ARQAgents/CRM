// Minimal logger: stderr lines plus a collected warnings list that lands in run.log.json.
export function createLog({ quiet = false } = {}) {
  const warnings = [];
  const out = (lvl, msg) => { if (!quiet) process.stderr.write(`[${lvl}] ${msg}\n`); };
  return {
    warnings,
    info: (m) => out("info", m),
    warn: (m) => { warnings.push(m); out("warn", m); },
  };
}
