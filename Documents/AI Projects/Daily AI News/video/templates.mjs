// HTML generators for the ARQAgents Daily AI News HyperFrames project.
// Every timed element is written into the HTML (no script-created clips), so the result stays editable in Studio.

export const W = 1920, H = 1080;

const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const f = (n) => +(+n).toFixed(3);

export const FONTS = `
@font-face { font-family: "Bebas Neue"; src: url("assets/fonts/BebasNeue-Regular.woff2") format("woff2"); font-weight: 400; }
@font-face { font-family: "DM Serif Display"; src: url("assets/fonts/DMSerifDisplay-Regular.woff2") format("woff2"); font-style: normal; }
@font-face { font-family: "DM Serif Display"; src: url("assets/fonts/DMSerifDisplay-Italic.woff2") format("woff2"); font-style: italic; }`;

const TOKENS = `
  --bg: #0c0c0f; --card: #18181e; --border: rgba(255,255,255,0.07);
  --gold: #FCD116; --blue: #2055b8; --red: #CE1126;
  --white: #f5f5f7; --cream: #ede8d8; --mid: #909098; --muted: #606070;
  --mono: "IBM Plex Mono", monospace; --sans: "Lato", sans-serif;
  --serif: "DM Serif Display", serif; --display: "Bebas Neue", sans-serif;`;

export const ROBOT = (eyesId = "") => `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" style="width:62%;height:62%">
  <line x1="32" y1="8" x2="32" y2="14" stroke="#0c0c0f" stroke-width="3" stroke-linecap="round"/>
  <circle cx="32" cy="7" r="3" fill="#0c0c0f"/>
  <rect x="14" y="14" width="36" height="30" rx="8" fill="#0c0c0f"/>
  <g ${eyesId ? `id="${eyesId}"` : ""} style="transform-origin:32px 28px"><circle cx="24" cy="28" r="3.5" fill="#fcd116"/><circle cx="40" cy="28" r="3.5" fill="#fcd116"/></g>
  <rect x="22" y="36" width="20" height="3" rx="1.5" fill="#fcd116"/>
  <rect x="10" y="24" width="4" height="10" rx="2" fill="#0c0c0f"/><rect x="50" y="24" width="4" height="10" rx="2" fill="#0c0c0f"/>
  <rect x="20" y="48" width="24" height="10" rx="2" fill="#ce1126"/>
  <rect x="24" y="51" width="2" height="4" fill="#fcd116"/><rect x="30" y="51" width="2" height="4" fill="#fcd116"/><rect x="36" y="51" width="2" height="4" fill="#fcd116"/>
</svg>`;

const REGION = {
  global: { label: "Global", angle: "Why it matters", dot: "var(--blue)" },
  ph: { label: "Philippines", angle: "The AI angle", dot: "var(--red)" },
};

function scene(id, dur, css, body, js) {
  return `<template>
  <style>
    ${FONTS}
    #root { position: absolute; inset: 0; ${TOKENS} font-family: var(--sans); color: var(--white); }
    ${css}
  </style>
  <div id="root" data-composition-id="${id}" data-width="${W}" data-height="${H}">
${body}
  </div>
  <script>
    (function () {
      const D = ${f(dur)};
      const tl = gsap.timeline({ paused: true });
${js}
      window.__timelines["${id}"] = tl;
    })();
  </script>
</template>
`;
}

// Wrap each word so headlines rise word by word.
const words = (text, cls) => esc(text).split(/\s+/).map((w) => `<span class="${cls}">${w}</span>`).join(" ");

