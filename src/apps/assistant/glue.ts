// Assistant UI glue (main thread). Renders the transcript, input, mic
// button + level meter, model picker (with the one-time download consent,
// plan §4.4), settings panel, chat list, the §4.3 confirmation panel and a
// running action log. All intelligence lives in the worker; this file only
// renders state it receives over the assistant protocol and pushes user
// intent back ('ui' topic). It never loads a model or opens the mic by
// itself — restored windows stay silent until the user acts (plan §4.5).

import type { Kernel } from '../../kernel/kernel';
import type { AppWindow } from '../../ui/window';
import { MODELS, findModel } from '../../services/ai/models';
import { DEFAULT_SETTINGS, type AssistantSettings } from './store';
import type { AssistantStatus, ChatSummary } from './protocol';

export interface AssistantGlueOptions {
  /** The assistant worker's pid; user input is pushed back to it. */
  pid: number;
  /** The window the glue renders into. */
  window: AppWindow;
  /** The kernel, used to push messages to the worker. */
  kernel: Kernel;
  /**
   * Fires whenever the worker's mic state changes (taskbar button mirror,
   * plan §4.5).
   */
  onMicChange?: (on: boolean) => void;
  /**
   * The worker forwards `agent-tetris` payloads here (they arrive at the
   * assistant's glue because the agent posts from its own pid); main.ts
   * routes them to the TetrisGlue's host bridge.
   */
  onTetrisCommand?: (command: string, mode?: string) => void;
}

/** How long a toast stays up, in ms. */
const TOAST_MS = 6000;
/** Action log lines kept. */
const LOG_CAP = 100;

export class AssistantGlue {
  private readonly pid: number;
  private readonly kernel: Kernel;
  private readonly onMicChange: ((on: boolean) => void) | undefined;
  private readonly onTetrisCommand: ((command: string, mode?: string) => void) | undefined;
  /** Last mic state seen from the worker; null until the first status. */
  private lastMicOn: boolean | null = null;

  private readonly chip: HTMLElement;
  private readonly modelSelect: HTMLSelectElement;
  private readonly loadButton: HTMLButtonElement;
  private readonly progressWrap: HTMLElement;
  private readonly progressBar: HTMLElement;
  private readonly progressLabel: HTMLElement;
  private readonly transcript: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly confirmPanel: HTMLElement;
  private readonly confirmAction: HTMLElement;
  private readonly confirmWarning: HTMLElement;
  private readonly logList: HTMLUListElement;
  private readonly micButton: HTMLButtonElement;
  private readonly micStateLabel: HTMLElement;
  private readonly meterFill: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly stopButton: HTMLButtonElement;
  private readonly settingsPanel: HTMLElement;
  private readonly chatPanel: HTMLElement;
  private readonly chatList: HTMLElement;
  private readonly toastEl: HTMLElement;
  private readonly consentOverlay: HTMLElement;

  // Settings-panel controls.
  private readonly speakCheckbox: HTMLInputElement;
  private readonly voiceSelect: HTMLSelectElement;
  private readonly speedRange: HTMLInputElement;
  private readonly speedLabel: HTMLElement;
  private readonly deviceSelect: HTMLSelectElement;
  private readonly tempInput: HTMLInputElement;
  private readonly maxTokensInput: HTMLInputElement;
  private readonly promptInput: HTMLTextAreaElement;

  private settings: AssistantSettings = { ...DEFAULT_SETTINGS };
  private status: AssistantStatus = {
    modelLoaded: false,
    modelId: null,
    busy: false,
    micOn: false,
    micState: null,
    speaking: false,
    error: null,
  };
  private chats: ChatSummary[] = [];
  private chatId: string | null = null;
  /** The streaming assistant bubble, while gen.delta text arrives. */
  private streamingEl: HTMLElement | null = null;
  private streamingText = '';
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private loadingSeen = false;
  private devicesLoaded = false;

