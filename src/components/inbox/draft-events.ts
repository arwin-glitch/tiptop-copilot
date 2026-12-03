'use client';

/**
 * "Open this Gmail draft" across the app: Voice Arwin and the Ask chat ring
 * this when a draft they asked for exists, and the Inbox (when it is on
 * screen) opens it in a compose window at once, with no reload and no lost
 * place. Off the Inbox, the caller links to `/inbox?draft=<id>` instead.
 */
export const OPEN_DRAFT_EVENT = 'kraken:open-draft';

/** True when an Inbox was listening and took the draft. */
export function requestOpenDraft(id: string): boolean {
  const event = new CustomEvent(OPEN_DRAFT_EVENT, { detail: { id }, cancelable: true });
  // The Inbox calls preventDefault() when it takes it.
  return !window.dispatchEvent(event);
}

/** A Kraken draft link in a piece of text: `/inbox?draft=<id>` (absolute or not). */
export function draftIdInText(text: string): string | null {
  const m = /\/inbox\?(?:[^\s"'<>]*&)?draft=([A-Za-z0-9-]{3,40})/.exec(text);
  return m?.[1] ?? null;
}
