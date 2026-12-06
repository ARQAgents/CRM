import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// Offline stand-in for the network: https://fixtures.test/articles/<name> -> <dir>/articles/<name>.html.
// "blocked*" answers 403, "slow*" times out, anything missing is 404. Same {resolve, transport} shape as net.mjs realNet,
// so URL/domain/redirect guards still run in fixture mode.
export function fixtureNet(dir) {
  return {
    resolve: async () => ["93.184.216.34"],
    transport: async (url) => {
      const name = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
      if (name.startsWith("blocked")) return { status: 403, headers: {}, text: "" };
      if (name.startsWith("slow")) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      const f = join(dir, "articles", `${name}.html`);
      if (!existsSync(f)) return { status: 404, headers: {}, text: "" };
      return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, text: readFileSync(f, "utf8") };
    },
  };
}
