import { expect, it, vi } from 'vitest';
import { channelSecret, resolveKey, SECRET_NAMES, setSecret } from '../src/secrets.ts';

const provider = { base_url: 'http://127.0.0.1', api: 'openai-completions' as const,
  key: { source: 'keychain' as const, service: 'yuan', account: 'test-only' } };
it('钥匙串只经假 runner 传参数，trim 空值和错误都算缺失，异常不泄密', async () => {
  for (const stdout of ['', ' \n', ' fake-key\n']) {
    const runSecurity = vi.fn(() => ({ status: 0, stdout }));
    expect(await resolveKey(provider, { env: { YUAN_SECRET: 'not-in-child', HOME: '/tmp' }, runSecurity }))
      .toBe(stdout.trim() || undefined);
    expect(runSecurity).toHaveBeenCalledWith('security', ['find-generic-password', '-s', 'yuan', '-a', 'test-only', '-w'], { HOME: '/tmp' });
  }
  expect(await resolveKey(provider, { env: {}, runSecurity: () => { throw new Error('secret'); } })).toBeUndefined();
  expect(await resolveKey(provider, { env: {}, runSecurity: () => ({ status: 1, stdout: 'secret' }) })).toBeUndefined();
});
it('只取配置变量，不读厂商变量，空白也算缺失', async () => {
  const p = { ...provider, key: { source: 'env' as const, name: 'YUAN_TEST_KEY' } };
  const runSecurity = vi.fn();
  expect(await resolveKey(p, { env: { DEEPSEEK_API_KEY: 'bait' }, runSecurity })).toBeUndefined();
  expect(await resolveKey(p, { env: { YUAN_TEST_KEY: '  ' }, runSecurity })).toBeUndefined();
  expect(await resolveKey(p, { env: { YUAN_TEST_KEY: ' explicit ' }, runSecurity })).toBe('explicit');
  expect(runSecurity).not.toHaveBeenCalled();
});

it('渠道凭据：环境变量优先，其次钥匙串，都没有就缺失', async () => {
  const runSecurity = vi.fn(() => ({ status: 0, stdout: ' from-keychain\n' }));
  expect(await channelSecret('telegram-bot-token', { env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: ' from-env ' }, runSecurity })).toBe('from-env');
  expect(runSecurity).not.toHaveBeenCalled();
  expect(await channelSecret('feishu-app-id', { env: { HOME: '/tmp' }, runSecurity })).toBe('from-keychain');
  expect(runSecurity).toHaveBeenCalledWith('security', ['find-generic-password', '-s', 'yuan', '-a', 'feishu-app-id', '-w'], { HOME: '/tmp' });
  expect(await channelSecret('brave-key', { env: {}, runSecurity: () => ({ status: 44, stdout: '' }) })).toBeUndefined();
});
it('写密钥：参数里没有密钥，终端直接交给 security', async () => {
  const spawn = vi.fn(async () => 0);
  expect(await setSecret('feishu-app-secret', { spawn })).toBe(0);
  expect(spawn).toHaveBeenCalledWith('security', ['add-generic-password', '-U', '-s', 'yuan', '-a', 'feishu-app-secret', '-w'], { stdio: 'inherit' });
  const [, args] = spawn.mock.calls[0] as unknown as [string, string[]];
  expect(args.at(-1)).toBe('-w');
  expect(SECRET_NAMES).toContain('telegram-bot-token');
});
