/**
 * A Gmail draft's signature, kept apart from the words a person edits.
 *
 * Gmail (and Kraken, when it sends) puts the signature in
 * `<div class="gmail_signature">`, often with a linked logo. The compose
 * editor keeps only simple formatting, so a draft opened there would lose
 * the logo and the signature's layout on its next save. Instead the
 * signature is lifted out when the draft opens and put back, untouched,
 * when it is saved.
 */

const SIG_OPEN = /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bgmail_signature\b[^"']*["'][^>]*>/i;

/** The draft split into its editable words and its signature's inner HTML (null when none). */
export function splitSignature(html: string): { body: string; signature: string | null } {
  const open = SIG_OPEN.exec(html);
  if (!open) return { body: html, signature: null };
  const start = open.index;
  const innerStart = start + open[0].length;
  const tags = /<\/?div\b[^>]*>/gi;
  tags.lastIndex = innerStart;
  let depth = 1;
  let end = -1;
  let innerEnd = -1;
  for (let m = tags.exec(html); m; m = tags.exec(html)) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) {
      innerEnd = m.index;
      end = m.index + m[0].length;
      break;
    }
  }
  if (end < 0) return { body: html, signature: null };
  const before = html
    .slice(0, start)
    // Gmail's "-- " line and the spacing it puts above the signature.
    .replace(
      /(?:\s*<br[^>]*>)*\s*(?:<span[^>]*gmail_signature_prefix[^>]*>[^<]*<\/span>\s*<br[^>]*>|--(?:\s|&nbsp;)*<br[^>]*>)?\s*(?:<br[^>]*clear[^>]*>)?\s*$/i,
      '',
    );
  // A "--" left at the end of a block (a draft saved before this was done).
  const tidy = before.replace(/--(?:\s|&nbsp;)*((?:<\/div>\s*)*)(?:<br[^>]*>\s*)*$/i, '$1');
  return { body: tidy + html.slice(end), signature: html.slice(innerStart, innerEnd) };
}

/**
 * `https://www.google.com/url?q=<real>&sa=...` back to `<real>`, in every
 * href: Gmail wraps links that way in some copies of a message, and a saved
 * draft must carry the clean address.
 */
export function unwrapGoogleRedirects(html: string): string {
  return html.replace(
    /(\bhref\s*=\s*)(["'])(https?:\/\/(?:www\.)?google\.com\/url\?[^"']*)\2/gi,
    (whole, attr: string, quote: string, url: string) => {
      const clean = unwrapUrl(url);
      return clean ? `${attr}${quote}${clean}${quote}` : whole;
    },
  );
}

export function unwrapUrl(url: string): string | null {
  try {
    const parsed = new URL(url.replace(/&amp;/g, '&'));
    if (!/^(www\.)?google\.com$/i.test(parsed.hostname) || parsed.pathname !== '/url') return null;
    const target = parsed.searchParams.get('q') ?? parsed.searchParams.get('url');
    if (!target || !/^(https?:\/\/|mailto:)/i.test(target)) return null;
    return target.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  } catch {
    return null;
  }
}