// ---------- intro ----------
export function introScene({ id, dur, date, stories }) {
  const d = new Date(date + "T00:00:00+08:00");
  const dateLine = d.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Manila" });
  const rows = stories.map((s, i) => `
        <li class="in-row"><span class="in-num">${String(i + 1).padStart(2, "0")}</span><span class="in-dot" style="background:${REGION[s.region].dot}"></span><span class="in-tag">${esc(s.tag)}</span></li>`).join("");
  const rowGap = Math.min(0.32, Math.max(0.15, (dur - 3.2) / Math.max(1, stories.length) / 2));
  return scene(id, dur, `
    #in-wrap { position: absolute; inset: 0; }
    #in-left { position: absolute; left: 192px; top: 230px; width: 740px; }
    #in-logo { width: 104px; height: 104px; border-radius: 22px; background: var(--gold); display: flex; align-items: center; justify-content: center; }
    #in-kicker { margin-top: 44px; font-family: var(--mono); font-size: 34px; letter-spacing: .18em; text-transform: uppercase; color: var(--gold); }
    #in-title { margin-top: 18px; font-family: var(--serif); font-style: italic; font-size: 150px; line-height: 1.0; color: var(--cream); }
    #in-title em { color: var(--gold); font-style: italic; }
    #in-rule { margin-top: 34px; width: 520px; height: 3px; background: var(--gold); transform-origin: left center; }
    #in-sub { margin-top: 26px; font-size: 40px; color: var(--mid); }
    #in-list { position: absolute; left: 980px; top: 250px; width: 750px; list-style: none; }
    #in-list-h { font-family: var(--mono); font-size: 34px; letter-spacing: .12em; color: var(--mid); text-transform: uppercase; margin-bottom: 22px; }
    .in-row { display: flex; align-items: center; gap: 18px; padding: 14px 0; border-top: 1px solid var(--border); font-size: 36px; }
    .in-num { font-family: var(--mono); font-size: 34px; color: var(--gold); width: 56px; }
    .in-dot { width: 14px; height: 14px; border-radius: 50%; flex: none; }
    .in-tag { color: var(--white); white-space: nowrap; overflow: visible; }`,
    `    <div id="in-wrap" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="0">
      <div id="in-left">
        <div id="in-logo">${ROBOT("in-eyes")}</div>
        <div id="in-kicker">${esc(dateLine)}</div>
        <h1 id="in-title">Daily <em>AI</em> News</h1>
        <div id="in-rule"></div>
        <div id="in-sub">Global headlines, plus the Philippine angle.</div>
      </div>
      <ol id="in-list"><div id="in-list-h">Today's briefing</div>${rows}
      </ol>
    </div>`,
    `      tl.fromTo("#in-logo", { opacity: 0, scale: 0.7 }, { opacity: 1, scale: 1, duration: 0.6, ease: "back.out(1.8)" }, 0.15);
      tl.fromTo("#in-kicker", { opacity: 0, x: -24 }, { opacity: 1, x: 0, duration: 0.5, ease: "power3.out" }, 0.45);
      tl.fromTo("#in-title", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.8, ease: "power3.out" }, 0.6);
      tl.fromTo("#in-rule", { scaleX: 0 }, { scaleX: 1, duration: 0.9, ease: "power2.inOut" }, 1.0);
      tl.fromTo("#in-sub", { opacity: 0 }, { opacity: 1, duration: 0.6 }, 1.4);
      tl.fromTo("#in-list-h", { opacity: 0 }, { opacity: 1, duration: 0.4 }, 1.6);
      tl.fromTo("#in-list .in-row", { opacity: 0, x: 30 }, { opacity: 1, x: 0, duration: 0.5, ease: "power3.out", stagger: ${f(rowGap)} }, 1.8);
      tl.fromTo("#in-eyes", { scaleY: 1 }, { scaleY: 0.1, duration: 0.08, yoyo: true, repeat: 1 }, 2.6);
      tl.to("#in-wrap > *", { opacity: 0, y: -20, duration: 0.35, ease: "power2.in" }, D - 0.45);`);
}

// ---------- story ----------
function parseFigure(v) {
  const m = String(v).match(/^([^\d]*)([\d,]*\.?\d+)(.*)$/);
  if (!m) return null;
  const num = m[2].replace(/,/g, "");
  return { prefix: m[1], num: parseFloat(num), dec: (num.split(".")[1] || "").length, comma: m[2].includes(","), suffix: m[3] };
}

