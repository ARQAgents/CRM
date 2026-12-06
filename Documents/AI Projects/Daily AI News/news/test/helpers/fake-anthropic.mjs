// Offline stand-in for the Anthropic SDK client: messages.parse({system,user,...}) -> {usage, stop_reason, parsed_output}.
// Write = quotes real source sentences (so the code verifier passes). Check = all supported unless state.check says otherwise.
import { countWords } from "../../src/verify.mjs";

export function fakeAnthropic() {
  const state = {
    calls: [], writes: {}, // writes[outlet] = number of write calls so far
    check: null,           // ({outlet, id, text, attempt}) => {verdict, reason} | null
    throwWith: null,       // Error to throw from every call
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
          const attempt = (state.writes[outlet] = (state.writes[outlet] ?? 0) + 1);
          const wire = req.system.match(/The article is a (\S+) wire story republished by (.+?)\. /);
          const sentences = [];
          let words = 0;
          for (const s of ss) {
            if (sentences.length >= 6 || words + countWords(s.text) > 108) break;
            const prefix = sentences.length === 0 ? (wire ? `According to ${wire[1]}, via ${wire[2]}, ` : `According to ${outlet}, `) : "";
            sentences.push({ text: prefix + s.text, cite: [`S${s.n}`] });
            words += countWords(prefix + s.text);
          }
          const why = ss.filter((s) => s.text.length <= 110).sort((a, b) => a.text.length - b.text.length)[0] ?? ss[0];
          parsed = { tag: "AI TOOLS", headline: ss[0].text.slice(0, 85).replace(/\s+\S*$/, "").replace(/[.,;:]$/, ""), sentences, why: { text: why.text, cite: [`S${why.n}`] }, attempt };
          delete parsed.attempt;
        } else {
          const attempt = state.writes[outlet] ?? 1;
          const lines = [...user.matchAll(/^\[(H|L\d+|W)\] (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
          parsed = { results: lines.map((l) => ({ id: l.id, ...(state.check?.({ outlet, id: l.id, text: l.text, attempt }) ?? { verdict: "supported", reason: "" }) })) };
        }
        return { usage: { ...state.usage }, stop_reason: "end_turn", parsed_output: parsed };
      },
    },
  };
  return { sdk, state };
}
