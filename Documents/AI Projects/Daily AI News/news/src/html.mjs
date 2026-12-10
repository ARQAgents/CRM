// Linear-time HTML scanning (no backtracking regexes over the whole document). Every loop advances the cursor,
// every indexOf result is cached, nesting depth is capped: hostile pages cost O(n), not O(n^2).
import { decodeEntities, sanitize } from "./text.mjs";

export const HTML_CAP = 1_000_000; // = the article fetch byte cap; CNBC puts its text 600 KB into the page
const MAX_TAG = 4000;
const MAX_DEPTH = 256;
const VOID = new Set(["br", "img", "hr", "input", "meta", "link", "source", "wbr", "col", "area", "base", "embed", "param", "track"]);
const INLINE = new Set(["a", "b", "i", "em", "strong", "span", "small", "u", "mark", "sup", "sub", "abbr", "cite", "code", "s", "q", "font", "time"]);
// Subtrees that are never article body text.
const SKIP = new Set(["nav", "footer", "aside", "form", "header", "script", "style", "noscript", "template", "figure", "figcaption", "svg", "iframe", "select", "button", "dialog", "head", "title"]);
const RAW = new Set(["script", "style"]);

const HIDDEN_STYLE = /(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d])|opacity\s*:\s*0(?![.\d])|height\s*:\s*0(?![.\d])[^"']*overflow\s*:\s*hidden|left\s*:\s*-\d{3,}|text-indent\s*:\s*-\d{3,})/i;

export function isHidden(attrs) {
  if (/(^|\s)hidden(\s|=|$)/i.test(attrs)) return true;
  if (/aria-hidden\s*=\s*["']?true/i.test(attrs)) return true;
  const m = attrs.match(/style\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  return !!m && HIDDEN_STYLE.test(m[1] ?? m[2]);
}

// Calls h.text(str), h.open(name, attrs, selfClosing), h.close(name), h.script(attrs, content). A handler returning
// the string "stop" ends the walk.
export function walk(html, h) {
  const n = html.length;
  let i = 0, gt = -1;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) { h.text?.(html.slice(i)); return; }
    if (lt > i) h.text?.(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const e = html.indexOf("-->", lt + 4);
      if (e === -1) return;
      i = e + 3;
      continue;
    }
    if (gt <= lt) { gt = html.indexOf(">", lt + 1); if (gt === -1) { h.text?.(html.slice(lt)); return; } }
    const inner = gt - lt <= MAX_TAG ? html.slice(lt + 1, gt) : "";
    const m = inner.match(/^(\/)?([a-zA-Z][a-zA-Z0-9:-]*)/);
    if (!m) {
      if (/^[!?]/.test(inner)) { i = gt + 1; continue; }
      h.text?.("<");
      i = lt + 1;
      continue;
    }
    const name = m[2].toLowerCase();
    i = gt + 1;
    if (m[1]) { if (h.close?.(name) === "stop") return; continue; }
    const attrs = inner.slice(m[0].length);
    const selfClosing = /\/\s*$/.test(attrs);
    if (RAW.has(name) && !selfClosing) {
      const re = new RegExp(`</${name}`, "gi");
      re.lastIndex = i;
      const c = re.exec(html);
      const end = c ? c.index : n;
      h.script?.(name, attrs, html.slice(i, Math.min(end, i + HTML_CAP)));
      if (!c) return;
      const close = html.indexOf(">", end);
      if (close === -1) return;
      i = close + 1;
      continue;
    }
    if (h.open?.(name, attrs, selfClosing) === "stop") return;
  }
}

// Visible paragraphs: [{text, inArticle}], plus raw JSON-LD blobs. Hidden/boilerplate subtrees are dropped.
export function extractBlocks(html) {
  const stack = [];
  const paras = [], ld = [];
  let skip = 0, article = 0, cur = null, curArticle = false;
  const flush = () => {
    if (cur) {
      const text = sanitize(decodeEntities(cur.join("")));
      if (text) paras.push({ text, inArticle: curArticle });
    }
    cur = null;
  };
  walk(String(html).slice(0, HTML_CAP), {
    text(t) { if (!skip && cur) cur.push(t); },
    script(name, attrs, content) { if (name === "script" && /ld\+json/i.test(attrs)) ld.push(content); },
    open(name, attrs, selfClosing) {
      if (VOID.has(name)) { if (cur && !skip) cur.push(" "); return; }
      if (selfClosing) return;
      if (stack.length >= MAX_DEPTH) return "stop";
      const hidden = SKIP.has(name) || isHidden(attrs);
      stack.push({ name, hidden });
      if (hidden) skip++;
      else if (name === "article") article++;
      if (name === "p" && !skip) { flush(); cur = []; curArticle = article > 0; }
      else if (cur && !skip && !INLINE.has(name)) cur.push(" ");
    },
    close(name) {
      let k = stack.length - 1;
      while (k >= 0 && stack[k].name !== name) k--;
      if (k < 0) return;
      while (stack.length > k) {
        const f = stack.pop();
        if (f.hidden) skip--;
        else if (f.name === "article") article--;
        if (f.name === "p") flush();
      }
      if (cur && !skip && !INLINE.has(name)) cur.push(" ");
    },
  });
  flush();
  return { paras, ld };
}

// Plain text of an HTML fragment (feed descriptions, titles). Scripts, styles and comments are dropped.
export function stripHtml(html) {
  const out = [];
  walk(String(html).slice(0, HTML_CAP), {
    text(t) { out.push(t); },
    open(name) { if (!INLINE.has(name)) out.push(" "); },
    close(name) { if (!INLINE.has(name)) out.push(" "); },
  });
  return sanitize(decodeEntities(out.join("")));
}
