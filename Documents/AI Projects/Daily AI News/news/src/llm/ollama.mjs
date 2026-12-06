import { ExitError, EXIT } from "../exit-codes.mjs";

export class LlmError extends Error {
  constructor(kind, message) { super(message ?? kind); this.kind = kind; }
}

// Ollama /api/chat with JSON-schema output. One model, sequential calls.
export function createClient({ host, model, num_ctx, keep_alive, call_timeout_ms, warmup_timeout_ms, seed }, fetchImpl = fetch) {
  const post = async (body, timeoutMs) => {
    const res = await fetchImpl(`${host}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const e = new LlmError("http", `Ollama HTTP ${res.status}${text ? `: ${text.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
      e.status = res.status;
      throw e;
    }
    return res.json();
  };

  return {
    model,
    // Fail fast (exit 4) before any work if Ollama is down, the model is missing, or it cannot load.
    async preflight() {
      let tags;
      try {
        const res = await fetchImpl(`${host}/api/tags`, { signal: AbortSignal.timeout(5000) });
        tags = await res.json();
      } catch (e) { throw new ExitError(EXIT.LLM_UNAVAILABLE, `Ollama unreachable at ${host}: ${e.message}`); }
      const names = (tags.models ?? []).map((m) => m.name);
      if (!names.includes(model) && !names.includes(`${model}:latest`)) throw new ExitError(EXIT.LLM_UNAVAILABLE, `model "${model}" not installed (have: ${names.join(", ") || "none"}). Run: ollama pull ${model}`);
      try {
        await post({ model, stream: false, keep_alive, messages: [{ role: "user", content: "Reply with OK." }], options: { num_ctx, num_predict: 4, temperature: 0 } }, warmup_timeout_ms);
      } catch (e) { throw new ExitError(EXIT.LLM_UNAVAILABLE, `model "${model}" failed to load: ${e.message}`); }
    },

    // Returns parsed JSON. Invalid JSON: one retry. done_reason "length" (truncated) is a failure, not retried.
    async chatJson({ system, user, schema, temperature }) {
      let last, transportRetried = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        let body;
        try {
          body = await post({ model, stream: false, keep_alive, format: schema, messages: [{ role: "system", content: system }, { role: "user", content: user }], options: { num_ctx, temperature, seed } }, call_timeout_ms);
        } catch (e) {
          const err = e instanceof LlmError ? e : new LlmError(e.name === "TimeoutError" ? "timeout" : "http", e.message);
          // a timeout, a dropped connection or an Ollama 5xx gets exactly one more try; 4xx never does
          if (!transportRetried && (err.kind === "timeout" || (err.kind === "http" && (err.status == null || err.status >= 500)))) { transportRetried = true; attempt--; continue; }
          throw err;
        }
        if (body.done_reason === "length") throw new LlmError("length", "output truncated (num_ctx/num_predict)");
        try { return JSON.parse(body.message?.content ?? ""); }
        catch { last = new LlmError("invalid_json", "model returned invalid JSON"); }
      }
      throw last;
    },
  };
}
