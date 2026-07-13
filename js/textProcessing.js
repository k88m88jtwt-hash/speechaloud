// Pure text-processing helpers: abbreviation-aware sentence segmentation,
// hyphenation repair, and header/footer/page-number heuristics.
// No DOM or PDF.js dependencies live here so this module is easy to reason
// about (and unit-test) in isolation.

// Common abbreviations that end in a period but should NOT trigger a
// sentence break. Matched case-insensitively against the word stripped of
// its trailing period.
const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "mt", "ft",
  "vs", "etc", "eg", "e.g", "ie", "i.e", "approx", "apt", "dept", "est",
  "fig", "figs", "gov", "inc", "ltd", "co", "corp", "no", "nos", "vol",
  "cf", "al", "ed", "eds", "rev", "gen", "col", "lt", "cmdr", "capt",
  "sgt", "assn", "bros", "ave", "blvd", "rd", "ln", "pl", "sq",
  "u.s", "u.k", "u.n", "a.m", "p.m", "ph.d", "m.d", "b.a", "m.a", "b.sc",
  "m.sc", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept",
  "oct", "nov", "dec", "mon", "tue", "wed", "thu", "fri", "sat", "sun",
]);

/** Collapse runs of whitespace and trim. */
export function normalizeWhitespace(str) {
  return str.replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, " ").trim();
}

/** True if a word (already stripped of surrounding punctuation) is a pure integer. */
function isNumeric(str) {
  return /^\d+$/.test(str);
}

/**
 * Heuristic: does this short line of text look like a running header/
 * footer artifact rather than body text? Used together with cross-page
 * repetition counting in ReadingModel.
 */
export function looksLikePageNumberLine(text) {
  const t = text.trim();
  if (!t) return true;
  // Pure number, "Page 3", "3 / 12", "- 3 -", "Page 3 of 12"
  if (/^-?\s*\d{1,4}\s*-?$/.test(t)) return true;
  if (/^page\s+\d+(\s+of\s+\d+)?$/i.test(t)) return true;
  if (/^\d{1,4}\s*\/\s*\d{1,4}$/.test(t)) return true;
  return false;
}

/**
 * Given the trailing word of a candidate sentence and the word that
 * follows it (if any), decide whether a sentence boundary belongs here.
 */
function endsSentence(wordText, nextWordText) {
  if (!wordText) return false;
  // Strip trailing closing quotes/brackets so "(done)." or "\"Yes.\"" work.
  const trimmed = wordText.replace(/[")\]’”]+$/, "");
  if (!/[.!?]$/.test(trimmed)) return false;

  // Ellipsis: only a boundary if the next word starts with a capital
  // letter (weak heuristic, but avoids splitting "wait... for it").
  if (/\.\.\.$/.test(trimmed)) {
    return !nextWordText || /^[A-Z0-9"'“]/.test(nextWordText);
  }

  const abbrevMatch = trimmed.match(/([A-Za-z]+(?:\.[A-Za-z]+)*)\.$/);
  if (abbrevMatch) {
    const key = abbrevMatch[1].toLowerCase();
    if (ABBREVIATIONS.has(key)) return false;
    // Single letter initials, e.g. "J." in "J. K. Rowling".
    if (/^[a-z]$/.test(key)) return false;
  }

  // Decimal numbers like "3.14" split across a period that isn't really a
  // sentence end when the next token is also numeric (rare, but cheap to guard).
  if (/^\d+\.$/.test(trimmed) && nextWordText && /^\d/.test(nextWordText)) {
    return false;
  }

  return true;
}

/**
 * Group an array of "logical word" objects ({ text, ... }) into sentences.
 * Returns an array of arrays (each inner array is the list of word objects
 * belonging to one sentence). Any trailing partial sentence is included.
 */
export function groupWordsIntoSentences(words) {
  const sentences = [];
  let current = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    current.push(word);
    const next = words[i + 1];
    if (endsSentence(word.text, next && next.text)) {
      sentences.push(current);
      current = [];
    }
  }
  if (current.length) sentences.push(current);
  return sentences;
}

/**
 * Merge a hyphenated line-break word split across two tokens, e.g.
 * "infor-" + "mation" -> "information". Returns the merged text, or null
 * if this doesn't look like a hyphenation split.
 */
export function tryMergeHyphenation(firstText, secondText) {
  if (!/[a-z]-$/.test(firstText)) return null;
  if (!/^[a-z]/.test(secondText)) return null;
  return firstText.slice(0, -1) + secondText;
}

export { ABBREVIATIONS, isNumeric };
