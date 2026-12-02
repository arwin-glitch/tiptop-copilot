import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SECTIONS,
  hidesSectionRows,
  parseInboxType,
  parseSections,
  sectionsFor,
} from '@/lib/email/inbox-type';
import { folderQuery, parseCategory } from '@/lib/email/inbox-folders';

describe('inbox types', () => {
  it('reads a saved type, falling back to Default', () => {
    expect(parseInboxType('multiple')).toBe('multiple');
    expect(parseInboxType('priority')).toBe('priority');
    expect(parseInboxType('nonsense')).toBe('default');
    expect(parseInboxType(null)).toBe('default');
  });

  it('draws no sections for Default and fixed ones for the others', () => {
    expect(sectionsFor('default', null)).toEqual([]);
    expect(sectionsFor('important-first', null).map((s) => s.q)).toEqual(['in:inbox is:important']);
    expect(sectionsFor('priority', null).map((s) => s.name)).toEqual([
      'Important and unread',
      'Starred',
    ]);
  });

  it('Multiple inboxes uses the saved sections, else the four defaults', () => {
    expect(sectionsFor('multiple', null)).toBe(DEFAULT_SECTIONS);
    expect(DEFAULT_SECTIONS).toHaveLength(4);
    const saved = parseSections(JSON.stringify([{ name: 'Mine', q: 'in:inbox label:x', max: 5 }]));
    expect(sectionsFor('multiple', saved)).toEqual([
      { id: 's1', name: 'Mine', q: 'in:inbox label:x', max: 5 },
    ]);
  });

  it('ignores unusable saved sections and caps at five', () => {
    expect(parseSections('not json')).toBeNull();
    expect(parseSections(JSON.stringify([{ name: 'No query' }]))).toBeNull();
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `S${i}`, q: 'in:inbox' }));
    expect(parseSections(JSON.stringify(six))).toHaveLength(5);
  });

  it('only the first-types and Priority Inbox hide what a section shows', () => {
    expect(hidesSectionRows('priority')).toBe(true);
    expect(hidesSectionRows('unread-first')).toBe(true);
    expect(hidesSectionRows('multiple')).toBe(false);
    expect(hidesSectionRows('default')).toBe(false);
  });

  it('the tab-less inbox is the whole inbox', () => {
    expect(parseCategory('all')).toBe('all');
    expect(folderQuery('inbox', 'all')).toEqual({ labelIds: ['INBOX'] });
  });
});

describe('hidden labels', () => {
  it('marks the labels Gmail hides so they never show as chips', async () => {
    const { labelChoices } = await import('@/lib/email/inbox-actions');
    const names = new Map([
      ['Label_1', 'Q2'],
      ['Label_2', '2: FYI'],
    ]);
    const choices = labelChoices(names, undefined, new Set(['Label_1']));
    expect(choices.find((l) => l.name === 'Q2')?.hidden).toBe(true);
    expect(choices.find((l) => l.name === '2: FYI')?.hidden).toBeUndefined();
  });
});
