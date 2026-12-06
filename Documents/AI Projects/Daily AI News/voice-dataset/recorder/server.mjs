#!/usr/bin/env node
// Local recording studio for the ARQAgents voice dataset.
//   node recorder/server.mjs        then open http://localhost:3210
// Serves the page, reads session-0N.tsv, saves each take as recordings/session-0N/<ID>.wav.
// Listens on 127.0.0.1 only; no dependencies.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
// Recordings live OUTSIDE the repo/worktree so cleaning up code never deletes your voice data.
const REC = process.env.REC_DIR || join(homedir(), "Documents", "ARQ Voice Recordings");
const PORT = Number(process.env.PORT || 3210);
const MAX_BYTES = 30 * 1024 * 1024; // ~5 min of 48 kHz mono 16-bit
const ID_RE = /^(S([1-9])-\d{3}|ROOMTONE-S([1-9]))$/;

function sessions() {
  return readdirSync(ROOT).filter((f) => /^session-0\d\.tsv$/.test(f)).sort().map((f) => {
    const n = Number(f.match(/session-(\d+)/)[1]);
    const lines = [];
    let note = "";
    for (const raw of readFileSync(join(ROOT, f), "utf8").split(/\r?\n/)) {
      if (!raw.trim()) continue;
      if (raw.startsWith("#")) { note = raw.replace(/^#\s*/, ""); continue; }
      const [id, text] = raw.split("\t");
      const file = join(REC, `session-0${n}`, `${id}.wav`);
      lines.push({ id, text, note, done: existsSync(file), bytes: existsSync(file) ? statSync(file).size : 0 });
    }
    const tone = join(REC, `session-0${n}`, `ROOMTONE-S${n}.wav`);
    return { n, file: f, roomTone: existsSync(tone), lines };
  });
}

const fileFor = (id) => {
  const m = id.match(ID_RE);
  const n = m[2] || m[3];
  return join(REC, `session-0${n}`, `${id}.wav`);
};

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = decodeURIComponent(url.pathname);
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) return send(res, 200, readFileSync(join(HERE, "index.html")), "text/html; charset=utf-8");
    if (req.method === "GET" && p === "/api/sessions") return send(res, 200, sessions());

    const m = p.match(/^\/api\/rec\/([A-Za-z0-9-]+)$/);
    if (m) {
      const id = m[1];
      if (!ID_RE.test(id)) return send(res, 400, { error: "bad id" });
      const file = fileFor(id);
      if (req.method === "GET") return existsSync(file) ? send(res, 200, readFileSync(file), "audio/wav") : send(res, 404, { error: "not recorded" });
      if (req.method === "PUT") {
        const chunks = [];
        let size = 0;
        req.on("data", (c) => {
          size += c.length;
          if (size > MAX_BYTES) { send(res, 413, { error: "too large" }); req.destroy(); return; }
          chunks.push(c);
        });
        req.on("end", () => {
          if (res.writableEnded) return;
          const buf = Buffer.concat(chunks);
          if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return send(res, 400, { error: "not a WAV file" });
          mkdirSync(dirname(file), { recursive: true });
          // keep the previous take as .prev.wav so an accidental redo can be undone by hand
          if (existsSync(file)) renameSync(file, file.replace(/\.wav$/, ".prev.wav"));
          writeFileSync(file, buf);
          send(res, 200, { ok: true, id, bytes: buf.length });
        });
        return;
      }
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`ARQ voice recorder: http://localhost:${PORT}  (saving to ${REC})`));
