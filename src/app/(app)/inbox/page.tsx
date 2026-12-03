import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { timed } from '@/lib/util/timing';
import { requireAuth } from '@/lib/auth/session';
import {
  gmailDraftHref,
  inboxDraftParam,
  inboxThreadParam,
  wantsGmail,
} from '@/lib/email/thread-links';
import { readDraftFull, resolveDraftId } from '@/lib/google/gmail-inbox';
import { getPrimaryIntegration } from '@/lib/services/inbox';
import { isDemoMode } from '@/lib/config/env';
import { getStore } from '@/lib/runtime';
import { gmailHrefForLink, listLiveThreads, openFromLink } from '@/lib/services/inbox-live';
import { INBOX_SHELL } from '@/lib/email/inbox-folders';
import { PAGE_HEADERS } from '@/lib/shell/page-headers';
import { PageHeader, PageShell } from '@/components/shell/page-header';
import { LoadingBodyShape } from '@/components/shell/tab-loading';
import { LiveInbox } from '@/components/inbox/live-inbox';

export const metadata: Metadata = { title: 'Inbox' };
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function InboxPage({ searchParams }: { searchParams: SearchParams }) {
  // A synced email's "Gmail" link comes by way of here (`&open=gmail`): only
  // the server can look up its Gmail id. When the id stands for no email,
  // the Inbox opens and says so instead.
  const params = await searchParams;
  const wanted = inboxThreadParam(params);
  const draft = inboxDraftParam(params);
  // A draft's "Gmail" link without its message id comes by way of here too.
  if (draft && wantsGmail(params) && !isDemoMode()) {
    const auth = await requireAuth();
    const integration = await getPrimaryIntegration(getStore(), auth.organizationId).catch(
      () => null,
    );
    const id = integration ? await resolveDraftId(getStore(), integration, draft) : null;
    const full = integration && id ? await readDraftFull(getStore(), integration, id) : null;
    const href =
      full?.ok && integration
        ? gmailDraftHref(full.value.messageId, integration.account_email)
        : null;
    if (href) redirect(href);
  }
  if (wanted && wantsGmail(params)) {
    const auth = await requireAuth();
    const href = await gmailHrefForLink(getStore(), auth.organizationId, wanted);
    if (href) redirect(href);
  }
  return (
    <PageShell className={INBOX_SHELL}>
      <PageHeader title={PAGE_HEADERS.inbox.title} subtitle={PAGE_HEADERS.inbox.subtitle} />
      <Suspense fallback={<LoadingBodyShape body="inbox" />}>
        <InboxContent wanted={wanted} draft={draft} query={searchQuery(params.q)} />
      </Suspense>
    </PageShell>
  );
}

/** `?q=` opens the Inbox on that search (the Calendar card's "Search the Inbox for …"). */
function searchQuery(value: string | string[] | undefined): string {
  const q = typeof value === 'string' ? value.trim() : '';
  return q.slice(0, 200);
}

/**
 * `?thread=<id>` (a thread or a message id, or Kraken's id for a synced
 * email, from a "Kraken" email link anywhere in the app; `?message=` in
 * older links) opens that conversation in the reading pane, wherever it is
 * filed, alongside the Primary list. Opening it changes nothing in Gmail; a
 * bad or unknown id says it couldn't open the email.
 *
 * `?draft=<id>` (a Gmail draft id, or its message or thread id) opens that
 * draft in a compose window over the Inbox, ready to edit or send.
 */
async function InboxContent({
  wanted,
  draft,
  query,
}: {
  wanted: string | null;
  draft: string | null;
  query: string;
}) {
  const auth = await requireAuth();
  const store = getStore();
  const [initial, opened] = await Promise.all([
    timed('inbox', 'listLiveThreads', () =>
      listLiveThreads(store, auth.organizationId, { tab: 'primary', q: query || undefined }),
    ),
    wanted ? openFromLink(store, auth.organizationId, wanted) : null,
  ]);
  return (
    <LiveInbox
      key={`${wanted ?? 'inbox'}|${draft ?? ''}|${query}`}
      openDraftId={draft}
      initial={initial}
      timeZone={auth.profile.timezone}
      opened={opened}
      initialQuery={query}
    />
  );
}
