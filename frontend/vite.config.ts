import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { defaultPreview } from './scripts/default-preview-plugin';

const isolatedEnvDir = process.env.FLIGHT_IGNORE_ENV_FILE === 'true'
  ? mkdtempSync(path.join(tmpdir(), 'flight-vite-env-')) : undefined;
if (isolatedEnvDir) process.once('exit', () => rmdirSync(isolatedEnvDir));

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), defaultPreview(), {
    name: 'local-network-isolation',
    transformIndexHtml: html => isolatedEnvDir
      ? html.replace(/<link\b[^>]*\brel=["'](?:dns-prefetch|preconnect)["'][^>]*>/gi, '') : html,
  }],
  envDir: isolatedEnvDir,
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 8899,
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env.FLIGHT_DEV_API_URL || 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        // 把不常变的第三方库单独打包，跟 app 代码分开哈希，
        // 之后每次发版只有 app chunk 的 hash 变，vendor chunk 能被浏览器长期缓存命中
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-antd': ['antd', '@ant-design/icons'],
        },
      },
    },
  },
});
