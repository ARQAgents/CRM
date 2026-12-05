import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// Offline stand-in for fetch(): https://fixtures.test/articles/<name> -> <dir>/articles/<name>.html.
// "blocked*" answers 403, "slow*" times out, anything missing is 404.
export function fixtureFetch(dir) {
  return async (url) => {
    const name = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    if (name.startsWith("blocked")) return new Response("Forbidden", { status: 403 });
    if (name.startsWith("slow")) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const f = join(dir, "articles", `${name}.html`);
    if (!existsSync(f)) return new Response("not found", { status: 404 });
    return new Response(readFileSync(f), { status: 200, headers: { "content-type": "text/html" } });
  };
}
