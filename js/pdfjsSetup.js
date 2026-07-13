// Central place that configures PDF.js and exposes the library instance.
import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "../vendor/pdfjs/pdf.worker.min.mjs",
  import.meta.url
).href;

export const CMAP_URL = new URL("../vendor/pdfjs/cmaps/", import.meta.url).href;
export const STANDARD_FONT_DATA_URL = new URL(
  "../vendor/pdfjs/standard_fonts/",
  import.meta.url
).href;

export { pdfjsLib };
