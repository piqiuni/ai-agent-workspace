import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const hubTarget = process.env.CODEX_HUB_DEV_TARGET ?? 'http://127.0.0.1:8060';

export default defineConfig({
  root: 'web',
  base: '/',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: hubTarget,
        changeOrigin: true,
        ws: true,
      },
      '/svc': {
        target: hubTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
