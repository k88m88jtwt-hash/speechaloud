// Wraps window.speechSynthesis with the behavior a PDF reader actually
// needs: speak one sentence (or clause-sized chunk) at a time to dodge
// Chrome's bug where long utterances silently stop after ~15s, tolerate
// pause/resume flakiness, load voices asynchronously, and adaptively work
// around browsers/voices that don't honor speech rates above ~2x.

// Rough average spoken words-per-second at a "normal" (1x) rate. Only used
// as a heuristic for (a) sizing safe utterance chunks and (b) detecting
// whether a voice is actually honoring a high playback rate -- not meant
// to be precise.
const WORDS_PER_SEC_AT_1X = 2.5;
const MAX_UTTERANCE_SECONDS = 12;
const MIN_CHUNK_WORDS = 6;

/**
 * Split a sentence into one or more TTS-safe chunks. At very low rates a
 * long sentence could take longer than Chrome's ~15s utterance limit, so
 * we break at clause punctuation (or plain word count as a last resort).
 * Each chunk keeps track of where it starts within the sentence's full
 * text so word-boundary offsets can be translated back to a word index.
 */
export function splitSentenceIntoChunks(sentence, rate) {
  const words = sentence.words;
  const maxWords = Math.max(
    MIN_CHUNK_WORDS,
    Math.floor(MAX_UTTERANCE_SECONDS * WORDS_PER_SEC_AT_1X * Math.max(rate, 0.5))
  );
  if (words.length <= maxWords) {
    return [{ startWord: 0, endWord: words.length, text: sentence.text, textStart: 0 }];
  }
  const chunks = [];
  let chunkStart = 0;
  while (chunkStart < words.length) {
    let chunkEnd = Math.min(chunkStart + maxWords, words.length);
    if (chunkEnd < words.length) {
      let splitAt = -1;
      const earliestLook = chunkStart + Math.floor(maxWords * 0.5);
      for (let i = chunkEnd; i > earliestLook; i--) {
        if (/[,;:]$/.test(words[i - 1].text)) {
          splitAt = i;
          break;
        }
      }
      if (splitAt !== -1) chunkEnd = splitAt;
    }
    chunks.push({ startWord: chunkStart, endWord: chunkEnd });
    chunkStart = chunkEnd;
  }
  for (const c of chunks) {
    c.textStart = sentence.wordOffsets[c.startWord].start;
    const endOffset = sentence.wordOffsets[c.endWord - 1].end;
    c.text = sentence.text.slice(c.textStart, endOffset);
  }
  return chunks;
}

/** Prefer a local (offline) English voice; local voices tend to honor high rates more reliably. */
export function pickDefaultVoice(voices) {
  if (!voices.length) return null;
  const english = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith("en"));
  const pool = english.length ? english : voices;
  const localDefault = pool.find((v) => v.localService && v.default);
  if (localDefault) return localDefault;
  const local = pool.find((v) => v.localService);
  if (local) return local;
  const anyDefault = pool.find((v) => v.default);
  return anyDefault || pool[0];
}

export class SpeechController {
  constructor(readingModel) {
    this.readingModel = readingModel;
    this.synth = window.speechSynthesis;
    this.voices = [];
    this.voice = null;
    this.rate = 1;
    this.volume = 1;
    this.state = "idle"; // idle | playing | paused | waiting
    this.currentSentenceIndex = -1;

    this._chunks = [];
    this._chunkPos = 0;
    this._stopRequested = false;
    this._genId = 0;
    this._currentUtterance = null;
    this._voiceRateReliability = new Map();
    this._pendingRateProbe = false;
    this._resumeWatchdog = null;

    this.onVoicesReady = null;
    this.onStateChange = null;
    this.onSentenceStart = null;
    this.onWordHighlight = null;
    this.onSentenceEnd = null;
    this.onFinished = null;
    this.onWaitingForMoreText = null;
    this.onAutoVoiceSwitch = null;
    this.onError = null;

    this._initVoices();
  }

  _initVoices() {
    const load = () => {
      const list = this.synth.getVoices();
      if (list.length) {
        this.voices = list;
        if (!this.voice) this.voice = pickDefaultVoice(list);
        if (this.onVoicesReady) this.onVoicesReady(this.voices);
      }
    };
    load();
    if ("onvoiceschanged" in this.synth) {
      this.synth.addEventListener("voiceschanged", load);
    }
  }

