// Unit tests for the microphone pipeline (src/services/ai/mic.ts). Every
// browser surface it touches — AudioContext, AudioWorkletNode, Worker,
// navigator.mediaDevices, fetch — is faked, so the whole capture/transcribe
// loop (energy gate, RPC, hush detection, cleanup) runs headless.
//
// mic.ts keeps module-level state (worker, ready, session), so each test
// re-imports the module after resetting the registry to start clean.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

interface FakeTrack {
  stop: ReturnType<typeof vi.fn>;
  getSettings: () => Record<string, unknown>;
  label: string;
}

function fakeTrack(label = 'Mic'): FakeTrack {
  return { stop: vi.fn(), getSettings: () => ({}), label };
}

function fakeStream(track: FakeTrack | null): MediaStream {
  const tracks = track === null ? [] : [track];
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  } as unknown as MediaStream;
}

interface WorkerAnswer {
  result?: unknown;
  error?: string;
}

/** Worker stand-in: answers every postMessage from a per-type results map. */
class FakeWorker {
  static instances: FakeWorker[] = [];
  /** Answers installed before any worker is constructed (for load failures). */
  static presetAnswers: Map<string, WorkerAnswer> | null = null;
  /** When true the worker never answers (for the RPC timeout test). */
  static presetSilent = false;

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  answers = new Map<string, WorkerAnswer>();
  posted: Array<{ id: number; type: string }> = [];
  terminate = vi.fn();
  postMessage = vi.fn((message: { id: number; type: string }) => {
    this.posted.push({ id: message.id, type: message.type });
    if (FakeWorker.presetSilent) return;
    queueMicrotask(() => {
      const answer = this.answers.get(message.type) ?? { result: undefined };
      this.onmessage?.({ data: { id: message.id, ...answer } } as MessageEvent);
    });
  });
  constructor() {
    if (FakeWorker.presetAnswers !== null) {
      for (const [type, answer] of FakeWorker.presetAnswers) this.answers.set(type, answer);
    }
    FakeWorker.instances.push(this);
  }
}

let sampleFill = 0;
const contexts: FakeAudioContext[] = [];
const workletNodes: FakeWorkletNode[] = [];

class FakeAudioContext {
  audioWorklet = { addModule: vi.fn(async () => {}) };
  destination = {};
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
  createAnalyser = vi.fn(() => ({
    fftSize: 2048,
    getFloatTimeDomainData: (arr: Float32Array) => arr.fill(sampleFill),
  }));
  createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() }));
  constructor() {
    contexts.push(this);
  }
}

class FakeWorkletNode {
  port = { postMessage: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
  connect = vi.fn();
  constructor() {
    workletNodes.push(this);
  }
}

function workerAt(index = 0): FakeWorker {
  const worker = FakeWorker.instances[index];
  if (worker === undefined) throw new Error(`no fake worker #${index} was constructed`);
  return worker;
}

function nodeAt(index = 0): FakeWorkletNode {
  const node = workletNodes[index];
  if (node === undefined) throw new Error(`no fake worklet node #${index} was created`);
  return node;
}

interface MicCallbacksMock {
  deviceId?: string;
  isBusy: () => boolean;
  isSpeaking: () => boolean;
  // vi.fn() defaults to Mock<Procedure>; its call signature is assignable to
  // every concrete MicCallbacks callback (ReturnType<typeof vi.fn> is not —
  // it widens to Mock<Procedure | Constructable>, whose construct branch has
  // no call signature).
  onText: Mock;
  onHush: Mock;
  onLevel: Mock;
  onState: Mock;
}

function makeCallbacks(overrides: Partial<MicCallbacksMock> = {}): MicCallbacksMock {
  return {
    isBusy: () => false,
    isSpeaking: () => false,
    onText: vi.fn(),
    onHush: vi.fn(),
    onLevel: vi.fn(),
    onState: vi.fn(),
    ...overrides,
  };
}

interface SetupOptions {
  mediaDevices?: {
    getUserMedia: ReturnType<typeof vi.fn>;
    enumerateDevices: ReturnType<typeof vi.fn>;
  };
  manifest?: unknown;
  sample?: number;
}

/** Fresh module instance + all browser globals faked for one test. */
async function setupMic(options: SetupOptions = {}) {
  vi.resetModules();
  FakeWorker.instances = [];
  contexts.length = 0;
  workletNodes.length = 0;
  sampleFill = options.sample ?? 0;
  const track = fakeTrack();
  const mediaDevices = options.mediaDevices ?? {
    getUserMedia: vi.fn(async () => fakeStream(track)),
    enumerateDevices: vi.fn(async () => []),
  };
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('location', { href: 'http://localhost:4173/' });
  vi.stubGlobal('fetch', vi.fn(async () => ({
    json: async () => options.manifest ?? { models: [{ id: 'sanoasr-5m', url: 'models/s.rtw' }] },
  })));
  vi.stubGlobal('navigator', { mediaDevices });
  const mic = await import('./mic');
  return { mic, track, mediaDevices };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  FakeWorker.presetAnswers = null;
  FakeWorker.presetSilent = false;
});

