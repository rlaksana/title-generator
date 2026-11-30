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

/** Notices still on screen, so Clear all can dismiss the whole stack. */
const active = new Set<Notice>();

function track(notice: Notice): void {
  // A dismissed notice leaves the DOM; drop those instead of growing forever.
  for (const n of active) {
    if (!n.messageEl.isConnected) active.delete(n);
  }
  active.add(notice);
}

/** Dismiss every Forge notice currently on screen. */
export function clearAllNotices(): void {
  for (const notice of active) {
    try {
      notice.hide();
    } catch (error) {
      console.warn('[forge] could not hide a notice', error);
    }
  }
  active.clear();
}

/** Progress / success notice: long-lived, auto-closes. */
export function showNotice(message: string): Notice {
  const notice = new Notice(message, NOTICE_TIMEOUT_MS.INFO);
  track(notice);
  attachActions(notice, message, false);
  return notice;
}

/**
 * Problem notice: stays until dismissed. `copyText` defaults to the message;
 * pass the fuller diagnostic block when the visible text is shorter.
 */
export function showProblem(message: string, copyText?: string): Notice {
  const notice = new Notice(message, NOTICE_TIMEOUT_MS.PROBLEM);
  track(notice);
  attachActions(notice, copyText ?? message, true);
  return notice;
}

function attachActions(notice: Notice, copyText: string, sticky: boolean): void {
  try {
    const row = notice.messageEl.createEl('div');
    const copy = row.createEl('button', { text: 'Copy' });
    copy.onclick = async () => {
      await navigator.clipboard.writeText(copyText);
      copy.setText('Copied');
    };
    if (sticky) {
      const close = row.createEl('button', { text: 'Close' });
      close.onclick = () => notice.hide();
      // Problem notices never auto-close, so they are the ones that pile up;
      // one click clears the whole stack instead of closing them one by one.
      const clearAll = row.createEl('button', { text: 'Clear all' });
      clearAll.onclick = () => clearAllNotices();
    }
  } catch (error) {
    // A DOM failure must never take the report down with it.
    console.warn('[forge] could not attach notice actions', error);
  }
}