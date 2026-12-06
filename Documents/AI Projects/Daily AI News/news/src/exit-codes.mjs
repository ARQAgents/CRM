export const EXIT = { OK: 0, BUG: 1, TOO_FEW_STORIES: 2, FEEDS_BELOW_MIN: 3, LLM_UNAVAILABLE: 4, SPEND_CAP: 5 };

export class ExitError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
