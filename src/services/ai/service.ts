// The ai service: owns the LLM, speech and microphone engines on the main
// thread and turns `ai.*` syscalls into pushes on the 'ai' topic
// (docs/INTEGRATION_PLAN.md §3). Every handle() resolves at once with
// `{ok: true}` — the 10 s gateway deadline never sees engine work — and the
// results stream back as `ai:push` bus events, which main.ts forwards to
// `kernel.push(pid, 'ai', payload)` for exactly the calling process.
//
// Plan rules implemented here:
//   - one generation at a time; a second ai.generate returns EBUSY,
//   - on process exit or kill: abort generation, stop speech, release the
//     mic, unload the model,
//   - nothing downloads or loads until ai.load / ai.listen is called,
//   - a hush word (or ai.hush) aborts generation and stops speech but leaves
//     the mic listening.

import type { EventBus } from '../../kernel/bus';
import { SyscallError } from '../../kernel/errors';
import type { CallContext, SystemService } from '../../kernel/services';
import type { AiChatMessage } from '../../kernel/syscalls';
import { LlmEngine, type GenerationDelta, type GenerationResult } from './llm';
import { SpeechController, type SpeakOptions } from './tts';
import { micOn, startMic, stopMic } from './mic';
import { findModel, messagesForModel, sampling, type GenerateParams } from './models';

/** How much of the model's context the completion may use (the rest is conversation). */
const COMPLETION_RESERVE = 512;

/** One push delivered to a process on the 'ai' topic (wire payload). */
export type AiPush =
  | { event: 'load.progress'; modelId: string; loaded: number; total: number }
  | { event: 'load.ready'; modelId: string }
  | { event: 'load.error'; modelId: string; message: string }
  | { event: 'gen.delta'; jobId: string; content?: string; reasoning?: string }
  | { event: 'gen.done'; jobId: string; content: string; reasoning: string; aborted: boolean }
  | { event: 'gen.error'; jobId: string; message: string }
  | { event: 'speech.start' }
  | { event: 'speech.end' }
  | { event: 'speech.error'; message: string }
  | { event: 'asr.state'; state: string }
  | { event: 'asr.level'; level: number }
  | { event: 'asr.text'; text: string }
  | { event: 'asr.hush' };

/** Live engine state, for the dev/test bridge and UI indicators. */
export interface AiState {
  /** A model is loaded and ready to generate. */
  modelLoaded: boolean;
  /** The catalog id of the loaded model, if any. */
  loadedModelId: string | null;
  /** A generation is in flight. */
  generating: boolean;
  /** Speech synthesis or playback is active (or in its quiet window). */
  speaking: boolean;
  /** A microphone session is running. */
  micOn: boolean;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Validate the ai.generate messages array into typed chat messages. */
function parseMessages(value: unknown): AiChatMessage[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new SyscallError('EINVAL', 'ai.generate requires a non-empty "messages" array');
  }
  const messages: AiChatMessage[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) {
      throw new SyscallError('EINVAL', 'ai.generate messages must be objects');
    }
    const { role, content } = entry as { role?: unknown; content?: unknown };
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      throw new SyscallError('EINVAL', `ai.generate: unknown message role "${String(role)}"`);
    }
    if (typeof content !== 'string') {
      throw new SyscallError('EINVAL', 'ai.generate: message content must be a string');
    }
    messages.push({ role, content });
  }
  return messages;
}

