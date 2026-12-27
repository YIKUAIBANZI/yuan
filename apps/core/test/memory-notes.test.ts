import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readArchive } from '../src/memory/archive.ts';
import { memoryFixture } from './memory-fixture.ts';

it('channel 可选，省略不写；readArchive 拒绝非字符串 channel', () => {
  const f = memoryFixture(); const u = f.writer.user('有频道', 'thr-main', 'work'); const a = f.writer.assistant('回复', 't', [u.event_id], 'thr-main', 'work'); const plain = f.writer.user('无频道');
  expect(readArchive(f.dataDir, 'mac')).toEqual([u, a, plain]); expect(u.channel).toBe('work'); expect(a.channel).toBe('work'); expect(plain).not.toHaveProperty('channel');
  const path = join(f.dataDir, 'archive', u.occurred_at.slice(0, 4), u.occurred_at.slice(5, 7), `${u.occurred_at.slice(0, 10)}.mac.jsonl`);
  appendFileSync(path, `${JSON.stringify({ ...plain, event_id: 'evt-invalid-channel', device_seq: 4, channel: 123 })}\n`);
  expect(readArchive(f.dataDir, 'mac')).toEqual([u, a, plain]);
});
it('旧卡留在记忆仓库里，但不再进元的系统提示；原话还在历史里', async () => {
  const f = memoryFixture(); const u = f.writer.user('先写测试', 'thr-inject');
  mkdirSync(join(f.dataDir, 'memory', 'threads'), { recursive: true });
  writeFileSync(join(f.dataDir, 'memory', 'threads', 'thr-inject.md'), `---\ntopic: "记忆"\nstatus: open\nlast: "${u.occurred_at}"\nrevision: 1\nanchors: ["${u.event_id}"]\ntickets: []\npinned: false\nchannel: null\n---\n约定：先写测试（来源 ${u.event_id}）\n`);
  f.fake.plan.push({ text: '继续测试' }); await f.say('接着聊', u.thread_id);
  const body = f.fake.requests.at(-1)?.body ?? '';
  expect(body).not.toContain('约定：先写测试'); expect(body).toContain('先写测试');
});
