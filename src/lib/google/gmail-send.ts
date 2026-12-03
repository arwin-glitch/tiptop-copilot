import 'server-only';
import { isEmail } from '@/lib/campaigns/recipients';
import type { DataStore } from '@/lib/db/store';
import { getAccessToken } from '@/lib/google/oauth';
import { log } from '@/lib/security/redact';
import type { Integration } from '@/lib/types/domain';
import { htmlToPlainText } from '@/lib/util/text';
import { err, ok, type Result } from '@/lib/util/result';
import { lineWithLinksToHtml, textWithLinks } from '@/lib/email/name-links';
import { isBlankHtml, sanitizeComposeHtml } from '@/lib/email/compose-html';
import { SEND_SCOPES } from './send-scopes';

/**
 * The only send path in the product: Send in the email session and the Inbox,
 * and campaigns (one email per recipient) once a person confirms one.
 *
 * Sending is a separate, opt-in grant. The default Google connection stays
 * read-only (see oauth.ts); the mailbox owner turns sending on from Settings,
 * which asks Google for `gmail.modify` on top of the read scopes. Without that
 * grant, `canSend` is false and every function here that writes refuses.
 *
 * Rules this module keeps:
 * - It sends only when a signed-in person taps Send on one email, or taps
 *   Send on a campaign's review screen (which shows the recipient count, the
 *   from-address, the subject and a sample) and keeps its page open while the
 *   batches go. Nothing in the AI tools or the routines imports it, and
 *   nothing here runs on a schedule of its own. The one timed send is the
 *   Inbox's Schedule send: an email a person wrote and picked a time for,
 *   which lib/services/inbox-scheduled.ts sends once at that time (claimed
 *   so it can never go twice, and never after a cancel).
 * - A reply goes on an existing thread, to the recipients of the draft already
 *   on that thread (or, with no draft, reply-all to the latest message). A new
 *   email or forward (sendNew) goes to the addresses the person typed. Either
 *   way, only from the connected mailbox.
 * - Reading the draft and the signature needs only the read scope.
 */

export { SEND_SCOPES };

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** Media upload: a whole RFC 822 message as the body, up to 35 MB, unlike the JSON path. */
const UPLOAD_BASE = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';

export function canSend(integration: Integration | null): boolean {
  return Boolean(integration && SEND_SCOPES.every((s) => integration.scopes.includes(s)));
}

interface Header {
  name: string;
  value: string;
}
interface Part {
  mimeType?: string;
  headers?: Header[];
  body?: { data?: string };
  parts?: Part[];
}
interface Message {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: Part;
}

