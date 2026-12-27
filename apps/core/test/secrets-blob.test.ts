import { expect, it } from 'vitest';
import { keychainBlob } from '../src/secrets.ts';
import type { RunSecurity } from '../src/secrets.ts';

// 内存里的钥匙串，照真 security -i 的脾气：一行超过 4040 字符就截断到 4040。
function fakeKeychain() {
  const items = new Map<string, string>();
  const runSecurity: RunSecurity = (_command, args, _env, input) => {
    if (args[0] === '-i') {
      const line = (input ?? '').split('\n')[0]?.slice(0, 4040) ?? '';
      const m = /-a (\S+) -w "(.*)$/.exec(line);
      if (m) items.set(m[1] as string, (m[2] as string).replace(/"$/, ''));
      return { status: 0, stdout: '' };
    }
    const account = args[args.indexOf('-a') + 1] as string;
    if (args[0] === 'delete-generic-password') { items.delete(account); return { status: 0, stdout: '' }; }
    const value = items.get(account);
    return value === undefined ? { status: 44, stdout: '' } : { status: 0, stdout: `${value}\n` };
  };
  return { items, blob: keychainBlob({ env: {}, runSecurity }) };
}

const long = (n: number) => `令牌{"a":"${'中文abc-_'.repeat(n)}"}`;

it('一万多字符的长文本（含中文）原样读回', async () => {
  const k = fakeKeychain();
  const text = long(2000);
  expect(text.length).toBeGreaterThan(10_000);
  await k.blob.set('mcp-notion', text);
  expect(k.items.size).toBeGreaterThan(1);
  expect(await k.blob.get('mcp-notion')).toBe(text);
});

it('改短后，多出来的旧段被删', async () => {
  const k = fakeKeychain();
  await k.blob.set('mcp-notion', long(2000));
  const many = k.items.size;
  await k.blob.set('mcp-notion', long(300));
  expect(k.items.size).toBeLessThan(many);
  expect(await k.blob.get('mcp-notion')).toBe(long(300));
  await k.blob.set('mcp-notion', '短');
  expect([...k.items.keys()]).toEqual(['mcp-notion']);
  expect(await k.blob.get('mcp-notion')).toBe('短');
});

it('删掉之后读不到，钥匙串里一条不剩；没存过读到 undefined', async () => {
  const k = fakeKeychain();
  expect(await k.blob.get('mcp-nothing')).toBeUndefined();
  await k.blob.set('mcp-notion', long(2000));
  await k.blob.set('mcp-linear', '另一家');
  await k.blob.delete('mcp-notion');
  expect(await k.blob.get('mcp-notion')).toBeUndefined();
  expect([...k.items.keys()]).toEqual(['mcp-linear']);
  await k.blob.delete('mcp-nothing');
  expect(await k.blob.get('mcp-linear')).toBe('另一家');
});
