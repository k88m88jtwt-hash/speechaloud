// Shared helpers for working with PDF.js TextContent items. Both the
// ReadingModel (pure text extraction) and the PdfViewer (DOM text layer)
// need to agree on the same "non-empty item" filtering so that word
// objects built from items can be mapped back to rendered <span> elements
// by a simple integer index.

/** Items with no string content don't get a <span> in the rendered text layer. */
export function filterNonEmptyItems(items) {
  return items.filter((it) => typeof it.str === "string" && it.str.length > 0);
}

/**
 * Given the *full* items array (including empty EOL markers), compute the
 * set of "non-empty item" indices after which a visual line ends. hasEOL
 * can appear on an empty marker item or on the real text item itself;
 * either way it means "insert a line break after the most recent real
 * text item".
 */
export function computeLineBreakIndices(items) {
  const breaks = new Set();
  let lastNonEmptyIndex = -1;
  for (const item of items) {
    if (item.str && item.str.length > 0) {
      lastNonEmptyIndex++;
    }
    if (item.hasEOL && lastNonEmptyIndex >= 0) {
      breaks.add(lastNonEmptyIndex);
    }
  }
  return breaks;
}
