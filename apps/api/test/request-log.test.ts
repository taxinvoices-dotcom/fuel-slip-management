import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactRequestUrl } from '../src/lib/request-log.ts';

describe('request log url', () => {
  it('drops a search that may be an email and keeps the path', () => {
    const url = '/api/admin/users?limit=50&q=driver.one%40example.com';
    assert.equal(redactRequestUrl(url), '/api/admin/users?limit=50&q=[redacted]');
  });
});
