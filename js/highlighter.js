// Paints sentence- and word-level highlights onto the PDF text layer and
// keeps the currently-spoken text scrolled into view. Word highlighting
// degrades gracefully: if a voice never fires boundary events, this class
// is simply never told to highlight a word, so only sentence highlighting
// shows -- no special-casing needed.

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function isElementComfortablyInView(el, container) {
  const cr = container.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const margin = cr.height * 0.18;
  return er.top >= cr.top + margin && er.bottom <= cr.bottom - margin;
}

export class Highlighter {
  constructor(pdfViewer) {
    this.pdfViewer = pdfViewer;
    this._sentenceSpans = [];
    this._wordWraps = [];
  }

  async highlightSentence(sentence, { autoScroll = true } = {}) {
    this.clearWord();
    this.clearSentence();
    if (!sentence) return;

    const pages = new Set();
    for (const word of sentence.words) {
      for (const part of word.parts) pages.add(part.pageIndex);
    }
    for (const pageIndex of pages) {
      await this.pdfViewer.ensurePageRendered(pageIndex);
    }

    const spanEls = [];
    for (const word of sentence.words) {
      for (const part of word.parts) {
        const el = this.pdfViewer.getSpanElement(part.pageIndex, part.spanIndex);
        if (el && !spanEls.includes(el)) spanEls.push(el);
      }
    }
    for (const el of spanEls) el.classList.add("sa-current-sentence");
    this._sentenceSpans = spanEls;

    if (autoScroll && spanEls[0]) {
      const container = this.pdfViewer.scrollContainer;
      if (!isElementComfortablyInView(spanEls[0], container)) {
        spanEls[0].scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }

  clearSentence() {
    for (const el of this._sentenceSpans) el.classList.remove("sa-current-sentence");
    this._sentenceSpans = [];
  }

  highlightWord(sentence, wordIndex) {
    this.clearWord();
    const word = sentence && sentence.words[wordIndex];
    if (!word) return;
    for (const part of word.parts) {
      const el = this.pdfViewer.getSpanElement(part.pageIndex, part.spanIndex);
      if (!el) continue;
      this._wrapPart(el, part);
    }
  }

  _wrapPart(el, part) {
    const original = el.textContent;
    const before = original.slice(0, part.start);
    const mid = original.slice(part.start, part.end);
    const after = original.slice(part.end);
    el.innerHTML = `${escapeHtml(before)}<mark class="sa-current-word">${escapeHtml(mid)}</mark>${escapeHtml(after)}`;
    this._wordWraps.push({ el, original });
  }

  clearWord() {
    for (const { el, original } of this._wordWraps) {
      el.textContent = original;
    }
    this._wordWraps = [];
  }

  clearAll() {
    this.clearWord();
    this.clearSentence();
  }
}
