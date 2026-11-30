import { Notice } from 'obsidian';

/**
 * User-facing notifications.
 *
 * Two rules from field use (2026-11-30):
 *  - A notice must still be readable after the operation ends. The user is not
 *    watching the screen during a 30 s AI call, so info notices live 5 minutes
 *    instead of the old 5 s default.
 *  - A problem notice must never disappear on its own, but must be dismissible.
 *
 * Every notice carries a Copy button: the text stays recoverable even after the
 * notice is gone, which is the same reason the error handler gained one.
 */
export const NOTICE_TIMEOUT_MS = {
  INFO: 5 * 60 * 1000,
  PROBLEM: 0,
} as const;

/** Progress / success notice: long-lived, auto-closes. */
export function showNotice(message: string): Notice {
  const notice = new Notice(message, NOTICE_TIMEOUT_MS.INFO);
  attachActions(notice, message, false);
  return notice;
}

/**
 * Problem notice: stays until dismissed. `copyText` defaults to the message;
 * pass the fuller diagnostic block when the visible text is shorter.
 */
export function showProblem(message: string, copyText?: string): Notice {
  const notice = new Notice(message, NOTICE_TIMEOUT_MS.PROBLEM);
  attachActions(notice, copyText ?? message, true);
  return notice;
}

function attachActions(notice: Notice, copyText: string, sticky: boolean): void {
  try {
    const row = notice.noticeEl.createEl('div');
    const copy = row.createEl('button', { text: 'Copy' });
    copy.onclick = async () => {
      await navigator.clipboard.writeText(copyText);
      copy.setText('Copied');
    };
    if (sticky) {
      const close = row.createEl('button', { text: 'Close' });
      close.onclick = () => notice.hide();
    }
  } catch (error) {
    // A DOM failure must never take the report down with it.
    console.warn('[forge] could not attach notice actions', error);
  }
}