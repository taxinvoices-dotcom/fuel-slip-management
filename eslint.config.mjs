// WHY: one flat config at the root covers every workspace. A package-level config would let the API and the web app drift onto different rules.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      'coverage/**',
      'playwright-report/**',
      'apps/web/e2e/.auth/**',
      'apps/web/e2e/.generated/**',
      'tests/load/results/**',
      'tests/load/.generated/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // WHY: formatting belongs to Prettier. Leaving those rules on in ESLint makes lint and format disagree on every commit.
  prettier,
  {
    rules: {
      // WHY: a leading underscore marks a value that is required by a signature but unused so far, without hiding real unused code.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: [
      'scripts/**/*.{js,mjs,cjs}',
      'apps/**/*.{mjs,cjs}',
      '*.{mjs,cjs}',
      'apps/web/e2e/**/*.{ts,tsx}',
      'apps/web/playwright.config.ts',
      'tests/load/**/*.js',
    ],
    languageOptions: {
      // WHY: these files run in Node, before any browser exists. The recommended rules assume a page,
      // so process and console look undefined and the commit hook rejects a valid script.
      // apps/**/*.mjs is included because the log summariser and the size-limit config are Node scripts too.
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        crypto: 'readonly',
      },
    },
  },
  {
    files: ['tests/load/**/*.js'],
    languageOptions: {
      // WHY: k6 injects these names. Without them, lint treats a valid load script as using undefined variables.
      globals: {
        __ENV: 'readonly',
        __VU: 'readonly',
        __ITER: 'readonly',
        open: 'readonly',
        console: 'readonly',
        Math: 'readonly',
        JSON: 'readonly',
        Date: 'readonly',
        Array: 'readonly',
        String: 'readonly',
        Error: 'readonly',
        parseInt: 'readonly',
        ArrayBuffer: 'readonly',
        Uint8Array: 'readonly',
        encodeURIComponent: 'readonly',
        Object: 'readonly',
      },
    },
  },
);
