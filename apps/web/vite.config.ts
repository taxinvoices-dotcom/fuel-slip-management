import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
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
        // A cached slip would hide a correction, and a stored photo URL expires.
        navigateFallbackDenylist: [/^\/api\//, /photo/],
        runtimeCaching: [],
      },
    }),
  ],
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
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    reporters: ['default', 'junit'],
    outputFile: {
      junit: '../../test-results/web.xml',
    },
  },
});