/** Pick the sampling knobs the caller passed, ignoring everything else. */
function parseParams(value: unknown): GenerateParams {
  const params: GenerateParams = {};
  if (typeof value !== 'object' || value === null) return params;
  const raw = value as Record<string, unknown>;
  const maxTokens = asOptionalNumber(raw['maxTokens']);
  if (maxTokens !== undefined) params.maxTokens = maxTokens;
  const temperature = asOptionalNumber(raw['temperature']);
  if (temperature !== undefined) params.temperature = temperature;
  const repeatPenalty = asOptionalNumber(raw['repeatPenalty']);
  if (repeatPenalty !== undefined) params.repeatPenalty = repeatPenalty;
  if (raw['thinking'] === true) params.thinking = true;
  return params;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AiService implements SystemService {
  private readonly bus: EventBus;
  private readonly llm = new LlmEngine();
  private readonly speech = new SpeechController();
  /** The generation in flight, if any (one at a time; plan §3). */
  private job: { pid: number; jobId: string } | null = null;
  /** Bumped by every ai.load so a superseded load stays quiet (llm.ts pattern). */
  private loadSeq = 0;

  constructor(options: { bus: EventBus }) {
    this.bus = options.bus;
    // Plan §3: on process exit or kill, abort generation, stop speech,
    // release the mic and unload the model.
    this.bus.subscribe('process:exited', () => {
      this.llm.cancel();
      this.job = null;
      this.speech.stop();
      void stopMic();
      void this.llm.unload();
    });
  }

  async handle(method: string, params: Record<string, unknown>, context?: CallContext): Promise<unknown> {
    if (context === undefined) {
      throw new SyscallError('EIO', 'the ai service needs a caller context to push results to');
    }
    switch (method) {
      case 'ai.load':
        return this.load(params, context);
      case 'ai.generate':
        return this.generate(params, context);
      case 'ai.cancel':
        return this.cancel(params);
      case 'ai.speak':
        return this.speak(params, context);
      case 'ai.hush':
        return this.hush();
      case 'ai.listen':
        return this.listen(params, context);
      default:
        // The gateway rejects unknown methods before dispatch; defensive.
        throw new SyscallError('EINVAL', `the ai service does not handle "${method}"`);
    }
  }

  /** Live engine state (bridge + Phase 4 UI indicators). */
  state(): AiState {
    return {
      modelLoaded: this.llm.isLoaded,
      loadedModelId: this.llm.loadedModel?.id ?? null,
      generating: this.llm.isGenerating,
      speaking: this.speech.isSpeaking() || this.speech.isBusy(),
      micOn: micOn(),
    };
  }

  /** ai.load {modelId} — download/read the GGUF and initialise the engine. */
  private load(params: Record<string, unknown>, context: CallContext): unknown {
    const modelId = asText(params['modelId']);
    const model = findModel(modelId);
    if (model === undefined) {
      throw new SyscallError('EINVAL', `unknown model "${modelId}" — see the catalog in models.ts`);
    }
    const pid = context.pid;
    const myLoad = ++this.loadSeq;
    void this.llm
      .load(model, (progress) => {
        if (myLoad !== this.loadSeq) return;
        this.push(pid, { event: 'load.progress', modelId, loaded: progress.loaded, total: progress.total });
      })
      .then(() => {
        // A superseded load resolves quietly (llm.ts); only the latest one reports.
        if (myLoad !== this.loadSeq) return;
        this.push(pid, { event: 'load.ready', modelId });
      })
      .catch((error: unknown) => {
        if (myLoad !== this.loadSeq) return;
        this.push(pid, { event: 'load.error', modelId, message: messageOf(error) });
      });
    return { ok: true };
  }

  /** ai.generate {jobId, messages, params?} — stream one chat completion. */
  private generate(params: Record<string, unknown>, context: CallContext): unknown {
    const jobId = asText(params['jobId']);
    if (jobId === '') throw new SyscallError('EINVAL', 'ai.generate requires a "jobId"');
    const messages = parseMessages(params['messages']);
    const samplingParams = parseParams(params['params']);
    if (this.llm.isGenerating) {
      throw new SyscallError('EBUSY', 'a generation is already in flight — cancel it first');
    }
    const model = this.llm.loadedModel;
    if (model === null) {
      throw new SyscallError('EINVAL', 'no model is loaded — call ai.load first');
    }
    const fitted = messagesForModel(messages, model, COMPLETION_RESERVE);
    const settings = sampling(model, samplingParams);
    const pid = context.pid;
    const job: { pid: number; jobId: string } = { pid, jobId };
    this.job = job;
    void this.llm
      .generate({
        messages: fitted.payload,
        settings,
        onDelta: (delta: GenerationDelta) => {
          // Deltas from a cancelled/replaced run die here.
          if (this.job !== job) return;
          this.push(pid, { event: 'gen.delta', jobId, ...delta });
        },
      })
      .then((result: GenerationResult) => {
        if (this.job !== job) return;
        this.job = null;
        this.push(pid, {
          event: 'gen.done',
          jobId,
          content: result.content,
          reasoning: result.reasoning,
          aborted: result.aborted,
        });
      })
      .catch((error: unknown) => {
        if (this.job !== job) return;
        this.job = null;
        this.push(pid, { event: 'gen.error', jobId, message: messageOf(error) });
      });
    return { ok: true };
  }

  /**
   * ai.cancel {jobId} — abort the in-flight generation, if it is still the
   * one this job names. The aborted run resolves through llm.generate as
   * `{aborted: true}`, so the `gen.done {aborted}` push comes from there.
   * A stale or unknown jobId is a no-op (nothing of ours to cancel).
   */
  private cancel(params: Record<string, unknown>): unknown {
    const jobId = asText(params['jobId']);
    const job = this.job;
    if (job !== null && job.jobId === jobId) {
      this.llm.cancel();
    }
    return { ok: true };
  }

  /** ai.speak {text, voice?, speed?} — queue the text and synthesize it. */
  private speak(params: Record<string, unknown>, context: CallContext): unknown {
    const text = asText(params['text']);
    if (text.trim() === '') throw new SyscallError('EINVAL', 'ai.speak requires non-empty "text"');
    const options: SpeakOptions = {};
    const voice = params['voice'];
    if (typeof voice === 'string' && voice !== '') options.voice = voice;
    const speed = asOptionalNumber(params['speed']);
    if (speed !== undefined) options.speed = speed;
    const pid = context.pid;
    this.push(pid, { event: 'speech.start' });
    void this.speech
      .speak(text, options)
      .then(() => {
        // A cancelled run resolves quietly — it still ended, so the app is told.
        this.push(pid, { event: 'speech.end' });
      })
      .catch((error: unknown) => {
        this.push(pid, { event: 'speech.error', message: messageOf(error) });
      });
    return { ok: true };
  }

  /** ai.hush — stop making noise; the mic keeps listening for the next turn. */
  private hush(): unknown {
    this.llm.cancel();
    this.speech.stop();
    return { ok: true };
  }

  /** ai.listen {on, deviceId?} — start or stop the microphone session. */
  private listen(params: Record<string, unknown>, context: CallContext): unknown {
    const on = params['on'];
    if (typeof on !== 'boolean') {
      throw new SyscallError('EINVAL', 'ai.listen requires a boolean "on"');
    }
    if (!on) {
      void stopMic();
      return { ok: true };
    }
    const deviceId = asText(params['deviceId']);
    const pid = context.pid;
    let lastMicLevelAt = 0;
    void startMic({
      ...(deviceId !== '' && { deviceId }),
      // Mic gating (mic.ts): drop chunks while the model is loading, a
      // generation is running, or speech owns the room (quiet window
      // included). Hush words are still accepted while speaking.
      isBusy: () => !this.llm.isLoaded || this.llm.isGenerating || this.speech.isBusy(),
      isSpeaking: () => this.llm.isGenerating || this.speech.isSpeaking(),
      onText: (text) => this.push(pid, { event: 'asr.text', text }),
      onHush: () => {
        this.hush();
        this.push(pid, { event: 'asr.hush' });
      },
      // Levels feed the assistant's mic meter (plan §4.5), throttled so the
      // push channel stays quiet; not part of the wire surface beyond that.
      onLevel: (level) => {
        const now = performance.now();
        if (now - lastMicLevelAt < 100) return;
        lastMicLevelAt = now;
        // RMS of speech is well below 1; scale so a normal voice fills the meter.
        this.push(pid, { event: 'asr.level', level: Math.min(1, level * 4) });
      },
      onState: (state) => this.push(pid, { event: 'asr.state', state }),
    }).catch((error: unknown) => {
      this.push(pid, { event: 'asr.state', state: `Could not start the microphone: ${messageOf(error)}` });
    });
    return { ok: true };
  }

  private push(pid: number, payload: AiPush): void {
    this.bus.emit('ai:push', { pid, payload });
  }
}
