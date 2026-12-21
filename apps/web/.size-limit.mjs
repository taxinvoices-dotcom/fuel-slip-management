import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const assetsDir = 'dist/assets';
const files = readdirSync(assetsDir).filter((name) => name.endsWith('.js'));
const initial = files.filter(
  (name) => name.startsWith('index-') || name.startsWith('vendor-') || name.startsWith('workbox-'),
);
const routes = files.filter((name) => !initial.includes(name));

/**
 * WHY: the first JavaScript a phone downloads is the entry plus the React and router
 * vendor chunk. Each other chunk is one route. The limits are gzipped sizes. A build
 * that crosses either limit fails here, and size-limit prints the measured size.
 */
const checks = [
  {
    name: 'Initial JavaScript',
    path: initial.map((name) => join(assetsDir, name)),
    limit: '150 kB',
    gzip: true,
  },
  ...routes.map((name) => ({
    name: `Route ${name}`,
    path: join(assetsDir, name),
    limit: '60 kB',
    gzip: true,
  })),
];

export default checks;