export function storyScene({ id, dur, story, index, total }) {
  const r = REGION[story.region];
  const fig = story.figure ? parseFigure(story.figure.value) : null;
  const figLen = story.figure ? String(story.figure.value).length : 2;
  // ~460px usable in the 528px card after padding; display glyphs (and ₱) run ~0.47em wide, so size for 0.5em per character.
  // "₱500B" at the old 0.43 estimate came out 241px and overflowed by 64px (2026-12-08 render failed the layout check).
  const figSize = Math.min(250, Math.floor(460 / (figLen * 0.5)));
  const hl = story.headline.length;
  const hlSize = hl > 80 ? 62 : hl > 58 ? 70 : 80;
  const num = String(index + 1).padStart(2, "0");
  const tFig = Math.max(1.3, dur * 0.22), tWhy = Math.max(2.6, dur * 0.48);
  const tWhyJs = `const tWhyJs = ${f(tWhy)};`;
  const figureHtml = story.figure
    ? `<div id="${id}-fv">${esc(story.figure.value)}</div><div id="${id}-fl">${esc(story.figure.label)}</div>`
    : `<div id="${id}-fv" class="ghost">${num}</div><div id="${id}-fl">${esc(r.label)} story ${index + 1} of ${total}</div>`;
  const countJs = fig ? `
      const fv = document.getElementById("${id}-fv"), st = { v: 0 };
      const fmt = (v) => ${JSON.stringify(fig.prefix)} + (${fig.comma} ? Number(v.toFixed(${fig.dec})).toLocaleString("en-US", { minimumFractionDigits: ${fig.dec} }) : v.toFixed(${fig.dec})) + ${JSON.stringify(fig.suffix)};
      tl.fromTo(st, { v: 0 }, { v: ${fig.num}, duration: 1.4, ease: "power2.out", onUpdate: () => { fv.textContent = fmt(st.v); } }, ${f(tFig + 0.15)});` : "";
  return scene(id, dur, `
    #${id}-wrap { position: absolute; inset: 0; }
    #${id}-bgnum { position: absolute; right: 120px; top: 120px; font-family: var(--display); font-size: 760px; line-height: .8; color: transparent; -webkit-text-stroke: 2px rgba(252,209,22,.06); }
    #${id}-left { position: absolute; left: 192px; top: 190px; width: 960px; }
    #${id}-kick { display: flex; align-items: center; gap: 14px; font-family: var(--mono); font-size: 40px; letter-spacing: .12em; text-transform: uppercase; color: var(--gold); }
    #${id}-kick .dot { width: 16px; height: 16px; border-radius: 50%; background: ${r.dot}; }
    #${id}-kick .of { color: var(--mid); }
    #${id}-hl { margin-top: 26px; font-family: var(--serif); font-size: ${hlSize}px; line-height: 1.12; color: var(--white); }
    #${id}-hl .w { display: inline-block; }
    #${id}-src { margin-top: 26px; font-family: var(--mono); font-size: 34px; color: var(--mid); letter-spacing: .02em; }
    #${id}-why { margin-top: 40px; width: 960px; padding-left: 28px; border-left: 3px solid var(--gold); }
    #${id}-why .k { font-family: var(--mono); font-size: 32px; letter-spacing: .12em; text-transform: uppercase; color: var(--mid); }
    #${id}-why .t { margin-top: 10px; font-size: 44px; line-height: 1.3; color: var(--cream); }
    #${id}-card { position: absolute; left: 1200px; top: 250px; width: 528px; height: 520px; border-radius: 16px; background: var(--card); border: 1px solid var(--border); padding: 40px 44px; display: flex; flex-direction: column; justify-content: center; }
    #${id}-fv { font-family: var(--display); font-size: ${figSize}px; line-height: .95; color: var(--gold); font-variant-numeric: tabular-nums; white-space: nowrap; }
    #${id}-fv.ghost { color: transparent; -webkit-text-stroke: 3px var(--gold); }
    #${id}-fl { margin-top: 18px; font-size: 40px; line-height: 1.35; color: var(--cream); }
    #${id}-prog { position: absolute; left: 44px; right: 44px; bottom: 36px; height: 4px; border-radius: 2px; background: rgba(255,255,255,.08); }
    #${id}-prog i { position: absolute; inset: 0; border-radius: 2px; background: var(--gold); transform-origin: left center; }`,
    `    <div id="${id}-wrap" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="0">
      <div id="${id}-bgnum" data-layout-ignore>${num}</div>
      <div id="${id}-left">
        <div id="${id}-kick"><span class="dot"></span>${esc(r.label)} <span class="of">· ${num} / ${String(total).padStart(2, "0")}</span></div>
        <h2 id="${id}-hl">${words(story.headline, "w")}</h2>
        <div id="${id}-src">SOURCE: ${esc((story.sources || []).join(" · "))}</div>
        <div id="${id}-why" data-hold><div class="k">${esc(r.angle)}</div><div class="t">${esc(story.why)}</div></div>
      </div>
      <div id="${id}-card">${figureHtml}<div id="${id}-prog" data-layout-ignore><i></i></div></div>
    </div>`,
    `      tl.fromTo("#${id}-bgnum", { opacity: 0, scale: 1 }, { opacity: 1, scale: 1.08, duration: D, ease: "none" }, 0);
      tl.fromTo("#${id}-kick", { opacity: 0, x: -24 }, { opacity: 1, x: 0, duration: 0.5, ease: "power3.out" }, 0.15);
      tl.fromTo("#${id}-hl .w", { opacity: 0, y: 26 }, { opacity: 1, y: 0, duration: 0.55, ease: "power3.out", stagger: 0.045 }, 0.3);
      tl.fromTo("#${id}-src", { opacity: 0 }, { opacity: 1, duration: 0.5 }, 1.0);
      tl.fromTo("#${id}-card", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.6, ease: "power3.out" }, ${f(tFig)});${countJs}
      tl.fromTo("#${id}-prog i", { scaleX: 0 }, { scaleX: 1, duration: ${f(dur - tFig - 0.9)}, ease: "none" }, ${f(tFig + 0.4)});
      tl.fromTo("#${id}-why", { opacity: 0, x: -20 }, { opacity: 1, x: 0, duration: 0.6, ease: "power3.out" }, ${f(tWhy)});
      ${tWhyJs}
      const tPulse = (tWhyJs + 0.6 + D - 0.45) / 2; // one beat between the why line and the exit
      if (tPulse < D - 1.6) {
        tl.fromTo("#${id}-card", { borderColor: "rgba(255,255,255,0.07)" }, { borderColor: "rgba(252,209,22,0.55)", duration: 0.35, yoyo: true, repeat: 1, ease: "power1.inOut" }, tPulse);
        tl.fromTo("#${id}-fv", { scale: 1 }, { scale: 1.06, duration: 0.35, yoyo: true, repeat: 1, ease: "power1.inOut", transformOrigin: "left center" }, tPulse);
      }
      tl.to(["#${id}-left", "#${id}-card"], { opacity: 0, y: -18, duration: 0.35, ease: "power2.in" }, D - 0.45);`);
}

