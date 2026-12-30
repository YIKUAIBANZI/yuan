// 元学的技能攒够三次没被纠正的使用就转正，被纠正的那次不算数；主人自己写的技能没有试用期。
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { skillsOverview, skillTools } from '../src/agent/skills.ts';
import { trialState } from '../src/agent/skill-growth.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { signal, type Signal } from '../src/feedback/index.ts';
import { memoryFixture } from './memory-fixture.ts';

function setup() {
  const f = memoryFixture();
  const put = (name: string, author?: 'yuan') => {
    mkdirSync(join(f.dataDir, 'skills', name), { recursive: true });
    writeFileSync(join(f.dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明\n${author ? `author: ${author}\n` : ''}---\n步骤一\n`);
  };
  const event = (name: string, kind: string, at: string, turnId?: string) =>
    f.ledger.db.prepare('INSERT INTO skill_events (id,name,kind,turn_id,at) VALUES (?,?,?,?,?)').run(randomUUID(), name, kind, turnId ?? null, at);
  // 每次使用落在不同的一件事里；返回那一轮的 id 和那件事的 id。
  const use = (name: string, ep: string, at: string) => {
    f.ledger.db.prepare('INSERT OR IGNORE INTO episodes(id,title,status,opened_at,first_inbound) VALUES(?,?,?,?,?)').run(ep, '一件事', 'open', '2026-11-01T00:00:00Z', 'in-1');
    const u = f.writer.user('帮我弄一下', 'thr-main'); f.ledger.recordUser(u);
    f.ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(ep, u.event_id);
    event(name, 'used', at, u.event_id);
  };
  const react = (ep: string, s: Signal, at: string) => signal(f.ledger, { episodeId: ep, targetKind: 'reply', targetId: `r-${ep}`, signal: s, at });
  return { f, put, event, use, react };
}
const GO_LIVE = '2026-11-01T00:00:00.000Z';

it('元学的技能上线后用了一次，还在试用，用过 1 次', () => {
  const { f, put, event, use } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  use('周报', 'ep-1', '2026-11-02T00:00:00.000Z');
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 1, status: 'trial' });
});

it('用满三次都没被纠正，转正', () => {
  const { f, put, event, use } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  for (const d of ['02', '03', '04']) use('周报', `ep-${d}`, `2026-11-${d}T00:00:00.000Z`);
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 3, status: 'live' });
});

it('用完被主人拒了的那次不算数，还在试用', () => {
  const { f, put, event, use, react } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  use('周报', 'ep-1', '2026-11-02T00:00:00.000Z');
  react('ep-1', 'reject', '2026-11-02T01:00:00.000Z');
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 0, status: 'trial' });
});

it('两次使用里一次被纠正，只算一次', () => {
  const { f, put, event, use, react } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  use('周报', 'ep-1', '2026-11-02T00:00:00.000Z');
  use('周报', 'ep-2', '2026-11-03T00:00:00.000Z');
  react('ep-2', 'correct', '2026-11-03T01:00:00.000Z');
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 1, status: 'trial' });
});

it('第一次被纠正，后面三次都没事：转正', () => {
  const { f, put, event, use, react } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  use('周报', 'ep-02', '2026-11-02T00:00:00.000Z');
  react('ep-02', 'correct', '2026-11-02T01:00:00.000Z');
  for (const d of ['03', '04']) use('周报', `ep-${d}`, `2026-11-${d}T00:00:00.000Z`);
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 2, status: 'trial' });
  use('周报', 'ep-05', '2026-11-05T00:00:00.000Z');
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 3, status: 'live' });
});

it('第四次使用被纠正，不改已经转正的结果', () => {
  const { f, put, event, use, react } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  for (const d of ['02', '03', '04', '05']) use('周报', `ep-${d}`, `2026-11-${d}T00:00:00.000Z`);
  react('ep-05', 'reject', '2026-11-05T01:00:00.000Z');
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 3, status: 'live' });
});

it('使用之前就有的负面信号不算', () => {
  const { f, put, event, use, react } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  react('ep-1', 'reject', '2026-11-02T00:00:00.000Z');
  use('周报', 'ep-1', '2026-11-02T01:00:00.000Z');
  expect(trialState(f.ledger, '周报').status).toBe('trial');
});

it('重新上线之后，试用从头算', () => {
  const { f, put, event, use } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  for (const d of ['02', '03', '04']) use('周报', `ep-${d}`, `2026-11-${d}T00:00:00.000Z`);
  expect(trialState(f.ledger, '周报').status).toBe('live');
  event('周报', 'live', '2026-11-10T00:00:00.000Z');
  expect(trialState(f.ledger, '周报')).toEqual({ uses: 0, status: 'trial' });
  use('周报', 'ep-11', '2026-11-11T00:00:00.000Z');
  expect(trialState(f.ledger, '周报').uses).toBe(1);
});

it('主人自己写的技能没有试用期，元学的有', () => {
  const { f, put, event } = setup();
  put('主人的', undefined); put('元学的', 'yuan'); event('元学的', 'live', GO_LIVE);
  const live = skillsOverview(f.dataDir, f.ledger).live;
  expect(live.find((s) => s.name === '主人的')?.trial).toBeUndefined();
  expect(live.find((s) => s.name === '元学的')?.trial).toEqual({ uses: 0, status: 'trial' });
});

async function readSkill(f: ReturnType<typeof setup>['f'], name: string) {
  const [tool] = skillTools({ ledger: f.ledger, config: f.config, env: {} })({ dataDir: f.dataDir, turn: { turnId: 't1' } } as ToolEnv);
  return ((await (tool as NonNullable<typeof tool>).execute('1', { name }, undefined as never)).content[0] as { text: string }).text;
}

it('skill 工具读还在试用的技能，提醒回话里提一句用了新技能', async () => {
  const { f, put, event } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  const text = await readSkill(f, '周报');
  expect(text).toContain('用了新技能「周报」');
});

it('skill 工具读转正了的技能，不再提醒', async () => {
  const { f, put, event, use } = setup();
  put('周报', 'yuan'); event('周报', 'live', GO_LIVE);
  for (const d of ['02', '03', '04']) use('周报', `ep-${d}`, `2026-11-${d}T00:00:00.000Z`);
  expect(await readSkill(f, '周报')).not.toContain('用了新技能');
});
