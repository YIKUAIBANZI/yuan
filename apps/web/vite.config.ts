import { cpSync, createReadStream, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

const core = process.env.YUAN_DEV_CORE_URL ?? 'http://yuan.localhost:7788';

const pdfjs = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const KIT = `assets/pdfjs-${(JSON.parse(readFileSync(join(pdfjs, 'package.json'), 'utf8')) as { version: string }).version}`;
/** pdf.js 按名字取的字表、替补字体、解码器：名字不能带哈希，所以放进带版本号的文件夹。跑 PDF 里脚本的 quickjs 用不上，不带。 */
const pdfKit = (): Plugin => ({
  name: 'pdf-kit',
  writeBundle: ({ dir }) => {
    for (const part of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) cpSync(join(pdfjs, part), join(dir as string, KIT, part), { recursive: true, filter: from => !basename(from).startsWith('quickjs') });
  },
  configureServer: server => {
    server.middlewares.use(`/${KIT}`, (req, res, next) => {
      const file = join(pdfjs, new URL(req.url ?? '/', 'http://dev').pathname);
      if (existsSync(file)) createReadStream(file).pipe(res); else next();
    });
  },
});

export default defineConfig({
  plugins: [react(), pdfKit()],
  // core 只认 .js 是脚本，.mjs 会当成二进制，后台线程起不来。
  build: { rolldownOptions: { output: { assetFileNames: ({ names }) => names[0]?.endsWith('.mjs') ? 'assets/[name]-[hash].js' : 'assets/[name]-[hash][extname]' } } },
  server: { proxy: { '/api': { target: core, changeOrigin: true, headers: { origin: new URL(core).origin } } } },
});
