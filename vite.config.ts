import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/** Static sub-routes emitted as `<route>/index.html` so GitHub Pages serves HTTP 200 directly. */
const STATIC_ROUTES = ['vmscan'];

function staticPagesPlugin(): Plugin {
  return {
    name: 'static-pages-routes',
    closeBundle() {
      const distDir = resolve(__dirname, 'dist');
      const indexHtml = resolve(distDir, 'index.html');
      for (const route of STATIC_ROUTES) {
        const routeDir = resolve(distDir, route);
        mkdirSync(routeDir, { recursive: true });
        copyFileSync(indexHtml, resolve(routeDir, 'index.html'));
      }
      copyFileSync(indexHtml, resolve(distDir, '404.html'));
      writeFileSync(resolve(distDir, '.nojekyll'), '');
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE ?? '/',
  plugins: [react(), tailwindcss(), staticPagesPlugin()],
  server: {
    port: 5173,
    host: '127.0.0.1',
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          d3: ['d3'],
          react: ['react', 'react-dom'],
        },
      },
    },
  },
});
