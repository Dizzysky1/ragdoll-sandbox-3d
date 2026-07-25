import { defineConfig } from 'vite';

import { resolve } from 'path';

export default defineConfig({
  // relative asset URLs so the build works from a GitHub Pages subdirectory
  base: './',
  server: { port: 3014, strictPort: true },
  optimizeDeps: { exclude: ['@dimforge/rapier3d-compat'] },
  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 3500,
    rollupOptions: {
      input: {
        // index.html = landing page, play.html = the game itself
        main: resolve(__dirname, 'index.html'),
        play: resolve(__dirname, 'play.html'),
        mission: resolve(__dirname, 'mission.html'),
      },
    },
  },
});
