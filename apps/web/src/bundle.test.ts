import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const forbidden = ['xlsx', 'exceljs', 'jspdf', 'pdfmake', 'pdf-lib', 'pdfkit', 'pdfjs-dist'];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      found.push(path);
    }
  }
  return found;
}

describe('client bundle', () => {
  it('does not import spreadsheet or pdf libraries', () => {
    const packageJson = readFileSync(join(webRoot, 'package.json'), 'utf8');
    for (const name of forbidden) {
      expect(packageJson.includes(`"${name}"`)).toBe(false);
    }
    for (const file of sourceFiles(join(webRoot, 'src'))) {
      if (file.endsWith(`${join('src', 'bundle.test.ts')}`)) {
        continue;
      }
      const text = readFileSync(file, 'utf8');
      for (const name of forbidden) {
        const imported =
          text.includes(`from '${name}'`) ||
          text.includes(`from "${name}"`) ||
          text.includes(`require('${name}')`) ||
          text.includes(`require("${name}")`);
        expect(imported, file).toBe(false);
      }
    }
  });

  it('loads each page lazily and keeps React and the router in the vendor chunk', () => {
    const router = readFileSync(join(webRoot, 'src/app/router.tsx'), 'utf8');
    expect(router.includes("from '../pages/")).toBe(false);
    expect(router.includes("import('../pages/LoginPage/LoginPage.tsx')")).toBe(true);
    expect(router.includes("import('../pages/MfaSetupPage/MfaSetupPage.tsx')")).toBe(true);
    expect(router.includes("import('../pages/AdminAuditPage/AdminAuditPage.tsx')")).toBe(true);
    const vite = readFileSync(join(webRoot, 'vite.config.ts'), 'utf8');
    expect(vite.includes("return 'vendor'")).toBe(true);
    expect(vite.includes('BROTLI_PARAM_QUALITY]: 11')).toBe(true);
  });
});
