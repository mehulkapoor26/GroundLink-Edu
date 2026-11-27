import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { getLanHttpsOptions } from './vite-https.js';

export default defineConfig(async ({ command }) => ({
  root: 'frontend',
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    https: command === 'serve' ? await getLanHttpsOptions() : undefined,
    proxy: {
      '/api': { target: 'https://localhost:8000', changeOrigin: true, secure: false },
      '/socket.io': { target: 'https://localhost:8000', changeOrigin: true, secure: false, ws: true }
    }
  },
  preview: {
    host: '0.0.0.0', port: 4173, strictPort: true, https: command === 'serve' ? await getLanHttpsOptions() : undefined,
    proxy: {
      '/api': { target: 'https://localhost:8000', changeOrigin: true, secure: false },
      '/socket.io': { target: 'https://localhost:8000', changeOrigin: true, secure: false, ws: true },
    },
  },
  build: { outDir: '../backend/dist', emptyOutDir: true }
}));