/** One loud chunk followed by three quiet ones = one complete utterance. */
async function utter(node: FakeWorkletNode, level = 0.05): Promise<void> {
  const loud = new Float32Array(160).fill(level);
  const quiet = new Float32Array(160).fill(0);
  await node.port.onmessage?.({ data: { pcm: loud } } as MessageEvent);
  for (let i = 0; i < 3; i += 1) {
    await node.port.onmessage?.({ data: { pcm: quiet } } as MessageEvent);
  }
}

describe('isHushCommand', () => {
  it('recognizes the hush vocabulary in any casing/punctuation', async () => {
    const { mic } = await setupMic();
    for (const phrase of ['Shush.', 'shhh', 'Please be quiet', 'stop talking', 'enough', "that's enough", 'SHUT UP', 'ok shush please']) {
      expect(mic.isHushCommand(phrase), phrase).toBe(true);
    }
  });

  it('does not fire on ordinary speech or empty input', async () => {
    const { mic } = await setupMic();
    expect(mic.isHushCommand('open the files')).toBe(false);
    expect(mic.isHushCommand('')).toBe(false);
    expect(mic.isHushCommand('   ')).toBe(false);
  });
});

describe('chooseActiveMic', () => {
  it('returns a concrete preferred id without measuring anything', async () => {
    const getUserMedia = vi.fn();
    const { mic } = await setupMic({ mediaDevices: { getUserMedia, enumerateDevices: vi.fn() } });
    await expect(mic.chooseActiveMic('cam-1')).resolves.toBe('cam-1');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('returns the only concrete device when there is one', async () => {
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'only', label: 'Only' },
      { kind: 'audioinput', deviceId: 'default', label: 'Default' },
      { kind: 'videoinput', deviceId: 'cam', label: 'Cam' },
    ]);
    const { mic } = await setupMic({ mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(fakeTrack())), enumerateDevices } });
    await expect(mic.chooseActiveMic('default')).resolves.toBe('only');
  });

  it('measures every input and picks the loudest', async () => {
    const getUserMedia = vi.fn(async (constraints: { audio?: { deviceId?: { exact?: string } } | boolean }) => {
      const id = typeof constraints.audio === 'object' ? constraints.audio.deviceId?.exact : undefined;
      sampleFill = id === 'dev-a' ? 0.001 : id === 'dev-b' ? 0.02 : 0;
      return fakeStream(fakeTrack());
    });
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'dev-a', label: 'A' },
      { kind: 'audioinput', deviceId: 'dev-b', label: 'B' },
    ]);
    const { mic } = await setupMic({ mediaDevices: { getUserMedia, enumerateDevices } });
    await expect(mic.chooseActiveMic('default')).resolves.toBe('dev-b');
  });

  it('falls back to the preferred id when every input is silent', async () => {
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'dev-a', label: 'A' },
      { kind: 'audioinput', deviceId: 'dev-b', label: 'B' },
    ]);
    const { mic } = await setupMic({
      sample: 0.0001,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(fakeTrack())), enumerateDevices },
    });
    await expect(mic.chooseActiveMic('default')).resolves.toBe('default');
    await expect(mic.chooseActiveMic('')).resolves.toBe('');
  });

  it('skips a device whose getUserMedia fails', async () => {
    const getUserMedia = vi.fn(async (constraints: { audio?: { deviceId?: { exact?: string } } | boolean }) => {
      const id = typeof constraints.audio === 'object' ? constraints.audio.deviceId?.exact : undefined;
      if (id === 'bad') throw new Error('device busy');
      sampleFill = id === 'dev-b' ? 0.02 : 0;
      return fakeStream(fakeTrack());
    });
    const enumerateDevices = vi.fn(async () => [
      { kind: 'audioinput', deviceId: 'bad', label: 'Bad' },
      { kind: 'audioinput', deviceId: 'dev-b', label: 'B' },
    ]);
    const { mic } = await setupMic({ mediaDevices: { getUserMedia, enumerateDevices } });
    await expect(mic.chooseActiveMic('default')).resolves.toBe('dev-b');
  });
});

