export const KINDS = ["announcement", "number", "policy", "price", "product", "other"];

export const EXTRACT_SCHEMA = {
  type: "object",
  properties: {
    claims: {
      type: "array", maxItems: 8,
      items: { type: "object", properties: { quote: { type: "string", maxLength: 240 }, kind: { type: "string", enum: KINDS } }, required: ["quote", "kind"] },
    },
    actionable: { type: "boolean" },
    figure_claim: { anyOf: [{ type: "integer" }, { type: "null" }] },
  },
  required: ["claims", "actionable", "figure_claim"],
};

// tag is a closed list owned by code (config/templates.json); the script is a sentence list that code joins and counts.
export const writeSchema = (tags) => ({
  type: "object",
  properties: {
    tag: { type: "string", enum: tags },
    headline: { type: "string" },
    sentences: { type: "array", minItems: 4, maxItems: 7, items: { type: "string" } },
    why: { type: "string" },
  },
  required: ["tag", "headline", "sentences", "why"],
});

export const WHY_SCHEMA = { type: "object", properties: { why: { type: "string" } }, required: ["why"] };

// Model output -> {tag, headline, script, why} strings (non-string parts become "" and fail verification as missing).
export function normalizeWrite(o) {
  const s = (x) => (typeof x === "string" ? x : "");
  const script = Array.isArray(o?.sentences) ? o.sentences.filter((x) => typeof x === "string").map((x) => x.trim()).filter(Boolean).join(" ") : "";
  return { tag: s(o?.tag), headline: s(o?.headline), script, why: s(o?.why) };
}

// Coerce an extract response into a safe shape (the model may ignore the schema). Quotes are verified separately.
export function normalizeExtract(o) {
  const claims = Array.isArray(o?.claims) ? o.claims.filter((c) => c && typeof c.quote === "string").slice(0, 8).map((c) => ({ quote: c.quote.trim(), kind: KINDS.includes(c.kind) ? c.kind : "other" })) : [];
  const fc = Number.isInteger(o?.figure_claim) ? o.figure_claim : null;
  return { claims, actionable: o?.actionable === true, figure_claim: fc };
}
