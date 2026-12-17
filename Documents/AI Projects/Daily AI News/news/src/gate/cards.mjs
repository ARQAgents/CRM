import { createHash } from "node:crypto";
import { clean, oneLine } from "./text.mjs";
import { pht } from "./time.mjs";

// Pure message builders. Input is the draft the pipeline wrote; output is plain text plus inline keyboards.
const sha = (s) => createHash("sha256").update(s).digest("hex");
const ATTRIB = /\b(according to|alleged(?:ly)?|reportedly|claims?|said|says|ayon sa|diumano|umano)\b/gi;

// What the approver approves, and what a button is bound to: the text exactly as shown, nothing else.
export const storyHash = (ep) => sha(JSON.stringify({ headline: ep.headline, script: ep.script, why: ep.why, figure: ep.figure ?? null }));
// A person who is not positively known to be public (public:false or unknown/null) is treated as private: reject only.
export const isPrivate = (meta) => (meta.named ?? []).some((n) => n.kind === "person" && n.public !== true);
export const isRed = (meta) => meta.red === true || meta.allegation === true;
const figureText = (f) => (!f ? "" : typeof f === "string" ? f : `${f.value ?? ""} - ${f.label ?? ""}`);
const entityLabel = (n) => (n.kind === "person" ? (n.public === true ? "person/public" : n.public === false ? "person/PRIVATE" : "person/unverified") : "entity");
const durationText = (words) => { const s = Math.round(words / 2.4); return `~${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; };

// A story as the gate holds it: draft episode story + its meta + its links (from sources.txt). `sv` fields: id sid6 ep meta links.
export function cardA(sv, { index, total, editor }) {
  const { ep, meta } = sv;
  const L = [];
  L.push(`STORY ${index}/${total}  [${ep.region === "ph" ? "PH" : "GLOBAL"}]   id:${sv.sid6}   v:${storyHash(ep).slice(0, 6)}`);
  if (isRed(meta)) {
    const d = meta.allegation_detail ?? {};
    const hl = (t) => oneLine(t, 600).replace(ATTRIB, "[[$1]]");
    const lines = (d.lines ?? []).map((id) => meta.lines.find((l) => l.id === id)).filter(Boolean).map((l) => `${oneLine(l.id, 8)}: ${hl(l.text)}`);
    L.push(`RED - ALLEGATION STORY. Matched: ${(d.words ?? []).map((w) => oneLine(w, 60)).join(", ")}. Lines: ${(d.lines ?? []).join(", ")}. Corroborated by: ${(d.independent_sources ?? []).map((w) => oneLine(w, 100)).join(", ") || "none"}.`);
    for (const l of lines) L.push(`   ${l}`);
  }
  if (isPrivate(meta)) L.push("PRIVATE NAME PRESENT - do not approve (a person not verified as public counts as private). Approve is hidden; reject this story.");
  if (sv.normalized) L.push("NOTE: hidden or compatibility characters were removed from this story's text; what you see is what is hashed and posted.");
  if (meta.review_flag) L.push(`REVIEW FLAG: weak allegation words: ${meta.review_flag.words.map((w) => oneLine(w, 60)).join(", ")} in ${meta.review_flag.lines.join(", ")}`);
  // interpretive lines (what it means / what to watch / why it matters): sourced like facts, but the approver should read them first
  const impl = (meta.lines ?? []).filter((l) => ["meaning", "watch", "why"].includes(l.part) || l.asserter === "unattributed");
  if (meta.possible_person) L.push(`POSSIBLE PERSON (unconfirmed name in an allegation line): ${[...(meta.possible_person.names ?? []).map((n) => oneLine(n, 100)), ...(meta.possible_person.org ?? []).map((n) => `${oneLine(n, 100)} (looks like org/product)`)].join(", ")} in ${meta.possible_person.lines.join(", ")}`);
  if (impl.length) L.push("MEANS/WATCH (check these against the source):", ...impl.map((l) => `   ${oneLine(l.id, 8)} [${oneLine(l.part ?? "-", 10)}]: ${oneLine(l.text, 400)}${l.asserter ? `  (asserted by ${oneLine(l.asserter, 80)})` : ""}`));
  if (meta.draft_note) L.push(`DRAFT NOTE: ${oneLine(meta.draft_note, 300)}`);
  // Only the script can span lines; its continuation lines are prefixed so no line of article text can look like a gate label.
  L.push(`HEADLINE: ${oneLine(ep.headline, 1000)}`, ...sv.links.slice(0, 1).map((l) => `LINK: ${oneLine(l.url, 600)}`), `SCRIPT: ${clean(ep.script).split("\n").join("\n| ")}`, `WHY: ${oneLine(ep.why, 1000)}`);
  if (ep.figure) L.push(`FIGURE: ${oneLine(figureText(ep.figure), 400)}`);
  L.push("SOURCES (same as sources.txt):", ...sv.links.map((l) => `  ${oneLine(l.outlet, 200)}: ${oneLine(l.url, 600)}`));
  if (meta.wire_evidence) L.push(`WIRE: ${oneLine(meta.wire_evidence, 300)}`);
  const co = meta.copy_overlap;
  if (co) L.push(`COPY OVERLAP: longest run ${co.max_run} words (limit ${co.limit})  ${co.max_run > co.limit ? "OVER LIMIT" : "OK"}`);
  L.push(`NAMED ENTITIES: ${(meta.named ?? []).map((n) => `${oneLine(n.name, 100)} [${entityLabel(n)}]`).join(", ") || "none"}`);
  if (!isRed(meta) && !isPrivate(meta)) L.push(editorLine(editor)); // advisory LLM text about untrusted text: never next to a story that needs the most care
  return L.join("\n");
}

// editor: null = no pass ran / not received; else {severity, notes:[{line,type,text}]}
const ED = "EDITOR (Claude, advisory - can be manipulated)";
const SHOWN_NOTES = 5;
export function editorLine(editor) {
  if (!editor) return `${ED}: Editor pass: not received`;
  if (!editor.notes?.length) return `${ED}: ${editor.severity}`;
  const more = editor.notes.length - SHOWN_NOTES;
  return `${ED}: ${editor.severity}
${editor.notes.slice(0, SHOWN_NOTES).map((n) => `  ${oneLine(n.line ?? "-", 8)} ${oneLine(n.type ?? "", 20)}: ${oneLine(n.text, 300)}`).join("\n")}${more > 0 ? `
  +${more} more` : ""}`;
}

export function evidenceB(sv) {
  const url = sv.meta.url ?? sv.links[0]?.url ?? "";
  const L = [`EVIDENCE for story ${sv.sid6} (source sentence verbatim, who asserts it, URL)`, `${oneLine(sv.headline ?? sv.ep?.headline ?? "", 200)}`, ...(url ? [`LINK: ${oneLine(url, 600)}`] : [])];
  for (const l of sv.meta.lines ?? []) {
    L.push(`${l.id}  "${oneLine(l.text, 500)}"`);
    if (l.template) { L.push("   (fixed template line, no source claim)"); continue; }
    L.push(`   asserter: ${oneLine(l.asserter ?? "UNKNOWN", 80)} | support: "${oneLine(l.support ?? "NONE", 500)}" (${clean(url)})`);
    if (l.support_warnings?.length) L.push(`   support warnings: ${l.support_warnings.map((w) => oneLine(w, 120)).join("; ")}`);
  }
  L.push("Decide below. Approve and Reject apply to this story only.");
  return L.join("\n");
}

export const cbData = (act, sid, vh, nonce) => `v1:${act}:${sid}:${vh}:${nonce}`;
export function parseCb(data) {
  const m = /^v1:([a-z]{1,3}):([0-9a-z]{3,8}):([0-9a-f]{6}):([0-9a-f]{4})$/.exec(data);
  return m ? { act: m[1], sid: m[2], vh: m[3], nonce: m[4] } : null;
}

// Buttons for message B. Red: no plain Approve. Private name: no Approve at all.
export function keyboardB(sv, story) {
  const vh = story.story_sha.slice(0, 6), b = (text, act) => ({ text, callback_data: cbData(act, sv.sid6, vh, story.nonce) });
  if (story.status === "APPROVED" || story.status === "REJECTED") return { inline_keyboard: [[b("Undo", "u")]] };
  if (story.status === "REJECTED_TIMEOUT") return { inline_keyboard: [] };
  if (isPrivate(sv.meta)) return { inline_keyboard: [[b("Reject", "r")]] };
  if (isRed(sv.meta)) return { inline_keyboard: [[b("Reject", "r"), ...(story.status === "PENDING" ? [b("Approve (type to confirm)", "rq")] : [])]] };
  return { inline_keyboard: [[b("Approve", "a"), b("Reject", "r")]] };
}

export function redPrompt(sid6, minutes) {
  return `Type exactly:\nAPPROVE RED ${sid6}\nwithin ${minutes} minutes. Case matters. A button tap alone never approves a red story.`;
}

export function droppedDigest(meta) {
  const d = meta.dropped ?? [];
  if (!d.length) return "DROPPED BY THE MACHINE: nothing.";
  return ["DROPPED BY THE MACHINE (informational, no action needed):", ...d.map((x) => `- ${oneLine(x.title, 200)}\n  reason: ${oneLine(x.reason, 80)}${x.flags?.length ? ` | flags: ${x.flags.map((f) => oneLine(f.code ?? f.type ?? JSON.stringify(f), 60)).join(", ")}` : ""}${x.actions?.length ? ` | actions: ${x.actions.map((a) => oneLine(a.action ?? "", 40)).join(", ")}` : ""}`)].join("\n");
}

// Message C. cut = {cutSha, caption, sources, words, lang}. rejected = [{sid6, headline, why: "rejected"|"timeout"}].
export function cutMessage({ date, approved, rejected, cut, minApproved, expiresAt }) {
  const L = [`CUT FOR ${date}`, `Approved ${approved.length} of ${approved.length + rejected.length}. Confirm the cut before ${pht(expiresAt)} or the day expires.`];
  for (const r of rejected) L.push(`  not included: ${r.sid6} ${oneLine(r.headline, 100)} (${r.why})`);
  if (approved.length < minApproved) {
    L.push("", `Only ${approved.length} approved: the day will be skipped (need ${minApproved}). Undo a decision above to change this.`);
    return L.join("\n");
  }
  L.push("", `Language: ${cut.lang} | Estimated duration: ${durationText(cut.words)} | ${cut.words} spoken words`, `Cut id: ${cut.cutSha.slice(0, 6)}`, "", "CAPTION (exactly as it will be posted):", clean(cut.caption).trimEnd(), "", "SOURCES:", clean(cut.sources).trimEnd(), "", "Approving renders this cut and posts it as soon as the video is ready. Nothing posts without this tap.");
  return L.join("\n");
}
export function keyboardC(cut, nonce, approvedCount, minApproved) {
  const c6 = cut.cutSha.slice(0, 6), b = (text, act) => ({ text, callback_data: cbData(act, "cut", c6, nonce) });
  return { inline_keyboard: [approvedCount >= minApproved ? [b("Approve cut & render", "ca"), b("Cancel day", "cx")] : [b("Skip day", "cx")]] };
}

export function statusText(day, sched) {
  const L = [`STATUS ${day.date} [${day.channel}] phase: ${day.phase}`, `approval open until ${pht(sched.expiresAt)}${day.publish?.when_ms ? ` | post scheduled ${pht(day.publish.when_ms)}` : ""}`];
  for (const [i, s] of day.stories.entries()) L.push(`  ${i + 1}. ${s.sid6} ${s.status}`);
  if (day.publish?.post_id) L.push(`poster post: ${day.publish.post_id}`);
  return L.join("\n");
}

export const HELP = ["/status  today's state", "/pending  resend undecided cards (old buttons stop working)", "/hold  cancel the scheduled post (until 2 min before it goes out), or stop the automatic retry of a failed publish", "/skip  skip today", "/rerender [YYYY-MM-DD]  try a failed render again (2 a day at most, before 23:59:59)", "Undo on a story card works until the upload starts; there is no separate cut approval", "/retry  retry a failed publish now (the gate also retries by itself, 3 times, for up to 6 h after the scheduled time)", "/confirm-published | /confirm-not-published  resolve an unconfirmed publish after checking the Page", "/takedown <YYYY-MM-DD> [reason]  record a removal", "/help"].join("\n");