async function gmail<T>(
  store: DataStore,
  integration: Integration,
  path: string,
  init?: RequestInit,
  base: string = BASE,
): Promise<Result<T>> {
  const token = await getAccessToken(store, integration);
  if (!token.ok) return token;
  try {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${token.value}` },
    });
    if (response.status === 401 || response.status === 403) {
      return err('provider_unauthorized', 'Gmail refused. Sending may need to be turned on again.');
    }
    if (response.status === 404) return err('not_found', 'That email no longer exists in Gmail.');
    if (!response.ok) {
      log.warn('Gmail send-path request failed', {
        path: path.split('?')[0],
        status: response.status,
      });
      return err('provider_unavailable', 'Gmail is unavailable right now. Try again.', {
        retryable: true,
      });
    }
    if (response.status === 204) return ok(undefined as T);
    return ok((await response.json()) as T);
  } catch {
    return err('provider_unavailable', 'Could not reach Gmail.', { retryable: true });
  }
}

const b64urlDecode = (data: string) =>
  Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const b64urlEncode = (text: string) =>
  Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const header = (m: Message | undefined, name: string) =>
  m?.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

function bodyText(part: Part | undefined): string {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return b64urlDecode(part.body.data);
  for (const child of part.parts ?? []) {
    const text = bodyText(child);
    if (text) return text;
  }
  if (part.mimeType === 'text/html' && part.body?.data)
    return htmlToPlainText(b64urlDecode(part.body.data));
  return '';
}

/** The id in a queue item may be a thread id or a message id; Gmail links accept both. */
async function resolveThreadId(
  store: DataStore,
  integration: Integration,
  id: string,
): Promise<Result<string>> {
  const thread = await gmail<{ id: string }>(store, integration, `/threads/${id}?format=minimal`);
  if (thread.ok) return ok(thread.value.id);
  const message = await gmail<Message>(store, integration, `/messages/${id}?format=minimal`);
  if (message.ok) return ok(message.value.threadId);
  return message;
}

export interface LiveDraft {
  threadId: string;
  draftId: string | null;
  to: string;
  cc: string;
  subject: string;
  /** The draft text without any signature, or empty when there is no draft. */
  body: string;
  /** The message this reply answers. */
  replyToMessageId: string;
}

const MAX_DRAFT_PAGES = 5;

async function findDraftOnThread(
  store: DataStore,
  integration: Integration,
  threadId: string,
): Promise<Result<{ id: string; message: Message } | null>> {
  let pageToken = '';
  for (let page = 0; page < MAX_DRAFT_PAGES; page++) {
    const list = await gmail<{
      drafts?: { id: string; message: { id: string; threadId: string } }[];
      nextPageToken?: string;
    }>(store, integration, `/drafts?maxResults=100${pageToken ? `&pageToken=${pageToken}` : ''}`);
    if (!list.ok) return list;
    const hit = list.value.drafts?.find((d) => d.message.threadId === threadId);
    if (hit) {
      const full = await gmail<{ id: string; message: Message }>(
        store,
        integration,
        `/drafts/${hit.id}?format=full`,
      );
      if (!full.ok) return full;
      return ok(full.value);
    }
    if (!list.value.nextPageToken) break;
    pageToken = list.value.nextPageToken;
  }
  return ok(null);
}

/** What the session card shows: the draft as it is in Gmail right now. */
export async function readLiveDraft(
  store: DataStore,
  integration: Integration,
  id: string,
): Promise<Result<LiveDraft>> {
  const threadId = await resolveThreadId(store, integration, id);
  if (!threadId.ok) return threadId;
  const thread = await gmail<{ messages?: Message[] }>(
    store,
    integration,
    `/threads/${threadId.value}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Message-ID`,
  );
  if (!thread.ok) return thread;
  const own = (integration.account_email ?? '').toLowerCase();
  const real = (thread.value.messages ?? []).filter((m) => !m.labelIds?.includes('DRAFT'));
  const latest = real.at(-1);
  if (!latest) return err('not_found', 'That thread has no messages.');

  const draft = await findDraftOnThread(store, integration, threadId.value);
  if (!draft.ok) return draft;
  if (draft.value) {
    const m = draft.value.message;
    return ok({
      threadId: threadId.value,
      draftId: draft.value.id,
      to: header(m, 'To'),
      cc: header(m, 'Cc'),
      subject: header(m, 'Subject') || header(latest, 'Subject'),
      body: stripQuoted(bodyText(m.payload)),
      replyToMessageId: latest.id,
    });
  }

  // No draft: reply-all to the latest message, never to ourselves.
  const fromLatest = header(latest, 'From');
  const sentByUs = fromLatest.toLowerCase().includes(own);
  const to = sentByUs ? header(latest, 'To') : fromLatest;
  const ccParts = [header(latest, 'Cc'), sentByUs ? '' : header(latest, 'To')]
    .join(',')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !s.toLowerCase().includes(own) && s !== to);
  const subject = header(latest, 'Subject');
  return ok({
    threadId: threadId.value,
    draftId: null,
    to,
    cc: [...new Set(ccParts)].join(', '),
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    body: '',
    replyToMessageId: latest.id,
  });
}

/** Drop the quoted history Gmail adds under a reply ("On ... wrote:"). */
export function stripQuoted(text: string): string {
  const cut = text.search(/\n\s*On .{0,200}wrote:\s*\n/);
  return (cut >= 0 ? text.slice(0, cut) : text).trimEnd();
}

/** The mailbox's own default signature (HTML), read with the read scope. */
export async function readPrimarySignature(
  store: DataStore,
  integration: Integration,
): Promise<string | null> {
  const list = await gmail<{
    sendAs?: {
      sendAsEmail: string;
      isPrimary?: boolean;
      isDefault?: boolean;
      signature?: string;
    }[];
  }>(store, integration, '/settings/sendAs');
  if (!list.ok) return null;
  const pick =
    list.value.sendAs?.find((s) => s.isDefault) ?? list.value.sendAs?.find((s) => s.isPrimary);
  return pick?.signature?.trim() ? pick.signature : null;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The typed body as HTML, one div per line, every character escaped. With
 * `links` (the intro draft only), names written [Full Name](LinkedIn URL)
 * become links to those profiles; nothing else does (`email/name-links.ts`).
 */
export function bodyToHtml(body: string, options: { links?: boolean } = {}): string {
  const html = options.links ? lineWithLinksToHtml : escapeHtml;
  return body
    .trim()
    .split(/\n/)
    .map((line) => (line.trim() ? `<div>${html(line)}</div>` : '<div><br></div>'))
    .join('');
}

/** RFC 2822 reply with plain and HTML parts. Exported for tests. */
export function buildReplyMime(input: {
  from: string;
  to: string;
  cc: string;
  subject: string;
  inReplyTo: string;
  references: string;
  body: string;
  signatureHtml: string | null;
  /** Names written [Full Name](LinkedIn URL) go out as links (the intro draft). */
  links?: boolean;
  /** Blind copies: Gmail delivers to them and strips the header from what others see. */
  bcc?: string;
  /**
   * The compose window's formatted body. Sanitized here again whatever the
   * caller did (compose-html.ts); the plain part is its text.
   */
  html?: string | null;
  /** Inline photos going along: their `cid:` images stay in the HTML. */
  inlineCids?: readonly string[];
}): string {
  const boundary = `b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const signatureText = input.signatureHtml ? htmlToPlainText(input.signatureHtml) : '';
  const formatted = input.html
    ? sanitizeComposeHtml(input.html, { cids: new Set(input.inlineCids ?? []) })
    : '';
  const plain = formatted
    ? htmlToPlainText(formatted).trim()
    : input.links
      ? textWithLinks(input.body.trim())
      : input.body.trim();
  const text = signatureText ? `${plain}\n\n--\n${signatureText}` : plain;
  const html = `<div dir="ltr">${formatted || bodyToHtml(input.body, { links: input.links })}${
    input.signatureHtml ? `<br><div class="gmail_signature">${input.signatureHtml}</div>` : ''
  }</div>`;
  const clean = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();
  const headers = [
    `From: ${clean(input.from)}`,
    input.to.trim() ? `To: ${encodeAddressHeader(input.to)}` : '',
    input.cc ? `Cc: ${encodeAddressHeader(input.cc)}` : '',
    input.bcc ? `Bcc: ${encodeAddressHeader(input.bcc)}` : '',
    `Subject: ${encodeHeaderValue(input.subject)}`,
    input.inReplyTo ? `In-Reply-To: ${clean(input.inReplyTo)}` : '',
    input.references ? `References: ${clean(input.references)}` : '',
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].filter(Boolean);
  return [
    ...headers,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text, 'utf8').toString('base64'),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(html, 'utf8').toString('base64'),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

/**
 * Send one reply on the thread, from the connected mailbox, then remove the
 * draft it replaces. Refuses without the send grant.
 */
export async function sendReply(
  store: DataStore,
  integration: Integration,
  input: { id: string; body: string; signatureHtml: string | null },
): Promise<Result<{ messageId: string; threadId: string }>> {
  if (!canSend(integration)) {
    return err('forbidden', 'Sending is not turned on for this mailbox.');
  }
  if (!input.body.trim()) return err('invalid_input', 'The reply is empty.');
  const draft = await readLiveDraft(store, integration, input.id);
  if (!draft.ok) return draft;
  if (!draft.value.to.trim()) return err('invalid_input', 'No recipient found on this thread.');

  const original = await gmail<Message>(
    store,
    integration,
    `/messages/${draft.value.replyToMessageId}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
  );
  if (!original.ok) return original;
  const messageIdHeader = header(original.value, 'Message-ID');
  const references = [header(original.value, 'References'), messageIdHeader]
    .filter(Boolean)
    .join(' ');

  const raw = buildReplyMime({
    from: integration.account_email ?? '',
    to: draft.value.to,
    cc: draft.value.cc,
    subject: draft.value.subject,
    inReplyTo: messageIdHeader,
    references,
    body: input.body,
    signatureHtml: input.signatureHtml,
  });
  const sent = await gmail<{ id: string; threadId: string }>(store, integration, '/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: b64urlEncode(raw), threadId: draft.value.threadId }),
  });
  if (!sent.ok) return sent;
  if (draft.value.draftId) {
    const removed = await gmail<void>(store, integration, `/drafts/${draft.value.draftId}`, {
      method: 'DELETE',
    });
    if (!removed.ok) log.warn('Sent, but the old draft could not be removed', {});
  }
  return ok({ messageId: sent.value.id, threadId: sent.value.threadId });
}

/** Take a thread out of the inbox (Gmail's Archive). Refuses without the send grant. */
export async function archiveThread(
  store: DataStore,
  integration: Integration,
  id: string,
): Promise<Result<true>> {
  if (!canSend(integration)) return err('forbidden', 'Archiving needs sending turned on.');
  const threadId = await resolveThreadId(store, integration, id);
  if (!threadId.ok) return threadId;
  const res = await gmail<unknown>(store, integration, `/threads/${threadId.value}/modify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ removeLabelIds: ['INBOX'] }),
  });
  return res.ok ? ok(true) : res;
}

