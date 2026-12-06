// Offline stand-in for the Anthropic SDK client: messages.parse({system,user,...}) -> {usage, stop_reason, parsed_output}.
// Write = restates real source sentences with a filler word every 5th word (so the code verifier and the 8-word copy check both pass).
// Check = all supported (citing the source sentence each line came from) unless state.check says otherwise.
import { countWords } from "../../src/verify.mjs";

// "a b c d e f g" -> "a b c d e really f g": never 8 consecutive words from the source. The filler never splits a number from its unit.
const KEEP = new Set(["percent", "billion", "million", "thousand", "per", "month", "months", "year", "years", "day", "days", "hours", "week", "weeks", "cent"]);
export const loosen = (s) => {
  const out = [];
  let since = 0;
  for (const w of s.split(" ")) {
    const prev = out[out.length - 1] ?? "";
    if (since >= 4 && /^[a-z]+$/.test(w) && !KEEP.has(w) && !/[0-9$₱%]/.test(prev)) { out.push("really"); since = 0; }
    out.push(w); since++;
  }
  return out.join(" ");
};

export function fakeAnthropic() {
  const state = {
    calls: [], writes: {}, // writes[outlet] = number of write calls so far
    check: null,           // ({outlet, id, text, attempt}) => {verdict, reason, support?, asserter?} | null
    throwWith: null,       // Error to throw from every call
    lineSrc: new Map(),    // written line text -> source sentence number, so the checker can cite support
    asserter: () => "reporter", // ({id, text}) => asserter string the checker returns
    write: null,           // ({outlet, ss, parsed}) => parsed: tamper with what the writer returns
    usage: { input_tokens: 1000, output_tokens: 500 },
  };
  const sdk = {
    messages: {
      async parse(req) {
        state.calls.push(req);
        if (state.throwWith) throw state.throwWith;
        const user = req.messages[0].content;
        const isWrite = req.system.includes("You write one story");
        const outlet = (isWrite ? user.match(/^Outlet: (.*)$/m) : user.match(/^Outlet \(publisher of this article\): (.*)$/m))[1];
        const ss = [...user.matchAll(/^\[S(\d+)\] (.*)$/gm)].map((m) => ({ n: Number(m[1]), text: m[2] }));
        let parsed;
        if (isWrite) {
          state.writes[outlet] = (state.writes[outlet] ?? 0) + 1;
          const cap = Number(req.system.match(/-(\d+) words total/)?.[1] ?? 108);
          const wire = req.system.match(/The article is a (\S+) wire story republished by (.+?)\. /);
          const sentences = [];
          let words = 0;
          for (const s of ss) {
            if (sentences.length >= 6) break;
            const prefix = sentences.length === 0 ? (wire ? `According to ${wire[1]}, via ${wire[2]}, ` : `According to ${outlet}, `) : "";
            const text = prefix + loosen(s.text);
            if (words + countWords(text) > cap) break;
            state.lineSrc.set(text, s.n);
            sentences.push({ text, cite: [`S${s.n}`] });
            words += countWords(text);
          }
          const why = ss.filter((s) => s.text.length <= 110).sort((a, b) => a.text.length - b.text.length)[0] ?? ss[0];
          const headline = loosen(ss[0].text.slice(0, 85).replace(/\s+\S*$/, "").replace(/[.,;:]$/, ""));
          const whyText = loosen(why.text);
          state.lineSrc.set(headline, ss[0].n);
          state.lineSrc.set(whyText, why.n);
          parsed = { tag: "AI TOOLS", headline, sentences, why: { text: whyText, cite: [`S${why.n}`] } };
          if (state.write) parsed = state.write({ outlet, ss, parsed, attempt: state.writes[outlet] }) ?? parsed;
        } else {
          const attempt = state.writes[outlet] ?? 1;
          const lines = [...user.matchAll(/^\[(H|L\d+|W)\] (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
          parsed = { results: lines.map((l) => ({ id: l.id, support: [`S${state.lineSrc.get(l.text) ?? 1}`], asserter: state.asserter({ id: l.id, text: l.text }), ...(state.check?.({ outlet, id: l.id, text: l.text, attempt }) ?? { verdict: "supported", reason: "" }) })) };
        }
        return { usage: { ...state.usage }, stop_reason: "end_turn", parsed_output: parsed };
      },
    },
  };
  return { sdk, state };
}
