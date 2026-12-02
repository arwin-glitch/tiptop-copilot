import 'server-only';
import type { DataStore } from '@/lib/db/store';
import { getAccessToken } from '@/lib/google/oauth';
import { PHOTO_SCOPES } from '@/lib/google/send-scopes';
import { log } from '@/lib/security/redact';
import type { Integration } from '@/lib/types/domain';

/**
 * The picture Gmail itself shows for a sender: their Google profile photo,
 * read through the People API (their contact, or "other contacts" for people
 * the mailbox has emailed). Read-only, needs the opt-in "Turn on profile
 * photos" grant, and every failure is just "no photo" so the avatar falls
 * back to Gravatar, the company logo, then the initial.
 */

const PEOPLE = 'https://people.googleapis.com/v1';

export function canReadPhotos(integration: Integration | null | undefined): boolean {
  return Boolean(integration && PHOTO_SCOPES.every((s) => integration.scopes.includes(s)));
}

interface PersonResult {
  person?: {
    emailAddresses?: { value?: string }[];
    photos?: { url?: string; default?: boolean; metadata?: { primary?: boolean } }[];
  };
}

function photoOf(results: PersonResult[] | undefined, address: string): string | null {
  for (const r of results ?? []) {
    const mine = r.person?.emailAddresses?.some((e) => e.value?.toLowerCase() === address);
    if (!mine) continue;
    const photos = (r.person?.photos ?? []).filter((p) => p.url && !p.default);
    const best = photos.find((p) => p.metadata?.primary) ?? photos[0];
    if (best?.url) return best.url;
  }
  return null;
}

async function getJson<T>(url: string, token: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      log.warn('People photo lookup failed', { status: res.status });
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/**
 * Google's contact searches answer from a cache it fills on an empty query
 * ("send a warmup request"): without it, the first searches come back empty.
 * Warmed once an hour per mailbox.
 */
const warmed = new Map<string, number>();
async function warmUp(integrationId: string, token: string): Promise<void> {
  const at = warmed.get(integrationId) ?? 0;
  if (Date.now() - at < 60 * 60_000) return;
  warmed.set(integrationId, Date.now());
  await Promise.all([
    getJson(`${PEOPLE}/people:searchContacts?query=&readMask=emailAddresses,photos`, token),
    getJson(`${PEOPLE}/otherContacts:search?query=&readMask=emailAddresses,photos`, token),
  ]);
  // Google asks for a moment between the warm-up and the real search.
  await new Promise((r) => setTimeout(r, 1500));
}

/** A sender's Google profile photo address, else null. */
export async function googlePhotoUrl(
  store: DataStore,
  integration: Integration,
  address: string,
): Promise<string | null> {
  if (!canReadPhotos(integration)) return null;
  const token = await getAccessToken(store, integration);
  if (!token.ok) return null;
  const who = address.toLowerCase();
  const query = encodeURIComponent(who);
  await warmUp(integration.id, token.value);

  // The mailbox's own picture (Gmail's round photo beside "me").
  if (integration.account_email?.toLowerCase() === who) {
    const me = await getJson<{ photos?: { url?: string; default?: boolean }[] }>(
      `${PEOPLE}/people/me?personFields=photos`,
      token.value,
    );
    const own = me?.photos?.find((p) => p.url && !p.default)?.url;
    if (own) return own;
  }
  const contacts = await getJson<{ results?: PersonResult[] }>(
    `${PEOPLE}/people:searchContacts?query=${query}&readMask=emailAddresses,photos&pageSize=5`,
    token.value,
  );
  const fromContact = photoOf(contacts?.results, who);
  if (fromContact) return fromContact;
  const other = await getJson<{ results?: PersonResult[] }>(
    `${PEOPLE}/otherContacts:search?query=${query}&readMask=emailAddresses,photos&pageSize=5`,
    token.value,
  );
  return photoOf(other?.results, who);
}