/**
 * The only system labels the inbox may change: read state, star, inbox
 * (archive / move back), important, and Trash and Spam, which are labels in
 * Gmail too, so Delete and Report spam are undone by taking them off again.
 * Nothing here deletes for good: no "Delete forever", no emptying Trash.
 */
export type InboxLabel = 'UNREAD' | 'STARRED' | 'INBOX' | 'IMPORTANT' | 'TRASH' | 'SPAM';

/**
 * A label of the person's own (Gmail ids them `Label_…`). The caller checks
 * it is one of theirs and plans the change (lib/email/inbox-actions.ts).
 */
export type UserLabelId = `Label_${string}`;

/** Everything this module will put on or take off a thread: no other system label. */
export const WRITABLE_LABEL =
  /^(UNREAD|STARRED|INBOX|IMPORTANT|TRASH|SPAM|Label_[0-9A-Za-z]{1,40})$/;

/**
 * Add or remove those labels on a whole thread, from a person's tap in the
 * Inbox tab. Refuses without the send grant, and refuses any label id that is
 * neither one of the six above nor a label of the person's own.
 */
export async function setThreadLabels(
  store: DataStore,
  integration: Integration,
  id: string,
  change: { add?: (InboxLabel | UserLabelId)[]; remove?: (InboxLabel | UserLabelId)[] },
): Promise<Result<true>> {
  if (!canSend(integration)) return err('forbidden', 'This needs sending turned on.');
  const labels = [...(change.add ?? []), ...(change.remove ?? [])];
  if (labels.length === 0 || labels.some((l) => !WRITABLE_LABEL.test(l))) {
    return err('invalid_input', 'That label cannot be changed from the app.');
  }
  const threadId = await resolveThreadId(store, integration, id);
  if (!threadId.ok) return threadId;
  const res = await gmail<unknown>(store, integration, `/threads/${threadId.value}/modify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ addLabelIds: change.add ?? [], removeLabelIds: change.remove ?? [] }),
  });
  return res.ok ? ok(true) : res;
}

export interface MimeAttachment {
  filename: string;
  mimeType: string;
  data: Buffer;
}

/** A photo inserted in the body: sent inline (multipart/related) by its Content-ID. */
export interface InlineImage extends MimeAttachment {
  cid: string;
}

/** RFC 2822 new message (no thread), plain + HTML, optionally with attachments. Exported for tests. */
export function buildNewMime(input: {
  from: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  signatureHtml: string | null;
  attachments?: MimeAttachment[];
  links?: boolean;
  bcc?: string;
  html?: string | null;
  /** A reply's headers; empty for a new email. */
  inReplyTo?: string;
  references?: string;
  /** Photos inserted in the body, sent inline by Content-ID. */
  inline?: InlineImage[];
}): string {
  const inline = input.inline ?? [];
  const reply = buildReplyMime({
    ...input,
    inReplyTo: input.inReplyTo ?? '',
    references: input.references ?? '',
    inlineCids: inline.map((i) => i.cid),
  });
  if (!input.attachments?.length && !inline.length) return reply;
  // Re-wrap: the alternative part goes inside multipart/related (with the
  // inline photos), and that inside multipart/mixed (with the attachments).
  const split = reply.indexOf('\r\n\r\n');
  const headerLines = reply.slice(0, split).split('\r\n');
  let altType = headerLines.find((h) => h.startsWith('Content-Type: multipart/alternative'))!;
  const outer = headerLines.filter((h) => !h.startsWith('Content-Type: multipart/alternative'));
  const clean = (v: string) => v.replace(/[\r\n"<>]+/g, ' ').trim();
  const b64 = (data: Buffer) => (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
  let body = reply.slice(split + 4);
  if (inline.length) {
    const related = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    body = [
      `--${related}`,
      altType,
      '',
      body,
      ...inline.map((i) =>
        [
          `--${related}`,
          `Content-Type: ${clean(i.mimeType)}; name="${clean(i.filename)}"`,
          `Content-Disposition: inline; filename="${clean(i.filename)}"`,
          `Content-ID: <${clean(i.cid)}>`,
          'Content-Transfer-Encoding: base64',
          '',
          b64(i.data),
        ].join('\r\n'),
      ),
      `--${related}--`,
      '',
    ].join('\r\n');
    altType = `Content-Type: multipart/related; boundary="${related}"`;
  }
  if (!input.attachments?.length) return [...outer, altType, '', body].join('\r\n');
  const mixed = `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const parts = input.attachments.map((a) =>
    [
      `--${mixed}`,
      `Content-Type: ${clean(a.mimeType) || 'application/octet-stream'}; name="${clean(a.filename)}"`,
      `Content-Disposition: attachment; filename="${clean(a.filename)}"`,
      'Content-Transfer-Encoding: base64',
      '',
      (a.data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n'),
    ].join('\r\n'),
  );
  return [
    ...outer,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    altType,
    '',
    body,
    ...parts,
    `--${mixed}--`,
    '',
  ].join('\r\n');
}

const MAX_FORWARD_BYTES = 20 * 1024 * 1024;
/** What a compose window may attach on top of a forward's own attachments. */
export const MAX_UPLOAD_BYTES = 7 * 1024 * 1024;

interface AttachmentPart {
  filename?: string;
  mimeType?: string;
  body?: { attachmentId?: string; size?: number };
  parts?: AttachmentPart[];
}

function attachmentParts(part: AttachmentPart | undefined, out: AttachmentPart[] = []) {
  if (!part) return out;
  if (part.filename && part.body?.attachmentId) out.push(part);
  for (const child of part.parts ?? []) attachmentParts(child, out);
  return out;
}

/**
 * Send a new email (or a forward, which carries the original's attachments)
 * from the connected mailbox, from a person's tap on Send. Refuses without the
 * send grant.
 */
export async function sendNew(
  store: DataStore,
  integration: Integration,
  input: {
    to: string;
    cc: string;
    subject: string;
    body: string;
    signatureHtml: string | null;
    forwardMessageId?: string | null;
    /** Names written [Full Name](LinkedIn URL) go out as links (the intro draft). */
    links?: boolean;
  },
): Promise<Result<{ messageId: string; threadId: string }>> {
  if (!canSend(integration)) return err('forbidden', 'Sending is not turned on for this mailbox.');
  if (!input.to.trim()) return err('invalid_input', 'Add who it goes to.');
  if (!input.body.trim()) return err('invalid_input', 'The email is empty.');

  const attachments: MimeAttachment[] = [];
  if (input.forwardMessageId) {
    const carried = await forwardAttachments(store, integration, input.forwardMessageId);
    if (!carried.ok) return carried;
    attachments.push(...carried.value);
  }

  const raw = buildNewMime({
    from: integration.account_email ?? '',
    to: input.to,
    cc: input.cc,
    subject: input.subject,
    body: input.body,
    signatureHtml: input.signatureHtml,
    attachments,
    links: input.links,
  });
  const sent = await gmail<{ id: string; threadId: string }>(store, integration, '/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: b64urlEncode(raw) }),
  });
  if (!sent.ok) return sent;
  return ok({ messageId: sent.value.id, threadId: sent.value.threadId });
}

/** The original's attachments, for a forward. */
async function forwardAttachments(
  store: DataStore,
  integration: Integration,
  messageId: string,
): Promise<Result<MimeAttachment[]>> {
  const original = await gmail<Message & { payload?: AttachmentPart }>(
    store,
    integration,
    `/messages/${messageId}?format=full`,
  );
  if (!original.ok) return original;
  const out: MimeAttachment[] = [];
  let total = 0;
  for (const part of attachmentParts(original.value.payload)) {
    total += part.body?.size ?? 0;
    if (total > MAX_FORWARD_BYTES) {
      return err('invalid_input', 'The attachments are over 20 MB. Forward this one from Gmail.');
    }
    const data = await gmail<{ data: string }>(
      store,
      integration,
      `/messages/${messageId}/attachments/${part.body!.attachmentId}`,
    );
    if (!data.ok) return data;
    out.push({
      filename: part.filename!,
      mimeType: part.mimeType ?? 'application/octet-stream',
      data: Buffer.from(data.value.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
    });
  }
  return ok(out);
}

/** An email written in the Inbox's compose window (new, reply, forward, or a draft). */
export interface ComposedEmail {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  /** Plain text, used when there is no formatted body. */
  body: string;
  /** The formatted body from the compose window; sanitized before it is used. */
  html?: string | null;
  /** The thread it replies on, or null for a new email. */
  threadId?: string | null;
  /** A forward: this message's attachments go along. */
  forwardMessageId?: string | null;
  /** Files attached in the compose window. */
  attachments?: MimeAttachment[];
  /** Photos inserted in the body (Insert photo), sent inline. */
  inline?: InlineImage[];
}

/** In-Reply-To and References for a reply on a thread: its newest real message's. */
async function replyHeaders(
  store: DataStore,
  integration: Integration,
  threadId: string,
): Promise<Result<{ inReplyTo: string; references: string; threadId: string | null }>> {
  const thread = await gmail<{ id: string; messages?: Message[] }>(
    store,
    integration,
    `/threads/${threadId}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
  );
  if (!thread.ok) return thread;
  const latest = (thread.value.messages ?? []).filter((m) => !m.labelIds?.includes('DRAFT')).at(-1);
  // Only the draft itself on it: a new email, not a reply.
  if (!latest) return ok({ inReplyTo: '', references: '', threadId: null });
  const id = header(latest, 'Message-ID');
  return ok({
    inReplyTo: id,
    references: [header(latest, 'References'), id].filter(Boolean).join(' '),
    threadId: thread.value.id,
  });
}

async function composedMime(
  store: DataStore,
  integration: Integration,
  input: ComposedEmail,
  signatureHtml: string | null,
  withForward: boolean,
): Promise<Result<{ raw: string; threadId: string | null }>> {
  const attachments: MimeAttachment[] = [];
  if (withForward && input.forwardMessageId) {
    const carried = await forwardAttachments(store, integration, input.forwardMessageId);
    if (!carried.ok) return carried;
    attachments.push(...carried.value);
  }
  const uploaded = input.attachments ?? [];
  // A forwarded email (message/rfc822, capped at 10 MB when read) is not an upload.
  const files = [
    ...uploaded.filter((a) => a.mimeType !== 'message/rfc822'),
    ...(input.inline ?? []),
  ];
  if (files.reduce((n, a) => n + a.data.length, 0) > MAX_UPLOAD_BYTES) {
    return err(
      'invalid_input',
      'Attachments can be 7 MB in all from here. Attach bigger files in Gmail.',
    );
  }
  attachments.push(...uploaded);
  let reply = { inReplyTo: '', references: '', threadId: null as string | null };
  if (input.threadId) {
    const found = await replyHeaders(store, integration, input.threadId);
    if (!found.ok) return found;
    reply = found.value;
  }
  const raw = buildNewMime({
    from: integration.account_email ?? '',
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    body: input.body,
    html: input.html ?? null,
    signatureHtml,
    attachments,
    inline: input.inline ?? [],
    inReplyTo: reply.inReplyTo,
    references: reply.references,
  });
  return ok({ raw, threadId: reply.threadId });
}

/**
 * Send one email written in the Inbox's compose window, from a person's tap
 * on Send (or the Schedule they picked, at its time). A reply goes on its
 * thread with Gmail's reply headers; a forward carries the original's
 * attachments. With `draftId`, the Gmail draft the window was saving to is
 * replaced by the finished email and sent (Gmail's own drafts.send), so no
 * copy is left in Drafts. Refuses without the send grant.
 */
export async function sendComposed(
  store: DataStore,
  integration: Integration,
  input: ComposedEmail & { signatureHtml: string | null; draftId?: string | null },
): Promise<Result<{ messageId: string; threadId: string }>> {
  if (!canSend(integration)) return err('forbidden', 'Sending is not turned on for this mailbox.');
  if (!input.to.trim() && !input.cc.trim() && !input.bcc.trim()) {
    return err('invalid_input', 'Add who it goes to.');
  }
  const blank = input.html ? isBlankHtml(sanitizeComposeHtml(input.html)) : !input.body.trim();
  if (blank && !input.forwardMessageId && !input.attachments?.length && !input.inline?.length) {
    return err('invalid_input', 'The email is empty.');
  }
  const mime = await composedMime(store, integration, input, input.signatureHtml, true);
  if (!mime.ok) return mime;
  const message = {
    raw: b64urlEncode(mime.value.raw),
    ...(mime.value.threadId ? { threadId: mime.value.threadId } : {}),
  };
  if (input.draftId) {
    const updated = await gmail<unknown>(store, integration, `/drafts/${input.draftId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: input.draftId, message }),
    });
    if (updated.ok) {
      const sent = await gmail<{ id: string; threadId: string }>(
        store,
        integration,
        '/drafts/send',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: input.draftId }),
        },
      );
      if (!sent.ok) return sent;
      return ok({ messageId: sent.value.id, threadId: sent.value.threadId });
    }
    // The draft is gone (sent or removed in Gmail meanwhile): send it as a new email.
    if (updated.error.code !== 'not_found') return updated;
  }
  const sent = await gmail<{ id: string; threadId: string }>(store, integration, '/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  });
  if (!sent.ok) return sent;
  return ok({ messageId: sent.value.id, threadId: sent.value.threadId });
}

