import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { saveConfig, testConfig, waitFor } from '../helpers.ts';
import { everyOne } from './kit.ts';

const apps = join(import.meta.dirname, '../../..');

/** 测试代码里直接起一个会跑起 core 的子进程的地方：参数里写着 start 的元入口，或 M2 的宿主脚本。 */
function launches(): { at: string; env: string }[] {
  const found: { at: string; env: string }[] = [];
  for (const dir of ['core/test', 'core/accept', 'web/test', 'web/e2e']) for (const file of readdirSync(join(apps, dir), { recursive: true }) as string[]) {
    if (!/\.(ts|tsx|mjs)$/.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(join(apps, dir, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && /^(spawn|spawnSync|execFile|execFileSync|fork)$/.test(n.expression.getText())) {
        const argv = n.arguments.slice(0, 2).map((a) => a.getText()).join(' ');
        if (/m2-host/.test(argv) || (/yuan\.mjs|\bentry\b|cli\.ts/.test(argv) && /'start'/.test(argv))) {
          const options = n.arguments.find(ts.isObjectLiteralExpression);
          const env = options?.properties.find((p) => p.name?.getText() === 'env');
          found.push({ at: `${dir}/${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`, env: env?.getText() ?? '' });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return found;
}

it('测试里起的每个 core 子进程，环境都带 VITEST 标记', () => {
  const all = launches();
  expect(everyOne(all, (l) => expect(l.env, l.at).toMatch(/\bVITEST\b/))).toBeGreaterThanOrEqual(5);
  expect(all.some((l) => l.at.startsWith('core/test/m2.e2e'))).toBe(true);
});

it('带着 VITEST 起的 core 不向钥匙串要任何渠道令牌', async () => {
  const runs = ['1', 'true'].map(async (mark) => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-spawned-law-'));
    const config = testConfig(dir, 'http://127.0.0.1:1');
    const probe = createServer(); await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    config.http.port = (probe.address() as AddressInfo).port; await new Promise((r) => probe.close(r));
    saveConfig(dir, config);
    // PATH 最前面是假 security：问了什么都记下来，一律答没有。
    const asked = join(dir, 'asked');
    writeFileSync(join(dir, 'security'), `#!/bin/sh\necho "$@" >> '${asked}'\nexit 44\n`); chmodSync(join(dir, 'security'), 0o755);
    const child = spawn(process.execPath, [join(apps, 'core/bin/yuan.mjs'), '--data-dir', dir, 'start'], { env: { HOME: dir, PATH: `${dir}:${process.env.PATH}`, VITEST: mark }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; child.stdout.setEncoding('utf8').on('data', (c: string) => { out += c; });
    try {
      await waitFor(() => out.includes('元监听'));
      await new Promise((r) => setTimeout(r, 700));
      return existsSync(asked) ? readFileSync(asked, 'utf8') : '';
    } finally { const gone = once(child, 'exit'); child.kill('SIGKILL'); await gone; }
  });
  expect(everyOne(await Promise.all(runs), (log) => expect(log).not.toMatch(/telegram|feishu|weixin|whatsapp/))).toBe(2);
});
