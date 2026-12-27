import { defineConfig } from 'vite';

// 独立入口不代理 /api，走查不会连到正在运行的 core。
export default defineConfig({
  server: { host: '127.0.0.1', port: 4179, strictPort: true },
  build: { outDir: 'dist/navigation', rollupOptions: { input: 'navigation.html' } },
});