/**
 * Save the compose window to Gmail's Drafts: a new draft, or the one it is
 * already saving to. No signature (that is added at Send, as Gmail does)
 * and no attachments (attach them again at Send). Refuses without the grant.
 */
export async function saveDraft(
  store: DataStore,
  integration: Integration,
  input: ComposedEmail & {
    draftId?: string | null;
    signatureHtml?: string | null;
    /** The thread the draft already sits on: saving keeps it there. */
    keepThreadId?: string | null;
  },
): Promise<Result<{ draftId: string; messageId: string; threadId: string }>> {
  if (!canSend(integration)) return err('forbidden', 'Saving drafts needs sending turned on.');
  // A draft that already carried a signature (Gmail's, with its logo) keeps it, untouched.
  const mime = await composedMime(
    store,
    integration,
    { ...input, attachments: [] },
    input.signatureHtml ?? null,
    false,
  );
  if (!mime.ok) return mime;
  const onThread = mime.value.threadId ?? input.keepThreadId ?? null;
  const message = {
    raw: b64urlEncode(mime.value.raw),
    ...(onThread ? { threadId: onThread } : {}),
  };
  type Saved = { id: string; message: { id: string; threadId: string } };
  let saved: Result<Saved> | null = null;
  if (input.draftId) {
    saved = await gmail<Saved>(store, integration, `/drafts/${input.draftId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: input.draftId, message }),
    });
    // Sent or discarded in Gmail meanwhile: start a new draft rather than lose the words.
    if (!saved.ok && saved.error.code !== 'not_found') return saved;
  }
  if (!saved?.ok) {
    saved = await gmail<Saved>(store, integration, '/drafts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
  }
  if (!saved.ok) return saved;
  return ok({
    draftId: saved.value.id,
    messageId: saved.value.message.id,
    threadId: saved.value.message.threadId,
  });
}

/**
 * Discard a draft the way Gmail's Trash keeps it: its message goes to Trash,
 * where it can be restored, never deleted for good. Refuses without the grant.
 */
export async function trashDraft(
  store: DataStore,
  integration: Integration,
  draftId: string,
): Promise<Result<true>> {
  if (!canSend(integration)) return err('forbidden', 'This needs sending turned on.');
  const draft = await gmail<{ message: { id: string } }>(
    store,
    integration,
    `/drafts/${draftId}?format=minimal`,
  );
  if (!draft.ok) return draft;
  const res = await gmail<unknown>(
    store,
    integration,
    `/messages/${draft.value.message.id}/trash`,
    {
      method: 'POST',
    },
  );
  return res.ok ? ok(true) : res;
}

/** A new label of the person's own, from the Label menu's "Create new". Refuses without the grant. */
export async function createLabel(
  store: DataStore,
  integration: Integration,
  name: string,
): Promise<Result<{ id: string; name: string }>> {
  if (!canSend(integration)) return err('forbidden', 'Creating labels needs sending turned on.');
  const clean = name
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 225);
  if (!clean) return err('invalid_input', 'Name the label first.');
  const res = await gmail<{ id: string; name: string }>(store, integration, '/labels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: clean,
      labelListVisibility: 'labelShow',
      messageListVisibility: 'show',
    }),
  });
  return res.ok ? ok({ id: res.value.id, name: res.value.name }) : res;
}

const OWN_LABEL = /^Label_[0-9A-Za-z]{1,40}$/;

/**
 * Edit one of the person's own labels (Gmail's label ⋮: Label colour, Edit
 * name), from a person's click. The colour must be one of Gmail's own
 * palette pairs (lib/email/label-colors.ts). Never a system label.
 */
export async function updateLabel(
  store: DataStore,
  integration: Integration,
  id: string,
  patch: { name?: string; color?: { bg: string; fg: string } },
): Promise<Result<{ id: string; name: string }>> {
  if (!canSend(integration)) return err('forbidden', 'Editing labels needs sending turned on.');
  if (!OWN_LABEL.test(id)) return err('invalid_input', 'Only your own labels can be edited.');
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const clean = patch.name
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 225);
    if (!clean) return err('invalid_input', 'Name the label first.');
    body.name = clean;
  }
  if (patch.color) {
    body.color = { backgroundColor: patch.color.bg, textColor: patch.color.fg };
  }
  if (Object.keys(body).length === 0) return err('invalid_input', 'Nothing to change.');
  const res = await gmail<{ id: string; name: string }>(store, integration, `/labels/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.ok ? ok({ id: res.value.id, name: res.value.name }) : res;
}

/**
 * Gmail's "Remove label", from a person's click and its confirm: Gmail's
 * labels.delete takes the label off every message and deletes the label.
 * The mail itself stays where else it is filed; nothing is deleted.
 */
export async function deleteLabel(
  store: DataStore,
  integration: Integration,
  id: string,
): Promise<Result<true>> {
  if (!canSend(integration)) return err('forbidden', 'Removing labels needs sending turned on.');
  if (!OWN_LABEL.test(id)) return err('invalid_input', 'Only your own labels can be removed.');
  const res = await gmail<unknown>(store, integration, `/labels/${id}`, { method: 'DELETE' });
  return res.ok ? ok(true) : res;
}

/* ----------------------------------------------- Space labels (D-082) -- */

/** One of the person's own labels, by id and full name ("Kraken Spaces/Athena"). */
export interface OwnLabel {
  id: string;
  name: string;
}

/** The mailbox's own labels (no system ones), for the Space labels to find theirs by name. */
export async function listOwnLabels(
  store: DataStore,
  integration: Integration,
): Promise<Result<OwnLabel[]>> {
  const res = await gmail<{ labels?: { id: string; name: string; type?: string }[] }>(
    store,
    integration,
    '/labels',
  );
  if (!res.ok) return res;
  return ok(
    (res.value.labels ?? [])
      .filter((l) => OWN_LABEL.test(l.id))
      .map((l) => ({ id: l.id, name: l.name })),
  );
}

/**
 * A new label with a colour from Gmail's own palette, for a Space's label and
 * the "Kraken Spaces" parent above them. Refuses without the grant.
 */
export async function createColoredLabel(
  store: DataStore,
  integration: Integration,
  name: string,
  color: { bg: string; fg: string },
): Promise<Result<OwnLabel>> {
  const made = await createLabel(store, integration, name);
  if (!made.ok) return made;
  // A colour Gmail refuses leaves the label plain; it is still made.
  await updateLabel(store, integration, made.value.id, { color }).catch(() => null);
  return made;
}

/**
 * Message ids (with their thread) matching a Gmail search, or carrying one
 * label, newest first, up to `max`. Read-only: the Space labels compare what
 * matches with what is labelled. `capped` says more were left unread.
 */
export async function listMessageRefs(
  store: DataStore,
  integration: Integration,
  by: { q: string } | { labelId: string },
  max: number,
): Promise<Result<{ refs: { id: string; threadId: string }[]; capped: boolean }>> {
  const refs: { id: string; threadId: string }[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ maxResults: '500' });
    if ('q' in by) params.set('q', by.q);
    else if (OWN_LABEL.test(by.labelId)) params.set('labelIds', by.labelId);
    else return err('invalid_input', 'Only your own labels can be listed.');
    if (pageToken) params.set('pageToken', pageToken);
    const page = await gmail<{
      messages?: { id: string; threadId: string }[];
      nextPageToken?: string;
    }>(store, integration, `/messages?${params.toString()}`);
    if (!page.ok) return page;
    refs.push(...(page.value.messages ?? []));
    pageToken = page.value.nextPageToken;
  } while (pageToken && refs.length < max);
  return ok({ refs: refs.slice(0, max), capped: Boolean(pageToken) || refs.length > max });
}

