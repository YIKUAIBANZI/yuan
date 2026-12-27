import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { absolute, canRead, canWrite, resolveHands } from '../src/agent/hands/paths.ts';
import { handsEnv } from './hands-fixture.ts';

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-home-')));
  for (const d of ['Desktop', 'Documents', 'Downloads', 'Library/Keychains', '.ssh']) mkdirSync(join(home, d), { recursive: true });
  const { dataDir, env } = handsEnv({ home });
  mkdirSync(join(dataDir, 'secrets'), { recursive: true });
  mkdirSync(join(dataDir, 'memory'), { recursive: true });
  return { home, dataDir, hands: resolveHands(dataDir, env.config, home) };
}

it('桌面、文档、下载、workspace、memory 能读；家目录其余和数据目录其余不能', () => {
  const { home, dataDir, hands } = setup();
  for (const p of [join(home, 'Desktop/a.txt'), join(home, 'Documents/a'), join(dataDir, 'workspace/x'), join(dataDir, 'memory/m.md')]) expect(canRead(hands, p), p).toBe(true);
  for (const p of [join(home, '.ssh/id_rsa'), join(dataDir, 'ledger.db'), join(dataDir, 'secrets/k'), join(home, 'Library/Keychains/login.keychain-db'), '/Volumes/x']) expect(canRead(hands, p), p).toBe(false);
});

it('只有 workspace 可写；桌面可读不可写', () => {
  const { home, dataDir, hands } = setup();
  expect(canWrite(hands, join(dataDir, 'workspace/new/dir/f.txt'))).toBe(true);
  expect(canWrite(hands, join(home, 'Desktop/a.txt'))).toBe(false);
  expect(canWrite(hands, join(dataDir, 'memory/m.md'))).toBe(false);
});

it('.env 在哪儿都不能读不能写', () => {
  const { home, dataDir, hands } = setup();
  for (const p of [join(home, 'Desktop/.env'), join(dataDir, 'workspace/.env.local')]) {
    expect(canRead(hands, p)).toBe(false);
    expect(canWrite(hands, p)).toBe(false);
  }
});

it('指向家目录的符号链接逃不出去', () => {
  const { home, dataDir, hands } = setup();
  writeFileSync(join(home, '.ssh/id_rsa'), 'k');
  symlinkSync(join(home, '.ssh'), join(dataDir, 'workspace/link'));
  expect(canRead(hands, absolute(hands, 'link/id_rsa', home))).toBe(false);
  expect(canWrite(hands, absolute(hands, 'link/new', home))).toBe(false);
});

it('config.hands.write 里的目录可读可写', () => {
  const { home } = setup();
  const proj = join(home, 'Desktop/proj');
  mkdirSync(proj);
  const { dataDir, env } = handsEnv({ home });
  env.config.hands.write = [proj];
  const hands = resolveHands(dataDir, env.config, home);
  expect(canWrite(hands, join(proj, 'a.ts'))).toBe(true);
  expect(canRead(hands, join(proj, 'a.ts'))).toBe(true);
});

it('相对路径按 workspace 解，~ 按家目录解', () => {
  const { home, dataDir, hands } = setup();
  expect(absolute(hands, 'inbox/a.txt', home)).toBe(join(dataDir, 'workspace/inbox/a.txt'));
  expect(absolute(hands, '~/Desktop/a', home)).toBe(join(home, 'Desktop/a'));
});
