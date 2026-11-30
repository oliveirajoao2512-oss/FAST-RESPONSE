import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@shared': path.resolve(__dirname, '../shared') } },
  server: {
    fs: { allow: ['..'] },
    proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: false } },
  },
  build: {
    outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 900,
    // libraries in their own files: they rarely change, so after a deploy devices keep them cached
    // and download only the app code that changed (the host bills outbound bandwidth)
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (/[\\/](recharts|d3-|victory-vendor|decimal\.js|internmap|react-smooth|recharts-scale|eventemitter3|lodash)/.test(id)) return 'vendor-charts';
          if (/[\\/]lucide-react[\\/]/.test(id)) return 'vendor-icons';
          return 'vendor';
        },
      },
    },
  },
});