/**
 * Put one of the person's own labels on, or take it off, many messages at
 * once (Gmail's batchModify, 1000 a call). Only a `Label_…` id: never a
 * system label, so this cannot archive, read, star, trash or spam anything.
 */
export async function setLabelOnMessages(
  store: DataStore,
  integration: Integration,
  labelId: string,
  ids: string[],
  on: boolean,
): Promise<Result<number>> {
  if (!canSend(integration)) return err('forbidden', 'Labelling needs sending turned on.');
  if (!OWN_LABEL.test(labelId)) return err('invalid_input', 'Only your own labels can be set.');
  let done = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    const res = await gmail<unknown>(store, integration, '/messages/batchModify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        on ? { ids: chunk, addLabelIds: [labelId] } : { ids: chunk, removeLabelIds: [labelId] },
      ),
    });
    if (!res.ok) return done ? ok(done) : res;
    done += chunk.length;
  }
  return ok(done);
}

/** A header value, RFC 2047-encoded when it is not plain ASCII (a subject with an em dash). */
export function encodeHeaderValue(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/**
 * An address header (To, Cc) with each non-ASCII display name RFC 2047-encoded,
 * as in `Zoë Park <zoe@x.example>`: the intro draft writes names from records.
 * Plain ASCII, and anything not in that simple form, goes as it was.
 */
export function encodeAddressHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return clean.replace(
    /(^|,\s*)([^<>",]*[^\x20-\x7e][^<>",]*?)\s*<([^<>\s]+)>/g,
    (_whole, lead: string, name: string, address: string) =>
      `${lead}${encodeHeaderValue(name)} <${address}>`,
  );
}

