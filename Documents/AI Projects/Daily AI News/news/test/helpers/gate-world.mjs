import { join } from "node:path";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { createGate } from "../../src/gate/gate.mjs";
import { createTg } from "../../src/gate/tg.mjs";
import { createPoster } from "../../src/gate/poster.mjs";
import { loadConfig } from "../../src/config.mjs";
import { loadDay, dayPath } from "../../src/gate/state.mjs";
import { commitEpisode, readLedger } from "../../src/ledger.mjs";
import { fakeTelegram } from "./fake-telegram.mjs";
import { fakePoster } from "./fake-poster.mjs";
import { makeDraft } from "./gate-draft.mjs";
import { loadGateCfg, D, at } from "./gate-cfg.mjs";
import { tmpDir } from "./gate-day.mjs";

export const ME = 4242;
export const SPECS4 = [{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }];

// A whole gate world on temp dirs: fake Telegram + fake poster over real HTTP, a scripted runner, a mock clock.
// make() returns a fresh gate over the same disk (= a PM2 restart).
// leadMin = publish.lead_min: minutes between the finished upload and the post. Default 100 so a render finishing at 05:20 posts at 07:00 (keeps older fixed-time timings readable); real-timing tests pass 12.
export async function world({ specs = SPECS4, start = "04:50", cfgOver = {}, date = D, leadMin = 100 } = {}) {
  const root = tmpDir(), outRoot = join(root, "out"), dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const base = loadGateCfg();
  const cfg = { ...base, ...(leadMin ? { publish: { ...base.publish, lead_min: leadMin } } : {}), ...cfgOver };
  const clock = { now: at(start, date), set(hhmm, d = date) { this.now = at(hhmm, d) + (this.jitter ?? 0); } /* jitter: ms past the second, as a real clock (2026-12-10) */ };
  const fk = await fakeTelegram({ now: () => clock.now });
  const fp = await fakePoster({ now: () => clock.now });
  const jobs = new Map(); let nextPid = 100;
  const runner = {
    started: [],
    start(kind, args) { const pid = nextPid++; jobs.set(pid, { kind, args, alive: true, exit: null }); this.started.push({ kind, pid, args }); return { pid }; },
    status(pid) { const j = jobs.get(pid); return j ? { alive: j.alive, exit: j.exit } : { alive: false, exit: null }; },
    kill(pid) { const j = jobs.get(pid); if (j) { j.alive = false; j.exit = 137; } },
  };
  const w = {
    root, outRoot, dataDir, cfg, fk, fp, clock, runner, date, logs: [], failPoster: null, withSummary: false,
    hc: [], // healthchecks pings the gate asked for: {name, ok, msg}
    preflight: async () => ({ ok: true }),
    draft: null,
    make() {
      const tg = createTg({ token: fk.token, baseUrl: fk.url, sleep: async () => {} });
      const real = createPoster({ baseUrl: fp.url });
      const poster = { ...real, createPost: async (a) => { const r = await real.createPost(a); if (w.failPoster === "after_create") { w.failPoster = null; throw new Error("connection lost after create"); } return r; } };
      // the real tick does not wait for background uploads (rawTick); tests mostly want them finished, so make().tick() drains
      const g = createGate({ cfg, root, outRoot, dataDir, approverId: ME, tg, poster, runner, preflight: (a) => w.preflight(a), clock: () => clock.now, templates: w.templatesOverride ?? loadConfig().templates, log: (e) => w.logs.push(e), hcPing: async (name, p) => { w.hc.push({ name, ...p }); }, ...(w.withSummary ? { summary: (d, o) => `${o?.update ? "UPDATE" : "SUMMARY"} ${d.date}: ${d.phase}` } : {}) });
      return { ...g, rawTick: g.tick, tick: async () => { await g.tick(); await g.drain(); } };
    },
    day: (d = date) => loadDay(dayPath(root, cfg.channel, d)),
    ledger: () => readLedger(join(dataDir, "ledger.jsonl")),
    finishPipeline(exit = 0, d = date) {
      const j = [...jobs.values()].find((x) => x.kind === "pipeline" && x.alive); j.alive = false; j.exit = exit;
      if (exit !== 0) return;
      w.draft = makeDraft(outRoot, { date: d, specs });
      commitEpisode(join(dataDir, "ledger.jsonl"), d, w.draft.allIds.map((id, i) => ({ id, date: d, state: "drafted", region: specs[i].region, title_norm: id, canonical_urls: [], entities: [], numbers: [], outlets: [] })));
    },
    finishRender(exit = 0, d = date) {
      const j = [...jobs.values()].find((x) => x.kind === "render" && x.alive); j.alive = false; j.exit = exit;
      if (exit === 0) writeFileSync(join(j.args.cutDir ?? join(outRoot, d, "cut"), `arq-daily-ai-news-${d}.mp4`), Buffer.from("fake mp4 bytes")); // the preview renders into full/, the cut's render into cut/
    },
    // synthetic Telegram updates straight into onUpdate (the wire path is covered in gate-tg.test.mjs)
    n: 1000,
    tap(gate, data, messageId, from = ME) { return gate.onUpdate({ update_id: ++w.n, callback_query: { id: `cb${w.n}`, from: { id: from, first_name: "Founder" }, message: { message_id: messageId, chat: { id: from, type: "private" } }, data } }); },
    text(gate, text, from = ME) { return gate.onUpdate({ update_id: ++w.n, message: { message_id: ++w.n, from: { id: from, first_name: "Founder" }, chat: { id: from, type: "private" }, date: Math.floor(clock.now / 1000), text } }); },
    decide(gate, i, act, storyOver = {}) { const s = w.day().stories[i]; return w.tap(gate, `v1:${act}:${s.sid6}:${s.story_sha.slice(0, 6)}:${storyOver.nonce ?? s.nonce}`, storyOver.messageId ?? s.card_msg_ids.b); },
    // There is no cut tap any more once every story is decided with enough approved (the gate cuts and renders by itself): a tap on the old button is a no-op then.
    tapCut(gate, act) { const c = w.day().cut; if (act === "ca" && c && !c.nonce) return Promise.resolve(); return w.tap(gate, `v1:${act}:cut:${(c.cut_sha ?? "000000").slice(0, 6)}:${c.nonce}`, c.msg_id); },
    sent: () => fk.sent.map((m) => m.text),
    async close() { await fk.close(); await fp.close(); },
  };
  return w;
}
// run one tick on a brand-new gate (restart every time)
export async function tickAt(w, hhmm, d = w.date) { w.clock.set(hhmm, d); const g = w.make(); await g.tick(); return g; }
export { D, at, readFileSync };
