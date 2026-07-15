# SpeechAloud

A browser-based PDF reader with text-to-speech. Open a PDF, click any line
(or select text and hit "Read from here"), and SpeechAloud reads the
document aloud with synchronized sentence- and word-level highlighting,
reading flows across page boundaries automatically.

Everything runs locally in the browser: PDF rendering via [PDF.js](https://mozilla.github.io/pdf.js/),
speech via the browser's built-in `speechSynthesis` (Web Speech API). No
server, no API keys, no accounts, no data leaves your machine.

## Running it locally

This is a plain HTML/CSS/JS app with no build step and no OS-specific code
— it runs the same way on Windows, macOS, and Linux, in any Chromium-based
browser (Chrome/Edge) or Safari. Because it loads JavaScript as ES modules
and fetches PDF.js's worker/cmap/font assets, it needs to be served over
HTTP rather than opened directly as a `file://` URL (browsers block module
imports and worker loading from `file://`).

From the project root, run any static file server:

**Windows (PowerShell or Command Prompt):**

```powershell
py -m http.server 8080
```

If `py` isn't found, try `python -m http.server 8080` instead (the launcher
name depends on how Python was installed). If you don't have Python, use
the Node.js option below instead.

**macOS / Linux:**

```bash
python3 -m http.server 8080
```

**Any OS, if you have Node.js installed** (works identically everywhere):

```bash
npx serve .
```

Then open `http://localhost:8080` in your browser and open a PDF. On
Windows, Edge (installed by default) and Chrome are both fully supported,
including all voices exposed by Windows' built-in text-to-speech engine.

No Python or Node? Any other static file server works too — for example
VS Code's "Live Server" extension (right-click `index.html` → "Open with
Live Server").

## Feature tour

- **Open a PDF** via the "Open PDF" button, the empty-state button, or by
  dragging a file anywhere onto the page.
- **Click any line of text** to start reading from that point, continuing
  sentence-by-sentence through the rest of the document (across pages too).
- **Select text** and a floating "▶ Read from here" button appears near the
  selection — click it to start reading from the selected sentence.
- **Read page / Read document** buttons in the control bar for reading the
  current page or the whole document from the start.
- **Playback controls**: play/pause, stop, skip to previous/next sentence,
  a progress bar, all in the fixed bottom control bar.
- **Speed**: 0.5×–4.0× via a slider or quick-select chips (1×, 1.5×, 2×,
  3×, 4×). Changes apply immediately, restarting the current sentence at
  the new rate. See "Known limitations" below for how very high rates are
  handled.
- **Voice picker**: lists every voice your OS/browser exposes, grouped by
  language, defaulting to a good local English voice.
- **Volume slider**.
- **Synchronized highlighting**: the current sentence gets a soft
  highlight in the PDF itself, and (where the browser/voice supports it)
  the current word gets a stronger highlight, updated live from
  `SpeechSynthesisUtterance`'s `boundary` events. The view auto-scrolls to
  keep the spoken text visible.
- **Resume prompt**: reopening a PDF you've read before (matched by file
  name + size) offers to resume from where you left off. Speed, voice,
  volume, and theme preferences also persist across sessions.
- **Dark/light theme toggle** (follows system preference by default).
- **Keyboard shortcuts**: `Space` play/pause, `Escape` stop, `→`/`←` skip
  sentence forward/back.
- **Zoom** (fit-width default, +/− buttons) and **page navigation**
  (prev/next, jump-to-page).

## Browser support

Built and tested against a Chromium-based browser. The app has no
OS-specific code — it's plain HTML/CSS/JS using only standard PDF.js and
Web Speech APIs — so **Windows, macOS, and Linux are all supported
equally**; what varies is voice availability, `boundary` event support,
and high-rate speech behavior, which come down to the browser/OS/voice
combination rather than anything in this app. See below.

- **Chrome / Edge** (Windows, macOS, Linux): full support, including
  word-level highlighting via `boundary` events. On Windows this picks up
  the voices installed via Settings → Time & Language → Speech.
- **Safari** (macOS): PDF rendering and sentence-level highlighting work;
  some Safari voices don't fire `boundary` events, in which case the app
  degrades gracefully to sentence-only highlighting (word highlighting
  simply never activates — no error, no broken state).
- **Firefox**: `speechSynthesis` support and voice availability have
  historically been inconsistent in Firefox; the app itself doesn't use
  anything Firefox-specific, but voice quality/availability there is a
  known variable outside this app's control.

