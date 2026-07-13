// Owns PDF.js document/page rendering: canvas + text layer, continuous
// scroll with lazy (IntersectionObserver-driven) rendering so large
// documents don't freeze the UI, zoom, page navigation, and low-level DOM
// event delegation for text selection / click-to-read. Exposes span
// lookups so the Highlighter can paint sentence/word highlights, and
// stays DOM-savvy so ReadingModel (its sibling) can stay DOM-free.
import { pdfjsLib, CMAP_URL, STANDARD_FONT_DATA_URL } from "./pdfjsSetup.js";

function getLeafTextSpans(container) {
  const spans = container.querySelectorAll("span");
  const leaves = [];
  for (const el of spans) {
    if (el.childElementCount === 0 && el.textContent.length > 0) leaves.push(el);
  }
  return leaves;
}

function getCaretOffsetAtPoint(x, y) {
  if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  } else if (document.caretPositionFromPoint) {
    const pos = document.caretPositionFromPoint(x, y);
    if (pos) return { node: pos.offsetNode, offset: pos.offset };
  }
  return null;
}

export class PdfViewer {
  constructor({ pagesContainer, scrollContainer }) {
    this.pagesContainer = pagesContainer;
    this.scrollContainer = scrollContainer;
    this.pdfDoc = null;
    this.pageCount = 0;
    this.scale = 1;
    this.baseViewportWidth = 0;
    this.baseViewportHeight = 0;
    this.pageContainers = [];
    this.renderState = []; // 'pending' | 'rendering' | 'rendered'
    this.renderPromises = [];
    this.textContentCache = new Map();
    this.textLayerDivs = [];
    this.spanIndex = []; // per page: array of span elements aligned with ReadingModel spanIndex
    this._io = null;
    this._currentPage = 0;

    this.onPageChange = null; // (pageIndex) => void
    this.onSelectionMade = null; // ({ rect, pageIndex, spanIndex, offset }) => void
    this.onWordClicked = null; // ({ pageIndex, spanIndex, offset }) => void
    this.onZoomChange = null; // (scale) => void

    this._boundMouseUp = this._onMouseUp.bind(this);
    this._boundClick = this._onClick.bind(this);
    this.pagesContainer.addEventListener("mouseup", this._boundMouseUp);
    this.pagesContainer.addEventListener("click", this._boundClick);

    this.scrollContainer.addEventListener("scroll", () => this._onScroll(), { passive: true });
  }

  async loadDocument(fileOrData) {
    this._teardown();
    const loadingTask = pdfjsLib.getDocument({
      data: fileOrData,
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONT_DATA_URL,
    });
    this.pdfDoc = await loadingTask.promise;
    this.pageCount = this.pdfDoc.numPages;

    const firstPage = await this.pdfDoc.getPage(1);
    const unscaledViewport = firstPage.getViewport({ scale: 1 });
    this.baseViewportWidth = unscaledViewport.width;
    this.baseViewportHeight = unscaledViewport.height;

    this._buildPlaceholders();
    this._setupObserver();
    return { pageCount: this.pageCount };
  }

  _teardown() {
    if (this._io) {
      this._io.disconnect();
      this._io = null;
    }
    this.pagesContainer.replaceChildren();
    this.pageContainers = [];
    this.renderState = [];
    this.renderPromises = [];
    this.textContentCache = new Map();
    this.textLayerDivs = [];
    this.spanIndex = [];
    this._currentPage = 0;
  }

