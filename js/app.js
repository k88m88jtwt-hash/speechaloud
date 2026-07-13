// Wires together PdfViewer, ReadingModel, SpeechController and Highlighter
// into the actual application: DOM event handling, keyboard shortcuts,
// theme, persistence, and all the small UI states (empty/loading/error/
// resume banner). This is the only module that touches `document`
// directly for app-level chrome (the PDF page DOM itself is owned by
// PdfViewer).
import { PdfViewer } from "./pdfViewer.js";
import { ReadingModel } from "./readingModel.js";
import { SpeechController } from "./speechController.js";
import { Highlighter } from "./highlighter.js";
import { runExtractionPipeline } from "./textExtractionPipeline.js";
import * as storage from "./storage.js";

// ---------- DOM references ----------
const $ = (id) => document.getElementById(id);

const els = {
  docControls: $("doc-controls"),
  btnOpen: $("btn-open"),
  btnOpenEmpty: $("btn-open-empty"),
  fileInput: $("file-input"),
  viewport: $("pdf-viewport"),
  emptyState: $("empty-state"),
  dropzoneOverlay: $("dropzone-overlay"),
  scrollContainer: $("pdf-scroll-container"),
  pagesContainer: $("pdf-pages"),
  loadingIndicator: $("loading-indicator"),
  loadingText: $("loading-text"),
  docMessage: $("doc-message"),
  floatingReadBtn: $("floating-read-btn"),
  resumeBanner: $("resume-banner"),
  resumeBannerText: $("resume-banner-text"),
  btnResumeYes: $("btn-resume-yes"),
  btnResumeNo: $("btn-resume-no"),

  btnPrevPage: $("btn-prev-page"),
  btnNextPage: $("btn-next-page"),
  pageInput: $("page-input"),
  pageCount: $("page-count"),
  btnZoomOut: $("btn-zoom-out"),
  btnZoomIn: $("btn-zoom-in"),
  btnZoomFit: $("btn-zoom-fit"),

  btnThemeToggle: $("btn-theme-toggle"),
  themeIcon: $("theme-icon"),

  controlBar: $("control-bar"),
  btnSkipBack: $("btn-skip-back"),
  btnPlayPause: $("btn-play-pause"),
  playPauseIcon: $("play-pause-icon"),
  btnStop: $("btn-stop"),
  btnSkipFwd: $("btn-skip-fwd"),
  progressBar: $("progress-bar"),
  progressLabel: $("progress-label"),
  btnReadPage: $("btn-read-page"),
  btnReadDoc: $("btn-read-doc"),

  speedSlider: $("speed-slider"),
  speedLabel: $("speed-label"),
  speedPresets: Array.from(document.querySelectorAll(".speed-presets .btn--chip")),
  voiceSelect: $("voice-select"),
  volumeSlider: $("volume-slider"),

  srAnnouncer: $("sr-announcer"),
};

// ---------- Core state ----------
let readingModel = new ReadingModel();
let pdfViewer = new PdfViewer({
  pagesContainer: els.pagesContainer,
  scrollContainer: els.scrollContainer,
});
let speechController = new SpeechController(readingModel);
let highlighter = new Highlighter(pdfViewer);

let currentFile = null; // { name, size }
let extractionAbortController = null;
/** Map "pageIndex:spanIndex" -> [{ sentenceId, wordIndex, start, end }] for click/selection lookup. */
let spanToWordIndex = new Map();
let pendingSelection = null; // { pageIndex, spanIndex, offset } for the floating "Read from here" button

const prefs = storage.getPreferences();