// ---------- bridge (Philippines section card) ----------
export function bridgeScene({ id, dur }) {
  return scene(id, dur, `
    #${id}-wrap { position: absolute; inset: 0; }
    .${id}-bar { position: absolute; left: 0; width: ${W}px; height: 46px; transform-origin: left center; }
    #${id}-t { position: absolute; left: 0; width: ${W}px; top: 360px; text-align: center; font-family: var(--display); font-size: 280px; line-height: 1; color: var(--cream); letter-spacing: .02em; }
    #${id}-s { position: absolute; left: 0; width: ${W}px; top: 680px; text-align: center; font-family: var(--mono); font-size: 40px; letter-spacing: .14em; text-transform: uppercase; color: var(--gold); }`,
    `    <div id="${id}-wrap" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="0">
      <div class="${id}-bar" style="top:300px;background:var(--blue)" data-layout-ignore></div>
      <div class="${id}-bar" style="top:346px;background:var(--red)" data-layout-ignore></div>
      <div class="${id}-bar" style="top:760px;background:var(--gold);height:6px" data-layout-ignore></div>
      <div id="${id}-t">Philippines</div>
      <div id="${id}-s">Local news with an AI angle</div>
    </div>`,
    `      tl.fromTo(".${id}-bar", { scaleX: 0 }, { scaleX: 1, duration: 0.7, ease: "power3.inOut", stagger: 0.12 }, 0);
      tl.fromTo("#${id}-t", { opacity: 0, y: 50 }, { opacity: 1, y: 0, duration: 0.7, ease: "power3.out" }, 0.25);
      tl.fromTo("#${id}-s", { opacity: 0 }, { opacity: 1, duration: 0.5 }, 0.7);
      tl.to(".${id}-bar", { scaleX: 0, transformOrigin: "right center", duration: 0.4, ease: "power2.in", stagger: 0.06 }, D - 0.55);
      tl.to(["#${id}-t", "#${id}-s"], { opacity: 0, duration: 0.3 }, D - 0.4);`);
}

