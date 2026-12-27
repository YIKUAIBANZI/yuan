import { expect, it } from 'vitest';
import type { ConversationsResponse } from '@yuan/shared';
import { waitFor } from './helpers.ts';
import { boot } from './conversations-rig.ts';

it('元末行的 [[选项]]：对话列表的「最后一句」不带它，存档和元自己的历史留原文', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '要订吗？\n[[订]] [[先放着]]' }, { text: '好的' });
  await r.say('帮我看看机票');
  await waitFor(async () => (await r.replies()).length === 1, 15000);
  expect((await r.replies())[0]?.text).toBe('要订吗？\n[[订]] [[先放着]]');
  const list = (await r.json('/api/conversations')).body as ConversationsResponse;
  expect(list.conversations.find(c => c.id === 'main')?.last?.text).toBe('要订吗？');
  await r.say('订');
  await waitFor(async () => (await r.replies()).length === 2, 15000);
  expect(r.fake.requests.at(-1)?.body).toContain('[[订]] [[先放着]]');
}, 40000);