// ---------- Theme ----------
function applyTheme(theme) {
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
  const isDark =
    theme === "dark" ||
    (!theme && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  els.btnThemeToggle.setAttribute("aria-pressed", String(isDark));
  els.themeIcon.textContent = isDark ? "☀" : "☽";
}
applyTheme(prefs.theme);

els.btnThemeToggle.addEventListener("click", () => {
  const current = document.documentElement.dataset.theme;
  const next = current === "dark" ? "light" : current === "light" ? null : "dark";
  applyTheme(next);
  storage.savePreferences({ theme: next });
});

// ---------- Announcer ----------
function announce(text) {
  els.srAnnouncer.textContent = "";
  // Force a DOM mutation even if the text is identical to last time.
  requestAnimationFrame(() => {
    els.srAnnouncer.textContent = text;
  });
}

function showMessage(text, { persistent = true } = {}) {
  els.docMessage.textContent = text;
  els.docMessage.hidden = false;
  if (!persistent) {
    setTimeout(() => {
      if (els.docMessage.textContent === text) els.docMessage.hidden = true;
    }, 4000);
  }
}
function hideMessage() {
  els.docMessage.hidden = true;
}

// ---------- File opening ----------
els.btnOpen.addEventListener("click", () => els.fileInput.click());
els.btnOpenEmpty.addEventListener("click", () => els.fileInput.click());
els.fileInput.addEventListener("change", () => {
  const file = els.fileInput.files[0];
  if (file) openFile(file);
  els.fileInput.value = "";
});

let dragCounter = 0;
function isFileDrag(e) {
  return Array.from(e.dataTransfer?.types || []).includes("Files");
}
document.addEventListener("dragenter", (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragCounter++;
  els.dropzoneOverlay.hidden = false;
});
document.addEventListener("dragover", (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
});
document.addEventListener("dragleave", (e) => {
  if (!isFileDrag(e)) return;
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) els.dropzoneOverlay.hidden = true;
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  dragCounter = 0;
  els.dropzoneOverlay.hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) openFile(file);
});

async function openFile(file) {
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
    showMessage("That doesn't look like a PDF file. Please choose a .pdf file.", {
      persistent: false,
    });
    return;
  }

  if (extractionAbortController) extractionAbortController.abort();
  speechController.stop();
  speechController.currentSentenceIndex = -1;
  highlighter.clearAll();
  hideMessage();
  els.resumeBanner.hidden = true;
  spanToWordIndex = new Map();
  pendingSelection = null;
  els.floatingReadBtn.hidden = true;

  els.emptyState.hidden = true;
  els.loadingIndicator.hidden = false;
  els.loadingText.textContent = "Loading PDF…";

  try {
    const buffer = await file.arrayBuffer();
    readingModel = new ReadingModel();
    speechController.readingModel = readingModel;
    wireReadingModelEvents();

    const { pageCount } = await pdfViewer.loadDocument(new Uint8Array(buffer));

    currentFile = { name: file.name, size: file.size };
    els.pageCount.textContent = String(pageCount);
    els.pageInput.max = String(pageCount);
    els.pageInput.value = "1";

    els.docControls.hidden = false;
    els.controlBar.hidden = false;
    els.scrollContainer.hidden = false;
    els.loadingIndicator.hidden = true;

    await pdfViewer.setScale(pdfViewer.computeFitWidthScale());
    await pdfViewer.renderPage(0);

    const hasText = await pdfViewer.hasAnySelectableText();
    if (!hasText) {
      showMessage(
        "This PDF appears to be a scanned or image-only document — it has no selectable text, so SpeechAloud can't read it aloud. You can still view the pages. (No OCR support yet.)"
      );
    }

    maybeOfferResume(pageCount);

    extractionAbortController = new AbortController();
    runExtractionPipeline(pdfViewer, readingModel, {
      signal: extractionAbortController.signal,
    }).catch((err) => console.error("Text extraction failed", err));
  } catch (err) {
    console.error(err);
    els.loadingIndicator.hidden = true;
    els.emptyState.hidden = false;
    showMessage(`Couldn't open this PDF: ${err.message || err}`, { persistent: false });
  }
}