describe('activeMicId', () => {
  it('uses the track settings when they name a concrete device', async () => {
    const { mic } = await setupMic();
    const track = { getSettings: () => ({ deviceId: 'x1' }), label: '' };
    expect(mic.activeMicId(track as unknown as MediaStreamTrack)).toBe('x1');
  });

  it('matches the device by label when settings only say "default"', async () => {
    const { mic } = await setupMic();
    const track = { getSettings: () => ({ deviceId: 'default' }), label: 'Mic (ABC)' };
    const devices = [{ deviceId: 'd9', label: 'Mic (ABC)', kind: 'audioinput' }];
    expect(mic.activeMicId(track as unknown as MediaStreamTrack, devices as MediaDeviceInfo[])).toBe('d9');
  });

  it('matches when the device label is contained in the track label', async () => {
    const { mic } = await setupMic();
    const track = { getSettings: () => ({}), label: 'Headset Mic (USB) #2' };
    const devices = [{ deviceId: 'd3', label: 'Headset Mic (USB)', kind: 'audioinput' }];
    expect(mic.activeMicId(track as unknown as MediaStreamTrack, devices as MediaDeviceInfo[])).toBe('d3');
  });

  it('returns the settings id (or empty) when nothing matches', async () => {
    const { mic } = await setupMic();
    const noMatch = { getSettings: () => ({ deviceId: 'alias' }), label: 'Unknown' };
    expect(mic.activeMicId(noMatch as unknown as MediaStreamTrack, [])).toBe('alias');
    expect(mic.activeMicId(null)).toBe('');
    expect(mic.activeMicId(undefined)).toBe('');
  });
});

describe('startMic — happy path', () => {
  it('captures, gates and transcribes one utterance', async () => {
    const { mic, track } = await setupMic();
    const callbacks = makeCallbacks();
    const returned = await mic.startMic(callbacks);
    expect(returned).toBe(track);
    expect(mic.micOn()).toBe(true);

    const worker = workerAt();
    expect(worker.posted.some((p) => p.type === 'load')).toBe(true);
    worker.answers.set('finish', { result: { secondPass: 'open the files' } });

    // A status event flows straight into onState.
    worker.onmessage?.({ data: { event: 'status', message: 'Downloading model…' } } as MessageEvent);
    expect(callbacks.onState).toHaveBeenCalledWith('Downloading model…');

    const node = nodeAt();
    await utter(node);
    expect(callbacks.onLevel).toHaveBeenCalled();
    expect(callbacks.onState).toHaveBeenCalledWith('Hearing you…');
    await vi.waitFor(() => expect(callbacks.onText).toHaveBeenCalledWith('Open the files.'));
    expect(callbacks.onHush).not.toHaveBeenCalled();
    expect(callbacks.onState).toHaveBeenLastCalledWith('Listening');
  });

  it('routes a hush word to onHush instead of onText', async () => {
    const { mic } = await setupMic();
    const callbacks = makeCallbacks();
    await mic.startMic(callbacks);
    const worker = workerAt();
    worker.answers.set('finish', { result: { secondPass: 'shush' } });
    await utter(nodeAt());
    await vi.waitFor(() => expect(callbacks.onHush).toHaveBeenCalled());
    expect(callbacks.onText).not.toHaveBeenCalled();
  });

  it('drops utterances while the service is busy (not while speaking)', async () => {
    const { mic } = await setupMic();
    const callbacks = makeCallbacks({ isBusy: () => true });
    await mic.startMic(callbacks);
    const worker = workerAt();
    worker.answers.set('finish', { result: { secondPass: 'open files' } });
    await utter(nodeAt());
    // Gated: no transcription RPCs were posted beyond the load.
    expect(worker.posted.some((p) => p.type === 'begin')).toBe(false);
    expect(callbacks.onText).not.toHaveBeenCalled();
  });

  it('still listens while speaking so a hush can interrupt', async () => {
    const { mic } = await setupMic();
    const callbacks = makeCallbacks({ isBusy: () => true, isSpeaking: () => true });
    await mic.startMic(callbacks);
    const worker = workerAt();
    worker.answers.set('finish', { result: { secondPass: 'stop talking' } });
    await utter(nodeAt());
    await vi.waitFor(() => expect(callbacks.onHush).toHaveBeenCalled());
  });

  it('keeps listening but suppresses text while the assistant speaks', async () => {
    const { mic } = await setupMic();
    const callbacks = makeCallbacks({ isSpeaking: () => true });
    await mic.startMic(callbacks);
    const worker = workerAt();
    worker.answers.set('finish', { result: { secondPass: 'open files' } });
    await utter(nodeAt());
    await vi.waitFor(() => expect(callbacks.onState).toHaveBeenCalledWith('Speaking…'));
    expect(callbacks.onText).not.toHaveBeenCalled();
  });
});

