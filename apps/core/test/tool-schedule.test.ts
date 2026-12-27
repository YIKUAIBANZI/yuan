import { expect, it } from 'vitest';
import { scheduleTools } from '../src/agent/tools/schedule.ts';
import { listSchedules } from '../src/scheduler/store.ts';
import { schedFixture } from './scheduler-helpers.ts';
import type { Schedule } from '@yuan/shared';
import type { AgentTool } from '@earendil-works/pi-agent-core';

function setup() {
  const f = schedFixture();
  const changed: string[] = [];
  const tool = scheduleTools({ ledger: f.ledger, config: f.config, scheduler: { changed: (id) => void changed.push(id) } })({} as never)[0] as AgentTool;
  const run = async (a: object) => ((await tool.execute('t', a, undefined, undefined)) as { content: { text: string }[] }).content[0]?.text as string;
  return { f, run, changed };
}

it('建一次性提醒，按配置时区解释', async () => {
  const { f, run, changed } = setup();
  expect(await run({ action: 'create', name: '交材料', at: '2099-11-12 15:00', prompt: '提醒 Banz 交材料' })).toBe('建好了：交材料，11月12日 15:00 提醒。');
  const s = listSchedules(f.ledger).find((x) => x.name === '交材料') as Schedule;
  expect(s).toMatchObject({ kind: 'once', at: '2099-11-12T07:00:00.000Z', next_at: '2099-11-12T07:00:00.000Z' });
  expect(changed).toEqual([s.id]);
});

it('建 cron；坏 cron、过去的时间、重名都回一句人话', async () => {
  const { run } = setup();
  expect(await run({ action: 'create', name: '站会', cron: '0 10 * * 1-5', prompt: 'p' })).toContain('建好了：站会');
  expect(await run({ action: 'create', name: '坏', cron: 'not a cron', prompt: 'p' })).toContain('cron 写得不对');
  expect(await run({ action: 'create', name: '旧', at: '2026-11-09 15:00', prompt: 'p' })).toBe('这个时间已经过了。');
  expect(await run({ action: 'create', name: '站会', cron: '0 11 * * *', prompt: 'p' })).toBe('已经有叫 站会 的日程了。');
});

it('list 一行一条；delete 软删后不再列', async () => {
  const { f, run } = setup();
  await run({ action: 'create', name: '交材料', at: '2099-11-12 15:00', prompt: 'p' });
  const lines = (await run({ action: 'list' })).split('\n');
  expect(lines).toContain('交材料 · 11月12日 15:00 一次 · 开 · 下次 11月12日 15:00');
  expect(lines.some((l) => l.startsWith('晨报 · '))).toBe(true);
  expect(await run({ action: 'delete', name: '交材料' })).toBe('删掉了：交材料。');
  expect(listSchedules(f.ledger).some((s) => s.name === '交材料')).toBe(false);
  expect(await run({ action: 'delete', name: '交材料' })).toBe('没有叫 交材料 的日程。');
});
