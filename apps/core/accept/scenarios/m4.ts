// M4 看板：每个 U 跑 apps/web/e2e/v1.spec.ts 里同编号的那条浏览器用例，日夜两张截图都在才算过。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scenario } from '../harness.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const shots = join(homedir(), 'yuan-v1', 'ui');

const newest = (dir: string): number => readdirSync(dir, { withFileTypes: true })
  .reduce((m, e) => Math.max(m, e.isDirectory() ? newest(join(dir, e.name)) : statSync(join(dir, e.name)).mtimeMs), 0);

// 看板页面由 core 从 apps/web/dist 提供；源码比产物新就先构建一次，几条 U 共用。
let built: Promise<void> | undefined;
const build = () => built ??= (async () => {
  const dist = join(root, 'apps/web/dist/index.html');
  if (existsSync(dist) && statSync(dist).mtimeMs >= newest(join(root, 'apps/web/src'))) return;
  const r = spawnSync('pnpm', ['--filter', '@yuan/web', 'build'], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`看板构建失败：${(r.stdout + r.stderr).slice(-400)}`);
})();

const ui = (id: string): Scenario => ({
  id,
  async run() {
    await build();
    const started = Date.now();
    const r = spawnSync('npx', ['playwright', 'test', 'apps/web/e2e/v1.spec.ts', '-g', `${id} `], { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } });
    if (r.status !== 0) throw new Error(`playwright 没过：${(r.stdout + r.stderr).replace(/\s+/g, ' ').slice(-400)}`);
    for (const tag of ['日', '夜']) {
      const file = join(shots, `${id}-${tag}.png`);
      if (!existsSync(file) || statSync(file).mtimeMs < started) throw new Error(`这一轮没有截出 ${file}`);
    }
  },
});

export default ['U1', 'U2', 'U3', 'U4', 'U5', 'U6'].map(ui);
