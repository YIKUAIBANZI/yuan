import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeKeychain } from './helpers.ts';
import { keychainEntry, keychainModelKeys, resolveKey } from '../src/secrets.ts';
import { platform } from '../src/platform/index.ts';

// 默认的钥匙串读取记一分钟。这里把 child_process 换成内存版，绝不碰真钥匙串。
const mem = vi.hoisted(() => ({ items: new Map<string, string>(), finds: 0, hold: undefined as { key: string; until: Promise<void> } | undefined }));
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>();
  const add = (input: string) => {
    const m = /-s (\S+) -a (\S+) -w "(.*)"/.exec(input);
    if (m) mem.items.set(`${m[1]}/${m[2]}`, m[3] as string);
  };
  const at = (args: string[]) => `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
  const execFile = Object.assign(() => { throw new Error('只走 promisify'); }, {
    [promisify.custom]: (_cmd: string, args: string[]) => {
      const run = (async () => {
        if (args[0] === '-i') return { stdout: '' };
        if (args[0] === 'delete-generic-password') { mem.items.delete(at(args)); return { stdout: '' }; }
        mem.finds++;
        const value = mem.items.get(at(args));
        // 读到值后先不返回：模拟「已发出、还没回来」。只拦一次。
        if (mem.hold?.key === at(args)) { const { until } = mem.hold; mem.hold = undefined; await until; }
        if (value === undefined) throw new Error('44');
        return { stdout: `${value}\n` };
      })();
      return Object.assign(run, { child: { stdin: { end: add } } });
    },
  });
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: { end(input: string) {
        add(input);
        setImmediate(() => child.emit('close', 0));
      } },
    });
    return child;
  };
  return { ...actual, execFile, spawn };
});

beforeEach(() => { mem.items.clear(); mem.finds = 0; mem.hold = undefined; vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const keys = () => keychainModelKeys({ env: {} });

it.skipIf(platform.info.os === 'windows')('一分钟内再读不再问钥匙串，哪怕里面已经变了；过了一分钟读到新的', async () => {
  mem.items.set('yuan/model-a1', 'old');
  expect(await keys().get('a1')).toBe('old');
  mem.items.set('yuan/model-a1', 'new');
  expect(await keys().get('a1')).toBe('old');
  expect(mem.finds).toBe(1);
  vi.setSystemTime(Date.now() + 61_000);
  expect(await keys().get('a1')).toBe('new');
  expect(mem.finds).toBe(2);
});

it.skipIf(platform.info.os === 'windows')('没读到的不记：主人刚存上，下一次读就认', async () => {
  expect(await keys().get('b1')).toBeUndefined();
  mem.items.set('yuan/model-b1', 'fresh');
  expect(await keys().get('b1')).toBe('fresh');
});

it.skipIf(platform.info.os === 'windows')('配置里的钥匙串密钥和模型页的共用同一份记忆', async () => {
  mem.items.set('yuan/model-c1', 'k');
  const provider = { key: { source: 'keychain' as const, service: 'yuan', account: 'model-c1' } };
  expect(await resolveKey(provider, { env: {} })).toBe('k');
  expect(await keys().get('c1')).toBe('k');
  expect(mem.finds).toBe(1);
});

it.skipIf(platform.info.os === 'windows')('存新密钥后立刻读到新的，不是记着的旧的', async () => {
  mem.items.set('yuan/model-d1', 'old');
  expect(await keys().get('d1')).toBe('old');
  await keys().set('d1', 'new');
  expect(await keys().get('d1')).toBe('new');
});

it.skipIf(platform.info.os === 'windows')('删掉密钥后立刻读不到，不是记着的旧的', async () => {
  mem.items.set('yuan/model-e1', 'old');
  expect(await keys().get('e1')).toBe('old');
  await keys().delete('e1');
  expect(await keys().get('e1')).toBeUndefined();
});

it.skipIf(platform.info.os === 'windows')('渠道密钥的存和删也让记忆作废', async () => {
  const entry = keychainEntry({ env: {} });
  const provider = { key: { source: 'keychain' as const, service: 'yuan', account: 'f1' } };
  mem.items.set('yuan/f1', 'old');
  expect(await resolveKey(provider, { env: {} })).toBe('old');
  await entry.set('yuan', 'f1', 'new');
  expect(await resolveKey(provider, { env: {} })).toBe('new');
  await entry.delete('yuan', 'f1');
  expect(await resolveKey(provider, { env: {} })).toBeUndefined();
});

it('测试注入的 runSecurity 不记：每次都真问，改了立刻看得见', async () => {
  const kc = fakeKeychain();
  const runSecurity = vi.fn(kc.runSecurity);
  const injected = keychainModelKeys({ env: {}, runSecurity });
  kc.items.set('yuan/g1', 'old'); kc.items.set('yuan/model-g1', 'old');
  expect(await injected.get('g1')).toBe('old');
  kc.items.set('yuan/model-g1', 'new');
  expect(await injected.get('g1')).toBe('new');
  expect(runSecurity).toHaveBeenCalledTimes(2);
  expect(mem.finds).toBe(0);
});

it.skipIf(platform.info.os === 'windows')('读到一半时存了新密钥：晚回来的旧值不写回记忆', async () => {
  mem.items.set('yuan/model-h1', 'old');
  let release!: () => void;
  mem.hold = { key: 'yuan/model-h1', until: new Promise<void>((r) => { release = r; }) };
  const slow = keys().get('h1');
  await keys().set('h1', 'new');
  release();
  expect(await slow).toBe('old');
  expect(await keys().get('h1')).toBe('new');
});
