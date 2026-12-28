import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOpenApiDocument } from '../apps/api/src/openapi.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(repoRoot, 'docs/openapi.json');

/**
 * WHY: CI writes this file and then points Schemathesis at the running API. The bytes are
 * the same document GET /api/openapi.json returns outside production.
 */
const document = buildOpenApiDocument();
writeFileSync(target, `${JSON.stringify(document, null, 2)}\n`);
console.log(`Wrote ${target}`);
