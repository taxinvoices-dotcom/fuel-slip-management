import { assert, describe, it } from './node-compat.ts';
import {
  accessLogsEnabled,
  redactRequestUrl,
  serializeRequestLog,
  serializeResponseLog,
} from '../src/lib/request-log.ts';

describe('request log url', () => {
  it('drops a search that may be an email and keeps the path', () => {
    const url = '/api/admin/users?limit=50&q=driver.one%40example.com';
    assert.equal(redactRequestUrl(url), '/api/admin/users?limit=50&q=[redacted]');
  });

  it('logs the method and path and leaves the cookie and session header out', () => {
    const incoming = {
      id: 'req-1',
      method: 'POST',
      url: '/api/slips?q=driver.one%40example.com',
      headers: { cookie: 'fsid=secret-session' },
    };
    const logged = serializeRequestLog(incoming);
    assert.deepEqual(logged, {
      id: 'req-1',
      method: 'POST',
      url: '/api/slips?q=[redacted]',
    });
    assert.equal(JSON.stringify(logged).includes('secret-session'), false);
    const outgoing = {
      statusCode: 201,
      headers: { 'set-cookie': 'fsid=secret-session' },
    };
    assert.deepEqual(serializeResponseLog(outgoing), { statusCode: 201 });
  });

  it('builds access logs only when the logger will keep an info line', () => {
    assert.equal(accessLogsEnabled({ isLevelEnabled: (level) => level === 'info' }), true);
    assert.equal(accessLogsEnabled({ isLevelEnabled: () => false }), false);
  });
});
