import { existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { isMemoryPath } from '../src/http/memory.ts';
import { createPairCode } from '../src/pairing.ts';
import { boardClient } from './helpers.ts';
import { contentHash, forgetFixture, ledgerContentHash } from './forget-fixture.ts';
import { SLOW } from './slow.ts';

const base = 'http://yuan.localhost:8765';
vi.setConfig({ testTimeout: 30000 * SLOW });
const headers = { Host: 'yuan.localhost:8765', Origin: base, 'Content-Type': 'application/json' };
const post = (body: object): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
it('privileged memory 前缀分发；pending 预览有计数、各类≤5摘要、脱敏和备份边界', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  expect((await f.send(base + '/api/memory/forget/proposals', { headers: { Host: 'yuan.localhost:8765' } })).status).toBe(401);
  expect(isMemoryPath('/api/privileged/memory/nonces')).toBe(true); expect(isMemoryPath('/api/privileged/memory-other')).toBe(false);
  const r = await client('/api/memory/forget/proposals'); expect(r.status).toBe(200);
  const body = await r.json(); expect(body.proposals[0]).toMatchObject({ proposal_id: proposal.id, counts: { backups: 1 }, boundary: expect.stringContaining('Time Machine') });
  expect(body.proposals[0].boundary).toContain('backups/private.bin');
  for (const items of Object.values(body.proposals[0].samples)) expect((items as unknown[]).length).toBeLessThanOrEqual(5);
  expect(body.proposals[0]).not.toHaveProperty('terms');
});
it('nonce 签发检查旧预览，POST 确认再检查 digest；新匹配行和同条内容变化都报 stale', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  const issue = await client('/api/privileged/memory/nonces', post({ proposal_id: proposal.id })); expect(issue.status).toBe(200); const { nonce } = await issue.json();
  writeFileSync(join(f.dataDir, 'backups/private.bin'), '外贸内容变了，计数不变');
  const before = contentHash(f.dataDir);
  const stale = await client(`/api/privileged/memory/forget/${proposal.id}`, post({ nonce, confirm_method: 'session_nonce' }));
  expect(stale.status).toBe(409); expect(await stale.json()).toEqual({ code: 'forget_preview_stale' }); expect(contentHash(f.dataDir)).toBe(before);
  f.writer.user('新增外贸原话');
  const issueStale = await client('/api/privileged/memory/nonces', post({ proposal_id: proposal.id })); expect(issueStale.status).toBe(409); expect(await issueStale.json()).toEqual({ code: 'forget_preview_stale' });
  expect(existsSync(join(f.dataDir, 'memory/.tombstones.jsonl'))).toBe(false);
});
it('预览生成后同轮又写入含关键词的回执：看板读预览时刷新范围，旧 nonce 失效，按新预览确认后全删；读后再变仍 stale', async () => {
  const f = forgetFixture(); const { proposal, details } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  const early = await client('/api/privileged/memory/nonces', post({ proposal_id: proposal.id })); expect(early.status).toBe(200); const { nonce: oldNonce } = await early.json();
  const sameTurn = f.writer.user('同轮回执：内容涉及外贸');
  const listed = await (await client('/api/memory/forget/proposals')).json();
  expect(listed.proposals[0].counts.archive_lines).toBe((details.counts.archive_lines ?? 0) + 1);
  expect(await (await client(`/api/privileged/memory/forget/${proposal.id}`, post({ nonce: oldNonce, confirm_method: 'session_nonce' }))).json()).toEqual({ code: 'nonce_invalid' });
  const issue = await client('/api/privileged/memory/nonces', post({ proposal_id: proposal.id })); expect(issue.status).toBe(200); const { nonce } = await issue.json();
  const done = await client(`/api/privileged/memory/forget/${proposal.id}`, post({ nonce, confirm_method: 'session_nonce' })); expect(done.status).toBe(200);
  const rg = spawnSync('rg', ['-l', '外贸|' + sameTurn.event_id, join(f.dataDir, 'archive')], { encoding: 'utf8' }); expect(rg.stdout).toBe('');
  const g = forgetFixture(); const second = await g.propose(); const gClient = await boardClient(g.dataDir, 8765, g.send);
  expect((await gClient('/api/memory/forget/proposals')).status).toBe(200);
  g.writer.user('读预览之后又来一句外贸');
  expect(await (await gClient('/api/privileged/memory/nonces', post({ proposal_id: second.proposal.id }))).json()).toEqual({ code: 'forget_preview_stale' });
});
it('无cookie、Host/Origin、无nonce/错nonce/别卡/别会话/重复消费全部拒绝，业务文件字节不变', async () => {
  const f = forgetFixture(); const a = await f.propose(); const b = await f.propose(['不匹配'], 'turn-other');
  const client = await boardClient(f.dataDir, 8765, f.send);
  // 第二次 proposal 追加无匹配摘要，不会使 a 过期。
  const issue = await client('/api/privileged/memory/nonces', post({ proposal_id: a.proposal.id })); expect(issue.status).toBe(200); const { nonce } = await issue.json();
  const pair = await f.send(base + '/api/pair', { method: 'POST', headers, body: JSON.stringify({ code: createPairCode(f.dataDir).code }) });
  const secondCookie = pair.headers.get('set-cookie')?.split(';')[0] ?? '';
  const path = `/api/privileged/memory/forget/${a.proposal.id}`; const payload = { nonce, confirm_method: 'session_nonce' };
  const cases: [string, RequestInit, number][] = [
    [path, { ...post(payload), headers }, 401],
    [path, { ...post(payload), headers: { ...headers, Host: 'evil.test' } }, 403],
    [path, { ...post(payload), headers: { ...headers, Origin: 'http://evil.test' } }, 403],
    [path, post({ confirm_method: 'session_nonce' }), 409],
    [path, post({ nonce: 'wrong', confirm_method: 'session_nonce' }), 409],
    [`/api/privileged/memory/forget/${b.proposal.id}`, post(payload), 409],
    [path, { ...post(payload), headers: { ...headers, Cookie: secondCookie } }, 409],
  ];
  const before = contentHash(f.dataDir); const rowsBefore = ledgerContentHash(f.ledger);
  for (const [url, init, status] of cases) {
    const r = init.headers === headers || new Headers(init.headers).has('Host') ? await f.send(base + url, init) : await client(url, init);
    expect(r.status, url).toBe(status); expect(contentHash(f.dataDir)).toBe(before); expect(ledgerContentHash(f.ledger)).toBe(rowsBefore);
  }
  f.ledger.db.prepare('UPDATE card_nonces SET used_at=? WHERE nonce_hash IS NOT NULL').run(new Date().toISOString());
  const replay = await client(path, post(payload)); expect(replay.status).toBe(409); expect(await replay.json()).toEqual({ code: 'nonce_invalid' }); expect(contentHash(f.dataDir)).toBe(before);
});
it('特权接口拒绝非JSON、缺Origin、过期/撤销会话、错误确认方式', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  expect((await client('/api/privileged/memory/nonces', { ...post({ proposal_id: proposal.id }), headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
  const pair = await f.send(base + '/api/pair', { method: 'POST', headers, body: JSON.stringify({ code: createPairCode(f.dataDir).code }) });
  const cookie = pair.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect((await f.send(base + '/api/privileged/memory/nonces', { ...post({ proposal_id: proposal.id }), headers: { Host: 'yuan.localhost:8765', Cookie: cookie, 'Content-Type': 'application/json' } })).status).toBe(403);
  const path = `/api/privileged/memory/forget/${proposal.id}`;
  expect((await client(path, post({ nonce: 'wrong', confirm_method: 'model' }))).status).toBe(400);
  f.ledger.db.prepare("UPDATE board_sessions SET expires_at='2000-01-01'").run(); expect((await client(path, post({}))).status).toBe(401);
  f.ledger.db.prepare("UPDATE board_sessions SET expires_at='2099-01-01',revoked_at='2026-11-07'").run(); expect((await client('/api/memory/forget/proposals')).status).toBe(401);
});
it.skipIf(spawnSync('git', ['filter-repo', '--version'], { stdio: 'pipe' }).status !== 0)('HTTP 真执行返回代码生成的回执，再用同一 nonce 拒绝且字节不变', async () => {
  const f = forgetFixture(); const { proposal } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  const issue = await client('/api/privileged/memory/nonces', post({ proposal_id: proposal.id })); const { nonce } = await issue.json();
  const path = `/api/privileged/memory/forget/${proposal.id}`;
  const body = { nonce, confirm_method: 'session_nonce' };
  const r = await client(path, post(body)); expect(r.status).toBe(200); expect(await r.json()).toMatchObject({ ok: true, text: expect.stringContaining('留了一条不含内容的墓碑') });
  const before = contentHash(f.dataDir); const replay = await client(path, post(body)); expect(replay.status).toBe(409); expect(await replay.json()).toEqual({ code: 'nonce_invalid' }); expect(contentHash(f.dataDir)).toBe(before);
  expect(await (await client('/api/memory/forget/proposals')).json()).toEqual({ proposals: [] });
});
it('预览摘要脱敏，列表最多五条，备份完整列表留在边界说明中', async () => {
  const f = forgetFixture();
  writeFileSync(join(f.dataDir, 'memory/human.md'), '外贸 sk-fake_TEST_01234567890123456789\n'.repeat(9));
  const { proposal } = await f.propose(); const client = await boardClient(f.dataDir, 8765, f.send);
  const text = await (await client('/api/memory/forget/proposals')).text();
  expect(text).not.toContain('sk-fake'); expect(text).toContain('已脱敏');
  const body = JSON.parse(text); expect(body.proposals[0].proposal_id).toBe(proposal.id); expect(body.proposals[0].samples.memory_items).toHaveLength(5);
});
