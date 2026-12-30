import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { product } from './kit.ts';

const BIN = fileURLToPath(new URL('../../bin/yuan.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'yuan-prop-cli-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// 启动整套 core 才要的：装配入口、各家渠道和它们的 SDK。
const HEAVY = /\/apps\/core\/src\/start\.ts$|\/src\/channels\/(telegram|feishu|weixin|whatsapp|manager)\.ts$|\/node_modules\/(.*\/)?(grammy|@larksuiteoapi|@whiskeysockets|baileys)\//;

const hook = join(root, 'hook.mjs');
writeFileSync(hook, "import { appendFileSync } from 'node:fs';\nimport { registerHooks } from 'node:module';\nregisterHooks({ load(url, context, next) { appendFileSync(process.env.LOADED, url + '\\n'); return next(url, context); } });\n");

async function loaded(args: string[], n: number): Promise<string[]> {
  const log = join(root, `loaded-${n}`); writeFileSync(log, '');
  await promisify(execFile)(process.execPath, ['--no-warnings', '--import', pathToFileURL(hook).href, BIN, ...args], { env: { HOME: root, PATH: '/usr/bin:/bin', LOADED: log } }).catch((e: unknown) => {
    // 没有 core 在跑时 status、chat 以非零退出，这不算错。
    if (typeof (e as { code?: unknown }).code !== 'number') throw e;
  });
  return readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

it('--help、status、chat 怎么带参数都不加载装配入口和渠道 SDK', async () => {
  const commands = [['--help'], ['status'], ['status', '--help'], ['chat'], ['chat', '你好'], ['chat', '--help'], ['start', '--help']];
  const cases = [...product(commands, [[], ['--data-dir', join(root, 'data')]])];
  let n = 0;
  // 两个一批，机器是共用的。
  for (let i = 0; i < cases.length; i += 2) await Promise.all(cases.slice(i, i + 2).map(async ([command, dirArgs], j) => {
    const urls = await loaded([...command, ...dirArgs], i + j);
    expect(urls.some((u) => u.endsWith('/src/cli.ts')), command.join(' ')).toBe(true);
    expect(urls.filter((u) => HEAVY.test(u)), command.join(' ')).toEqual([]);
    n++;
  }));
  expect(n).toBe(14);
});