// ---------- outro ----------
export function outroScene({ id, dur }) {
  return scene(id, dur, `
    #${id}-wrap { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; padding-bottom: 120px; }
    #${id}-logo { width: 150px; height: 150px; border-radius: 32px; background: var(--gold); display: flex; align-items: center; justify-content: center; }
    #${id}-wm { margin-top: 34px; font-family: var(--display); font-size: 150px; line-height: 1; color: var(--white); letter-spacing: .02em; }
    #${id}-wm span { color: var(--gold); }
    #${id}-line { margin-top: 18px; font-family: var(--serif); font-style: italic; font-size: 52px; color: var(--cream); }
    #${id}-cta { margin-top: 44px; padding: 28px 56px; border-radius: 6px; background: var(--gold); color: #0c0c0f; font-family: var(--mono); font-weight: 700; font-size: 44px; letter-spacing: .14em; text-transform: uppercase; }`,
    `    <div id="${id}-wrap" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="0">
      <div id="${id}-logo">${ROBOT(`${id}-eyes`)}</div>
      <div id="${id}-wm">ARQ<span>Agents</span></div>
      <div id="${id}-line">Back tomorrow, 7:00 AM.</div>
      <div id="${id}-cta">Follow for daily AI news</div>
    </div>`,
    `      tl.fromTo("#${id}-logo", { opacity: 0, scale: 0.6 }, { opacity: 1, scale: 1, duration: 0.7, ease: "back.out(1.8)" }, 0.2);
      tl.fromTo("#${id}-wm", { opacity: 0, y: 30 }, { opacity: 1, y: 0, duration: 0.6, ease: "power3.out" }, 0.5);
      tl.fromTo("#${id}-line", { opacity: 0 }, { opacity: 1, duration: 0.6 }, 1.0);
      tl.fromTo("#${id}-cta", { opacity: 0, y: 20 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 1.5);
      tl.fromTo("#${id}-eyes", { scaleY: 1 }, { scaleY: 0.1, duration: 0.08, yoyo: true, repeat: 1 }, 2.4);
      tl.fromTo("#${id}-eyes", { scaleY: 1 }, { scaleY: 0.1, duration: 0.08, yoyo: true, repeat: 1, immediateRender: false }, Math.max(3, D - 2));`);
}

