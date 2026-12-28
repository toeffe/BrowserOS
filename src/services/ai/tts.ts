// Speech output for the ai service: the sentence queue, synthesis and
// playback, ported from the upstream LLM app's speech code (app.js:300–618)
// with the DOM plumbing (status label, interrupt button, settings form)
// dropped. One run is active at a time; a new speak() cancels the previous
// run, exactly like upstream's createSpeechRun() calling stopSpeech().
//
// English text goes through the vendored Paradee backend (espeak phonemes +
// ONNX, assets from the jsDelivr CDN per docs/DECISIONS.md); the 'da_mic'
// voice goes through the vendored Danish backend (local G2P + ONNX, assets
// from /models/tts-da/). Playback is a plain Audio element fed object URLs.

import { loadEngine, synthesize, type SpeechEngine, type SpeechSegment } from '../../vendor/speech/tts.js';
import {
  initialize as initializeDanish,
  speak as speakDanish,
  stop as stopDanish,
  isDanishVoice,
} from '../../vendor/speech/danish/tts.js';
import { micOn } from './mic';

/** The voices the speech backend knows, with their UI labels (upstream VOICES). */
export const VOICES: ReadonlyArray<readonly [string, string]> = [
  ['af_heart', 'Heart · English'],
  ['am_puck', 'Puck · English'],
  ['bf_isabella', 'Isabella · English (UK)'],
  ['bm_fable', 'Fable · English (UK)'],
  ['ff_siwis', 'Siwis · French'],
  ['em_alex', 'Alex · Spanish'],
  ['hf_alpha', 'Alpha · Hindi'],
  ['hm_omega', 'Omega · Hindi'],
  ['da_mic', 'Mic · Danish'],
];

const DEFAULT_VOICE = 'af_heart';

/** How long the mic stays gated after speech stops (upstream's 400 ms quiet window). */
const QUIET_MS = 400;

/** One speech run: a queue of sentences plus the playback bookkeeping. */
interface SpeechRun {
  cancelled: boolean;
  closed: boolean;
  finished: boolean;
  busy: boolean;
  playing: boolean;
  queue: string[];
  waiters: Array<(value: string | null) => void>;
  queued: number;
  /** Set while a blob is playing; stop() calls it to cut playback short. */
  finishPlay: (() => void) | null;
}

const SMILEY =
  /(?<![\w])(?::['’]-?\(|[:;=8][-^']?[)\]DdpP3/\\(|*]|[)\](/\\][-^']?[:;=8]|<3|<\/3|\^_+\^|>_+<|>\.<|[xX][Dd])(?![\w])/g;

const SENTENCE_SPLIT = /(?<=[.!?…])[ \t]+|(?<=[।॥])\s*|\n+/u;

/** Strip what the speech models cannot say: think blocks, emoji, smileys, markup. */
export function speechSource(raw: string): string {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '\n')
    .replace(/<think>[\s\S]*$/gi, '\n')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    // Zero-width joiner and variation selectors: alternation, not a character
    // class — ZWJ in a class trips no-misleading-character-class.
    .replace(/\u200D|\uFE0F|\uFE0E/g, ' ')
    .replace(SMILEY, ' ')
    .replace(/\*/g, ' ');
}

function sentenceClosed(text: string): boolean {
  return /(?:[.!?…][ \t]+|[।॥]\s*|\n)\s*$/u.test(text);
}

/**
 * Split text into whole sentences. With `flush` (end of input) every part
 * counts; otherwise the trailing incomplete sentence waits for more text.
 */
function takeComplete(text: string, flush: boolean): { ready: string[]; rest: string } {
  const parts = text.split(SENTENCE_SPLIT);
  const complete = flush || sentenceClosed(text);
  const count = complete ? parts.length : Math.max(0, parts.length - 1);
  const ready: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const sentence = (parts[i] ?? '').replace(/\s+/g, ' ').trim();
    if (/\p{L}|\p{N}/u.test(sentence)) ready.push(sentence);
  }
  return { ready, rest: complete ? '' : parts[parts.length - 1] ?? '' };
}

function clampSpeed(speed?: number): number {
  const value = typeof speed === 'number' && Number.isFinite(speed) ? speed : 1;
  return Math.min(2, Math.max(0.5, value));
}

/** Options for one speak() call. */
export interface SpeakOptions {
  /** Voice id from VOICES; unknown ids fall back to the default (English). */
  voice?: string;
  /** Rate multiplier, clamped to [0.5, 2]. */
  speed?: number;
}

