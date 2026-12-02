/**
 * Gmail's "Inbox type" (Settings > Inbox), kept in Kraken: Default, Important
 * first, Unread first, Starred first, Priority Inbox and Multiple inboxes.
 *
 * Gmail's own setting cannot be read or changed through its API, so Kraken
 * holds its own copy (per device). The two are kept equal by hand-off: the
 * assistant reads Gmail's Settings page and this value, and sets the one that
 * differs. Sections are Gmail searches, written the way Gmail's Multiple
 * inboxes settings write them.
 */

export const INBOX_TYPES = [
  'default',
  'important-first',
  'unread-first',
  'starred-first',
  'priority',
  'multiple',
] as const;
export type InboxType = (typeof INBOX_TYPES)[number];

export const INBOX_TYPE_NAMES: Record<InboxType, string> = {
  default: 'Default',
  'important-first': 'Important first',
  'unread-first': 'Unread first',
  'starred-first': 'Starred first',
  priority: 'Priority Inbox',
  multiple: 'Multiple inboxes',
};

export const INBOX_TYPE_KEY = 'kraken.inbox.type';
export const INBOX_SECTIONS_KEY = 'kraken.inbox.sections';

export interface InboxSection {
  id: string;
  name: string;
  /** A Gmail search; always inside the inbox. */
  q: string;
  /** Conversations shown (Gmail: up to 50 per section). */
  max: number;
}

export function parseInboxType(value: string | null): InboxType {
  return (INBOX_TYPES as readonly string[]).includes(value ?? '')
    ? (value as InboxType)
    : 'default';
}

/** The first-three types and Priority Inbox have fixed sections, as in Gmail. */
const FIXED: Record<Exclude<InboxType, 'default' | 'multiple'>, InboxSection[]> = {
  'important-first': [{ id: 'important', name: 'Important', q: 'in:inbox is:important', max: 10 }],
  'unread-first': [{ id: 'unread', name: 'Unread', q: 'in:inbox is:unread', max: 10 }],
  'starred-first': [{ id: 'starred', name: 'Starred', q: 'in:inbox is:starred', max: 10 }],
  priority: [
    {
      id: 'important-unread',
      name: 'Important and unread',
      q: 'in:inbox is:important is:unread',
      max: 10,
    },
    { id: 'starred', name: 'Starred', q: 'in:inbox is:starred', max: 10 },
  ],
};

/** Nick's four sections (Eisenhower, from the hidden Q labels), the Multiple inboxes start. */
export const DEFAULT_SECTIONS: InboxSection[] = [
  { id: 's1', name: 'Urgent and important', q: 'in:inbox label:q1', max: 25 },
  { id: 's2', name: 'Important, not urgent', q: 'in:inbox label:q2', max: 25 },
  { id: 's3', name: 'Urgent, not important', q: 'in:inbox label:q3', max: 25 },
  {
    id: 's4',
    name: 'Not urgent, not important',
    q: 'in:inbox -category:promotions -category:social -category:updates -category:forums -label:q1 -label:q2 -label:q3',
    max: 25,
  },
];

const MAX_SECTIONS = 5;

/** Sections saved by the person, or null when none are usable. */
export function parseSections(value: string | null): InboxSection[] | null {
  if (!value) return null;
  try {
    const raw = JSON.parse(value) as unknown;
    if (!Array.isArray(raw)) return null;
    const out: InboxSection[] = [];
    for (const item of raw.slice(0, MAX_SECTIONS)) {
      if (!item || typeof item !== 'object') continue;
      const { id, name, q, max } = item as Record<string, unknown>;
      if (typeof name !== 'string' || typeof q !== 'string' || !q.trim()) continue;
      out.push({
        id: typeof id === 'string' && id ? id : `s${out.length + 1}`,
        name: name.trim().slice(0, 60) || `Section ${out.length + 1}`,
        q: q.trim().slice(0, 300),
        max: typeof max === 'number' && max >= 1 && max <= 50 ? Math.floor(max) : 25,
      });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** The sections drawn above the inbox for a type (none for Default). */
export function sectionsFor(type: InboxType, custom: InboxSection[] | null): InboxSection[] {
  if (type === 'default') return [];
  if (type === 'multiple') return custom ?? DEFAULT_SECTIONS;
  return FIXED[type];
}

/**
 * Whether the main list drops what a section above it already shows. Gmail's
 * "first" types and Priority Inbox end in "Everything else"; Multiple inboxes
 * shows the whole inbox under its sections.
 */
export function hidesSectionRows(type: InboxType): boolean {
  return type !== 'default' && type !== 'multiple';
}
