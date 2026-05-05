/**
 * SentenceChunker — accept streaming LLM deltas, emit complete phrases as
 * soon as a sentence boundary lands, so each phrase can start TTS while the
 * next phrase is still being generated.
 *
 * Heuristic: flush at `[.!?]` followed by whitespace, or at punctuation that
 * is safely terminal in the current buffer. Also flush when the buffer exceeds
 * `maxChars` even without a punctuation boundary, so we don't sit on very long
 * unpunctuated runs.
 *
 * Known limitations (acceptable for a demo):
 *   • Abbreviations like `Dr.` and `e.g.` cause an early flush. In practice
 *     Gemma-class models rarely use them in short conversational replies.
 *   • We don't special-case quoted dialogue or ellipses.
 */
export class SentenceChunker {
  private buf = "";

  constructor(
    private readonly opts: {
      minChars?: number;
      maxChars?: number;
    } = {},
  ) {}

  /** Accept more text; returns zero-or-more complete phrases ready to speak. */
  push(delta: string): string[] {
    if (!delta) return [];
    this.buf += delta;
    return this.drain();
  }

  /** Flush whatever is left, regardless of punctuation. */
  finish(): string[] {
    const out = this.drain();
    const tail = this.buf.trim();
    this.buf = "";
    if (tail) out.push(tail);
    return out;
  }

  private drain(): string[] {
    const minChars = this.opts.minChars ?? 12;
    const maxChars = this.opts.maxChars ?? 160;
    const out: string[] = [];
    while (true) {
      const cut = findSentenceBoundary(this.buf, minChars);
      if (cut >= 0) {
        const phrase = this.buf.slice(0, cut).trim();
        this.buf = this.buf.slice(cut).replace(/^\s+/, "");
        if (phrase) out.push(phrase);
        continue;
      }
      if (this.buf.length > maxChars) {
        // Fallback: flush on whitespace near the limit to avoid mid-word cuts.
        const ws = this.buf.lastIndexOf(" ", maxChars);
        const at = ws > minChars ? ws : maxChars;
        const phrase = this.buf.slice(0, at).trim();
        this.buf = this.buf.slice(at).replace(/^\s+/, "");
        if (phrase) out.push(phrase);
        continue;
      }
      break;
    }
    return out;
  }
}

/**
 * Return the end-index (exclusive) of the first sentence in `s`, or -1 if
 * no boundary is present. A boundary is `[.!?]` followed by whitespace or
 * end-of-string, past `minChars` from the start.
 */
function findSentenceBoundary(s: string, minChars: number): number {
  for (let i = minChars; i < s.length; i++) {
    const c = s[i];
    if (c === "." || c === "!" || c === "?") {
      if (isDecimalPoint(s, i)) continue;

      const next = s[i + 1];
      if (c === "." && next === undefined) continue;

      if (next === undefined || next === " " || next === "\n" || next === "\t") {
        return i + 1;
      }
    }
  }
  return -1;
}

function isDecimalPoint(s: string, i: number): boolean {
  return s[i] === "." && isDigit(s[i - 1]) && isDigit(s[i + 1]);
}

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= "0" && c <= "9";
}
