// Builds the "what should be spoken" model of a document: raw PDF.js text
// items -> cleaned logical words -> sentences, streamed page by page so a
// 200+ page document never needs to be fully parsed before reading can
// start. Deliberately DOM-free: word positions are recorded as
// { pageIndex, spanIndex, start, end } so the PdfViewer can resolve them
// to actual <span> elements lazily, only once a page has been rendered.
import { filterNonEmptyItems, computeLineBreakIndices } from "./pdfTextUtils.js";
import {
  normalizeWhitespace,
  looksLikePageNumberLine,
  groupWordsIntoSentences,
  tryMergeHyphenation,
} from "./textProcessing.js";

function templateKey(text) {
  return text.trim().toLowerCase().replace(/\d+/g, "#");
}

export class ReadingModel {
  constructor() {
    this.sentences = [];
    this._carryWords = [];
    this._pendingHyphen = null;
    this._nextId = 0;
    this.headerFooterTemplates = { top: new Map(), bottom: new Map() };
    this._confirmedTemplates = null;
    this.onSentencesUpdated = null; // (newSentences[]) => void
    this.pagesWithNoText = new Set();
    this.pagesProcessed = 0;
    this.isComplete = false;
  }

  reset() {
    this.sentences = [];
    this._carryWords = [];
    this._pendingHyphen = null;
    this._nextId = 0;
    this.headerFooterTemplates = { top: new Map(), bottom: new Map() };
    this._confirmedTemplates = null;
    this.pagesWithNoText = new Set();
    this.pagesProcessed = 0;
    this.isComplete = false;
  }

  _getLines(items) {
    const nonEmpty = filterNonEmptyItems(items);
    const lineBreaks = computeLineBreakIndices(items);
    const lines = [];
    let start = 0;
    for (let i = 0; i < nonEmpty.length; i++) {
      if (lineBreaks.has(i)) {
        lines.push({ start, end: i });
        start = i + 1;
      }
    }
    if (start < nonEmpty.length) lines.push({ start, end: nonEmpty.length - 1 });
    for (const line of lines) {
      line.text = normalizeWhitespace(
        nonEmpty.slice(line.start, line.end + 1).map((it) => it.str).join(" ")
      );
    }
    return { nonEmpty, lineBreaks, lines };
  }

  /** Phase 1 (optional): look at a page's first/last line to learn recurring headers/footers. */
  learnHeaderFooterPatterns(items) {
    const { lines } = this._getLines(items);
    if (!lines.length) return;
    this._recordCandidate("top", lines[0]);
    if (lines.length > 1) this._recordCandidate("bottom", lines[lines.length - 1]);
  }

  _recordCandidate(pos, line) {
    const text = line.text;
    if (!text || text.split(" ").length > 12) return;
    const key = templateKey(text);
    const map = this.headerFooterTemplates[pos];
    map.set(key, (map.get(key) || 0) + 1);
  }

  /** Phase 2: call once after learning from a handful of pages. */
  finalizeHeaderFooterLearning(prescannedPageCount) {
    const threshold = Math.max(2, Math.ceil(prescannedPageCount * 0.4));
    this._confirmedTemplates = { top: new Set(), bottom: new Set() };
    for (const pos of ["top", "bottom"]) {
      for (const [key, count] of this.headerFooterTemplates[pos]) {
        if (count >= threshold) this._confirmedTemplates[pos].add(key);
      }
    }
  }

  _computeSkipSpanIndices(lines) {
    const skip = new Set();
    lines.forEach((line, li) => {
      const pos = li === 0 ? "top" : li === lines.length - 1 ? "bottom" : null;
      if (!pos) return;
      const templateHit =
        this._confirmedTemplates && this._confirmedTemplates[pos].has(templateKey(line.text));
      if (looksLikePageNumberLine(line.text) || templateHit) {
        for (let s = line.start; s <= line.end; s++) skip.add(s);
      }
    });
    return skip;
  }

  /** Phase 3: stream a page's text content through into words + sentences. Call pages in order. */
  processPage(pageIndex, items) {
    const { nonEmpty, lineBreaks, lines } = this._getLines(items);
    if (nonEmpty.length === 0) {
      this.pagesWithNoText.add(pageIndex);
      this.pagesProcessed++;
      return;
    }
    const skipSpanIndices = this._computeSkipSpanIndices(lines);

    let pending = this._pendingHyphen;
    this._pendingHyphen = null;
    const pageWords = [];

    for (let i = 0; i < nonEmpty.length; i++) {
      if (skipSpanIndices.has(i)) {
        if (pending) {
          pageWords.push(pending);
          pending = null;
        }
        continue;
      }
      const str = nonEmpty[i].str;
      const matches = [...str.matchAll(/\S+/g)];
      for (let mi = 0; mi < matches.length; mi++) {
        const m = matches[mi];
        let wordObj = {
          text: m[0],
          parts: [{ pageIndex, spanIndex: i, start: m.index, end: m.index + m[0].length }],
        };
        if (pending) {
          const merged = tryMergeHyphenation(pending.text, wordObj.text);
          if (merged) {
            wordObj = { text: merged, parts: [...pending.parts, ...wordObj.parts] };
          } else {
            pageWords.push(pending);
          }
          pending = null;
        }
        const isLastMatch = mi === matches.length - 1;
        if (isLastMatch && lineBreaks.has(i) && /[a-z]-$/.test(wordObj.text)) {
          pending = wordObj;
        } else {
          pageWords.push(wordObj);
        }
      }
    }
    if (pending) this._pendingHyphen = pending;

    this._appendWordsToSentencePipeline(pageWords);
    this.pagesProcessed++;
  }

  _appendWordsToSentencePipeline(pageWords) {
    if (!pageWords.length) return;
    const combined = this._carryWords.concat(pageWords);
    const groups = groupWordsIntoSentences(combined);
    if (!groups.length) {
      this._carryWords = combined;
      return;
    }
    const finalized = groups.slice(0, -1);
    this._carryWords = groups[groups.length - 1];
    const newSentences = finalized.map((g) => this._makeSentence(g));
    if (newSentences.length) {
      this.sentences.push(...newSentences);
      if (this.onSentencesUpdated) this.onSentencesUpdated(newSentences);
    }
  }

  /** Call once after the last page has been processed to flush any trailing sentence. */
  finalizeDocument() {
    if (this._pendingHyphen) {
      this._carryWords.push(this._pendingHyphen);
      this._pendingHyphen = null;
    }
    if (this._carryWords.length) {
      const s = this._makeSentence(this._carryWords);
      this._carryWords = [];
      this.sentences.push(s);
      if (this.onSentencesUpdated) this.onSentencesUpdated([s]);
    }
    this.isComplete = true;
  }

  _makeSentence(words) {
    let text = "";
    const wordOffsets = [];
    words.forEach((w, idx) => {
      if (idx > 0) text += " ";
      const start = text.length;
      text += w.text;
      wordOffsets.push({ start, end: text.length });
    });
    const startPageIndex = words[0].parts[0].pageIndex;
    const lastWord = words[words.length - 1];
    const endPageIndex = lastWord.parts[lastWord.parts.length - 1].pageIndex;
    return { id: this._nextId++, words, text, wordOffsets, startPageIndex, endPageIndex };
  }

  /** Index of the first sentence that starts on or after the given page. */
  findFirstSentenceIndexForPage(pageIndex) {
    for (let i = 0; i < this.sentences.length; i++) {
      if (this.sentences[i].startPageIndex >= pageIndex) return i;
    }
    return this.sentences.length > 0 ? this.sentences.length - 1 : -1;
  }
}
