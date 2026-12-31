import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readSoul, sceneLine, stablePrompt } from '../src/agent/prompt.ts';
import { dataBlock } from '../src/agent/data.ts';
import { FACTORY } from '../src/soul.ts';
import { platform } from '../src/platform/index.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prompt-')));
mkdirSync(join(dir, 'soul'));

it('数据目录里没有就读出厂的，改了下一次读就是新的', () => {
  const bare = readSoul(dir);
  expect([bare.soul, bare.agents]).toEqual(['SOUL.md', 'AGENTS.md'].map((name) => readFileSync(join(FACTORY, 'soul', name), 'utf8').trim().replace('他的 Mac 上', platform.info.os === 'mac' ? '他的 Mac 上' : '他的电脑上')));
  expect(bare.skills).toContain('多步派工'); // 数据目录里一个技能都没有，清单里也有自带的
  writeFileSync(join(dir, 'soul', 'SOUL.md'), '我是元\n');
  writeFileSync(join(dir, 'soul', 'AGENTS.md'), '规矩\n');
  expect(readSoul(dir)).toEqual({ soul: '我是元', agents: '规矩', skills: bare.skills });
  writeFileSync(join(dir, 'soul', 'SOUL.md'), '我是新的元');
  expect(readSoul(dir).soul).toBe('我是新的元');
});

it('不变段的顺序：SOUL、AGENTS、技能清单；空的跳过', () => {
  expect(stablePrompt({ soul: 'S', agents: 'A', skills: 'K' })).toBe(`S\n\nA\n\nK`);
  expect(stablePrompt({ soul: '', agents: 'A', skills: '' })).toBe('A');
});

const now = new Date('2026-11-10T14:05:00Z');

it('现场行：微信、有任务', () => {
  expect(sceneLine({ now, timezone: 'Asia/Shanghai', via: 'weixin', tasksRunning: 2 }))
    .toBe('现场（数据，回复里不用复述）：\n' + dataBlock('scene', '时间：2026-11-10 周二 22:05（Asia/Shanghai）\n来话：微信（纯文字，发不了文件）\n在跑的任务：2 个'));
});

it('现场行：数据块三行，不再排成一行', () => {
  const s = sceneLine({ now, timezone: 'Asia/Shanghai', via: 'weixin', tasksRunning: 2 });
  expect(s).toContain('<yuan_data kind="scene">');
  expect(s).not.toContain('· 来话：');
  expect(s.split('\n').filter(l => /^(时间|来话|在跑的任务)：/.test(l))).toHaveLength(3);
});

it('现场行：能发文件的渠道、没有任务', () => {
  const s = sceneLine({ now, timezone: 'Asia/Shanghai', via: 'telegram', tasksRunning: 0 });
  expect(s).toContain('能发文件');
  expect(s).toContain('在跑的任务：没有');
});

it('现场行：定时触发', () => {
  expect(sceneLine({ now, timezone: 'Asia/Shanghai', via: 'weixin', schedule: '晨报', tasksRunning: 0 }))
    .toContain('来话：定时「晨报」，回复发到微信（纯文字，发不了文件）');
});