function maybeOfferResume(pageCount) {
  const saved = storage.getDocPosition(currentFile.name, currentFile.size);
  if (!saved || typeof saved.sentenceIndex !== "number") return;
  els.resumeBannerText.textContent = `Resume from where you left off? (page ${
    (saved.pageIndex || 0) + 1
  } of ${pageCount})`;
  els.resumeBanner.hidden = false;

  const onYes = () => {
    els.resumeBanner.hidden = true;
    speechController.currentSentenceIndex = saved.sentenceIndex;
    pdfViewer.scrollToPage(saved.pageIndex || 0, { smooth: false });
    if (saved.scale) pdfViewer.setScale(saved.scale);
    announce("Resumed your previous position. Press play to continue.");
    cleanup();
  };
  const onNo = () => {
    els.resumeBanner.hidden = true;
    cleanup();
  };
  function cleanup() {
    els.btnResumeYes.removeEventListener("click", onYes);
    els.btnResumeNo.removeEventListener("click", onNo);
  }
  els.btnResumeYes.addEventListener("click", onYes);
  els.btnResumeNo.addEventListener("click", onNo);
}

// ---------- ReadingModel wiring (click/selection lookup index + waiting playback) ----------
function wireReadingModelEvents() {
  // Capture the instance being wired so a stray callback from a document
  // that's since been replaced (extraction aborted mid-flight) can't
  // pollute the new document's lookup index or sentence IDs.
  const thisModel = readingModel;
  thisModel.onSentencesUpdated = (newSentences) => {
    if (readingModel !== thisModel) return;
    for (const sentence of newSentences) {
      sentence.words.forEach((word, wordIndex) => {
        for (const part of word.parts) {
          const key = `${part.pageIndex}:${part.spanIndex}`;
          if (!spanToWordIndex.has(key)) spanToWordIndex.set(key, []);
          spanToWordIndex.get(key).push({
            sentenceId: sentence.id,
            wordIndex,
            start: part.start,
            end: part.end,
          });
        }
      });
    }
    speechController.resumeWaitingIfNeeded();
  };
}

function findWordAt(pageIndex, spanIndex, offset) {
  const entries = spanToWordIndex.get(`${pageIndex}:${spanIndex}`);
  if (!entries || !entries.length) return null;
  let best = null;
  let bestDist = Infinity;
  for (const e of entries) {
    if (offset >= e.start && offset <= e.end) return e;
    const dist = offset < e.start ? e.start - offset : offset - e.end;
    if (dist < bestDist) {
      bestDist = dist;
      best = e;
    }
  }
  return best;
}

// ---------- PdfViewer wiring ----------
pdfViewer.onPageChange = (pageIndex) => {
  if (document.activeElement !== els.pageInput) {
    els.pageInput.value = String(pageIndex + 1);
  }
};

pdfViewer.onSelectionMade = ({ rect, pageIndex, spanIndex, offset }) => {
  pendingSelection = { pageIndex, spanIndex, offset };
  const containerRect = els.viewport.getBoundingClientRect();
  const left = rect.left + rect.width / 2 - containerRect.left;
  const top = rect.top - containerRect.top - 44;
  els.floatingReadBtn.style.left = `${Math.max(8, left)}px`;
  els.floatingReadBtn.style.top = `${Math.max(8, top)}px`;
  els.floatingReadBtn.hidden = false;
};

document.addEventListener("selectionchange", () => {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) {
    els.floatingReadBtn.hidden = true;
  }
});

els.floatingReadBtn.addEventListener("click", () => {
  if (!pendingSelection) return;
  const { pageIndex, spanIndex, offset } = pendingSelection;
  els.floatingReadBtn.hidden = true;
  window.getSelection()?.removeAllRanges();
  startFromLocation(pageIndex, spanIndex, offset);
});

pdfViewer.onWordClicked = ({ pageIndex, spanIndex, offset }) => {
  startFromLocation(pageIndex, spanIndex, offset);
};