  setVoiceByURI(voiceURI) {
    const v = this.voices.find((v) => v.voiceURI === voiceURI);
    if (v) {
      this.voice = v;
      if (this.rate > 2) this._pendingRateProbe = true;
    }
  }

  setRate(rate) {
    const clamped = Math.max(0.5, Math.min(4, Math.round(rate * 4) / 4));
    if (clamped === this.rate) return;
    this.rate = clamped;
    this._pendingRateProbe = this.rate > 2;
    if (this.state === "playing") {
      this._restartCurrentSentence();
    }
  }

  setVolume(volume) {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this._currentUtterance) this._currentUtterance.volume = this.volume;
  }

  play() {
    if (this.state === "paused") {
      this.resume();
      return;
    }
    if (this.state === "playing") return;
    const start = this.currentSentenceIndex < 0 ? 0 : this.currentSentenceIndex;
    this._speakSentence(start, 0);
  }

  startReadingFrom(sentenceIndex) {
    this._stopRequested = false;
    this.synth.cancel();
    this._speakSentence(sentenceIndex, 0);
  }

  pause() {
    if (this.state !== "playing") return;
    this.synth.pause();
    this._setState("paused");
  }

  resume() {
    if (this.state !== "paused") return;
    this.synth.resume();
    this._setState("playing");
    clearTimeout(this._resumeWatchdog);
    this._resumeWatchdog = setTimeout(() => {
      if (this.state === "playing" && this.synth.paused) {
        this._restartCurrentChunk();
      }
    }, 400);
  }

  stop() {
    this._stopRequested = true;
    this._genId++;
    this.synth.cancel();
    this._chunks = [];
    this._chunkPos = 0;
    this._setState("idle");
  }

  skipForward() {
    this._gotoSentence(this.currentSentenceIndex + 1);
  }

  skipBackward() {
    this._gotoSentence(Math.max(0, this.currentSentenceIndex - 1));
  }

  _gotoSentence(index) {
    if (index < 0 || index >= this.readingModel.sentences.length) return;
    const wasActive = this.state === "playing" || this.state === "paused" || this.state === "waiting";
    this._genId++;
    this.synth.cancel();
    this.currentSentenceIndex = index;
    if (wasActive) {
      this._stopRequested = false;
      this._speakSentence(index, 0);
    } else if (this.onSentenceStart) {
      this.onSentenceStart(this.readingModel.sentences[index], index);
    }
  }

  _restartCurrentSentence() {
    this._genId++;
    this.synth.cancel();
    this._stopRequested = false;
    this._speakSentence(this.currentSentenceIndex, 0);
  }

  _restartCurrentChunk() {
    this._genId++;
    this.synth.cancel();
    this._stopRequested = false;
    this._speakSentence(this.currentSentenceIndex, this._chunkPos);
  }

  _speakSentence(sentenceIndex, chunkPos) {
    const sentence = this.readingModel.sentences[sentenceIndex];
    this.currentSentenceIndex = sentenceIndex;
    if (!sentence) {
      if (this.readingModel.isComplete) {
        this._setState("idle");
        if (this.onFinished) this.onFinished();
      } else {
        this._setState("waiting");
        if (this.onWaitingForMoreText) this.onWaitingForMoreText(sentenceIndex);
      }
      return;
    }
    this._genId++;
    this._stopRequested = false;
    this._chunks = splitSentenceIntoChunks(sentence, this.rate);
    this._chunkPos = chunkPos;
    this._setState("playing");
    if (chunkPos === 0 && this.onSentenceStart) this.onSentenceStart(sentence, sentenceIndex);
    this._speakChunk();
  }

  _speakChunk() {
    if (this._stopRequested) return;
    const gen = this._genId;
    const sentence = this.readingModel.sentences[this.currentSentenceIndex];
    const chunk = this._chunks[this._chunkPos];
    if (!chunk) {
      this._onSentenceFinished();
      return;
    }
    const utter = new SpeechSynthesisUtterance(chunk.text);
    utter.rate = this.rate;
    utter.volume = this.volume;
    if (this.voice) utter.voice = this.voice;
    this._currentUtterance = utter;
    const startTime = performance.now();

    utter.onboundary = (ev) => {
      if (gen !== this._genId) return;
      if (ev.name === "sentence") return;
      const globalOffset = chunk.textStart + (ev.charIndex || 0);
      const wordIdx = this._findWordIndexAtOffset(sentence, globalOffset);
      if (wordIdx >= 0 && this.onWordHighlight) this.onWordHighlight(sentence, wordIdx);
    };
    utter.onend = () => {
      if (gen !== this._genId) return;
      if (this._pendingRateProbe) {
        this._probeRateReliability(sentence, performance.now() - startTime);
        this._pendingRateProbe = false;
      }
      this._chunkPos++;
      this._speakChunk();
    };
    utter.onerror = (ev) => {
      if (gen !== this._genId) return;
      if (ev.error === "interrupted" || ev.error === "canceled") return;
      if (this.onError) this.onError(ev);
      this._chunkPos++;
      this._speakChunk();
    };
    this.synth.speak(utter);
  }

  _onSentenceFinished() {
    const sentence = this.readingModel.sentences[this.currentSentenceIndex];
    if (this.onSentenceEnd) this.onSentenceEnd(sentence, this.currentSentenceIndex);
    const nextIndex = this.currentSentenceIndex + 1;
    if (nextIndex < this.readingModel.sentences.length) {
      this._speakSentence(nextIndex, 0);
    } else if (this.readingModel.isComplete) {
      this.currentSentenceIndex = nextIndex;
      this._setState("idle");
      if (this.onFinished) this.onFinished();
    } else {
      this.currentSentenceIndex = nextIndex;
      this._setState("waiting");
      if (this.onWaitingForMoreText) this.onWaitingForMoreText(nextIndex);
    }
  }

  /** Call after ReadingModel gains new sentences, in case we were waiting on them. */
  resumeWaitingIfNeeded() {
    if (this.state !== "waiting") return;
    if (this.readingModel.sentences[this.currentSentenceIndex]) {
      this._stopRequested = false;
      this._speakSentence(this.currentSentenceIndex, 0);
    }
  }

  _findWordIndexAtOffset(sentence, offset) {
    const offsets = sentence.wordOffsets;
    for (let i = 0; i < offsets.length; i++) {
      if (offset >= offsets[i].start && offset <= offsets[i].end) return i;
    }
    for (let i = 0; i < offsets.length; i++) {
      if (offset < offsets[i].end) return i;
    }
    return offsets.length - 1;
  }

  _probeRateReliability(sentence, actualMs) {
    if (!this.voice) return;
    const wordCount = sentence.words.length;
    if (wordCount < 4) return;
    const expectedMs = (wordCount / (WORDS_PER_SEC_AT_1X * this.rate)) * 1000;
    const ratio = actualMs / expectedMs;
    const reliable = ratio < 1.6;
    this._voiceRateReliability.set(this.voice.voiceURI, reliable ? "reliable" : "unreliable");
    if (!reliable) {
      const alt = this._findBetterHighRateVoice();
      if (alt) {
        this.voice = alt;
        if (this.onAutoVoiceSwitch) this.onAutoVoiceSwitch(alt);
      }
    }
  }

  _findBetterHighRateVoice() {
    const currentLang = (this.voice && this.voice.lang) || "en";
    const langPrefix = currentLang.split("-")[0];
    const candidates = this.voices.filter(
      (v) =>
        v.voiceURI !== (this.voice && this.voice.voiceURI) &&
        v.lang.split("-")[0] === langPrefix &&
        this._voiceRateReliability.get(v.voiceURI) !== "unreliable"
    );
    candidates.sort((a, b) => (b.localService ? 1 : 0) - (a.localService ? 1 : 0));
    return candidates[0] || null;
  }

  _setState(state) {
    this.state = state;
    if (this.onStateChange) this.onStateChange(state);
  }

  getProgress() {
    const total = this.readingModel.sentences.length;
    if (!total) return 0;
    return Math.max(0, Math.min(1, this.currentSentenceIndex / total));
  }
}
