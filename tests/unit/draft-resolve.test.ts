import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const calls: string[] = [];
vi.mock('@/lib/google/gmail-get', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  return {
    ...real,
    gmailGet: vi.fn(async (_s: unknown, _i: unknown, path: string) => {
      calls.push(path);
      if (path.startsWith('/drafts/r-1?')) return { ok: true, value: { id: 'r-1' } };
      if (path.startsWith('/drafts/')) return { ok: false, error: { code: 'not_found' } };
      return {
        ok: true,
        value: {
          drafts: [
            { id: 'r-9', message: { id: 'aaaaaaaaaaaa01', threadId: 'bbbbbbbbbbbb01' } },
            { id: 'r-8', message: { id: 'aaaaaaaaaaaa02', threadId: 'bbbbbbbbbbbb01' } },
          ],
        },
      };
    }),
  };
});

const { resolveDraftId } = await import('@/lib/google/gmail-inbox');
const store = {} as never;
const integration = { id: 'i1' } as never;

describe('a draft link finds its draft', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('by the draft id itself', async () => {
    expect(await resolveDraftId(store, integration, 'r-1')).toBe('r-1');
    expect(calls).toHaveLength(1);
  });

  it("by the draft's message id, which changes on every save", async () => {
    expect(await resolveDraftId(store, integration, 'aaaaaaaaaaaa02')).toBe('r-8');
  });

  it('by its thread, newest draft first', async () => {
    expect(await resolveDraftId(store, integration, 'bbbbbbbbbbbb01')).toBe('r-9');
  });

  it('and says so when there is none', async () => {
    expect(await resolveDraftId(store, integration, 'cccccccccccc01')).toBeNull();
  });
});
