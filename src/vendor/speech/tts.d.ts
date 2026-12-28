// Hand-written declarations for the vendored Paradee TTS bundle
// (src/vendor/speech/tts.js). English (plus hi/fr/es) text-to-speech:
// eSpeak phonemes via the spellophone CDN module, then the int8 Paradee
// acoustic model via onnxruntime-web — both fetched from jsDelivr at
// runtime (docs/DECISIONS.md keeps spellophone on the CDN: it is
// GPL-3.0-or-later and is not vendored). Only the surface NovaOS uses is
// declared here.

/**
 * A cooperative stop handle. Setting `cancelled = true` makes an in-flight
 * synthesize() throw an error carrying `cancelled: true` (see the service's
 * stop path); it is NOT an AbortSignal.
 */
export interface StopHandle {
  cancelled: boolean;
}

/** Status updates reported by loadEngine and synthesize. */
export interface SpeechStatus {
  text: string;
  /** Download percentage (0–100); omitted for plain status messages. */
  progress?: number | undefined;
}

/** One synthesis request. */
export interface SpeechSegment {
  /** e.g. 'af_heart'; voices unknown to the engine fall back to 'af_heart'. */
  voice: string;
  /** Speech-rate multiplier; clamped to [0.5, 2] (default 1). */
  speed?: number;
  text: string;
  /** Trailing pause in milliseconds; clamped to [0, 5000]. */
  pause?: number;
}

/**
 * The loaded engine: an espeak phonemizer plus the (opaque) ONNX session.
 * Fields beyond this are internal to the bundle; the service only ever
 * passes the engine between loadEngine() and synthesize().
 */
export interface SpeechEngine {
  espeak: {
    phonemes(text: string, options?: { voice?: string; ipa?: boolean; tie?: boolean }): string;
  };
  session: unknown;
  config: {
    voices: string[];
    vocab: Record<string, number>;
    sample_rate?: number;
  };
  sampleRate: number;
  fromCache: boolean;
}

/** The result of synthesize(): a WAV blob plus per-segment timing cues (seconds). */
export interface SpeechResult {
  blob: Blob;
  cues: Array<{ start: number; end: number }>;
}

/** Encode 16-bit PCM samples (−1..1) as a WAV blob. */
export declare function encodeWav(samples: Float32Array, sampleRate: number): Blob;

/**
 * Load espeak and the Paradee acoustic model (both cached through the
 * browser Cache Storage API). `onStatus` receives loading progress.
 */
export declare function loadEngine(
  onStatus: (status: SpeechStatus) => void,
): Promise<SpeechEngine>;

/**
 * Synthesize the given segments into one WAV blob. Progress is reported as
 * (done, total) segment counts. Flipping `signal.cancelled` to true aborts
 * with an error carrying `cancelled: true`; synthesizing nothing at all
 * rejects with 'No audio was generated.'.
 */
export declare function synthesize(
  engine: SpeechEngine,
  segments: SpeechSegment[],
  onProgress?: (done: number, total: number) => void,
  signal?: StopHandle,
): Promise<SpeechResult>;
