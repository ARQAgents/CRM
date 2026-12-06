import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadEnvFile } from "../src/gate/env.mjs";
import { appendApproval, approvalsPath } from "../src/gate/approvals.mjs";
import { tmpDir } from "./helpers/gate-day.mjs";
import { ROOT } from "../src/config.mjs";

test("acc15: .env parsing; a .env inside a git checkout is refused", () => {
  const base = tmpDir(), ok = join(base, "news-gate"); mkdirSync(ok);
  writeFileSync(join(ok, ".env"), '# c\nTELEGRAM_BOT_TOKEN=123:abc\nTELEGRAM_APPROVER_ID = "42"\n\nbad line\n');
  assert.deepEqual(loadEnvFile(join(ok, ".env"), { ceiling: base }), { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_APPROVER_ID: "42" });
  const repo = tmpDir(); mkdirSync(join(repo, ".git")); mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", ".env"), "A=1");
  assert.throws(() => loadEnvFile(join(repo, "sub", ".env"), { ceiling: repo }), /inside a git checkout/);
});

test("acc10: `gate verify-log <date>` exits 0 on an intact chain and 1 once a line is edited", () => {
  const root = tmpDir(), p = approvalsPath(root, "arq-en", "2026-12-07");
  for (let i = 0; i < 3; i++) appendApproval(p, { event: "approve", now: 1e12 + i, approver: { id: 1, name: "x" }, gateVersion: "t", story_id: `s${i}` });
  const run = (...a) => spawnSync(process.execPath, [join(ROOT, "bin", "gate.mjs"), ...a, "--root", root], { encoding: "utf8" });
  assert.equal(run("verify-log", "2026-12-07").status, 0);
  assert.match(run("verify-log", "2026-12-07").stdout, /^OK 3 lines, head [0-9a-f]{64}/);
  writeFileSync(p, require_text(p).replace('"s1"', '"sX"'));
  const bad = run("verify-log", "2026-12-07");
  assert.equal(bad.status, 1); assert.match(bad.stdout, /BROKEN at line 3/);
  assert.equal(run("verify-log", "nope").status, 1);
});
import { readFileSync } from "node:fs";
function require_text(p) { return readFileSync(p, "utf8"); }