## How the tricky parts are handled

- **Chrome's ~15s utterance cutoff**: rather than speaking a whole
  document (or even a whole paragraph) in one `SpeechSynthesisUtterance`,
  SpeechAloud always speaks one sentence at a time, and further splits any
  unusually long sentence at clause punctuation so no single utterance
  should approach the cutoff even at 0.5× speed.
- **Speech rates above ~2×**: the Web Speech API accepts rates up to 4
  here, but some voices (particularly network/cloud voices in Chrome)
  quietly cap the *actual* speaking rate around 2×–3× even though the
  `rate` property accepts higher values. SpeechAloud measures the actual
  time a sentence took to speak against the expected time for the
  requested rate; if a voice is clearly not honoring a high rate, it
  automatically switches to a better-behaved local voice for the same
  language and tells you it did so. Local (on-device) voices are
  preferred by default for this reason.
- **Voices loading asynchronously**: voice lists are populated both
  immediately and again on the `voiceschanged` event, since browsers often
  return an empty list on the very first call.
- **Pause/resume flakiness**: if `speechSynthesis.resume()` doesn't
  actually un-pause within a short window (a known issue in some Chrome
  versions), SpeechAloud detects it and restarts the current sentence at
  the same position instead of getting stuck.
- **Large PDFs (200+ pages)**: page canvases are rendered lazily
  (`IntersectionObserver`-driven, only pages near the viewport), so
  scrolling stays smooth regardless of document length. Text extraction
  for the reading/speech queue runs in the background across the whole
  document, yielded across idle callbacks so it doesn't block the UI, but
  finishes well ahead of typical reading speed.
- **Scanned/image-only PDFs**: detected right after opening (by sampling
  a few pages for any extractable text) and reported with a clear message.
  Pages within an otherwise-text PDF that happen to have no text are
  silently skipped during reading rather than erroring.
- **Headers, footers, and page numbers**: the first and last line of each
  page are checked against a learned set of repeating headers/footers
  (sampled from the first several pages) and against common page-number
  patterns ("Page 3", "3 of 12", bare numbers), and excluded from what's
  spoken/highlighted.
- **Hyphenated line breaks**: a word ending in a hyphen at the end of a
  line is merged with the first word of the next line (even across a page
  boundary) into a single spoken word.
- **Sentence segmentation**: a small abbreviation list (Dr., Mr., e.g.,
  i.e., U.S., etc., …) keeps those periods from being treated as sentence
  ends.

## Project structure

```
index.html                 App shell / markup
css/styles.css              All styling, incl. light/dark theme tokens
js/app.js                   Wires everything together; DOM/event handling
js/pdfjsSetup.js            PDF.js import + worker/cmap/font config
js/pdfViewer.js             Canvas + text-layer rendering, zoom, scroll, lazy render
js/readingModel.js          Text items -> cleaned words -> sentences (DOM-free)
js/textProcessing.js        Sentence segmentation, hyphenation, header/footer heuristics
js/pdfTextUtils.js          Shared PDF.js text-item helpers
js/textExtractionPipeline.js  Streams pages through ReadingModel in the background
js/speechController.js      speechSynthesis wrapper: chunking, rate fallback, etc.
js/highlighter.js           Sentence/word highlight painting + auto-scroll
js/storage.js               localStorage: preferences + per-document position
vendor/pdfjs/               Vendored PDF.js build (no npm install needed to run)
```

## Known limitations

- No OCR — scanned/image-only PDFs are detected and reported, not read.
- Sentence detection relies on punctuation; a heading with no trailing
  period may get merged into the following sentence's spoken text.
- Word-level highlighting depends on the selected voice firing `boundary`
  events; when it doesn't, only sentence-level highlighting is shown.
- Page dimensions are assumed to be roughly uniform across a document
  (used to size the scroll area before every page has rendered); PDFs that
  mix very different page sizes may see minor scroll-position jumps as
  pages render in.
- Rendered pages are never unloaded to save memory once rendered, so
  scrolling through an extremely long, image-heavy PDF end-to-end will
  grow memory usage. Rendering itself stays lazy either way.
- Text extraction for run-on styled text (e.g., a word split mid-run
  across a bold/italic boundary with no space) isn't specially handled,
  matching a general limitation of PDF text extraction.
