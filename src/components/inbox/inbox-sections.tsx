'use client';

import * as React from 'react';
import type { InboxSection } from '@/lib/email/inbox-type';
import type { LiveThreadRow } from '@/lib/services/inbox-live';

interface Loaded {
  rows: LiveThreadRow[];
  state: 'loading' | 'ok' | 'error';
}

/**
 * The sections above the inbox for Multiple inboxes, Priority Inbox and the
 * "first" types, each a Gmail search of its own. Re-read whenever `tick`
 * changes (the inbox list itself reloaded), so a change made anywhere shows
 * in every section.
 */
export function InboxSections({
  sections,
  tick,
  renderRow,
  onSeeAll,
  onIds,
}: {
  sections: InboxSection[];
  tick: unknown;
  renderRow: (row: LiveThreadRow) => React.ReactNode;
  onSeeAll: (q: string) => void;
  /** Every conversation shown in the sections, so the list below can leave them out. */
  onIds: (ids: Set<string>) => void;
}) {
  const [loaded, setLoaded] = React.useState<Record<string, Loaded>>({});
  const key = sections.map((s) => `${s.id}|${s.q}|${s.max}`).join('\n');

  React.useEffect(() => {
    let live = true;
    void Promise.all(
      sections.map(async (s) => {
        try {
          const params = new URLSearchParams({ folder: 'inbox', category: 'all', q: s.q });
          const res = await fetch(`/api/inbox/threads?${params.toString()}`, { cache: 'no-store' });
          if (!res.ok) throw new Error('read failed');
          const body = (await res.json()) as { rows?: LiveThreadRow[] };
          return [s.id, { rows: (body.rows ?? []).slice(0, s.max), state: 'ok' as const }] as const;
        } catch {
          return [s.id, { rows: [], state: 'error' as const }] as const;
        }
      }),
    ).then((entries) => {
      if (live) setLoaded(Object.fromEntries(entries));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `sections`
  }, [key, tick]);

  React.useEffect(() => {
    const ids = new Set<string>();
    for (const s of sections) for (const r of loaded[s.id]?.rows ?? []) ids.add(r.id);
    onIds(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onIds is stable in the parent
  }, [loaded, key]);

  return (
    <div>
      {sections.map((s) => {
        const got = loaded[s.id];
        return (
          <section key={s.id} aria-label={s.name} className="border-b border-[var(--border)]">
            <h3 className="flex items-center justify-between bg-[var(--bg-subtle)] px-4 py-1.5 text-xs font-semibold tracking-wide text-[var(--fg-muted)] uppercase">
              <span>{s.name}</span>
              <button
                type="button"
                onClick={() => onSeeAll(s.q)}
                className="font-medium text-[var(--accent)] normal-case hover:underline"
              >
                See all
              </button>
            </h3>
            {!got || got.state === 'loading' ? (
              <p className="px-4 py-3 text-sm text-[var(--fg-subtle)]">Loading…</p>
            ) : got.state === 'error' ? (
              <p className="px-4 py-3 text-sm text-[var(--fg-subtle)]">
                Could not read this section.
              </p>
            ) : got.rows.length === 0 ? (
              <p className="px-4 py-3 text-sm text-[var(--fg-subtle)]">Nothing here.</p>
            ) : (
              <ul>{got.rows.map((row) => renderRow(row))}</ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