function startFromLocation(pageIndex, spanIndex, offset) {
  const hit = findWordAt(pageIndex, spanIndex, offset);
  if (!hit) {
    announce("No readable text found there.");
    return;
  }
  els.resumeBanner.hidden = true;
  speechController.startReadingFrom(hit.sentenceId);
}

// ---------- Zoom / page navigation ----------
els.btnZoomIn.addEventListener("click", () => pdfViewer.setScale(pdfViewer.scale + 0.15));
els.btnZoomOut.addEventListener("click", () => pdfViewer.setScale(pdfViewer.scale - 0.15));
els.btnZoomFit.addEventListener("click", () => pdfViewer.setScale(pdfViewer.computeFitWidthScale()));

els.btnPrevPage.addEventListener("click", () => pdfViewer.scrollToPage(Math.max(0, pdfViewer.currentPage - 1)));
els.btnNextPage.addEventListener("click", () =>
  pdfViewer.scrollToPage(Math.min(pdfViewer.pageCount - 1, pdfViewer.currentPage + 1))
);
els.pageInput.addEventListener("change", () => {
  const n = Math.max(1, Math.min(pdfViewer.pageCount, Number(els.pageInput.value) || 1));
  els.pageInput.value = String(n);
  pdfViewer.scrollToPage(n - 1);
});

// ---------- SpeechController wiring ----------
speechController.setRate(prefs.rate || 1);
speechController.setVolume(prefs.volume != null ? prefs.volume : 1);
els.speedSlider.value = String(speechController.rate);
els.volumeSlider.value = String(speechController.volume);
updateSpeedLabel();

speechController.onVoicesReady = (voices) => {
  populateVoiceSelect(voices);
  if (prefs.voiceURI) speechController.setVoiceByURI(prefs.voiceURI);
  if (speechController.voice) els.voiceSelect.value = speechController.voice.voiceURI;
};
// The constructor may have already fetched voices synchronously (some
// browsers have them cached before any script runs), which would have
// fired onVoicesReady before it was wired up above -- catch up here.
if (speechController.voices.length) speechController.onVoicesReady(speechController.voices);

speechController.onStateChange = (state) => {
  const playing = state === "playing";
  els.btnPlayPause.setAttribute("aria-pressed", String(playing));
  els.btnPlayPause.setAttribute("aria-label", playing ? "Pause (Space)" : "Play (Space)");
  els.playPauseIcon.textContent = playing ? "⏸" : "▶";
};

speechController.onSentenceStart = (sentence, index) => {
  highlighter.highlightSentence(sentence);
  updateProgress();
  if (currentFile) {
    storage.saveDocPosition(currentFile.name, currentFile.size, {
      sentenceIndex: index,
      pageIndex: sentence.startPageIndex,
      scale: pdfViewer.scale,
    });
  }
};

speechController.onWordHighlight = (sentence, wordIndex) => {
  highlighter.highlightWord(sentence, wordIndex);
};

speechController.onSentenceEnd = () => updateProgress();

speechController.onFinished = () => {
  highlighter.clearAll();
  announce("Finished reading.");
  updateProgress();
};

speechController.onWaitingForMoreText = () => {
  announce("Waiting for the rest of the document to finish loading…");
};

speechController.onAutoVoiceSwitch = (voice) => {
  els.voiceSelect.value = voice.voiceURI;
  announce(`Switched to ${voice.name}, which supports this speed better.`);
};

speechController.onError = (ev) => {
  console.warn("Speech error", ev);
};

function updateProgress() {
  const total = readingModel.sentences.length || 1;
  const value = Math.min(1, Math.max(0, (speechController.currentSentenceIndex + 1) / total));
  els.progressBar.value = value;
  els.progressLabel.textContent = `${Math.round(value * 100)}%`;
}

