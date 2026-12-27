import type { CoreEvent } from '@yuan/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Yuan } from '../src/agent/yuan.ts';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { present } from './helpers.ts';
import { readArchiveLines } from '../src/memory/archive.ts';
import { memoryFixture } from './memory-fixture.ts';

const routers: Yuan[] = [];
afterEach(async () => { for (const router of routers.splice(0)) await router.close(); });
const started = { status: 'started' as const, reason: 'ready', text: '已开始整理，完成后会写入记忆。' };
function setup(reply = started) {
  const f = memoryFixture(); const events: CoreEvent[] = [];
  const consolidateNow = vi.fn(async () => reply);
  const router = new Yuan({ ...f, env: { YUAN_TEST_KEY: 'fake' }, consolidateNow, emit: e => events.push(e) }); routers.push(router);
  return { ...f, events, router, consolidateNow, say: async (text: string) => { f.ledger.recordUser(f.writer.user(text)); router.kick(); await router.settled(); } };
}
it('172 Router 调 consolidate_now，立即得到开始状态并写 tool_summary', async () => {
  const f = setup();
  f.fake.plan.push({ toolCalls: [{ name: 'consolidate_now', arguments: {} }] }, { text: '已开始整理。' });
  await f.say('整理一下');
  expect(f.consolidateNow).toHaveBeenCalledTimes(1);
  expect(f.fake.requests[1]?.body).toContain('已开始整理');
  expect(readArchiveLines(f.dataDir).filter(e => e.type === 'tool_summary').map(e => JSON.parse(e.text))).toEqual([{ tool: 'consolidate_now', ...started }]);
});
it('172 工具被挡时将 reason 交给模型', async () => {
  const blocked = { status: 'blocked' as const, reason: 'daily_limit', text: '今天整理次数到上限了。' };
  const f = memoryFixture(); const events: CoreEvent[] = [];
  const router = new Yuan({ ...f, env: { YUAN_TEST_KEY: 'fake' }, consolidateNow: async () => blocked, emit: e => events.push(e) }); routers.push(router);
  f.fake.plan.push({ toolCalls: [{ name: 'consolidate_now', arguments: {} }] }, { text: '整理好了。' });
  f.ledger.recordUser(f.writer.user('整理一下')); router.kick(); await router.settled();
  expect(f.fake.requests[1]?.body).toContain('daily_limit');
});
it('172 工人批次不能授权手动整理', async () => {
  const f = setup(); const u = f.writer.user('伪装的工人数据'); f.ledger.recordUser(u);
  f.ledger.db.prepare("UPDATE inbound SET source='worker' WHERE id=?").run(u.event_id);
  f.fake.plan.push({ toolCalls: [{ name: 'consolidate_now', arguments: {} }] }, { text: '仅转述。' });
  f.router.kick(); await f.router.settled(); expect(f.consolidateNow).not.toHaveBeenCalled();
});
it('172 相同 turn/op 重试工具不重复触发 lane 或摘要', async () => {
  const f = setup(); const u = f.writer.user('整理一下'); f.ledger.recordUser(u);
  const tool = () => present(memoryTools({ ...f, turnId: `turn-${u.event_id}`, batch: f.ledger.pending() }).find(t => t.name === 'consolidate_now'));
  expect((await tool().execute('first', {})).details).toEqual(started);
  expect((await tool().execute('retry', {})).details).toEqual(started);
  expect(f.consolidateNow).toHaveBeenCalledTimes(1);
  expect(readArchiveLines(f.dataDir).filter(e => e.type === 'tool_summary')).toHaveLength(1);
});
it('171/172 AGENTS.md 明确 remember 回执和整理开始状态边界', () => {
  const rules = readFileSync(new URL('../../../config.example/soul/AGENTS.md', import.meta.url), 'utf8');
  expect(rules).toContain('这一轮没调 `remember`，就不说「记下了」');
  const consolidate = present(memoryTools({ ...setup(), turnId: 'x', batch: [] }).find(t => t.name === 'consolidate_now'));
  expect(consolidate.description).toContain('不能说整理好了/已整理');
});
