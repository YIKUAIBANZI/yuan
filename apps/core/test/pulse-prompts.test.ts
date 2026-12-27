import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { doText, WATCH_TEXT, watchText } from '../src/pulse/pulse.ts';
import { look } from '../src/pulse/watch.ts';

const d = { title: '起草周报', from: 'in-owner', todo: '整理数据成草稿', said: '周报先做', saidAt: '2026-12-02T01:00:00Z' };
it('白天的派工交代以实际成功回执为准，无新动作仍 NO_REPLY；夜里保持原静默指令', () => {
  const text = doText(d, 'Asia/Shanghai');
  expect(text).toContain('根据实际工具回执');
  expect(text).toContain('成功派出新活');
  expect(text).toContain('无新动作、新结论或具体阻塞也 NO_REPLY');
  expect(text).not.toContain('派出去了就只回 NO_REPLY');
  expect(doText(d, 'Asia/Shanghai', true)).toContain('派出去只回 NO_REPLY，结果明早再说');
});

it('资讯后台筛选与两种前台模板都要求重复证据，并以读回内容校验摘要', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-pulse-prompts-'));
  const ledger = new Ledger(dir);
  let system = '';
  const hit = { title: '新版本减少延迟', url: 'https://example.invalid/release', snippet: '发布说明', why: '对上当前接口优化任务' };
  try {
    const selected = await look({ ledger, timezone: 'Asia/Shanghai', now: new Date('2026-12-02T10:00:00+08:00'), memory: '', queries: ['release'],
      search: async () => [hit], complete: async (s) => { system = s; return '{"pick":[{"n":1,"why":"对上接口优化任务"}]}'; } });
    expect(selected).toHaveLength(1);
    for (const text of [system, WATCH_TEXT, watchText([hit])]) {
      expect(text).toContain('不能仅凭“他多半知道”淘汰');
      expect(text).toContain('近 7 天有已说或已读证据才判重复');
      expect(text).not.toContain('他多半已经知道的');
    }
    for (const text of [WATCH_TEXT, watchText([hit])]) {
      expect(text).toContain('以读回内容为准');
      expect(text).toContain('排名、价格、可用性');
      expect(text).toContain('NO_REPLY');
    }
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});