// ---------- Control bar ----------
els.btnPlayPause.addEventListener("click", () => {
  if (speechController.state === "playing") speechController.pause();
  else speechController.play();
});
els.btnStop.addEventListener("click", () => {
  speechController.stop();
  highlighter.clearAll();
});
els.btnSkipBack.addEventListener("click", () => speechController.skipBackward());
els.btnSkipFwd.addEventListener("click", () => speechController.skipForward());

els.btnReadPage.addEventListener("click", () => {
  const idx = readingModel.findFirstSentenceIndexForPage(pdfViewer.currentPage);
  if (idx < 0) {
    announce("No readable text found on this page.");
    return;
  }
  speechController.startReadingFrom(idx);
});
els.btnReadDoc.addEventListener("click", () => speechController.startReadingFrom(0));

function formatRate(rate) {
  let s = rate.toFixed(2);
  if (s.endsWith("0")) s = s.slice(0, -1);
  if (s.endsWith(".")) s += "0";
  return s;
}

function updateSpeedLabel() {
  els.speedLabel.textContent = `${formatRate(speechController.rate)}×`;
  for (const btn of els.speedPresets) {
    btn.classList.toggle("is-active", Number(btn.dataset.speed) === speechController.rate);
  }
}

els.speedSlider.addEventListener("input", () => {
  speechController.setRate(Number(els.speedSlider.value));
  updateSpeedLabel();
  storage.savePreferences({ rate: speechController.rate });
});
for (const btn of els.speedPresets) {
  btn.addEventListener("click", () => {
    const rate = Number(btn.dataset.speed);
    speechController.setRate(rate);
    els.speedSlider.value = String(rate);
    updateSpeedLabel();
    storage.savePreferences({ rate: speechController.rate });
  });
}

function populateVoiceSelect(voices) {
  els.voiceSelect.replaceChildren();
  const groups = new Map();
  for (const voice of voices) {
    const langLabel = describeLang(voice.lang);
    if (!groups.has(langLabel)) groups.set(langLabel, []);
    groups.get(langLabel).push(voice);
  }
  const sortedLangs = Array.from(groups.keys()).sort((a, b) => a.localeCompare(b));
  for (const lang of sortedLangs) {
    const optgroup = document.createElement("optgroup");
    optgroup.label = lang;
    for (const voice of groups.get(lang).sort((a, b) => a.name.localeCompare(b.name))) {
      const opt = document.createElement("option");
      opt.value = voice.voiceURI;
      opt.textContent = `${voice.name}${voice.localService ? "" : " (network)"}`;
      optgroup.appendChild(opt);
    }
    els.voiceSelect.appendChild(optgroup);
  }
}

function describeLang(lang) {
  if (!lang) return "Other";
  try {
    const dn = new Intl.DisplayNames([navigator.language || "en"], { type: "language" });
    return dn.of(lang.split("-")[0]) || lang;
  } catch {
    return lang;
  }
}

els.voiceSelect.addEventListener("change", () => {
  speechController.setVoiceByURI(els.voiceSelect.value);
  storage.savePreferences({ voiceURI: els.voiceSelect.value });
});

els.volumeSlider.addEventListener("input", () => {
  speechController.setVolume(Number(els.volumeSlider.value));
  storage.savePreferences({ volume: speechController.volume });
});

// ---------- Keyboard shortcuts ----------
document.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  if (["INPUT", "SELECT", "TEXTAREA"].includes(tag)) return;
  if (els.controlBar.hidden) return;

  if (e.code === "Space") {
    e.preventDefault();
    if (speechController.state === "playing") speechController.pause();
    else speechController.play();
  } else if (e.code === "Escape") {
    e.preventDefault();
    speechController.stop();
    highlighter.clearAll();
  } else if (e.code === "ArrowRight") {
    e.preventDefault();
    speechController.skipForward();
  } else if (e.code === "ArrowLeft") {
    e.preventDefault();
    speechController.skipBackward();
  }
});

// Exposed for debugging/testing in the browser console.
window.speechAloud = { get readingModel() { return readingModel; }, pdfViewer, speechController, highlighter };