// ---------- captions ----------
export function captionsScene({ id, dur, groups }) {
  const items = groups.map((g, i) => `    <div id="cap-${i}" class="clip cap" data-start="${f(g.start)}" data-duration="${f(g.end - g.start)}" data-track-index="0"><span class="cap-t">${esc(g.text)}</span></div>`).join("\n");
  const js = groups.map((g, i) => `      tl.fromTo("#cap-${i} .cap-t", { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.14, ease: "power2.out" }, ${f(g.start)});`).join("\n");
  return scene(id, dur, `
    .cap { position: absolute; left: 0; width: ${W}px; bottom: 90px; text-align: center; }
    .cap-t { display: inline-block; max-width: 1600px; padding: 12px 32px; border-radius: 8px; background: rgba(12,12,15,.72); font-family: var(--sans); font-weight: 700; font-size: 60px; line-height: 1.2; color: var(--white); }`,
    items, js);
}

// ---------- backdrop (full length) ----------
export function backdropScene({ id, dur, sample }) {
  return scene(id, dur, `
    #bd-bg { position: absolute; inset: 0; background:
      radial-gradient(ellipse 65% 45% at 50% 100%, rgba(252,209,22,.07) 0%, transparent 70%),
      radial-gradient(ellipse 40% 30% at 15% 20%, rgba(32,85,184,.08) 0%, transparent 60%),
      radial-gradient(ellipse 30% 25% at 85% 15%, rgba(206,17,38,.05) 0%, transparent 55%), var(--bg); }
    #bd-grid { position: absolute; left: 0; top: 0; width: ${W + 112}px; height: ${H + 112}px;
      background-image: linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.025) 1px, transparent 1px);
      background-size: 56px 56px; }
    #bd-stripe { position: absolute; left: 0; top: 0; width: 6px; height: ${H}px; opacity: .55;
      background: linear-gradient(to bottom, var(--blue) 33.3%, var(--red) 33.3%, var(--red) 66.6%, var(--gold) 66.6%); }
    #bd-sample { position: absolute; left: 0; width: ${W}px; top: 140px; text-align: center; font-family: var(--mono); font-weight: 700; font-size: 28px; letter-spacing: .3em; color: var(--red); }`,
    `    <div id="bd-bg" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="0" data-layout-allow-overflow><div id="bd-grid"></div></div>
    <div id="bd-stripe" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="1" data-layout-ignore></div>${sample ? `
    <div id="bd-sample" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="2">SAMPLE · NOT REAL NEWS</div>` : ""}`,
    `      tl.fromTo("#bd-grid", { x: 0, y: 0 }, { x: -56, y: -56, duration: D, ease: "none" }, 0);`);
}

// ---------- chrome (brand + date bar during the stories) ----------
export function chromeScene({ id, dur, dateShort }) {
  return scene(id, dur, `
    #ch-brand { position: absolute; left: 192px; top: 64px; display: flex; align-items: center; gap: 14px; }
    #ch-logo { width: 46px; height: 46px; border-radius: 10px; background: var(--gold); display: flex; align-items: center; justify-content: center; }
    #ch-wm { font-family: var(--display); font-size: 46px; color: var(--white); letter-spacing: .03em; }
    #ch-wm span { color: var(--gold); }
    #ch-date { position: absolute; right: 192px; top: 70px; font-family: var(--mono); font-size: 34px; letter-spacing: .08em; color: var(--mid); }
    #ch-date b { color: var(--gold); font-weight: 500; }`,
    `    <div id="ch-brand" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="0"><div id="ch-logo">${ROBOT()}</div><div id="ch-wm">ARQ<span>Agents</span></div></div>
    <div id="ch-date" class="clip" data-start="0" data-duration="${f(dur)}" data-track-index="1"><b>DAILY AI NEWS</b> · ${esc(dateShort)}</div>`,
    `      tl.fromTo("#ch-brand", { opacity: 0, y: -12 }, { opacity: 1, y: 0, duration: 0.5, ease: "power3.out" }, 0.1);
      tl.fromTo("#ch-date", { opacity: 0 }, { opacity: 1, duration: 0.5 }, 0.2);
      tl.to(["#ch-brand", "#ch-date"], { opacity: 0, duration: 0.3 }, D - 0.35);`);
}
