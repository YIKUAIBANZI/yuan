import { expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReport, taskStep, taskTranscript, type WorkerEvent } from '@yuan/shared';
import { TEMPLATES_DIR } from '../src/agent/hands/paths.ts';
import { workerSaid } from '../src/ledger/reports.ts';
import { OPEN_PLAIN_RULES, OPEN_REPO_RULES, PLAIN_RULES } from '../src/workers/task-dir.ts';

const REPORT = '听写选 B：错字少一半\n\n十段录音各跑三遍。\n\n- [x] 对着原稿数的\n- [ ] 没试方言\n\n> [!NOTE]\n> 免费额度三月到期\n\n> [!IMPORTANT]\n> 去开通账号\n\nYUAN_DELIVERABLES: ["a.html"]';

it('新版式：头一行是结论；要主人动手的提到最前，标记行不留', () => {
  const r = parseReport(REPORT);
  expect(r.lead).toBe('听写选 B：错字少一半');
  expect(r.body).toBe('> [!IMPORTANT]\n> 去开通账号\n\n十段录音各跑三遍。\n\n- [x] 对着原稿数的\n- [ ] 没试方言\n\n> [!NOTE]\n> 免费额度三月到期');
  expect(r.notes).toEqual(['去开通账号', '免费额度三月到期']);
});
it('旧的四段小标题排成同一个样子，写「无」的那段不出现', () => {
  const r = parseReport('做了什么\n改了登录页。顺手对齐了按钮。\n没做什么\n无\n怎么验的\n跑了单测\n要主人知道的\n旧图还在');
  expect(r).toEqual({ lead: '改了登录页', body: '顺手对齐了按钮。\n\n**验证** 跑了单测\n\n> [!NOTE]\n> 旧图还在', notes: ['旧图还在'] });
});
it('头一行太长只取头一句，小数点不断句；开头就是清单的没有结论句', () => {
  const long = parseReport(`版本升到 5.2 了。${'后面还有很多话'.repeat(15)}`);
  expect(long.lead).toBe('版本升到 5.2 了'); expect(long.body.startsWith('后面还有很多话')).toBe(true);
  expect(parseReport('- 一\n- 二')).toEqual({ lead: '', body: '- 一\n- 二', notes: [] });
});
it('汇报里的「工人说」只带结论、没验的和要主人知道的', () => {
  expect(workerSaid(REPORT)).toBe('听写选 B：错字少一半 没验：没试方言 去开通账号 免费额度三月到期');
  expect(workerSaid('改好了\n\n两处样式\n- [x] 跑了单测')).toBe('改好了 两处样式');
});
it('三份工人规矩都带交代的版式；写到的两份模版真的在', () => {
  for (const rules of [PLAIN_RULES, OPEN_REPO_RULES, OPEN_PLAIN_RULES]) expect(rules).toContain('> [!IMPORTANT]');
  for (const name of ['report.md', 'report.html']) { expect(OPEN_PLAIN_RULES).toContain(`${TEMPLATES_DIR}/${name}`); expect(existsSync(join(TEMPLATES_DIR, name))).toBe(true); }
  // 断网、离线打开也得是这个样子：不引外面的东西。
  expect(readFileSync(join(TEMPLATES_DIR, 'report.html'), 'utf8')).not.toMatch(/<(?:script|link)\b|@import|url\(\s*['"]?http/);
});

let n = 0;
const ev = (kind: string, payload: unknown): WorkerEvent => ({ id: ++n, assignment_id: 'a', kind, payload: JSON.stringify(payload), at: `t${n}` });
it('正常收工前的最后一句算交代，被补话打断的不算', () => {
  const say = (text: string) => ev('message_chunk', { content: { text } });
  const finals = taskTranscript([say('半路'), ev('stop', { status: 'stopped' }), say('做完了'), ev('stop', { status: 'completed' })]).map(e => e.kind === 'said' && Boolean(e.final));
  expect(finals.at(-1)).toBe(true);
  expect(taskTranscript([say('半路'), ev('stop', { status: 'stopped' })])[0]).not.toHaveProperty('final');
});
it('一步的原始内容：命令、改动、输出从先后几条更新里拼出来，太长的截断', () => {
  expect(taskStep([ev('tool_call', { rawInput: { command: ['bash', '-lc', 'pnpm check'] } }), ev('tool_result', { content: [{ type: 'content', content: { type: 'text', text: '```console\n全绿\n```' } }] })])).toEqual({ command: 'pnpm check', output: '全绿' });
  expect(taskStep([ev('tool_call', { rawInput: { file_path: '/a.ts' }, content: [{ type: 'diff', path: '/a.ts', oldText: null, newText: 'x' }] })])).toEqual({ path: '/a.ts', diffs: [{ path: '/a.ts', before: '', after: 'x' }] });
  expect(taskStep([ev('tool_result', { rawOutput: { stdout: 'x'.repeat(30_000) } })])).toMatchObject({ cut: true, output: 'x'.repeat(20_000) });
});
