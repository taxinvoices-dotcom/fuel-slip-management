import { createInterface } from 'node:readline';

const counts = new Map();
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    continue;
  }
  if (row?.msg === 'unhandled error') {
    const name = typeof row.errorName === 'string' ? row.errorName : 'unknown';
    const code =
      row.errorCode === undefined || row.errorCode === null ? 'none' : String(row.errorCode);
    const errorKey = `unhandled ${name} ${code}`;
    counts.set(errorKey, (counts.get(errorKey) ?? 0) + 1);
  }
  const url = row?.req?.url;
  const status = row?.res?.statusCode;
  if (typeof url !== 'string' || typeof status !== 'number') {
    continue;
  }
  const path = url.split('?')[0];
  if (path !== '/api/slips' && path !== '/api/finance/totals/summary') {
    continue;
  }
  const key = `${path} ${status}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
for (const [key, count] of [...counts.entries()].sort()) {
  console.log(count, key);
}
