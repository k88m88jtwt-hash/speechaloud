// Drives ReadingModel through a whole document, page by page, yielding to
// the event loop between pages so extraction on a 200+ page PDF never
// blocks scrolling/rendering. Canvas rendering (the expensive part) stays
// fully lazy in PdfViewer; this pipeline only calls the comparatively
// cheap getTextContent().

function yieldToMain() {
  return new Promise((resolve) => {
    if ("requestIdleCallback" in window) {
      requestIdleCallback(() => resolve(), { timeout: 50 });
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export async function runExtractionPipeline(pdfViewer, readingModel, { onProgress, signal } = {}) {
  const pageCount = pdfViewer.pageCount;
  const prescanCount = Math.min(12, pageCount);

  for (let i = 0; i < prescanCount; i++) {
    if (signal && signal.aborted) return;
    const textContent = await pdfViewer.getTextContent(i);
    readingModel.learnHeaderFooterPatterns(textContent.items);
    await yieldToMain();
  }
  readingModel.finalizeHeaderFooterLearning(prescanCount);

  for (let i = 0; i < pageCount; i++) {
    if (signal && signal.aborted) return;
    const textContent = await pdfViewer.getTextContent(i);
    readingModel.processPage(i, textContent.items);
    if (onProgress) onProgress(i + 1, pageCount);
    await yieldToMain();
  }
  readingModel.finalizeDocument();
}
