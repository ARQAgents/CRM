// Anthropic (Haiku) client with a hard spend cap. The API key comes only from env.ANTHROPIC_API_KEY and is never logged.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { ExitError, EXIT } from "../exit-codes.mjs";
import { LlmError } from "./ollama.mjs";

// transient failures only; a timeout is not retried (it may already be billed)
const retryable = (e) => [408, 409, 429].includes(e?.status) || e?.status >= 500 || e?.name === "APIConnectionError";

export function createAnthropicClient({ cfg, env, spend, sdk = null }) {
  const a = cfg.anthropic;
  const key = env.ANTHROPIC_API_KEY;
  if (!sdk && !key) throw new ExitError(EXIT.LLM_UNAVAILABLE, "ANTHROPIC_API_KEY is not set (provider is anthropic). Set it in the environment, or use --provider ollama.");
  const client = sdk ?? new Anthropic({ apiKey: key, timeout: a.timeout_ms, maxRetries: 0 }); // retries are ours, so each one is reserved and recorded
  const pIn = a.price_in_per_mtok / 1e6, pOut = a.price_out_per_mtok / 1e6;
  const scrub = (s) => (key ? String(s).replaceAll(key, "[redacted]") : String(s));

  return {
    kind: "anthropic",
    model: a.model,
    spend,
    beginRun: (id) => spend.setRun(id),
    async preflight() {}, // no warmup; the key is validated by the first call

    // Returns the parsed (zod-validated) output. Every attempt (including our own retries) is reserved BEFORE the request
    // and settled after it; an attempt that threw or came back without usage stays booked at its worst case.
    async parse({ system, user, schema, effort, kind }) {
      // conservative worst case: ~3 chars per input token (Tagalog is denser) + schema overhead, output at max_tokens
      const estIn = Math.ceil((system.length + user.length) / 3) + 600;
      const est = estIn * pIn + a.max_tokens * pOut;
      const tries = 1 + (a.retries ?? 2);
      for (let attempt = 1; ; attempt++) {
        const ticket = spend.reserve(est);
        let r;
        try {
          r = await client.messages.parse({
            model: a.model, max_tokens: a.max_tokens, system,
            output_config: { format: zodOutputFormat(schema), effort },
            messages: [{ role: "user", content: user }],
          });
        } catch (e) {
          spend.record({ ticket, kind, model: a.model }); // possibly billed (timeout, parse error after a 200): keep the worst case
          const status = e?.status;
          const err = new LlmError(e?.name === "APIConnectionTimeoutError" ? "timeout" : "http", scrub(`Anthropic ${status ? `HTTP ${status}` : "error"}: ${e?.message ?? e}`).slice(0, 300));
          err.status = status;
          if (attempt < tries && retryable(e)) { await new Promise((res) => setTimeout(res, (a.retry_delay_ms ?? 800) * attempt)); continue; }
          throw err;
        }
        const tIn = r.usage?.input_tokens, tOut = r.usage?.output_tokens;
        const known = Number.isFinite(tIn) && Number.isFinite(tOut) && tIn >= 0 && tOut >= 0;
        spend.record({ ticket, kind, model: a.model, tokensIn: known ? tIn : null, tokensOut: known ? tOut : null, usd: known ? tIn * pIn + tOut * pOut : null });
        if (r.stop_reason === "refusal" || r.stop_reason === "max_tokens" || !r.parsed_output) throw new LlmError("invalid_json", `no usable output (${r.stop_reason})`);
        return r.parsed_output;
      }
    },
  };
}
