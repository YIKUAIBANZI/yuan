// 启动时的版本补齐：盘上手改的技能记成主人的一版；发新版改了提示词，没人改过就换上，改过了只提醒。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { syncSkillReleases } from '../src/agent/skills.ts';
import { syncPrompt } from '../src/dream/prompts.ts';
import { history, rollback } from '../src/versions/index.ts';
import { memoryFixture } from './memory-fixture.ts';

function skill(dataDir: string, name: string, body = '步骤一') {
  mkdirSync(join(dataDir, 'skills', name), { recursive: true });
  writeFileSync(join(dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明\n---\n${body}\n`);
  return join(dataDir, 'skills', name, 'SKILL.md');
}
const learnedKinds = (f: ReturnType<typeof memoryFixture>) => f.ledger.db.prepare('SELECT kind,line FROM learned ORDER BY id').all() as { kind: string; line: string }[];

it('盘上的技能第一次同步，记一版 release', () => {
  const f = memoryFixture(); skill(f.dataDir, '周报');
  syncSkillReleases(f.ledger, f.dataDir);
  expect(history(f.ledger, 'skill:周报').map((v) => [v.author, v.state])).toEqual([['release', 'live']]);
});

it('盘上的 SKILL.md 被手改，下次同步多一版 owner 的 live', () => {
  const f = memoryFixture(); const path = skill(f.dataDir, '周报');
  syncSkillReleases(f.ledger, f.dataDir);
  writeFileSync(path, readFileSync(path, 'utf8').replace('步骤一', '步骤一改过'));
  syncSkillReleases(f.ledger, f.dataDir);
  const [now, first] = history(f.ledger, 'skill:周报');
  expect(now).toMatchObject({ author: 'owner', state: 'live', reason: '盘上手改' });
  expect(now?.body).toContain('步骤一改过');
  expect(first?.state).toBe('retired');
});

it('没改过的技能再同步，不多记版本', () => {
  const f = memoryFixture(); skill(f.dataDir, '周报');
  syncSkillReleases(f.ledger, f.dataDir); syncSkillReleases(f.ledger, f.dataDir);
  expect(history(f.ledger, 'skill:周报')).toHaveLength(1);
});

it('发新版改了提示词，live 没人改过：直接换上，不记学到的', () => {
  const f = memoryFixture();
  syncPrompt(f.ledger, 'prompt:测试', '旧提示词');
  syncPrompt(f.ledger, 'prompt:测试', '新提示词');
  expect(history(f.ledger, 'prompt:测试').map((v) => [v.body, v.state])).toEqual([['新提示词', 'live'], ['旧提示词', 'retired']]);
  expect(learnedKinds(f)).toEqual([]);
});

it('发新版改了提示词，live 被改过：只记一版 proposed，学到的多一行带 yuan rollback 和对象名', () => {
  const f = memoryFixture();
  syncPrompt(f.ledger, 'prompt:测试', '旧提示词');
  syncPrompt(f.ledger, 'prompt:测试', '新提示词');
  rollback(f.ledger, 'prompt:测试', 1);
  syncPrompt(f.ledger, 'prompt:测试', '更新的提示词');
  const versions = history(f.ledger, 'prompt:测试');
  expect(versions[0]).toMatchObject({ body: '更新的提示词', author: 'release', state: 'proposed' });
  expect(versions.find((v) => v.state === 'live')).toMatchObject({ body: '旧提示词', author: 'owner' });
  const [row, ...rest] = learnedKinds(f);
  expect(rest).toEqual([]);
  expect(row?.kind).toBe('prompt_proposed');
  expect(row?.line).toContain('yuan rollback prompt:测试@');
  expect(row?.line).toContain('测试');
});

it('再启动一次，同样的新提示词不重复记', () => {
  const f = memoryFixture();
  syncPrompt(f.ledger, 'prompt:测试', '旧提示词');
  syncPrompt(f.ledger, 'prompt:测试', '新提示词');
  rollback(f.ledger, 'prompt:测试', 1);
  syncPrompt(f.ledger, 'prompt:测试', '更新的提示词');
  syncPrompt(f.ledger, 'prompt:测试', '更新的提示词');
  expect(history(f.ledger, 'prompt:测试')).toHaveLength(4);
  expect(learnedKinds(f)).toHaveLength(1);
});
