import type { AuthProfile } from '@fsms/shared';
import { endpointSamples } from '@fsms/shared';
import { describe, expect, it } from 'vitest';
import type { AuthUser } from '../auth/types.ts';

describe('shared API contract', () => {
  it('parses a sample response for every endpoint with the shared schema', () => {
    const same: AuthUser extends AuthProfile
      ? AuthProfile extends AuthUser
        ? true
        : false
      : false = true;
    expect(same).toBe(true);
    expect(endpointSamples.length).toBeGreaterThan(40);
    for (const sample of endpointSamples) {
      expect(sample.schema.safeParse(sample.body).success, `${sample.method} ${sample.path}`).toBe(
        true,
      );
    }
  });
});
