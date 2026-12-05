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

export const WRITE_SCHEMA = {
  type: "object",
  properties: { tag: { type: "string" }, headline: { type: "string" }, script: { type: "string" }, why: { type: "string" } },
  required: ["tag", "headline", "script", "why"],
};

// Coerce an extract response into a safe shape (the model may ignore the schema). Quotes are verified separately.
export function normalizeExtract(o) {
  const claims = Array.isArray(o?.claims) ? o.claims.filter((c) => c && typeof c.quote === "string").slice(0, 8).map((c) => ({ quote: c.quote.trim(), kind: KINDS.includes(c.kind) ? c.kind : "other" })) : [];
  const fc = Number.isInteger(o?.figure_claim) ? o.figure_claim : null;
  return { claims, actionable: o?.actionable === true, figure_claim: fc };
}
