// Hands-free microphone input for the ai service: sanoASR transcribes mic
// audio into text, with a simple energy gate for turn taking. Ported from the
// upstream LLM app's mic.js (kept behaviour-identical; only the module layout
// and typing changed). The capture worklet and the ASR worker are vendored
// under src/vendor/sanoasr and public/vendor/sanoasr respectively.
//
// The worker spawn must stay in Vite's static-literal shape — Vite scans for
// `new Worker(new URL(...), { type: 'module' })` and bundles the worker as
// its own chunk (same rule as the app registry's worker URLs).

const MANIFEST_URL = '/models/asr/models.json';
const WORKLET_URL = '/vendor/sanoasr/capture-worklet.js';

/** Options for starting the microphone. Every callback is optional. */
export interface MicCallbacks {
  /** The device id to capture from (exact). Omit for the system default. */
  deviceId?: string;
  /** True while the mic is busy for other reasons (LLM loading, speech, quiet window). */
  isBusy(): boolean;
  /** True while the assistant is speaking or generating. */
  isSpeaking(): boolean;
  /** A cleaned transcript that should be sent to the LLM. */
  onText(text: string): void;
  /** The user said a hush word; stop generation and speech. */
  onHush(): void;
  /** Live mic level (RMS), for meters. */
  onLevel(level: number): void;
  /** Human-readable state for the UI ("Listening", "Transcribing…", ...). */
  onState(state: string): void;
}

/**
 * One live capture session: AudioContext, mic stream, the capture worklet
 * node, and a muted gain node that keeps the worklet graph alive.
 */
interface MicSession {
  context: AudioContext;
  stream: MediaStream;
  node: AudioWorkletNode;
  mute: GainNode;
}

let worker: Worker | null = null;
let seq = 0;
let ready = false;
let session: MicSession | null = null;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

const RPC_MS = 20_000;
const LOAD_MS = 60_000;

function resetEar(error: Error): void {
  ready = false;
  if (worker) {
    worker.terminate();
    worker = null;
  }
  for (const item of pending.values()) item.reject(error);
  pending.clear();
}

function rpc(type: string, data: Record<string, unknown> = {}, transfer: ArrayBufferLike[] = []): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      resetEar(new Error('sanoASR timed out'));
      reject(new Error('sanoASR timed out'));
    }, type === 'load' ? LOAD_MS : RPC_MS);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    worker!.postMessage({ id, type, ...data }, transfer);
  });
}

function cleanTranscript(raw: string): string {
  let text = String(raw || '').trim();
  if (!text) return '';
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (letters && letters === letters.toUpperCase()) {
    text = text.toLowerCase().replace(/\bi\b/g, 'I');
  }
  if (/^[a-z]/.test(text)) text = text.charAt(0).toUpperCase() + text.slice(1);
  if (!/[.!?…]$/u.test(text)) text += '.';
  return text;
}

function hushWords(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the transcript is a command to stop talking. */
export function isHushCommand(raw: string): boolean {
  const words = hushWords(raw);
  if (!words) return false;
  return /^(please |ok |okay )?(shush+|shh+|hush|quiet|silence|stop talking|stop speaking|stop it|be quiet|shut up|enough|that s enough|thats enough)( please)?$/.test(words);
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

/** Measure the peak RMS level of one device for 350 ms. */
async function measureMic(deviceId: string): Promise<number> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      deviceId: { exact: deviceId },
    },
  });
  const context = new AudioContext();
  try {
    await context.resume();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const started = performance.now();
    let peak = 0;
    while (performance.now() - started < 350) {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      peak = Math.max(peak, Math.sqrt(sum / samples.length));
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return peak;
  } finally {
    stopStream(stream);
    await context.close();
  }
}

const ALIAS_IDS = new Set(['default', 'communications']);
const LIVE_FLOOR = 0.0008;

/**
 * Pick the microphone to use: a concrete (non-alias) id wins outright;
 * otherwise measure every non-alias input and take the loudest one.
 */
export async function chooseActiveMic(preferredId: string): Promise<string> {
  if (preferredId && !ALIAS_IDS.has(preferredId)) return preferredId;
  const warm = await navigator.mediaDevices.getUserMedia({ audio: true });
  stopStream(warm);
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (device) => device.kind === 'audioinput' && device.deviceId && !ALIAS_IDS.has(device.deviceId),
  );
  if (devices.length <= 1) return devices[0]?.deviceId || preferredId || '';
  let bestId = '';
  let bestLevel = 0;
  for (const device of devices) {
    try {
      const level = await measureMic(device.deviceId);
      if (level > bestLevel) {
        bestLevel = level;
        bestId = device.deviceId;
      }
    } catch { /* Skip a busy or blocked input */ }
  }
  return bestLevel >= LIVE_FLOOR ? bestId : preferredId || '';
}

/** Resolve the device id an audio track actually came from. */
export function activeMicId(track: MediaStreamTrack | null | undefined, devices: MediaDeviceInfo[] = []): string {
  const settings = track?.getSettings?.() || {};
  if (settings.deviceId && !ALIAS_IDS.has(settings.deviceId)) return settings.deviceId;
  const label = track?.label || '';
  const match = devices.find((device) => device.label && label && (device.label === label || label.includes(device.label) || device.label.includes(label)));
  return match?.deviceId || settings.deviceId || '';
}