/** True for the English voices (the ones the mic prefers while it is on). */
function isEnglishVoice(id: string): boolean {
  return VOICES.some(([voice, label]) => voice === id && /English/.test(label));
}

/**
 * The voice a run actually speaks with: while the mic is on, a non-English
 * voice is swapped for the English default (upstream's speechVoice()).
 */
function speechVoice(id: string | undefined): string {
  const voice = id && VOICES.some(([known]) => known === id) ? id : DEFAULT_VOICE;
  if (micOn() && !isEnglishVoice(voice)) return DEFAULT_VOICE;
  return voice;
}

/**
 * The speech controller. `speak()` starts a run and resolves when it ends
 * (done, cancelled or failed — the caller decides what to surface); `stop()`
 * cuts the current run and every resource it holds.
 */
export class SpeechController {
  private engine: SpeechEngine | null = null;
  private engineLoad: Promise<SpeechEngine> | null = null;
  private run: SpeechRun | null = null;
  private audio: HTMLAudioElement | null = null;
  private url: string | null = null;
  /** Timestamp until which the mic stays gated after speech (upstream's holdMicAfterSpeech). */
  private quietUntil = 0;
  /** Optional output device for playback (setSinkId); wired up in Phase 4. */
  private outputDeviceId = '';
  /** True while an engine is loading (mic gating treats that as busy). */
  private loading = false;

  /** Choose the speaker playback goes to (Phase 4 exposes this via the UI). */
  setOutputDevice(deviceId: string): void {
    this.outputDeviceId = deviceId;
  }

  /** True while a run is active (queued, synthesizing or playing). */
  isSpeaking(): boolean {
    const current = this.run;
    return current !== null && !current.cancelled && !current.finished;
  }

  /** True while speech work is in flight or the quiet window is still open. */
  isBusy(): boolean {
    return this.loading || this.isSpeaking() || Date.now() < this.quietUntil;
  }

  /**
   * Speak the given text. A previous run is cancelled first (upstream:
   * createSpeechRun() → stopSpeech()). Resolves when the run ends; a
   * cancelled run resolves quietly, a real failure rejects.
   */
  async speak(text: string, options: SpeakOptions = {}): Promise<void> {
    const run = this.createRun();
    const voice = speechVoice(options.voice);
    const speed = clampSpeed(options.speed);
    this.unlockAudio();
    // The whole text arrives at once (the syscall surface has no
    // speak-while-generating method), so it is queued with flush.
    this.feed(run, speechSource(text), true);
    await this.runLoop(run, voice, speed);
  }

  /** Cancel the current run, stop playback, release every resource. */
  stop(): void {
    const run = this.run;
    if (run && !run.cancelled) {
      run.cancelled = true;
      run.closed = true;
      for (const resolve of run.waiters.splice(0)) resolve(null);
      const finish = run.finishPlay;
      run.finishPlay = null;
      if (finish) finish();
    }
    const audio = this.audio;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    stopDanish();
    if (this.url) {
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
    this.holdMicAfterSpeech();
  }

  /** Create a fresh run, cancelling any previous one (upstream createSpeechRun). */
  private createRun(): SpeechRun {
    this.stop();
    const run: SpeechRun = {
      cancelled: false,
      closed: false,
      finished: false,
      busy: false,
      playing: false,
      queue: [],
      waiters: [],
      queued: 0,
      finishPlay: null,
    };
    this.run = run;
    return run;
  }

  /** Queue one more complete sentence for the run (upstream enqueueSentence). */
  private enqueue(run: SpeechRun, text: string): void {
    if (!text || run.cancelled || run.closed) return;
    const resolve = run.waiters.shift();
    if (resolve) resolve(text);
    else run.queue.push(text);
  }

  /**
   * Feed raw text into the run's queue. `flush` marks end-of-input, which
   * also closes the run so the loop drains and stops (upstream feedSpeech).
   */
  private feed(run: SpeechRun, raw: string, flush: boolean): void {
    if (!run || run.cancelled || run.closed) return;
    const { ready } = takeComplete(speechSource(raw), flush);
    while (run.queued < ready.length) {
      this.enqueue(run, ready[run.queued] ?? '');
      run.queued += 1;
    }
    if (flush) {
      run.closed = true;
      if (!run.queue.length) {
        for (const resolve of run.waiters.splice(0)) resolve(null);
      }
    }
  }

  /** The next sentence to speak, or null when the run is over (upstream nextPiece). */
  private nextPiece(run: SpeechRun): Promise<string | null> {
    if (run.cancelled) return Promise.resolve(null);
    if (run.queue.length) return Promise.resolve(run.queue.shift() ?? null);
    if (run.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      run.waiters.push(resolve);
    });
  }

