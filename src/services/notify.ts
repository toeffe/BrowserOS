// The notify service: turns `notify.show` syscalls into `notify:posted` bus
// events. The desktop shell subscribes to the bus and renders toasts and the
// notification center; apps never touch the DOM themselves.

import type { EventBus } from '../kernel/bus';
import type { SystemService } from '../kernel/services';
import type { NotifyNotification } from '../kernel/syscalls';

export interface NotifyServiceOptions {
  bus: EventBus;
}

export class NotifyService implements SystemService {
  private readonly bus: EventBus;

  constructor(options: NotifyServiceOptions) {
    this.bus = options.bus;
  }

  async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method !== 'notify.show') {
      throw new Error(`notify service does not implement "${method}"`);
    }
    const title = params['title'];
    const message = params['message'];
    if (typeof title !== 'string' || typeof message !== 'string') {
      throw new Error('notify.show requires string "title" and "message"');
    }
    const levelRaw = params['level'];
    const level: NotifyNotification['level'] =
      levelRaw === 'warn' || levelRaw === 'error' ? levelRaw : 'info';
    this.bus.emit('notify:posted', { title, message, level });
    return { ok: true };
  }
}
