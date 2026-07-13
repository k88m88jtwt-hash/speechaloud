// Thin localStorage wrapper: user preferences (speed/voice/volume/theme)
// and per-document reading position, keyed by file name + size (the
// closest thing to a stable document identity we have without hashing
// the whole file).

const PREFS_KEY = "speechaloud:prefs";
const DOC_PREFIX = "speechaloud:doc:";
const MAX_TRACKED_DOCS = 25;

function safeGet(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable (private browsing); fail silently.
  }
}

export function getPreferences() {
  return (
    safeGet(PREFS_KEY) || {
      rate: 1,
      voiceURI: null,
      volume: 1,
      theme: null, // null = follow system
    }
  );
}

export function savePreferences(partial) {
  const current = getPreferences();
  safeSet(PREFS_KEY, { ...current, ...partial });
}

function docKey(fileName, fileSize) {
  return `${DOC_PREFIX}${fileName}:${fileSize}`;
}

export function getDocPosition(fileName, fileSize) {
  return safeGet(docKey(fileName, fileSize));
}

export function saveDocPosition(fileName, fileSize, { sentenceIndex, pageIndex, scale }) {
  safeSet(docKey(fileName, fileSize), {
    sentenceIndex,
    pageIndex,
    scale,
    updatedAt: Date.now(),
  });
  _pruneOldDocs();
}

function _pruneOldDocs() {
  try {
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(DOC_PREFIX)) {
        const value = safeGet(key);
        entries.push({ key, updatedAt: (value && value.updatedAt) || 0 });
      }
    }
    if (entries.length <= MAX_TRACKED_DOCS) return;
    entries.sort((a, b) => a.updatedAt - b.updatedAt);
    const toRemove = entries.slice(0, entries.length - MAX_TRACKED_DOCS);
    for (const { key } of toRemove) localStorage.removeItem(key);
  } catch {
    // ignore
  }
}
