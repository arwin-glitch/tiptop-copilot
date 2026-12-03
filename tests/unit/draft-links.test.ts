import { afterEach, describe, expect, it } from 'vitest';
import {
  draftLinks,
  gmailDraftHref,
  inboxDraftParam,
  isDraftLinkId,
  parseDraftHref,
} from '@/lib/email/thread-links';
import { splitSignature, unwrapGoogleRedirects } from '@/lib/email/draft-signature';
import { sanitizeComposeHtml } from '@/lib/email/compose-html';
import { draftIdInText, OPEN_DRAFT_EVENT, requestOpenDraft } from '@/components/inbox/draft-events';

describe('draft deep links', () => {
  it('reads ?draft= with a draft, message or thread id, and nothing else', () => {
    expect(inboxDraftParam({ draft: 'r-1234567890123' })).toBe('r-1234567890123');
    expect(inboxDraftParam({ draft: 'r987654321' })).toBe('r987654321');
    expect(inboxDraftParam({ draft: '18c2f0a1b2c3d4e5' })).toBe('18c2f0a1b2c3d4e5');
    expect(inboxDraftParam({ draft: 'javascript:alert(1)' })).toBeNull();
    expect(inboxDraftParam({ draft: ['r1', 'r2'] })).toBeNull();
    expect(isDraftLinkId('../etc')).toBe(false);
  });

  it('offers both places to open a draft (the two-link rule)', () => {
    expect(
      draftLinks('r-123', { messageId: '18c2f0a1b2c3d4e5', mailbox: 'gp@example.com' }),
    ).toEqual({
      copilot: '/inbox?draft=r-123',
      gmail:
        'https://mail.google.com/mail/?authuser=gp%40example.com#drafts?compose=18c2f0a1b2c3d4e5',
    });
    // No message id known: Gmail goes by way of the Inbox, which looks it up.
    expect(draftLinks('r-123')).toEqual({
      copilot: '/inbox?draft=r-123',
      gmail: '/inbox?draft=r-123&open=gmail',
    });
    expect(gmailDraftHref('not-hex', null)).toBeNull();
  });

  it('knows a draft link from Kraken or Gmail, and nothing else', () => {
    expect(parseDraftHref('https://kraken.tiptop.vc/inbox?draft=r-55')).toBe('r-55');
    expect(parseDraftHref('/inbox?draft=r-55')).toBe('r-55');
    expect(
      parseDraftHref('https://mail.google.com/mail/?authuser=x#drafts?compose=18c2f0a1b2c3d4e5'),
    ).toBe('18c2f0a1b2c3d4e5');
    expect(parseDraftHref('https://evil.example.com/inbox?draft=r-55')).toBeNull();
    expect(parseDraftHref('https://kraken.tiptop.vc/inbox?thread=18c2f0a1b2c3d4e5')).toBeNull();
  });
});

describe('saving a draft', () => {
  const draft =
    '<div dir="ltr">Hey Sam - thanks!<br><br>Cheers, Nick<br clear="all"><div><br></div>' +
    '<span class="gmail_signature_prefix">-- </span><br>' +
    '<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div>Nick</div>' +
    '<div><a href="https://www.google.com/url?q=https://example.com/fund&amp;sa=D">Fund</a></div>' +
    '<img src="https://ci3.googleusercontent.com/logo.png" width="96"></div></div>';

  it('lifts the signature out whole, logo included, and leaves the words', () => {
    const { body, signature } = splitSignature(draft);
    expect(body).toContain('Cheers, Nick');
    expect(body).not.toContain('gmail_signature');
    expect(body).not.toContain('-- ');
    expect(signature).toContain('<img src="https://ci3.googleusercontent.com/logo.png"');
    // Gmail's plain "-- " line above the signature goes too.
    const plain = splitSignature(
      '<div>Hi</div><div><br><div><br></div>-- <br><div class="gmail_signature"><div>N</div></div></div>',
    );
    expect(plain.body).not.toContain('--');
    expect(plain.signature).toBe('<div>N</div>');
    const resaved = splitSignature(
      '<div>Hi</div><div><br><div><br></div>--</div><br><div class="gmail_signature"><div>N</div></div>',
    );
    expect(resaved.body).not.toContain('--');
    expect(splitSignature('<div>No signature here</div>')).toEqual({
      body: '<div>No signature here</div>',
      signature: null,
    });
  });

  it('takes the google.com/url wrapper off every link', () => {
    const clean = unwrapGoogleRedirects(splitSignature(draft).signature!);
    expect(clean).toContain('href="https://example.com/fund"');
    expect(clean).not.toContain('google.com/url');
    expect(
      sanitizeComposeHtml('<a href="https://www.google.com/url?q=https://x.test/a&sa=D">a</a>'),
    ).toBe('<a href="https://x.test/a">a</a>');
    // A wrapper around something that is not a web or mail link is left alone (and stays inert).
    expect(
      unwrapGoogleRedirects('<a href="https://www.google.com/url?q=javascript:x">a</a>'),
    ).toContain('google.com/url');
  });
});

describe('a voice-made draft opens at once', () => {
  const saved = (globalThis as { window?: unknown }).window;
  afterEach(() => {
    (globalThis as { window?: unknown }).window = saved;
  });

  it('finds the draft link in an answer', () => {
    expect(
      draftIdInText('Saved as a draft - not sent. https://kraken.tiptop.vc/inbox?draft=r-777 ok'),
    ).toBe('r-777');
    expect(draftIdInText('No draft here, https://kraken.tiptop.vc/inbox?thread=abc')).toBeNull();
  });

  it('the Inbox takes it when it is on screen, otherwise the caller links to it', () => {
    const target = new EventTarget();
    (globalThis as { window?: unknown }).window = target;
    expect(requestOpenDraft('r-1')).toBe(false); // nobody listening
    let got: string | null = null;
    target.addEventListener(OPEN_DRAFT_EVENT, (e) => {
      got = (e as CustomEvent<{ id: string }>).detail.id;
      e.preventDefault();
    });
    expect(requestOpenDraft('r-2')).toBe(true);
    expect(got).toBe('r-2');
  });
});
