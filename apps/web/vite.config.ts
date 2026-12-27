import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const core = process.env.YUAN_DEV_CORE_URL ?? 'http://yuan.localhost:7788';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': { target: core, changeOrigin: true, headers: { origin: new URL(core).origin } } } },
});
