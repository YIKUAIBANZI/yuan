// 后台那几问换家、报错留原话、平台不收了出卡。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inboxSentence } from '@yuan/shared';
import { zeroUsage } from '../src/agent/brain/types.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { askJSON, setMemoryPick } from '../src/memory/llm.ts';
import { ROLES } from '../src/metrics/calls.ts';
import { memoryFixture } from './memory-fixture.ts';
import { present } from './helpers.ts';

const KEY = 'sk-test-abcdef123456';
const BROKE = { status: 402, error: `Insufficient Balance for ${KEY}` };
function setup(once?: () => Promise<{ text: string; usage: ReturnType<typeof zeroUsage> } | null>) {
  const f = memoryFixture();
  if (once) setMemoryPick(f.config, async () => ({ id: 'claude', model: 'sonnet', once }) as never);
  const ask = () => askJSON({ config: f.config, env: { YUAN_TEST_KEY: KEY }, system: '规矩', prompt: '材料', parse: (v) => (v as { ok: number }).ok,
    record: { ledger: f.ledger, dataDir: f.dataDir, role: ROLES.judge } });
  const cards = () => listInbox(f.ledger).filter((i) => i.kind === 'alert');
  const calls = () => f.ledger.db.prepare('SELECT provider,stop_reason,error_status FROM model_calls ORDER BY id').all();
  const logs = () => readdirSync(join(f.dataDir, 'logs')).map((n) => readFileSync(join(f.dataDir, 'logs', n), 'utf8')).join('');
  return { ...f, ask, cards, calls, logs };
}

it('主人挑的先答，带代码围栏也认；配置里那家一次都不问', async () => {
  const f = setup(async () => ({ text: '```json\n{"ok":1}\n```', usage: zeroUsage() }));
  expect(await f.ask()).toBe(1);
  expect(f.fake.requests).toHaveLength(0); expect(f.calls()).toMatchObject([{ provider: 'claude', stop_reason: 'stop' }]);
});

it.each([['没答上', async () => null], ['格式不对', async () => ({ text: '看起来都做了', usage: zeroUsage() })]])('主人挑的%s：换配置里那家', async (_, once) => {
  const f = setup(once); f.fake.plan.push({ text: '{"ok":2}' });
  expect(await f.ask()).toBe(2); expect(f.fake.requests).toHaveLength(1);
});

it('没钱了：原话进日志、状态码进账本、密钥不进；只出一张卡，关了不再冒，答上了自己收', async () => {
  const f = setup(); f.fake.plan.push(BROKE, BROKE, BROKE, { text: '{"ok":3}' }, BROKE);
  await expect(f.ask()).rejects.toThrow('402 Insufficient Balance');
  expect(f.logs()).toContain('Insufficient Balance'); expect(f.logs()).not.toContain(KEY);
  expect(f.calls()).toMatchObject([{ stop_reason: 'error', error_status: 402 }]);
  expect(f.cards()).toHaveLength(1);
  expect(inboxSentence(present(f.cards()[0]))).toBe('local 余额不足，充值后自动恢复，不用重启。');
  await expect(f.ask()).rejects.toThrow(); expect(f.cards()).toHaveLength(1);
  f.ledger.db.prepare("UPDATE inbox_items SET status='resolved'").run();
  await expect(f.ask()).rejects.toThrow(); expect(f.cards()).toHaveLength(0);
  expect(await f.ask()).toBe(3);
  await expect(f.ask()).rejects.toThrow(); expect(f.cards()).toHaveLength(1);
});

it('答上了自己收卡；过一会儿就好的错不出卡', async () => {
  const f = setup(); f.fake.plan.push(BROKE, { text: '{"ok":4}' }, { status: 500 }, { status: 429 });
  await expect(f.ask()).rejects.toThrow(); expect(f.cards()).toHaveLength(1);
  await f.ask(); expect(f.cards()).toHaveLength(0);
  await expect(f.ask()).rejects.toThrow(); await expect(f.ask()).rejects.toThrow(); expect(f.cards()).toHaveLength(0);
});
