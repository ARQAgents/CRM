export const UA = "ARQAgents-DailyNewsBot/1.0 (RSS reader; respects robots and paywalls)";

async function readCapped(res, maxBytes) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder("utf-8");
  let out = "", bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    out += dec.decode(value, { stream: true });
    if (bytes >= maxBytes) { await reader.cancel(); break; }
  }
  return out;
}

// GET with timeout, byte cap and one retry on network error/timeout/5xx. 4xx is returned, not retried.
export async function fetchLimited(url, { fetchImpl = fetch, timeoutMs = 10000, maxBytes = 1_000_000, retries = 1 } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetchImpl(url, { headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,application/xml,application/rss+xml,*/*;q=0.8" }, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
      if (res.status >= 500) { last = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status }); await res.body?.cancel(); continue; }
      if (res.status >= 400) { await res.body?.cancel(); return { status: res.status, text: "" }; }
      return { status: res.status, text: await readCapped(res, maxBytes) };
    } catch (e) { last = e; }
  }
  throw last;
}