  constructor(options: AssistantGlueOptions) {
    this.pid = options.pid;
    this.kernel = options.kernel;
    this.onMicChange = options.onMicChange;
    this.onTetrisCommand = options.onTetrisCommand;

    const root = document.createElement('div');
    root.className = 'nova-assistant';

    // ---- header: model chip, picker, load, settings/chats/new-chat buttons
    const head = document.createElement('div');
    head.className = 'nova-assist-head';
    this.chip = document.createElement('span');
    this.chip.className = 'nova-assist-chip';
    this.chip.textContent = 'No model — typed commands still work';
    this.modelSelect = document.createElement('select');
    this.modelSelect.className = 'nova-assist-model';
    this.modelSelect.setAttribute('aria-label', 'Model');
    for (const model of MODELS) {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = `${model.name} (~${Math.round(model.ramMb)} MB RAM)`;
      this.modelSelect.append(option);
    }
    this.loadButton = document.createElement('button');
    this.loadButton.type = 'button';
    this.loadButton.className = 'nova-assist-load';
    this.loadButton.textContent = 'Load';
    this.loadButton.addEventListener('click', () => this.requestLoad());
    const settingsButton = this.headButton('Settings', 'nova-assist-settings', () => this.togglePanel(this.settingsPanel));
    const chatsButton = this.headButton('Chats', 'nova-assist-chats-btn', () => this.togglePanel(this.chatPanel));
    const newButton = this.headButton('New chat', 'nova-assist-new', () => this.push({ kind: 'chat-new' }));
    head.append(this.chip, this.modelSelect, this.loadButton, settingsButton, chatsButton, newButton);

    // ---- download progress (hidden except while a model loads)
    this.progressWrap = document.createElement('div');
    this.progressWrap.className = 'nova-assist-progress';
    this.progressWrap.hidden = true;
    this.progressBar = document.createElement('div');
    this.progressBar.className = 'nova-assist-progress-bar';
    this.progressLabel = document.createElement('span');
    this.progressLabel.className = 'nova-assist-progress-label';
    this.progressWrap.append(this.progressBar, this.progressLabel);

    // ---- chat list panel (hidden)
    this.chatPanel = document.createElement('div');
    this.chatPanel.className = 'nova-assist-panel';
    this.chatPanel.hidden = true;
    this.chatList = document.createElement('div');
    this.chatList.className = 'nova-assist-chatlist';
    this.chatPanel.append(this.chatList);

    // ---- settings panel (hidden)
    this.settingsPanel = document.createElement('div');
    this.settingsPanel.className = 'nova-assist-panel';
    this.settingsPanel.hidden = true;
    const speakRow = document.createElement('label');
    speakRow.className = 'nova-assist-setting';
    this.speakCheckbox = document.createElement('input');
    this.speakCheckbox.type = 'checkbox';
    this.speakCheckbox.checked = this.settings.speakReplies;
    this.speakCheckbox.addEventListener('change', () => {
      this.patchSettings({ speakReplies: this.speakCheckbox.checked });
    });
    speakRow.append(this.speakCheckbox, document.createTextNode('Speak replies aloud'));
    const voiceRow = document.createElement('label');
    voiceRow.className = 'nova-assist-setting';
    this.voiceSelect = document.createElement('select');
    this.voiceSelect.className = 'nova-assist-voice';
    this.voiceSelect.setAttribute('aria-label', 'Voice');
    this.voiceSelect.addEventListener('change', () => {
      this.patchSettings({ voice: this.voiceSelect.value === '' ? null : this.voiceSelect.value });
    });
    voiceRow.append(document.createTextNode('Voice'), this.voiceSelect);
    const speedRow = document.createElement('label');
    speedRow.className = 'nova-assist-setting';
    this.speedRange = document.createElement('input');
    this.speedRange.type = 'range';
    this.speedRange.min = '0.5';
    this.speedRange.max = '2';
    this.speedRange.step = '0.05';
    this.speedRange.value = String(this.settings.speed);
    this.speedLabel = document.createElement('span');
    this.speedLabel.textContent = `${this.settings.speed.toFixed(2)}×`;
    this.speedRange.addEventListener('input', () => {
      this.speedLabel.textContent = `${Number(this.speedRange.value).toFixed(2)}×`;
    });
    this.speedRange.addEventListener('change', () => {
      this.patchSettings({ speed: Number(this.speedRange.value) });
    });
    speedRow.append(document.createTextNode('Speed'), this.speedRange, this.speedLabel);
    const deviceRow = document.createElement('label');
    deviceRow.className = 'nova-assist-setting';
    this.deviceSelect = document.createElement('select');
    this.deviceSelect.className = 'nova-assist-device';
    this.deviceSelect.setAttribute('aria-label', 'Microphone');
    this.deviceSelect.addEventListener('change', () => {
      this.patchSettings({ micDeviceId: this.deviceSelect.value });
    });
    deviceRow.append(document.createTextNode('Microphone'), this.deviceSelect);
    const tempRow = document.createElement('label');
    tempRow.className = 'nova-assist-setting';
    this.tempInput = document.createElement('input');
    this.tempInput.type = 'number';
    this.tempInput.min = '0';
    this.tempInput.max = '2';
    this.tempInput.step = '0.1';
    this.tempInput.placeholder = '0.1 (default)';
    this.tempInput.setAttribute('aria-label', 'Temperature');
    this.tempInput.addEventListener('change', () => {
      const value = this.tempInput.valueAsNumber;
      this.patchSettings({ temperature: Number.isNaN(value) ? null : value });
    });
    tempRow.append(document.createTextNode('Temperature'), this.tempInput);
    const maxRow = document.createElement('label');
    maxRow.className = 'nova-assist-setting';
    this.maxTokensInput = document.createElement('input');
    this.maxTokensInput.type = 'number';
    this.maxTokensInput.min = '16';
    this.maxTokensInput.max = '8192';
    this.maxTokensInput.step = '16';
    this.maxTokensInput.placeholder = 'model default';
    this.maxTokensInput.setAttribute('aria-label', 'Max tokens');
    this.maxTokensInput.addEventListener('change', () => {
      this.patchSettings({ maxTokens: Number.isNaN(this.maxTokensInput.valueAsNumber) ? null : this.maxTokensInput.valueAsNumber });
    });
    maxRow.append(document.createTextNode('Max tokens'), this.maxTokensInput);
    const promptRow = document.createElement('label');
    promptRow.className = 'nova-assist-setting nova-assist-setting-wide';
    this.promptInput = document.createElement('textarea');
    this.promptInput.rows = 3;
    this.promptInput.placeholder = 'Agent default — Nova, the assistant of NovaOS…';
    this.promptInput.setAttribute('aria-label', 'System prompt');
    this.promptInput.addEventListener('change', () => {
      this.patchSettings({ systemPrompt: this.promptInput.value.trim() === '' ? null : this.promptInput.value });
    });
    promptRow.append(document.createTextNode('System prompt'), this.promptInput);
    this.settingsPanel.append(speakRow, voiceRow, speedRow, deviceRow, tempRow, maxRow, promptRow);
    this.refreshVoices();
    if ('onvoiceschanged' in speechSynthesis) {
      speechSynthesis.addEventListener('voiceschanged', () => this.refreshVoices());
    }

    // ---- transcript
    this.transcript = document.createElement('div');
    this.transcript.className = 'nova-assist-transcript';
    this.transcript.setAttribute('aria-live', 'polite');
    this.hint = document.createElement('p');
    this.hint.className = 'nova-assist-hint';
    this.hint.textContent = 'Ask Nova to open apps, take notes, snap windows or answer questions. Typed commands work without any model.';
    this.transcript.append(this.hint);

    // ---- confirmation panel (plan §4.3; hidden unless a question is pending)
    this.confirmPanel = document.createElement('div');
    this.confirmPanel.className = 'nova-assist-confirm';
    this.confirmPanel.hidden = true;
    this.confirmAction = document.createElement('p');
    this.confirmAction.className = 'nova-assist-confirm-action';
    this.confirmWarning = document.createElement('p');
    this.confirmWarning.className = 'nova-assist-confirm-warning';
    this.confirmWarning.hidden = true;
    const confirmRow = document.createElement('div');
    confirmRow.className = 'nova-assist-confirm-row';
    const yesButton = document.createElement('button');
    yesButton.type = 'button';
    yesButton.textContent = 'Confirm';
    yesButton.addEventListener('click', () => this.push({ kind: 'confirm', approve: true }));
    const noButton = document.createElement('button');
    noButton.type = 'button';
    noButton.textContent = 'Cancel';
    noButton.addEventListener('click', () => this.push({ kind: 'confirm', approve: false }));
    confirmRow.append(yesButton, noButton);
    this.confirmPanel.append(this.confirmAction, this.confirmWarning, confirmRow);

    // ---- action log (collapsed by default)
    const log = document.createElement('details');
    log.className = 'nova-assist-log';
    const logSummary = document.createElement('summary');
    logSummary.textContent = 'Actions';
    this.logList = document.createElement('ul');
    log.append(logSummary, this.logList);

    // ---- input row: mic + meter, text input, send/stop
    const inputRow = document.createElement('div');
    inputRow.className = 'nova-assist-inputrow';
    this.micButton = document.createElement('button');
    this.micButton.type = 'button';
    this.micButton.className = 'nova-assist-mic';
    this.micButton.setAttribute('aria-label', 'Toggle microphone');
    this.micButton.setAttribute('aria-pressed', 'false');
    this.micButton.textContent = '🎙';
    this.micButton.addEventListener('click', () => this.push({ kind: 'mic', on: !this.status.micOn }));
    const meterWrap = document.createElement('span');
    meterWrap.className = 'nova-assist-meter';
    meterWrap.setAttribute('aria-hidden', 'true');
    this.meterFill = document.createElement('i');
    meterWrap.append(this.meterFill);
    this.micStateLabel = document.createElement('span');
    this.micStateLabel.className = 'nova-assist-micstate';
    this.input = document.createElement('input');
    this.input.type = 'text';
    this.input.className = 'nova-assist-input';
    this.input.placeholder = 'Tell Nova…';
    this.input.setAttribute('aria-label', 'Message Nova');
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.send();
      }
    });
    this.sendButton = document.createElement('button');
    this.sendButton.type = 'button';
    this.sendButton.className = 'nova-assist-send';
    this.sendButton.textContent = 'Send';
    this.sendButton.addEventListener('click', () => this.send());
    this.stopButton = document.createElement('button');
    this.stopButton.type = 'button';
    this.stopButton.className = 'nova-assist-stop';
    this.stopButton.textContent = 'Stop';
    this.stopButton.hidden = true;
    this.stopButton.addEventListener('click', () => this.push({ kind: 'stop' }));
    inputRow.append(this.micButton, meterWrap, this.micStateLabel, this.input, this.sendButton, this.stopButton);

    // ---- toast + consent overlay
    this.toastEl = document.createElement('div');
    this.toastEl.className = 'nova-assist-toast';
    this.toastEl.hidden = true;
    this.toastEl.setAttribute('role', 'status');
    this.consentOverlay = document.createElement('div');
    this.consentOverlay.className = 'nova-assist-consent';
    this.consentOverlay.hidden = true;
    const consentText = document.createElement('p');
    consentText.className = 'nova-assist-consent-text';
    consentText.textContent =
      'This model is not bundled with NovaOS. It downloads from Hugging Face on first use and stays cached in your browser afterwards. Proceed?';
    const consentRow = document.createElement('div');
    consentRow.className = 'nova-assist-consent-row';
    const consentYes = document.createElement('button');
    consentYes.type = 'button';
    consentYes.textContent = 'Download & load';
    consentYes.addEventListener('click', () => {
      this.consentOverlay.hidden = true;
      this.patchSettings({ downloadConsent: true });
      this.pushLoad();
    });
    const consentNo = document.createElement('button');
    consentNo.type = 'button';
    consentNo.textContent = 'Not now';
    consentNo.addEventListener('click', () => {
      this.consentOverlay.hidden = true;
    });
    consentRow.append(consentYes, consentNo);
    this.consentOverlay.append(consentText, consentRow);

    root.append(head, this.progressWrap, this.chatPanel, this.settingsPanel, this.transcript, this.confirmPanel, log, inputRow, this.toastEl, this.consentOverlay);
    options.window.body.append(root);
  }

  // ------------------------------------------------------------- AppGlue

  /** Worker → glue messages (app payload). */
  handle(payload: unknown): void {
    if (typeof payload !== 'object' || payload === null) return;
    const message = payload as { type?: unknown } & Record<string, unknown>;
    switch (message['type']) {
      case 'status': {
        const next = message['status'];
        if (typeof next === 'object' && next !== null) {
          this.status = next as AssistantStatus;
          // Track "a load is in flight" from the status itself: ready or an
          // error ends it; a non-null modelId that is not loaded yet starts it.
          if (this.status.modelLoaded || this.status.error !== null) this.loadingSeen = false;
          else if (this.status.modelId !== null) this.loadingSeen = true;
          if (this.lastMicOn === null || this.status.micOn !== this.lastMicOn) {
            this.lastMicOn = this.status.micOn;
            this.onMicChange?.(this.status.micOn);
          }
          this.renderStatus();
        }
        return;
      }
      case 'load-progress': {
        const { modelId, loaded, total } = message;
        if (typeof modelId === 'string' && typeof loaded === 'number' && typeof total === 'number' && total > 0) {
          this.loadingSeen = true;
          this.progressWrap.hidden = false;
          this.progressBar.style.width = `${Math.min(100, Math.round((loaded / total) * 100))}%`;
          this.progressLabel.textContent = `Loading ${findModel(modelId)?.name ?? modelId} — ${Math.round((loaded / total) * 100)}%`;
        }
        return;
      }
      case 'chat': {
        this.chatId = typeof message['chatId'] === 'string' ? message['chatId'] : null;
        this.streamingEl = null;
        this.streamingText = '';
        const messages = Array.isArray(message['messages']) ? (message['messages'] as { role?: unknown; text?: unknown }[]) : [];
        this.renderTranscript(messages);
        return;
      }
      case 'chats': {
        this.chats = Array.isArray(message['chats']) ? (message['chats'] as ChatSummary[]) : [];
        this.renderChatList();
        return;
      }
      case 'delta': {
        if (typeof message['text'] === 'string' && message['text'] !== '') {
          this.appendDelta(message['text']);
        }
        return;
      }
      case 'confirm': {
        const request = message['request'];
        if (typeof request === 'object' && request !== null) {
          const { action, warning } = request as { action?: unknown; warning?: unknown };
          this.confirmAction.textContent = typeof action === 'string' ? action : 'Confirm this action?';
          this.confirmWarning.textContent = typeof warning === 'string' ? warning : '';
          this.confirmWarning.hidden = typeof warning !== 'string';
          this.confirmPanel.hidden = false;
        }
        return;
      }
      case 'confirm-resolved': {
        this.confirmPanel.hidden = true;
        return;
      }
      case 'settings': {
        const next = message['settings'];
        if (typeof next === 'object' && next !== null) {
          this.settings = next as AssistantSettings;
          this.applySettings();
        }
        return;
      }
      case 'action': {
        if (typeof message['line'] === 'string') this.appendLog(message['line']);
        return;
      }
      case 'mic-level': {
        const level = message['level'];
        if (typeof level === 'number' && Number.isFinite(level)) {
          this.meterFill.style.width = `${Math.round(Math.min(1, Math.max(0, level)) * 100)}%`;
        }
        return;
      }
      case 'toast': {
        if (typeof message['message'] === 'string') {
          this.showToast(message['message'], message['level'] === 'error' ? 'error' : 'info');
        }
        return;
      }
      case 'agent-tetris': {
        // The agent posts these from its own pid, so they land here; the
        // host bridge lives in the Tetris window's glue (main.ts routes).
        const command = message['command'];
        if (typeof command === 'string' && command !== '') {
          const mode = typeof message['mode'] === 'string' ? message['mode'] : undefined;
          this.onTetrisCommand?.(command, mode);
        }
        return;
      }
      default:
        return;
    }
  }

  // ---------------------------------------------------------------- rendering

  private headButton(text: string, className: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    button.addEventListener('click', onClick);
    return button;
  }

  private push(message: Record<string, unknown>): void {
    this.kernel.push(this.pid, 'ui', message);
  }

  private patchSettings(patch: Partial<AssistantSettings>): void {
    this.push({ kind: 'settings', patch });
  }

  private togglePanel(panel: HTMLElement): void {
    panel.hidden = !panel.hidden;
    if (!panel.hidden && panel === this.settingsPanel && !this.devicesLoaded) {
      this.devicesLoaded = true;
      void this.loadDevices();
    }
  }

  private renderStatus(): void {
    const model = this.status.modelId !== null ? findModel(this.status.modelId) : undefined;
    if (this.status.modelLoaded && model !== undefined) {
      this.chip.textContent = `${model.name} ready`;
      this.chip.dataset.state = 'ready';
    } else if (this.loadingSeen && this.status.modelId !== null) {
      this.chip.textContent = `Loading ${model?.name ?? this.status.modelId}…`;
      this.chip.dataset.state = 'loading';
    } else {
      this.chip.textContent = this.status.modelLoaded ? 'Model ready' : 'No model — typed commands still work';
      this.chip.dataset.state = this.status.modelLoaded ? 'ready' : 'idle';
    }
    if (this.status.modelLoaded || this.status.error !== null) {
      this.progressWrap.hidden = true;
    }
    this.loadButton.disabled = this.loadingSeen && !this.status.modelLoaded;
    this.loadButton.textContent = this.loadButton.disabled ? 'Loading…' : 'Load';
    // Mic + meter.
    this.micButton.setAttribute('aria-pressed', String(this.status.micOn));
    this.micButton.classList.toggle('active', this.status.micOn);
    this.micStateLabel.textContent = this.status.speaking ? '🔊 speaking' : (this.status.micOn ? (this.status.micState ?? 'Listening') : '');
    if (!this.status.micOn) this.meterFill.style.width = '0%';
    // Send/stop.
    this.stopButton.hidden = !this.status.busy;
    this.sendButton.disabled = this.status.busy;
    this.input.disabled = this.status.busy;
  }

  private renderTranscript(messages: { role?: unknown; text?: unknown }[]): void {
    this.transcript.replaceChildren();
    if (messages.length === 0) {
      this.transcript.append(this.hint);
      return;
    }
    for (const message of messages) {
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      if (typeof message.text !== 'string') continue;
      this.transcript.append(this.bubble(message.role, message.text));
    }
    this.scrollToBottom();
  }

  private bubble(role: 'user' | 'assistant', text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = `nova-assist-msg nova-assist-msg-${role}`;
    const who = document.createElement('span');
    who.className = 'nova-assist-msg-who';
    who.textContent = role === 'user' ? 'You' : 'Nova';
    const body = document.createElement('span');
    body.className = 'nova-assist-msg-text';
    body.textContent = text;
    el.append(who, body);
    return el;
  }

  /** Streaming assistant text: one bubble, growing in place. */
  private appendDelta(text: string): void {
    if (this.hint.parentElement === this.transcript) this.hint.remove();
    if (this.streamingEl === null) {
      this.streamingEl = this.bubble('assistant', '');
      this.streamingEl.classList.add('streaming');
      this.transcript.append(this.streamingEl);
    }
    this.streamingText += text;
    const body = this.streamingEl.querySelector('.nova-assist-msg-text');
    if (body !== null) body.textContent = this.streamingText;
    this.scrollToBottom();
  }

  private renderChatList(): void {
    this.chatList.replaceChildren();
    for (const chat of this.chats) {
      const row = document.createElement('div');
      row.className = 'nova-assist-chat-row';
      if (chat.id === this.chatId) row.classList.add('current');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'nova-assist-chat-open';
      open.textContent = chat.title;
      open.addEventListener('click', () => {
        this.push({ kind: 'chat-open', id: chat.id });
        this.chatPanel.hidden = true;
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'nova-assist-chat-delete';
      remove.textContent = '✕';
      remove.setAttribute('aria-label', `Delete chat "${chat.title}"`);
      remove.addEventListener('click', () => this.push({ kind: 'chat-delete', id: chat.id }));
      row.append(open, remove);
      this.chatList.append(row);
    }
    if (this.chats.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'nova-assist-hint';
      empty.textContent = 'No chats yet.';
      this.chatList.append(empty);
    }
  }

  private appendLog(line: string): void {
    const item = document.createElement('li');
    item.textContent = line;
    this.logList.append(item);
    while (this.logList.children.length > LOG_CAP) this.logList.firstElementChild?.remove();
  }

  private showToast(message: string, level: 'info' | 'error'): void {
    this.toastEl.textContent = message;
    this.toastEl.dataset.level = level;
    this.toastEl.hidden = false;
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl.hidden = true;
    }, TOAST_MS);
  }

  private applySettings(): void {
    this.speakCheckbox.checked = this.settings.speakReplies;
    this.speedRange.value = String(this.settings.speed);
    this.speedLabel.textContent = `${this.settings.speed.toFixed(2)}×`;
    if (this.settings.modelId !== null) this.modelSelect.value = this.settings.modelId;
    this.tempInput.value = this.settings.temperature === null ? '' : String(this.settings.temperature);
    this.maxTokensInput.value = this.settings.maxTokens === null ? '' : String(this.settings.maxTokens);
    this.promptInput.value = this.settings.systemPrompt ?? '';
    // Voice/device selects are filled from the browser; re-apply the stored choice.
    this.voiceSelect.value = this.settings.voice ?? '';
    this.deviceSelect.value = this.settings.micDeviceId;
  }

  private refreshVoices(): void {
    const voices = speechSynthesis.getVoices();
    const previous = this.voiceSelect.value;
    this.voiceSelect.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = 'Engine default';
    this.voiceSelect.append(none);
    for (const voice of voices) {
      const option = document.createElement('option');
      option.value = voice.name;
      option.textContent = `${voice.name} (${voice.lang})`;
      this.voiceSelect.append(option);
    }
    this.voiceSelect.value = previous === '' ? (this.settings.voice ?? '') : previous;
  }

  private async loadDevices(): Promise<void> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      this.deviceSelect.replaceChildren();
      const def = document.createElement('option');
      def.value = '';
      def.textContent = 'System default';
      this.deviceSelect.append(def);
      for (const device of devices) {
        if (device.kind !== 'audioinput') continue;
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label === '' ? `Microphone ${device.deviceId.slice(0, 6)}` : device.label;
        this.deviceSelect.append(option);
      }
      this.deviceSelect.value = this.settings.micDeviceId;
    } catch {
      // enumerateDevices can reject before any mic permission was granted;
      // the default device still works, so this stays silent.
    }
  }

  // ----------------------------------------------------------------- actions

  private send(): void {
    const text = this.input.value.trim();
    if (text === '' || this.status.busy) return;
    this.input.value = '';
    this.push({ kind: 'submit', text });
  }

  private requestLoad(): void {
    const modelId = this.modelSelect.value;
    const model = findModel(modelId);
    if (model === undefined) return;
    // Bundled models (same-origin /models/) need no consent; anything from
    // Hugging Face asks once, then remembers (plan §4.4).
    if (!model.url.startsWith('/') && !this.settings.downloadConsent) {
      this.consentOverlay.hidden = false;
      return;
    }
    this.pushLoad();
  }

  private pushLoad(): void {
    this.push({ kind: 'load-model', modelId: this.modelSelect.value });
  }

  private scrollToBottom(): void {
    const nearBottom = this.transcript.scrollHeight - this.transcript.scrollTop - this.transcript.clientHeight < 60;
    if (nearBottom) this.transcript.scrollTop = this.transcript.scrollHeight;
  }
}
