import { describe, expect, it } from 'vitest';
import { PHOTO_SCOPES } from '@/lib/google/send-scopes';
import { buildAuthorizationUrl } from '@/lib/google/oauth';

describe('profile photo scopes', () => {
  it('are read-only: no scope that can write a contact', () => {
    for (const scope of PHOTO_SCOPES) expect(scope).toMatch(/readonly|userinfo\.profile$/);
  });

  it('are asked for only when photos are turned on', () => {
    const base = buildAuthorizationUrl('state');
    const withPhotos = buildAuthorizationUrl('state', { photos: true });
    if (!base.ok || !withPhotos.ok) return; // Google is not configured in this run
    expect(decodeURIComponent(base.value)).not.toContain('contacts.other.readonly');
    expect(decodeURIComponent(withPhotos.value)).toContain('contacts.other.readonly');
  });
});