/**
 * Addresses for a Cc or Bcc header: bare addresses that pass the campaign
 * address check, which already rules out spaces, commas, quotes and angle
 * brackets, so nothing can split the header or smuggle in another one.
 * Anything else is dropped rather than sent.
 */
function copyHeaderValue(addresses: readonly string[] | undefined): string {
  const safe = (addresses ?? [])
    .map((a) => a.replace(/[\r\n]+/g, '').trim())
    .filter((a) => isEmail(a));
  return [...new Set(safe)].join(', ');
}

/**
 * One campaign email as RFC 2822: plain and HTML alternatives (the HTML
 * already carries the signature and, when the campaign tracks, the pixel and
 * tracked links), attachments, and, only when the campaign has its
 * unsubscribe link switched on, the List-Unsubscribe headers mail providers
 * show as their own unsubscribe button. Exported for tests.
 *
 * Cc and Bcc appear only when the campaign copies someone; with none, there
 * is no Cc or Bcc line at all and the message is byte for byte what it was
 * before copies existed. The Bcc line is the only place a blind copy is
 * named: Gmail's messages.send reads To, Cc and Bcc from the raw message to
 * decide who it is delivered to, and is expected to strip the Bcc header
 * from the copies it delivers (keeping it only on the sender's Sent copy).
 * That stripping is Gmail's behaviour, not ours, and must be verified with an
 * owned-inbox test (send to an inbox you control, BCC another you control,
 * and check the To copy's raw headers show no Bcc) before a real campaign
 * uses BCC.
 */
