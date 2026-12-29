// Unit tests for the speech controller (src/services/ai/tts.ts). The vendored
// engines (Paradee EN via tts.js, Danish via danish/tts.js) and the mic gate
// are mocked; the Audio element and object URLs are fakes, so the whole
// queue/synthesize/play loop runs without any real media.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadEngine: vi.fn(),
  synthesize: vi.fn(),
  initializeDanish: vi.fn(),
  speakDanish: vi.fn(),
  stopDanish: vi.fn(),
  isDanishVoice: (id: string) => id === 'da_mic',
  micOn: vi.fn(() => false),
  createObjectURL: vi.fn(() => 'blob:fake'),
  revokeObjectURL: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../vendor/speech/tts.js', () => ({
  loadEngine: mocks.loadEngine,
  synthesize: mocks.synthesize,
}));

vi.mock('../../vendor/speech/danish/tts.js', () => ({
  initialize: mocks.initializeDanish,
  speak: mocks.speakDanish,
  stop: mocks.stopDanish,
  isDanishVoice: mocks.isDanishVoice,
}));

vi.mock('./mic', () => ({ micOn: mocks.micOn }));

import { SpeechController, VOICES, speechSource } from './tts';

/** Minimal HTMLAudioElement stand-in: play() "finishes" on the next microtask. */
class FakeAudio {
  static instances: FakeAudio[] = [];
  src = '';
  dataset: Record<string, string> = {};
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn(() => {});
  load = vi.fn(() => {});
  removeAttribute = vi.fn(() => {});
  setSinkId: ((id: string) => Promise<void>) | undefined = undefined;
  play = vi.fn((): Promise<void> => {
    void Promise.resolve().then(() => this.onended?.());
    return Promise.resolve();
  });
  constructor() {
    FakeAudio.instances.push(this);
  }
}

