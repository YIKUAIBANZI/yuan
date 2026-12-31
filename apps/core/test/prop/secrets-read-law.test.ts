import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as configModule from '../../src/config.ts';
import { initDataDir } from '../../src/init.ts';
import { channelSecret, isSecretName, keychainModelKeys, resolveKey, type SecretName } from '../../src/secrets.ts';
import { everyOne, product } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

// 假 security 照账户名办事：名字里写着睡几秒、退出几。PATH 里只有它，碰不到本机钥匙串。
function fakeSecurity(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-security-law-'));
  writeFileSync(join(dir, 'security'), `#!/bin/sh
a="$5"; a="\${a#model-}"
IFS=_; set -- $a
[ "$1" = 30 ] && exec /bin/sleep 30
/bin/sleep "$1"
[ "$2" = 0 ] && echo "value-$a"
exit "$2"
`, { mode: 0o755 });
  return { PATH: dir };
}

const READERS = {
  channel: (env: NodeJS.ProcessEnv, a: string) => channelSecret(a as SecretName, { env }),
  provider: (env: NodeJS.ProcessEnv, a: string) => resolveKey({ key: { source: 'keychain', service: 'yuan', account: a } }, { env }),
  model: (env: NodeJS.ProcessEnv, a: string) => keychainModelKeys({ env }).get(a),
};

it.skipIf(platform.info.os === 'windows')('主线程堵多久都一样：存在的密钥读到原值，读不出来的不是没这一条就留下记录', async () => {
  const env = fakeSecurity();
  const logged: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { logged.push(args.join(' ')); });
  // 睡 5.8 秒的那批在堵完之后才退出；睡 30 秒的到点要被掐掉。
  const cases = [...product(['0', '0.05', '0.3', '5.8'], [0, 44, 1, 128], Object.keys(READERS) as (keyof typeof READERS)[]),
    ...Object.keys(READERS).map((r) => ['30', 0, r as keyof typeof READERS] as const)]
    .map(([delay, code, reader], i) => ({ delay, code, reader, account: `${delay}_${code}_${i}` }));
  const reads = cases.map((c) => READERS[c.reader](env, c.account));
  await new Promise((r) => setImmediate(r));
  execFileSync('/bin/sleep', ['5.5']);
  const got = await Promise.all(reads);
  spy.mockRestore();
  const seen = everyOne(cases.map((c, i) => ({ ...c, got: got[i] })), (c) => {
    const reported = logged.some((line) => line.includes(c.account));
    if (c.delay === '30') { expect(c.got).toBeUndefined(); expect(reported).toBe(true); return; }
    expect(c.got).toBe(c.code === 0 ? `value-${c.account}` : undefined);
    expect(reported).toBe(c.code !== 0 && c.code !== 44);
  });
  expect(seen).toBe(51);
}, 15_000);

/** 代码里会去钥匙串读的固定账户名：配置默认值、config.ts 导出的常量、channelSecret 的字面量实参。 */
function accounts(): Set<string> {
  const found = new Set<string>();
  const walk = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    const o = v as { source?: unknown; account?: unknown };
    if (o.source === 'keychain' && typeof o.account === 'string') found.add(o.account);
    Object.values(v).forEach(walk);
  };
  const dir = mkdtempSync(join(tmpdir(), 'yuan-accounts-'));
  initDataDir(dir);
  walk(configModule.loadConfig(join(dir, 'config/yuan.yaml')));
  walk({ ...configModule });
  const src = join(import.meta.dirname, '../../src');
  for (const file of readdirSync(src, { recursive: true }) as string[]) {
    if (!file.endsWith('.ts')) continue;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.expression.getText() === 'channelSecret' && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) found.add(n.arguments[0].text);
      ts.forEachChild(n, visit);
    };
    visit(ts.createSourceFile(file, readFileSync(join(src, file), 'utf8'), ts.ScriptTarget.Latest, true));
  }
  return found;
}

it('代码里读的每个固定钥匙串账户，都能用 secret set 存进去', () => {
  // deepseek 是模型密钥，由模型页和 init 的提示管，不走 secret set。
  const names = [...accounts()].filter((a) => a !== 'deepseek');
  expect(everyOne(names, (a) => expect(isSecretName(a), a).toBe(true))).toBeGreaterThanOrEqual(7);
});