export function buildCampaignMime(input: {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: MimeAttachment[];
  listUnsubscribe?: string | null;
  cc?: readonly string[];
  bcc?: readonly string[];
}): string {
  const stamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const alt = `a_${stamp}`;
  const mixed = `m_${stamp}`;
  const clean = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();
  const quoted = (v: string) => v.replace(/[\r\n"]+/g, ' ').trim();
  const wrap = (data: Buffer) => (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
  const cc = copyHeaderValue(input.cc);
  const bcc = copyHeaderValue(input.bcc);
  const alternative = [
    `--${alt}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(Buffer.from(input.text, 'utf8')),
    `--${alt}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(Buffer.from(input.html, 'utf8')),
    `--${alt}--`,
  ];
  const headers = [
    `From: ${clean(input.from)}`,
    `To: ${clean(input.to)}`,
    cc ? `Cc: ${cc}` : '',
    bcc ? `Bcc: ${bcc}` : '',
    `Subject: ${encodeHeaderValue(input.subject)}`,
    input.listUnsubscribe ? `List-Unsubscribe: <${clean(input.listUnsubscribe)}>` : '',
    input.listUnsubscribe ? 'List-Unsubscribe-Post: List-Unsubscribe=One-Click' : '',
    'MIME-Version: 1.0',
  ].filter(Boolean);
  if (!input.attachments?.length) {
    return [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${alt}"`,
      '',
      ...alternative,
      '',
    ].join('\r\n');
  }
  const parts = input.attachments.flatMap((a) => [
    `--${mixed}`,
    `Content-Type: ${quoted(a.mimeType) || 'application/octet-stream'}; name="${quoted(a.filename)}"`,
    `Content-Disposition: attachment; filename="${quoted(a.filename)}"`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap(a.data),
  ]);
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    ...alternative,
    ...parts,
    `--${mixed}--`,
    '',
  ].join('\r\n');
}

/**
 * Send one campaign email to one recipient from the connected mailbox (plus
 * whoever the campaign copies, when it copies anyone). Called only by a
 * campaign batch that a person confirmed and is driving from their open page,
 * or by "Send test to me", which never copies anyone. Refuses without the
 * send grant.
 */
export async function sendCampaignEmail(
  store: DataStore,
  integration: Integration,
  input: {
    to: string;
    subject: string;
    html: string;
    text: string;
    attachments?: MimeAttachment[];
    listUnsubscribe?: string | null;
    cc?: readonly string[];
    bcc?: readonly string[];
  },
): Promise<Result<{ messageId: string; threadId: string }>> {
  if (!canSend(integration)) return err('forbidden', 'Sending is not turned on for this mailbox.');
  if (!input.to.trim()) return err('invalid_input', 'No recipient.');
  if (!input.text.trim()) return err('invalid_input', 'The email is empty.');
  const raw = buildCampaignMime({ ...input, from: integration.account_email ?? '' });
  const sent = await gmail<{ id: string; threadId: string }>(
    store,
    integration,
    '/messages/send?uploadType=media',
    { method: 'POST', headers: { 'Content-Type': 'message/rfc822' }, body: raw },
    UPLOAD_BASE,
  );
  if (!sent.ok) return sent;
  return ok({ messageId: sent.value.id, threadId: sent.value.threadId });
}
