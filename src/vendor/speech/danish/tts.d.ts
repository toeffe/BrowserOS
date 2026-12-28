// Hand-written declarations for the vendored Danish Paradee backend
// (src/vendor/speech/danish/tts.js). Local G2P + int8 ONNX with no remote
// acoustic inference; every asset is served from public/models/tts-da/
// (the absolute /models/tts-da/... URLs are a vendor.mjs patch — see
// docs/INTEGRATION_PLAN.md §2.4). Only the surface NovaOS uses is declared.

import type { StopHandle } from '../tts.js';

/** Status updates reported by initialize(); same shape as the English backend. */
export interface DanishSpeechStatus {
  text: string;
  /** Download percentage (0–100) for the acoustic model; omitted otherwise. */
  progress?: number | undefined;
}

/**
 * Initialise (and memoise) the Danish engine: on first call it downloads
 * the config, vocab, lexicon, G2P models and acoustic model through the
 * browser Cache Storage API. Later calls return immediately.
 */
export declare function initialize(
  onStatus?: (status: DanishSpeechStatus) => void,
): Promise<unknown>;

/**
 * Speak Danish text and resolve with a WAV blob. Flipping `signal.cancelled`
 * to true — or calling stop() — aborts with an error carrying `cancelled:
 * true`; text with no speakable content rejects with 'No Danish audio was
 * generated.'.
 */
export declare function speak(
  text: string,
  options?: { speed?: number; signal?: StopHandle },
): Promise<{ blob: Blob }>;

/** Cancel any in-flight speak() call (bumps the internal cancel id). */
export declare function stop(): void;

/** Release the ONNX sessions and reset the engine so it can reload. */
export declare function dispose(): Promise<void>;

/** True for the 'da_mic' voice, the only Danish voice this backend speaks. */
export declare function isDanishVoice(voice: string): boolean;