describe('startMic — failures and recovery', () => {
  it('rejects when getUserMedia fails and leaves no session', async () => {
    const { mic } = await setupMic({
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          throw new Error('denied');
        }),
        enumerateDevices: vi.fn(async () => []),
      },
    });
    await expect(mic.startMic(makeCallbacks())).rejects.toThrow('denied');
    expect(mic.micOn()).toBe(false);
  });

  it('rejects when the stream has no audio track', async () => {
    const { mic } = await setupMic({
      mediaDevices: {
        getUserMedia: vi.fn(async () => fakeStream(null)),
        enumerateDevices: vi.fn(async () => []),
      },
    });
    await expect(mic.startMic(makeCallbacks())).rejects.toThrow('no audio track');
    expect(mic.micOn()).toBe(false);
  });

  it('rejects when the ASR manifest has no sanoasr-5m model', async () => {
    const { mic } = await setupMic({ manifest: { models: [] } });
    await expect(mic.startMic(makeCallbacks())).rejects.toThrow('sanoASR-5M is missing');
    expect(mic.micOn()).toBe(false);
  });

  it('surfaces a worker load error and retries with the same worker', async () => {
    FakeWorker.presetAnswers = new Map([['load', { error: 'download failed' }]]);
    const { mic } = await setupMic();
    const pending = mic.startMic(makeCallbacks());
    await expect(pending).rejects.toThrow('download failed');
    expect(mic.micOn()).toBe(false);
    // The worker survives a failed load (only timeouts/errors kill it), so
    // the next start reuses it and loads cleanly.
    FakeWorker.presetAnswers = null;
    workerAt().answers.clear();
    await mic.startMic(makeCallbacks());
    expect(FakeWorker.instances.length).toBe(1);
    expect(workerAt().posted.filter((p) => p.type === 'load').length).toBe(2);
  });

  it('times out a silent worker and recovers', async () => {
    vi.useFakeTimers();
    FakeWorker.presetSilent = true;
    const { mic } = await setupMic();
    const pending = mic.startMic(makeCallbacks());
    // Attach the rejection handler before the fake timer fires, so the
    // rejection is never briefly unhandled.
    const settled = expect(pending).rejects.toThrow('sanoASR timed out');
    await vi.advanceTimersByTimeAsync(60_001); // LOAD_MS
    await settled;
    expect(workerAt().terminate).toHaveBeenCalled();
    expect(mic.micOn()).toBe(false);
  });

  it('reports "too short" transcriptions as still listening', async () => {
    const { mic } = await setupMic();
    const callbacks = makeCallbacks();
    await mic.startMic(callbacks);
    const worker = workerAt();
    worker.answers.set('finish', { error: 'audio too short' });
    await utter(nodeAt());
    await vi.waitFor(() => expect(callbacks.onState).toHaveBeenCalledWith('Listening'));
    expect(callbacks.onText).not.toHaveBeenCalled();
  });

  it('surfaces other transcription failures', async () => {
    const { mic } = await setupMic();
    const callbacks = makeCallbacks();
    await mic.startMic(callbacks);
    const worker = workerAt();
    worker.answers.set('finish', { error: 'boom' });
    await utter(nodeAt());
    await vi.waitFor(() => expect(callbacks.onState).toHaveBeenCalledWith('Could not transcribe: boom'));
  });

  it('worker.onerror resets the ear so the next start respawns', async () => {
    const { mic } = await setupMic();
    await mic.startMic(makeCallbacks());
    const first = workerAt();
    first.onerror?.({ message: 'worker died' } as ErrorEvent);
    expect(first.terminate).toHaveBeenCalled();
    await mic.startMic(makeCallbacks());
    expect(FakeWorker.instances.length).toBe(2);
  });
});

describe('startMic — session handling', () => {
  it('stops an existing session before starting a new one', async () => {
    const { mic } = await setupMic();
    await mic.startMic(makeCallbacks());
    const firstContext = contexts[0];
    await mic.startMic(makeCallbacks());
    expect(contexts.length).toBe(2);
    expect(firstContext?.close).toHaveBeenCalled();
    expect(mic.micOn()).toBe(true);
  });

  it('stopMic releases tracks, the worklet and the context', async () => {
    const { mic, track } = await setupMic();
    await mic.startMic(makeCallbacks());
    const node = nodeAt();
    const context = contexts[0];
    await mic.stopMic();
    expect(track.stop).toHaveBeenCalled();
    expect(node.port.postMessage).toHaveBeenCalledWith('stop');
    expect(context?.close).toHaveBeenCalled();
    expect(mic.micOn()).toBe(false);
    // A second stop with no session is a no-op.
    await expect(mic.stopMic()).resolves.toBeUndefined();
  });
});
