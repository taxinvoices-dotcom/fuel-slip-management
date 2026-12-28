import { describe, expect, it } from 'vitest';
import { endpointSamples } from './api-schemas.ts';

describe('endpoint samples', () => {
  it('parses a sample response for every endpoint with that endpoint schema', () => {
    const seen = new Set<string>();
    expect(endpointSamples.length).toBeGreaterThan(40);
    for (const sample of endpointSamples) {
      const key = `${sample.method} ${sample.path}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      const parsed = sample.schema.safeParse(sample.body);
      expect(parsed.success, key).toBe(true);
    }
  });
});
