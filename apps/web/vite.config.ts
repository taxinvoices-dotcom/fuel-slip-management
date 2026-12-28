import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants } from 'node:zlib';
import react from '@vitejs/plugin-react';
import { compression, defineAlgorithm } from 'vite-plugin-compression2';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

const themeColour = '#14532d';

if (process.env.VITEST === 'true') {
  // WHY: the JUnit file is what CI uploads. Vitest does not create the folder itself.
  mkdirSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../test-results'), {
    recursive: true,
  });
}

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon-192.png', 'icon-512.png'],
      manifest: {
        name: 'Fuel Slip Management',
        short_name: 'Fuel Slips',
        description: 'Submit an Engen fuel slip and check the totals.',
        theme_color: themeColour,
        background_color: '#fafaf9',
        display: 'standalone',
        start_url: '/submit',
        lang: 'en-ZA',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      // WHY: a service worker left on during development keeps the previous shell and hides the page just saved.
      devOptions: { enabled: false },
      workbox: {
        // WHY: only the built shell is precached. After the first visit a driver can open the app when the signal at the pump drops.
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webmanifest}'],
        navigateFallback: 'index.html',
        // WHY: /api and photo addresses must not be served from the shell cache or stored for later.
        // A cached slip would hide a correction. Photo URLs are signed links to storage and expire,
        // so the service worker must not cache them.
        navigateFallbackDenylist: [/^\/api\//, /\/photo(?:\/|$|\?)/, /[?&]X-Amz-/i],
        runtimeCaching: [],
      },
    }),
    // WHY: Brotli level 11 is slow, and that cost belongs in the build. The request then
    // reads the .br or .gz file that already exists. The original file stays, so a browser
    // that accepts neither encoding still gets the plain asset.
    compression({
      algorithms: [
        'gzip',
        defineAlgorithm('brotliCompress', {
          params: {
            [constants.BROTLI_PARAM_QUALITY]: 11,
          },
        }),
      ],
      skipIfLargerOrEqual: true,
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        // WHY: the first download is React and the router. Each page stays in the chunk
        // its import() created, so opening Sign in does not also download finance or admin.
        // Spreadsheet and PDF libraries stay off this graph. The API builds those files.
        manualChunks(id) {
          const normalized = id.replaceAll('\\', '/');
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/react-router/') ||
            normalized.includes('/node_modules/scheduler/') ||
            normalized.includes('/node_modules/@tanstack/react-query/')
          ) {
            return 'vendor';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    // WHY: the browser talks only to this dev server. /api is forwarded to the API on port 3000,
    // so the session cookie stays on one origin, which is also how production is arranged.
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    reporters: ['default', 'junit'],
    outputFile: {
      junit: '../../test-results/web.xml',
    },
    // WHY: a failed test is a failure. A retry would hide a race and let CI pass on the second try.
    retry: 0,
  },
});