  _buildPlaceholders() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < this.pageCount; i++) {
      const el = document.createElement("div");
      el.className = "pdf-page";
      el.dataset.pageIndex = String(i);
      el.style.width = `${this.baseViewportWidth * this.scale}px`;
      el.style.height = `${this.baseViewportHeight * this.scale}px`;

      const placeholder = document.createElement("div");
      placeholder.className = "pdf-page__placeholder";
      placeholder.style.width = "100%";
      placeholder.style.height = "100%";
      el.appendChild(placeholder);

      const label = document.createElement("div");
      label.className = "pdf-page__number";
      label.textContent = `${i + 1}`;
      el.appendChild(label);

      frag.appendChild(el);
      this.pageContainers.push(el);
      this.renderState.push("pending");
      this.renderPromises.push(null);
      this.textLayerDivs.push(null);
      this.spanIndex.push(null);
    }
    this.pagesContainer.appendChild(frag);
  }

  _setupObserver() {
    this._io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const pageIndex = Number(entry.target.dataset.pageIndex);
            this.renderPage(pageIndex);
          }
        }
      },
      { root: this.scrollContainer, rootMargin: "1000px 0px" }
    );
    for (const el of this.pageContainers) this._io.observe(el);
  }

  async getTextContent(pageIndex) {
    if (this.textContentCache.has(pageIndex)) return this.textContentCache.get(pageIndex);
    const page = await this.pdfDoc.getPage(pageIndex + 1);
    const textContent = await page.getTextContent();
    this.textContentCache.set(pageIndex, textContent);
    return textContent;
  }

  /** Cheap heuristic scan used right after load to detect scanned/no-text PDFs. */
  async hasAnySelectableText(sampleSize = 5) {
    const n = Math.min(sampleSize, this.pageCount);
    const indices = [];
    for (let i = 0; i < n; i++) indices.push(Math.floor((i * this.pageCount) / n));
    for (const idx of indices) {
      const tc = await this.getTextContent(idx);
      if (tc.items.some((it) => it.str && it.str.trim().length > 0)) return true;
    }
    return false;
  }

  async renderPage(pageIndex) {
    if (this.renderState[pageIndex] === "rendered") return this.renderPromises[pageIndex];
    if (this.renderState[pageIndex] === "rendering") return this.renderPromises[pageIndex];
    this.renderState[pageIndex] = "rendering";
    const promise = this._doRenderPage(pageIndex);
    this.renderPromises[pageIndex] = promise;
    await promise;
    this.renderState[pageIndex] = "rendered";
    return promise;
  }

  async _doRenderPage(pageIndex) {
    const page = await this.pdfDoc.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale: this.scale });
    const container = this.pageContainers[pageIndex];

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const outputScale = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * outputScale);
    canvas.height = Math.floor(viewport.height * outputScale);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;

    const textContent = await this.getTextContent(pageIndex);

    await page.render({ canvasContext: ctx, viewport, transform }).promise;

    const textLayerDiv = document.createElement("div");
    textLayerDiv.className = "textLayer";
    textLayerDiv.style.width = `${viewport.width}px`;
    textLayerDiv.style.height = `${viewport.height}px`;

    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: textLayerDiv,
      viewport,
    });
    await textLayer.render();

    container.replaceChildren(canvas, textLayerDiv);
    container.style.width = `${viewport.width}px`;
    container.style.height = `${viewport.height}px`;
    const label = document.createElement("div");
    label.className = "pdf-page__number";
    label.textContent = `${pageIndex + 1}`;
    container.appendChild(label);

    this.textLayerDivs[pageIndex] = textLayerDiv;
    const leaves = getLeafTextSpans(textLayerDiv);
    leaves.forEach((el, i) => {
      el.dataset.pageIndex = String(pageIndex);
      el.dataset.spanIndex = String(i);
    });
    this.spanIndex[pageIndex] = leaves;
  }

  /** Force-render a page (used when reading reaches a page the user hasn't scrolled to yet). */
  async ensurePageRendered(pageIndex) {
    if (pageIndex < 0 || pageIndex >= this.pageCount) return;
    await this.renderPage(pageIndex);
  }

  getSpanElement(pageIndex, spanIndex) {
    const arr = this.spanIndex[pageIndex];
    if (!arr) return null;
    return arr[spanIndex] || null;
  }

  scrollToPage(pageIndex, { smooth = true } = {}) {
    const el = this.pageContainers[pageIndex];
    if (!el) return;
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  }

  async scrollSpanIntoView(pageIndex, spanIndex, { smooth = true } = {}) {
    await this.ensurePageRendered(pageIndex);
    const el = this.getSpanElement(pageIndex, spanIndex);
    const target = el || this.pageContainers[pageIndex];
    if (!target) return;
    target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center" });
  }

  _onScroll() {
    if (this._scrollRaf) return;
    this._scrollRaf = requestAnimationFrame(() => {
      this._scrollRaf = null;
      this._updateCurrentPage();
    });
  }

  _updateCurrentPage() {
    const containerRect = this.scrollContainer.getBoundingClientRect();
    const probeY = containerRect.top + containerRect.height * 0.3;
    let found = this._currentPage;
    for (let i = 0; i < this.pageContainers.length; i++) {
      const rect = this.pageContainers[i].getBoundingClientRect();
      if (rect.top <= probeY && rect.bottom >= probeY) {
        found = i;
        break;
      }
      if (rect.top > probeY) {
        found = Math.max(0, i - 1);
        break;
      }
    }
    if (found !== this._currentPage) {
      this._currentPage = found;
      if (this.onPageChange) this.onPageChange(found);
    }
  }

  get currentPage() {
    return this._currentPage;
  }

  async setScale(scale) {
    this.scale = Math.max(0.25, Math.min(4, scale));
    for (let i = 0; i < this.pageContainers.length; i++) {
      const el = this.pageContainers[i];
      el.style.width = `${this.baseViewportWidth * this.scale}px`;
      el.style.height = `${this.baseViewportHeight * this.scale}px`;
      if (this.renderState[i] === "rendered") {
        this.renderState[i] = "pending";
        await this.renderPage(i);
      }
    }
    if (this.onZoomChange) this.onZoomChange(this.scale);
  }

  computeFitWidthScale() {
    const available = this.scrollContainer.clientWidth - 32;
    if (!this.baseViewportWidth) return 1;
    return Math.max(0.25, available / this.baseViewportWidth);
  }

  _findSpanFromNode(node) {
    let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (el && !(el.dataset && el.dataset.pageIndex !== undefined)) {
      el = el.parentElement;
    }
    return el;
  }

  _onMouseUp(e) {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    const anchorSpan = this._findSpanFromNode(range.startContainer);
    if (!anchorSpan) return;
    const text = selection.toString();
    if (!text.trim()) return;
    const rect = range.getBoundingClientRect();
    if (this.onSelectionMade) {
      this.onSelectionMade({
        rect,
        pageIndex: Number(anchorSpan.dataset.pageIndex),
        spanIndex: Number(anchorSpan.dataset.spanIndex),
        offset: range.startOffset,
      });
    }
  }

  _onClick(e) {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim()) return; // handled by mouseup
    const span = this._findSpanFromNode(e.target);
    if (!span) return;
    const caret = getCaretOffsetAtPoint(e.clientX, e.clientY);
    const offset = caret && caret.node && span.contains(caret.node) ? caret.offset : 0;
    if (this.onWordClicked) {
      this.onWordClicked({
        pageIndex: Number(span.dataset.pageIndex),
        spanIndex: Number(span.dataset.spanIndex),
        offset,
      });
    }
  }
}