/** Stop the current mic session and release every resource it holds. */
export async function stopMic(): Promise<void> {
  const current = session;
  session = null;
  if (!current) return;
  current.stream.getTracks().forEach((track) => track.stop());
  current.node?.port.postMessage('stop');
  await current.context.close();
}

/** True while a mic session is running. */
export function micOn(): boolean {
  return session !== null;
}

/**
 * Start capturing: resume the audio context (needs a user gesture), ask for
 * the mic, load the ASR worker, attach the worklet, and stream 16 kHz mono
 * PCM into it. Resolves with the audio track. Rejects when the mic or the
 * model fails; the caller surfaces it as a push.
 */
export async function startMic(callbacks: MicCallbacks): Promise<MediaStreamTrack> {
  if (session) await stopMic();
  const context = new AudioContext();
  let stream: MediaStream | null = null;
  try {
    await context.resume();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(callbacks.deviceId && { deviceId: { exact: callbacks.deviceId } }),
      },
    });
    callbacks.onState('Loading sanoASR…');
    await loadEar(callbacks.onState);
    await context.audioWorklet.addModule(WORKLET_URL);
    const node = new AudioWorkletNode(context, 'sanoasr-capture', { outputChannelCount: [1] });
    const mute = context.createGain();
    mute.gain.value = 0;
    const current: MicSession = (session = { context, stream, node, mute });
    let noise = 0.003;
    let heard: Float32Array[] = [];
    let before: Float32Array[] = [];
    let quiet = 0;
    let working = false;
    node.port.onmessage = async ({ data }: MessageEvent<{ pcm?: Float32Array }>) => {
      const pcm = data.pcm;
      if (!pcm || session !== current) return;
      const level = Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length);
      callbacks.onLevel(level);
      const speaking = Boolean(callbacks.isSpeaking?.());
      // While a reply is running, keep listening so a hush can stop generation and speech.
      if (working || (callbacks.isBusy() && !speaking)) {
        heard = [];
        before = [];
        return;
      }
      const loud = level > Math.max(0.004, noise * 2.5);
      if (!heard.length) {
        if (!loud) {
          noise = 0.9 * noise + 0.1 * level;
          before = [...before, pcm].slice(-2);
          return;
        }
        heard = [...before, pcm];
        quiet = 0;
        callbacks.onState('Hearing you…');
        return;
      }
      heard.push(pcm);
      quiet = loud ? 0 : quiet + 1;
      if (quiet < 3 && heard.length < 90) return;
      const chunks = heard;
      heard = [];
      before = [];
      working = true;
      try {
        callbacks.onState('Transcribing…');
        await rpc('begin');
        for (const chunk of chunks) await rpc('audio', { pcm: chunk }, [chunk.buffer]);
        const raw = (await rpc('finish') as { secondPass?: string }).secondPass ?? '';
        const hush = isHushCommand(raw);
        const talking = Boolean(callbacks.isSpeaking?.());
        if (session === current) callbacks.onState(talking && !hush ? 'Speaking…' : 'Listening');
        if (hush && session === current) callbacks.onHush?.();
        else if (!talking) {
          const text = cleanTranscript(raw);
          if (text && session === current) callbacks.onText(text);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const short = /too short/i.test(message);
        if (session === current) callbacks.onState(short ? 'Listening' : `Could not transcribe: ${message}`);
      }
      working = false;
    };
    context.createMediaStreamSource(stream).connect(node);
    node.connect(mute);
    mute.connect(context.destination);
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('Microphone stream has no audio track');
    return track;
  } catch (error) {
    session = null;
    stopStream(stream);
    await context.close();
    throw error;
  }
}

/**
 * Spawn or reuse the sanoASR worker and load the 5M model. Status messages
 * from the worker (download/verify progress) flow into `onState`.
 */
async function loadEar(onState: (state: string) => void): Promise<void> {
  if (ready) return;
  if (!worker) {
    worker = new Worker(new URL('../../vendor/sanoasr/worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<{ event?: string; message?: string; id?: number; error?: string; result?: unknown }>) => {
      if (data?.event === 'status' && data.message) {
        onState(data.message);
        return;
      }
      const id = data.id;
      const item = id === undefined ? undefined : pending.get(id);
      if (!item) return;
      pending.delete(id!);
      if (data.error) {
        item.reject(new Error(data.error));
      } else {
        item.resolve(data.result);
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      resetEar(new Error(event.message || 'sanoASR worker failed'));
    };
  }
  const manifest = (await fetch(MANIFEST_URL).then((r) => r.json())) as { models?: Array<{ id: string } & Record<string, unknown>> };
  const models = manifest.models ?? [];
  const model = models.find((entry) => entry.id === 'sanoasr-5m');
  if (!model) throw new Error('sanoASR-5M is missing from models.json');
  // loadVerified() resolves the manifest-relative model url with `new
  // URL(model.url, manifestURL)`, which needs an absolute base — a relative
  // base throws "Invalid base URL" inside the worker.
  const manifestURL = new URL(MANIFEST_URL, location.href).href;
  await rpc('load', { model, manifestURL });
  ready = true;
}
