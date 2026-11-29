/**
 * Small normalisation helpers shared by the facts builder, the policy and the
 * compiler. Kept separate from `sanitize.ts` so comparison normalisation does
 * not drag the privacy scanner into every caller.
 */

/* eslint-disable no-control-regex -- stripping control characters IS the
   security property here: they are invisible prompt-injection carriers, and
   the ranges are only meaningful when spelled out. */

/** C0/C1 controls except tab and newline. */
const SCRUB_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
/** Zero-width characters and the BOM. */
const SCRUB_ZERO_WIDTH = /[\u200B-\u200F\u2060\uFEFF]/g;
/** Bidirectional overrides, which can reorder rendered text invisibly. */
const SCRUB_BIDI = /[\u202A-\u202E\u2066-\u2069]/g;

/* eslint-enable no-control-regex */

/** Same normalisation the facts builder applies before prompt embedding. */
export function scrubText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(SCRUB_CONTROL, '')
    .replace(SCRUB_ZERO_WIDTH, '')
    .replace(SCRUB_BIDI, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A claim statement without its sentence-ending punctuation, so a containment
 * check can compare "效率提升 300%" against a narration that ends the clause
 * differently. Separators are collapsed first, so whitespace differences do
 * not make two spellings of the same statement look different.
 */
export function claimStatementSpine(statement: string): string {
  return scrubText(statement)
    .replace(/[。．.！!？?；;，,、：:]+$/u, '')
    .trim();
}
