import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { platform } from '../../src/platform/index.ts';
import { macVault } from '../../src/platform/mac/vault.ts';
import { windowsVault } from '../../src/platform/windows/vault.ts';
import { fakeKeychain } from '../helpers.ts';

// Windows 上是真的 DPAPI 和临时目录里的密钥库文件；别处是内存里的假钥匙串。
function setup() {
  const file = join(mkdtempSync(join(tmpdir(), 'yuan-vault-')), 'Yuan', 'vault.json');
  const windows = platform.info.os === 'windows';
  const fake = fakeKeychain();
  return { file, windows, vault: windows ? windowsVault(() => file) : macVault(fake.runSecurity) };
}
const env = process.env;

it('存、读、删；长文本原样回来；文件里看不到明文', async () => {
  const { vault, file, windows } = setup();
  expect(await vault.read('yuan', 'a', env)).toBeUndefined();
  await vault.write('yuan', 'a', 'sk-fake-123', env);
  expect(await vault.read('yuan', 'a', env)).toBe('sk-fake-123');
  const long = `多行\n"引号" %PATH% ${'长'.repeat(5000)}`;
  await vault.long.write('yuan', 'b', long, env);
  expect(await vault.long.read('yuan', 'b', env)).toBe(long);
  if (windows) expect(readFileSync(file, 'utf8')).not.toContain('sk-fake-123');
  await vault.remove('yuan', 'a', env);
  await vault.long.remove('yuan', 'b', env);
  expect([await vault.read('yuan', 'a', env), await vault.long.read('yuan', 'b', env)]).toEqual([undefined, undefined]);
});

it('同时写很多条，一条不丢', async () => {
  const { vault } = setup();
  const names = Array.from({ length: 8 }, (_, i) => `k${i}`);
  await Promise.all(names.map((name) => vault.write('yuan', name, `v-${name}`, env)));
  expect(await Promise.all(names.map((name) => vault.read('yuan', name, env)))).toEqual(names.map((name) => `v-${name}`));
});