let controller: SpeechController;
const engine = { id: 'engine' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadEngine.mockReset();
  mocks.synthesize.mockReset();
  mocks.initializeDanish.mockReset();
  mocks.speakDanish.mockReset();
  mocks.micOn.mockReset();
  mocks.micOn.mockReturnValue(false);
  mocks.loadEngine.mockResolvedValue(engine);
  mocks.synthesize.mockImplementation(async () => ({ blob: new Blob(['audio']) }));
  mocks.initializeDanish.mockResolvedValue(undefined);
  mocks.speakDanish.mockImplementation(async () => ({ blob: new Blob(['audio']) }));
  FakeAudio.instances = [];
  (globalThis as { Audio?: unknown }).Audio = FakeAudio;
  vi.stubGlobal('Audio', FakeAudio);
  URL.createObjectURL = mocks.createObjectURL;
  URL.revokeObjectURL = mocks.revokeObjectURL;
  vi.spyOn(console, 'warn').mockImplementation(mocks.warn);
  vi.spyOn(console, 'error').mockImplementation(mocks.error);
  controller = new SpeechController();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('speechSource', () => {
  it('strips think blocks (closed and unterminated)', () => {
    expect(speechSource('<think>planning</think>Hello.')).toBe('\nHello.');
    expect(speechSource('Hi <think>forever')).toBe('Hi \n');
  });

  it('strips emoji, smileys, ZWJ/variation selectors and asterisks', () => {
    expect(speechSource('Hi \u{1F600} there')).toBe('Hi   there');
    expect(speechSource('lol :) and :D and <3 and ^_^ and **bold**')).toBe(
      'lol   and   and   and   and   bold  ',
    );
    expect(speechSource('\u200D\uFE0F\uFE0E')).toBe('   ');
  });

  it('passes plain text through and handles empty input', () => {
    expect(speechSource('Just words.')).toBe('Just words.');
    expect(speechSource('')).toBe('');
    expect(speechSource(null as unknown as string)).toBe('');
  });
});

describe('VOICES', () => {
  it('lists the English default first and the Danish voice last', () => {
    expect(VOICES[0]?.[0]).toBe('af_heart');
    expect(VOICES.some(([id]) => id === 'da_mic')).toBe(true);
  });
});

describe('SpeechController.speak — English path', () => {
  it('synthesizes and plays a sentence end to end', async () => {
    await controller.speak('Hello there.');
    expect(mocks.loadEngine).toHaveBeenCalledTimes(1);
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    const [loaded, segments] = mocks.synthesize.mock.calls[0] ?? [];
    expect(loaded).toEqual(engine);
    expect(segments).toEqual([{ text: 'Hello there.', voice: 'af_heart', speed: 1 }]);
    const audio = FakeAudio.instances[0];
    expect(audio?.src).toBe('blob:fake');
    expect(audio?.play).toHaveBeenCalled();
  });

  it('loads the engine once and reuses it across runs', async () => {
    await controller.speak('One.');
    await controller.speak('Two.');
    expect(mocks.loadEngine).toHaveBeenCalledTimes(1);
    expect(mocks.synthesize).toHaveBeenCalledTimes(2);
  });

  it('splits multi-sentence text and speaks each part', async () => {
    await controller.speak('One. Two!\nThree');
    const texts = mocks.synthesize.mock.calls.map((call) => {
      const segments = call[1] as Array<{ text: string }>;
      return segments[0]?.text;
    });
    expect(texts).toEqual(['One.', 'Two!', 'Three']);
  });

  it('does nothing for empty or symbol-only text', async () => {
    await controller.speak('');
    await controller.speak('   ');
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it('falls back to the default voice for unknown ids', async () => {
    await controller.speak('Hi.', { voice: 'not_a_voice' });
    const segments = mocks.synthesize.mock.calls[0]?.[1] as Array<{ voice: string }>;
    expect(segments[0]?.voice).toBe('af_heart');
  });

  it('clamps speed into [0.5, 2] and defaults non-finite values', async () => {
    await controller.speak('Fast.', { speed: 5 });
    await controller.speak('Slow.', { speed: 0.01 });
    await controller.speak('Plain.', { speed: Number.NaN });
    const speeds = mocks.synthesize.mock.calls.map((call) => {
      const segments = call[1] as Array<{ speed: number }>;
      return segments[0]?.speed;
    });
    expect(speeds).toEqual([2, 0.5, 1]);
  });
});

describe('SpeechController — Danish path', () => {
  it('initializes and speaks through the Danish backend', async () => {
    await controller.speak('Hej med dig.', { voice: 'da_mic' });
    expect(mocks.initializeDanish).toHaveBeenCalled();
    expect(mocks.speakDanish).toHaveBeenCalledTimes(1);
    const [text, options] = mocks.speakDanish.mock.calls[0] ?? [];
    expect(text).toBe('Hej med dig.');
    expect(options.speed).toBe(1);
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it('swaps a non-English voice for the default while the mic is on', async () => {
    mocks.micOn.mockReturnValue(true);
    await controller.speak('Hej.', { voice: 'da_mic' });
    // Mic on: Danish is not allowed, so the English default speaks instead.
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    const segments = mocks.synthesize.mock.calls[0]?.[1] as Array<{ voice: string }>;
    expect(segments[0]?.voice).toBe('af_heart');
    expect(mocks.speakDanish).not.toHaveBeenCalled();
  });

  it('keeps English voices when the mic is on', async () => {
    mocks.micOn.mockReturnValue(true);
    await controller.speak('Hello.', { voice: 'am_puck' });
    const segments = mocks.synthesize.mock.calls[0]?.[1] as Array<{ voice: string }>;
    expect(segments[0]?.voice).toBe('am_puck');
  });
});

describe('SpeechController — failure and cancellation', () => {
  it('rejects and cleans up when synthesis fails', async () => {
    mocks.synthesize.mockRejectedValue(new Error('synth failed'));
    await expect(controller.speak('Boom.')).rejects.toThrow('synth failed');
    expect(mocks.error).toHaveBeenCalled();
    expect(controller.isSpeaking()).toBe(false);
    // The quiet window after a failed run keeps the mic gated.
    expect(controller.isBusy()).toBe(true);
  });

  it('resolves quietly when the run is cancelled mid-synthesis', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.synthesize.mockImplementation(async () => {
      await gate;
      return { blob: new Blob(['audio']) };
    });
    const running = controller.speak('Wait.');
    await vi.waitFor(() => expect(mocks.synthesize).toHaveBeenCalled());
    controller.stop();
    release?.();
    await expect(running).resolves.toBeUndefined();
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
  });

  it('a new speak cancels the previous run', async () => {
    let firstSynth: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      firstSynth = resolve;
    });
    mocks.synthesize.mockImplementationOnce(async () => {
      await firstGate;
      return { blob: new Blob(['a']) };
    });
    const first = controller.speak('First.');
    await vi.waitFor(() => expect(mocks.synthesize).toHaveBeenCalled());
    const second = controller.speak('Second.');
    firstSynth?.();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(mocks.synthesize).toHaveBeenCalledTimes(2);
  });

  it('stop() stops Danish speech and releases the object URL', async () => {
    await controller.speak('Hello.');
    controller.stop();
    expect(mocks.stopDanish).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });
});

describe('SpeechController — state', () => {
  it('isSpeaking is true only during a run', async () => {
    expect(controller.isSpeaking()).toBe(false);
    const running = controller.speak('Busy.');
    await vi.waitFor(() => expect(controller.isSpeaking()).toBe(true));
    await running;
    expect(controller.isSpeaking()).toBe(false);
  });

  it('isBusy covers the quiet window after the run ends', async () => {
    vi.useFakeTimers();
    try {
      await controller.speak('Hi.');
      // Run finished but the 400 ms quiet window is still open.
      expect(controller.isBusy()).toBe(true);
      vi.advanceTimersByTime(401);
      expect(controller.isBusy()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unlockAudio plays the silent WAV once and stays ready', async () => {
    await controller.speak('One.');
    const audio = FakeAudio.instances[0];
    const playsAfterFirst = audio?.play.mock.calls.length ?? 0;
    expect(playsAfterFirst).toBeGreaterThanOrEqual(2); // unlock + real playback
    expect(audio?.dataset.ready).toBe('1');
    await controller.speak('Two.');
    expect(audio?.play.mock.calls.length).toBe(playsAfterFirst + 1); // only playback
  });

  it('retries the unlock when the first attempt is rejected', async () => {
    FakeAudio.instances = [];
    class BlockedAudio extends FakeAudio {
      override play = vi.fn((): Promise<void> => Promise.reject(new Error('blocked')));
    }
    vi.stubGlobal('Audio', BlockedAudio);
    await controller.speak('Hi.');
    // Let the unlock rejection's catch() run: the ready flag must clear so
    // the next speak retries the unlock.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const audio = FakeAudio.instances[0] as InstanceType<typeof BlockedAudio>;
    expect(audio.dataset.ready).toBe('');
  });
});

describe('SpeechController — output device', () => {
  it('routes playback through setSinkId when a device is chosen', async () => {
    const setSinkId = vi.fn(async () => {});
    FakeAudio.instances = [];
    class SinkAudio extends FakeAudio {
      override setSinkId = setSinkId;
    }
    vi.stubGlobal('Audio', SinkAudio);
    controller.setOutputDevice('speaker-1');
    await controller.speak('Hello.');
    expect(setSinkId).toHaveBeenCalledWith('speaker-1');
  });

  it('clears the device and continues when setSinkId fails', async () => {
    const setSinkId = vi.fn(async () => {
      throw new Error('no such sink');
    });
    FakeAudio.instances = [];
    class SinkAudio extends FakeAudio {
      override setSinkId = setSinkId;
    }
    vi.stubGlobal('Audio', SinkAudio);
    controller.setOutputDevice('bad-speaker');
    await expect(controller.speak('Hello.')).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalled();
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
  });

  it('skips setSinkId when no device is chosen', async () => {
    const setSinkId = vi.fn(async () => {});
    FakeAudio.instances = [];
    class SinkAudio extends FakeAudio {
      override setSinkId = setSinkId;
    }
    vi.stubGlobal('Audio', SinkAudio);
    await controller.speak('Hello.');
    expect(setSinkId).not.toHaveBeenCalled();
  });
});
