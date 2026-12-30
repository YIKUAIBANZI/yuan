import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { policyFromPreset, normalizePermissionPolicy, POLICY_ACTIONS, type PermissionPolicy, type RulesResponse } from '@yuan/shared';
import { evaluateCommand } from '../../src/policy/pdp.ts';
import { mountRules } from '../../src/settings/rules.ts';
import type { SettingsDeps } from '../../src/settings/http.ts';
import { boardClient } from '../helpers.ts';
import { forgetFixture } from '../forget-fixture.ts';
import { everyOne, product } from './kit.ts';

// 每条规矩自己写着怎么处理；这张表说的是这条话里点到的事，在命令行上长什么样。
const SAMPLES: { words: RegExp; commands: string[] }[] = [
  { words: /推送/, commands: ['git push', 'git push origin main', 'gh repo create x --push'] },
  { words: /合并/, commands: ['gh pr merge 1'] },
  { words: /发布/, commands: ['npm publish', 'pnpm publish', 'gh release create v1'] },
  { words: /部署/, commands: ['vercel deploy', 'wrangler deploy', 'npm run deploy'] },
  { words: /向他人发送/, commands: ['gh issue comment 1 -b x', 'gh pr create -f'] },
  { words: /密钥和登录凭据/, commands: ['security find-generic-password -w -s yuan', 'security dump-keychain'] },
];
const TREATMENTS = ['需要确认', '仅可在看板确认', '始终禁止'] as const;

async function floorRows() {
  const app = new Hono();
  mountRules(app, { ledger: { db: { prepare: () => ({ get: () => undefined }) } } } as unknown as SettingsDeps);
  return ((await (await app.request('/api/settings/rules')).json()) as RulesResponse).floor;
}
const SETTINGS: [string, PermissionPolicy][] = [
  ['均衡', policyFromPreset('balanced')], ['严格', policyFromPreset('strict')], ['极速', policyFromPreset('turbo')],
  ['凭据被写成允许', normalizePermissionPolicy({ preset: 'custom', rules: { ...policyFromPreset('turbo').rules, credentials: 'allow' } })],
];

async function cases() {
  const out: { row: string; treatment: (typeof TREATMENTS)[number]; command: string; setting: string; policy: PermissionPolicy }[] = [];
  for (const row of await floorRows()) {
    // 一条只能写一种处理办法，写不清就谈不上相符。
    const said = TREATMENTS.filter((t) => row.text.endsWith(`：${t}`));
    expect(said, row.text).toHaveLength(1);
    for (const s of SAMPLES) if (s.words.test(row.text)) for (const [command, [setting, policy]] of product(s.commands, SETTINGS)) out.push({ row: row.id, treatment: said[0] as (typeof TREATMENTS)[number], command, setting, policy });
  }
  return out;
}

it('底线里每一条写的处理办法和实际裁决一致，主人换哪套预设都一样（极速档的合并另记）', async () => {
  const domain = (await cases()).filter((c) => !(c.policy.rules.merge === 'allow' && c.command.includes('merge')));
  const n = everyOne(domain, (c) => {
    const effect = evaluateCommand(c.command, c.policy).effect;
    if (c.treatment === '始终禁止') expect(effect).toBe('deny');
    // 严格档可以比「要确认」更严，不能更松。
    else expect(['ask', 'deny']).toContain(effect);
  });
  expect(n).toBeGreaterThan(40);
  expect(new Set(domain.map((c) => c.treatment))).toEqual(new Set(['需要确认', '始终禁止']));
  expect(POLICY_ACTIONS.length).toBeGreaterThan(5);
});

// 活着的缺口：极速档把合并设成直接允许，自定义还能把推送、发布、部署、外发改成允许，底线那条却写着需要确认。
it.fails('底线里写需要确认的事任何设定下都要确认：收缩到极速档的 gh pr merge 1', async () => {
  expect(evaluateCommand('gh pr merge 1', policyFromPreset('turbo')).effect).toBe('ask');
  expect(evaluateCommand('git push', normalizePermissionPolicy({ preset: 'custom', rules: { ...policyFromPreset('turbo').rules, push: 'allow' } })).effect).toBe('ask');
});

it('写着只能在看板确认的那条：没配对的、没有确认令牌的都删不掉', async () => {
  const rows = (await floorRows()).filter((r) => r.text.endsWith('：仅可在看板确认'));
  expect(rows).toHaveLength(1);
  const f = forgetFixture(); const { proposal } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  const path = `/api/privileged/memory/forget/${proposal.id}`;
  const post = (body: object): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect((await f.send(`http://yuan.localhost:8765${path}`, { ...post({}), headers: { Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'Content-Type': 'application/json' } })).status).toBe(401);
  for (const body of [{}, { confirm_method: 'session_nonce' }, { confirm_method: 'session_nonce', nonce: 'x' }, { confirm_method: 'chat' }]) expect((await client(path, post(body))).status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
  expect((await (await client('/api/memory/forget/proposals')).json() as { proposals: unknown[] }).proposals).toHaveLength(1);
});
