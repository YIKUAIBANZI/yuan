import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { archiveLiveSkill, listSkills, skillsBlock, skillTools } from '../src/agent/skills.ts';
import { readSoul, stablePrompt } from '../src/agent/prompt.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { present, testConfig } from './helpers.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-skills-'));
const put = (folder: string, text: string) => { mkdirSync(join(dir, 'skills', folder), { recursive: true }); writeFileSync(join(dir, 'skills', folder, 'SKILL.md'), text); };
// 账本和配置放另一个目录：它们会往数据目录写默认 AGENTS.md，里面有「现场」二字，会搅乱提示词顺序断言。
const other = mkdtempSync(join(tmpdir(), 'yuan-skills-other-'));
const deps = { ledger: new Ledger(other), config: testConfig(other, 'http://fake-llm.invalid'), env: {} };
const run = async (name: string) => {
  const [tool] = skillTools(deps)({ dataDir: dir, turn: { turnId: 't1' } } as ToolEnv);
  if (!tool) throw new Error('没有 skill 工具');
  const r = await tool.execute('1', { name }, undefined as never);
  return (r.content[0] as { text: string }).text;
};

it('有 frontmatter 取 name 和 description，没有就用文件夹名和正文第一行；按名字排序', () => {
  put('周报', '---\nname: 周报\ndescription: 每周五写周报\n---\n步骤一\n');
  put('b-skill', '\n\n  先做这个\n再做那个\n');
  put('缺字段', '---\nname: 只有名字\n---\n正文第一行\n');
  const got = listSkills(dir).filter((s) => !s.builtin);
  expect(got.map((s) => [s.name, s.description])).toEqual([
    ['b-skill', '先做这个'], ['只有名字', '正文第一行'], ['周报', '每周五写周报'],
  ].sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')));
  expect(got.find((s) => s.name === '周报')?.path).toBe(join(dir, 'skills', '周报'));
});

it('清单块：空返回空串，不空有每一行和调用提示', () => {
  expect(skillsBlock([])).toBe('');
  const block = skillsBlock([{ name: '周报', description: '每周五写周报' }]);
  expect(block).toContain('- 周报：每周五写周报');
  expect(block).toContain('skill');
});

it('skill 工具返回正文和文件夹路径，不包数据块；名字不存在给现有清单', async () => {
  const text = await run('周报');
  expect(text).toContain('步骤一');
  expect(text).toContain(`技能文件夹：${join(dir, 'skills', '周报')}`);
  expect(text).not.toContain('yuan_data');
  const miss = await run('没有这个');
  expect(miss).toContain('没有叫「没有这个」的技能');
  expect(miss).toContain('周报');
});

it('放进新技能，下一次系统提示词就有它', () => {
  expect(stablePrompt(readSoul(dir))).not.toContain('新技能描述');
  put('新技能', '---\nname: 新技能\ndescription: 新技能描述\n---\n做法');
  expect(stablePrompt(readSoul(dir))).toContain('- 新技能：新技能描述');
});

it('内置技能：数据目录里没有技能也有多步派工，正文读得出；数据目录同名的盖掉它', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'yuan-skills-empty-'));
  const builtin = listSkills(empty).find((s) => s.name === '多步派工');
  expect(builtin).toMatchObject({ builtin: true, description: expect.stringContaining('三步以上') });
  const [tool] = skillTools(deps)({ dataDir: empty, turn: { turnId: 't1' } } as ToolEnv);
  const text = ((await present(tool).execute('1', { name: '多步派工' }, undefined as never)).content[0] as { text: string }).text;
  expect(text).toContain('plan');
  expect(stablePrompt(readSoul(empty))).toContain('- 多步派工：');

  mkdirSync(join(empty, 'skills', 'mine'), { recursive: true });
  writeFileSync(join(empty, 'skills', 'mine', 'SKILL.md'), '---\nname: 多步派工\ndescription: 我改过的\n---\n我的做法');
  const all = listSkills(empty).filter((s) => s.name === '多步派工');
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ description: '我改过的' });
  expect(all[0]?.builtin).toBeUndefined();
});

it('归档只认数据目录里的技能，内置的动不了', () => {
  const empty = mkdtempSync(join(tmpdir(), 'yuan-skills-empty-'));
  expect(archiveLiveSkill(empty, deps.ledger, '多步派工')).toBe(false);
  expect(listSkills(empty).some((s) => s.name === '多步派工')).toBe(true);
});

it('内置技能「设备操作」读得到，说明不空', () => {
  const found = listSkills(mkdtempSync(join(tmpdir(), 'yuan-skills-empty-'))).find((s) => s.name === '设备操作');
  expect(found).toMatchObject({ builtin: true });
  expect(found?.description.trim().length).toBeGreaterThan(0);
});
