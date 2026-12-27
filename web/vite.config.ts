import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Upstream misans-vf omits font-weight range; inject 150..700 for true VF interpolation. */
function misansVariableWeightPlugin(): Plugin {
  return {
    name: 'misans-vf-weight-range',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').includes('misans-vf/lib/MiSans')) return null;
      const patched = code.replace(/@font-face\s*\{([^}]*)\}/g, (block, body: string) => {
        if (/font-weight\s*:/.test(body)) return block;
        return `@font-face{font-weight:150 700;${body}}`;
      });
      return { code: patched, map: null };
    },
  };
}

const hubTarget = process.env.CODEX_HUB_DEV_TARGET ?? 'http://127.0.0.1:8060';

export default defineConfig({
  root: 'web',
  base: '/',
  plugins: [react(), misansVariableWeightPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const path = id.replace(/\\/g, '/');
          if (!path.includes('/node_modules/')) return;
          if (
            path.includes('/node_modules/react/') ||
            path.includes('/node_modules/react-dom/') ||
            path.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (path.includes('/node_modules/lucide-react/')) return 'vendor-icons';
          if (
            path.includes('/node_modules/@xterm/') ||
            path.includes('/node_modules/xterm/')
          ) {
            return 'vendor-xterm';
          }
          if (path.includes('/node_modules/@tauri-apps/')) return 'vendor-tauri';
          return undefined;
        },
      },
    },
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
