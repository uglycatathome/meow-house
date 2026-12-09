import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// 新布局：admin/ 自己就是 vite root（老仓是 repo 根的 src/web）。
// 产物固定落在 admin/dist，内核以 /admin/ 前缀托管。
const ADMIN_DIR = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: ADMIN_DIR,
  base: '/admin/',
  plugins: [react()],
  build: {
    outDir: path.join(ADMIN_DIR, 'dist'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: { '/api': process.env.MEOW_API ?? 'http://127.0.0.1:3000' },
  },
});
