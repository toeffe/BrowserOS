// Modal dialogs on the main thread: the `ui.confirm` syscall resolves through
// here, and "app details" popups use the info variant. Each dialog is its own
// overlay element. Focus moves into the dialog when it opens, Tab cycles only
// the dialog's buttons (a focus trap), and Escape or a click on the backdrop
// cancels/closes. Focus returns to whatever was focused before.

export interface ConfirmSpec {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

export class DialogHost {
  /**
   * Show a confirm dialog. Resolves true when confirmed, false when cancelled
   * (Cancel button, Escape, or backdrop click).
   */
  confirm(spec: ConfirmSpec): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const { overlay, card } = this.buildOverlay(spec.title, 'alertdialog');
      const message = document.createElement('p');
      message.className = 'nova-dialog-message';
      message.textContent = spec.message;
      const actions = document.createElement('div');
      actions.className = 'nova-dialog-actions';
      const cancel = this.button(spec.cancelLabel ?? 'Cancel', 'nova-dialog-cancel');
      const confirm = this.button(spec.confirmLabel ?? 'Confirm', 'nova-dialog-confirm');
      confirm.classList.add('nova-dialog-primary');
      let settled = false;
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const finish = (result: boolean): void => {
        if (settled) return;
        settled = true;
        overlay.remove();
        if (opener !== null && opener.isConnected) opener.focus();
        resolve(result);
      };
      cancel.addEventListener('click', () => finish(false));
      confirm.addEventListener('click', () => finish(true));
      overlay.addEventListener('pointerdown', (event) => {
        if (event.target === overlay) finish(false);
      });
      overlay.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
          return;
        }
        if (event.key === 'Tab') this.trapTab(event, [cancel, confirm]);
      });
      actions.append(cancel, confirm);
      card.append(message, actions);
      document.body.append(overlay);
      confirm.focus();
    });
  }

  /** A modal with a single Close button; no return value. */
  info(title: string, message: string): void {
    const { overlay, card } = this.buildOverlay(title, 'dialog');
    const body = document.createElement('p');
    body.className = 'nova-dialog-message';
    body.style.whiteSpace = 'pre-line';
    body.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'nova-dialog-actions';
    const close = this.button('Close', 'nova-dialog-close');
    close.classList.add('nova-dialog-primary');
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const finish = (): void => {
      overlay.remove();
      if (opener !== null && opener.isConnected) opener.focus();
    };
    close.addEventListener('click', finish);
    overlay.addEventListener('pointerdown', (event) => {
      if (event.target === overlay) finish();
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish();
        return;
      }
      if (event.key === 'Tab') this.trapTab(event, [close]);
    });
    actions.append(close);
    card.append(body, actions);
    document.body.append(overlay);
    close.focus();
  }

  private buildOverlay(title: string, role: string): { overlay: HTMLElement; card: HTMLElement } {
    const overlay = document.createElement('div');
    overlay.className = 'nova-dialog-overlay';
    overlay.setAttribute('role', role);
    const card = document.createElement('div');
    card.className = 'nova-dialog-card';
    const heading = document.createElement('h2');
    heading.className = 'nova-dialog-title';
    heading.textContent = title;
    card.append(heading);
    overlay.append(card);
    return { overlay, card };
  }

  private button(label: string, className: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    return button;
  }

  /** Keep Tab focus inside `buttons`, cycling at both ends. */
  private trapTab(event: KeyboardEvent, buttons: readonly HTMLButtonElement[]): void {
    event.preventDefault();
    const active = document.activeElement;
    const currentIndex = buttons.indexOf(active instanceof HTMLButtonElement ? active : buttons[0] as HTMLButtonElement);
    const step = event.shiftKey ? -1 : 1;
    const next = buttons[(currentIndex + step + buttons.length) % buttons.length] as HTMLButtonElement | undefined;
    if (next !== undefined) next.focus();
  }
}
