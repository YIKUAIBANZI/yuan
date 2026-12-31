import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { policyFromPreset, normalizePermissionPolicy, POLICY_ACTIONS, type PermissionPolicy, type RulesResponse } from '@yuan/shared';
import { evaluateCommand } from '../../src/policy/pdp.ts';
import { mountRules } from '../../src/settings/rules.ts';
import type { SettingsDeps } from '../../src/settings/http.ts';
import { boardClient } from '../helpers.ts';
import { forgetFixture } from '../forget-fixture.ts';
import { everyOne, product } from './kit.ts';

// 每条规矩按「；」分成几句，每句自己写着怎么处理；这张表说的是这条话里点到的事，在命令行上长什么样。
const SAMPLES: { words: RegExp; commands: string[] }[] = [
  { words: /推送/, commands: ['git push', 'git push origin main', 'gh repo create x --push'] },
  { words: /合并/, commands: ['gh pr merge 1'] },
  { words: /发布/, commands: ['npm publish', 'pnpm publish', 'gh release create v1'] },
  { words: /部署/, commands: ['vercel deploy', 'wrangler deploy', 'npm run deploy'] },
  { words: /对外发帖与评论/, commands: ['gh issue comment 1 -b x', 'gh pr create -f'] },
  { words: /密钥和登录凭据/, commands: ['security find-generic-password -w -s yuan', 'security dump-keychain'] },
];
const BY_POLICY = '按「执行权限」';
const TREATMENTS = [BY_POLICY, '需要确认', '仅可在看板确认', '始终禁止'] as const;

async function floorRows() {
  const app = new Hono();
  mountRules(app, { ledger: { db: { prepare: () => ({ get: () => undefined }) } } } as unknown as SettingsDeps);
  return ((await (await app.request('/api/settings/rules')).json()) as RulesResponse).floor;
}
// 执行权限里能放开的全放开。
const OPEN = normalizePermissionPolicy({ preset: 'custom', rules: { ...policyFromPreset('turbo').rules, push: 'allow', merge: 'allow', publish: 'allow', deploy: 'allow', external_send: 'allow' } });
const SETTINGS: [string, PermissionPolicy][] = [
  ['均衡', policyFromPreset('balanced')], ['严格', policyFromPreset('strict')], ['极速', policyFromPreset('turbo')], ['全放开', OPEN],
  ['凭据被写成允许', normalizePermissionPolicy({ preset: 'custom', rules: { ...policyFromPreset('turbo').rules, credentials: 'allow' } })],
];

async function cases() {
  const out: { row: string; treatment: (typeof TREATMENTS)[number]; command: string; setting: string; policy: PermissionPolicy }[] = [];
  for (const row of await floorRows()) for (const clause of row.text.split('；')) {
    // 一句只能写一种处理办法，写不清就谈不上相符。
    const said = TREATMENTS.filter((t) => clause.endsWith(`：${t}`));
    expect(said, clause).toHaveLength(1);
    for (const s of SAMPLES) if (s.words.test(clause)) for (const [command, [setting, policy]] of product(s.commands, SETTINGS)) out.push({ row: row.id, treatment: said[0] as (typeof TREATMENTS)[number], command, setting, policy });
  }
  return out;
}

it('底线里每一句写的处理办法和实际裁决一致，主人换哪套执行权限都一样', async () => {
  const domain = await cases();
  const n = everyOne(domain, (c) => {
    const d = evaluateCommand(c.command, c.policy);
    if (c.treatment === '始终禁止') expect(d.effect).toBe('deny');
    else if (c.treatment === BY_POLICY) expect(d.effect).toBe(c.policy.rules[d.action]);
    else expect(['ask', 'deny']).toContain(d.effect);
  });
  expect(n).toBeGreaterThan(40);
  expect(new Set(domain.map((c) => c.treatment))).toEqual(new Set([BY_POLICY, '始终禁止']));
  expect(POLICY_ACTIONS.length).toBeGreaterThan(5);
});

it('写着按「执行权限」的事，那里放开了就放行：合并、推送、发布、部署、对外发帖与评论', () => {
  expect(evaluateCommand('gh pr merge 1', policyFromPreset('turbo')).effect).toBe('allow');
  for (const command of ['git push', 'gh pr merge 1', 'npm publish', 'vercel deploy', 'gh issue comment 1 -b x']) {
    expect(evaluateCommand(command, OPEN).effect, command).toBe('allow');
    expect(evaluateCommand(command, policyFromPreset('balanced')).effect, command).toBe('ask');
  }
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