  /** Play one synthesized blob through the Audio element (upstream playBlob). */
  private playBlob(blob: Blob, run: SpeechRun): Promise<void> {
    if (run.cancelled) return Promise.resolve();
    const audio = this.audioElement();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    audio.src = this.url;
    run.playing = true;
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        audio.onended = null;
        audio.onerror = null;
        if (run.finishPlay === done) run.finishPlay = null;
        run.playing = false;
        resolve();
      };
      run.finishPlay = done;
      audio.onended = done;
      audio.onerror = done;
      audio.play().catch(done);
    });
  }

  /** The shared Audio element, created on first use (upstream speechElement). */
  private audioElement(): HTMLAudioElement {
    if (!this.audio) this.audio = new Audio();
    return this.audio;
  }

  /**
   * Unlock audio playback with a tiny (silent) WAV so the first real
   * playback is not blocked by the autoplay policy. Idempotent
   * (upstream unlockAudio; called from a user-gesture context).
   */
  private unlockAudio(): void {
    const audio = this.audioElement();
    if (audio.dataset.ready === '1') return;
    audio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
    const pending = audio.play();
    audio.dataset.ready = '1';
    if (pending) {
      pending
        .then(() => audio.pause())
        .catch(() => {
          audio.dataset.ready = '';
        });
    }
  }

  /** Route playback to the chosen speaker, if one is set (upstream useOutput). */
  private async useOutput(audio: HTMLAudioElement): Promise<void> {
    const id = this.outputDeviceId;
    if (!id || typeof audio.setSinkId !== 'function') return;
    try {
      await audio.setSinkId(id);
    } catch (error) {
      console.warn(error);
      this.outputDeviceId = '';
    }
  }

  /** Gate the mic briefly after speech stops (upstream holdMicAfterSpeech). */
  private holdMicAfterSpeech(): void {
    this.quietUntil = Date.now() + QUIET_MS;
  }

  /**
   * The run loop (upstream speakLoop): make sure the engine is ready, then
   * synthesize and play sentence by sentence until the queue drains or the
   * run is cancelled.
   */
  private async runLoop(run: SpeechRun, voice: string, speed: number): Promise<void> {
    try {
      const danish = isDanishVoice(voice);
      if (danish || !this.engine) {
        // No speech-progress event on the wire surface; upstream only used
        // the status callback for its status label, so nothing is reported.
        this.loading = true;
        if (danish) {
          await initializeDanish(() => undefined);
        } else {
          this.engineLoad = this.engineLoad ?? loadEngine(() => undefined);
          this.engine = await this.engineLoad;
        }
        this.loading = false;
      }
      if (run.cancelled) return;
      await this.useOutput(this.audioElement());
      let chain: Promise<void> = Promise.resolve();
      while (!run.cancelled) {
        const text = await this.nextPiece(run);
        if (!text || run.cancelled) break;
        run.busy = true;
        let blob: Blob;
        if (isDanishVoice(voice)) {
          await initializeDanish();
          blob = (await speakDanish(text, { speed, signal: run })).blob;
        } else {
          if (!this.engine) {
            this.loading = true;
            this.engineLoad = this.engineLoad ?? loadEngine(() => undefined);
            this.engine = await this.engineLoad;
            this.loading = false;
          }
          const segments: SpeechSegment[] = [{ text, voice, speed }];
          blob = (await synthesize(this.engine, segments, undefined, run)).blob;
        }
        run.busy = false;
        if (run.cancelled) return;
        chain = chain.then(() => this.playBlob(blob, run));
      }
      await chain;
    } catch (error) {
      const cancelledFlag = (error as { cancelled?: boolean } | null)?.cancelled === true;
      if (run.cancelled || cancelledFlag) return;
      console.error(error);
      run.cancelled = true;
      if (run.finishPlay) run.finishPlay();
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      run.busy = false;
      run.finished = true;
      if (this.run === run) this.run = null;
      this.holdMicAfterSpeech();
    }
  }
}