import { assert, describe, it } from './node-compat.ts';
import { redactRequestUrl } from '../src/lib/request-log.ts';

describe('request log url', () => {
  it('drops a search that may be an email and keeps the path', () => {
    const url = '/api/admin/users?limit=50&q=driver.one%40example.com';
    assert.equal(redactRequestUrl(url), '/api/admin/users?limit=50&q=[redacted]');
  });
});
