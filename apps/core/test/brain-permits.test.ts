import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { CodexBrain } from '../src/agent/brain/codex.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import type { Approver } from '../src/agent/brain/types.ts';
import { mountBrain } from '../src/http/brain.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { acceptInput } from '../src/agent/input.ts';
import { DEFAULT_PERMISSION_POLICY, type Via } from '@yuan/shared';
import { yuanFixture } from './agent-helpers.ts';
import { fakeKeychain, testLive } from './helpers.ts';

// 端到端：假 CLI 要权限 → 元出卡（渠道发短码、看板列出来）→ Banz 批/拒/不理 → CLI 拿到对应答复。
const fakes = { claude: fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url)), codex: fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url)) };

function setup(brain: keyof typeof fakes, timeoutMs?: number) {
  const scenario = brain === 'claude' ? 'permission' : 'approval';
  const f = yuanFixture({ brains: {} });
  let changes = 0;
  const permits = new BrainPermits(f.ledger, { ...(timeoutMs && { timeoutMs }), onChange: () => { changes++; } });
  const approve: Approver = (ask, signal) => permits.approve(ask, signal);
  const bin = [process.execPath, fakes[brain], `--scenario=${scenario}`, ...(brain === 'claude' ? [`--log-dir=${f.dataDir}`] : [])];
  // 端到端测试审批通道本身：显式把 read_cmd/write_cmd 设为 ask，确保假 CLI 的示例命令一定出卡。
  const askAll = () => ({ ...DEFAULT_PERMISSION_POLICY, rules: { ...DEFAULT_PERMISSION_POLICY.rules, read_cmd: 'ask' as const, write_cmd: 'ask' as const } });
  const options = { dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH }, bin, approve, policy: askAll };
  const y = f.open({ brains: brain === 'claude' ? { claude: new ClaudeCodeBrain(options) } : { codex: new CodexBrain(options) } });
  y.chain.setPick(brain, { model: 'fake-model', effort: null });
  y.chain.setChain([brain, brain === 'claude' ? 'codex' : 'claude', 'deepseek']);
  const app = new Hono();
  mountBrain(app, { chain: y.chain, models: y.models, permits, ledger: f.ledger, live: testLive(f.config), security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  const card = async () => {
    for (let i = 0; i < 300; i++) { const p = permits.pending()[0]; if (p) return p; await delay(10); }
    throw new Error('三秒没出卡');
  };
  const board = (id: string, d: 'approve' | 'always' | 'reject') => app.request(`/api/brain/permits/${id}/${d}`, { method: 'POST' });
  const statuses = () => (f.ledger.db.prepare('SELECT status FROM brain_permissions ORDER BY rowid').all() as { status: string }[]).map((r) => r.status);
  // fixture 自带的 say 喂的是它自己那个元；这里要喂接了 CLI 的这个。
  const say = (text: string, via: Via = 'web') => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: y }, { source: 'chat', via, text });
  return { f, y, say, permits, card, board, statuses, changes: () => changes, app };
}

it('Claude：渠道里发卡带短码，回「批 码」放行，看板那张卡随之消失', async () => {
  const { f, y, say, permits, card, app, statuses } = setup('claude');
  say('帮我跑个命令', 'telegram');
  const p = await card();
  expect(p).toMatchObject({ brain: 'claude', channel: 'telegram', tool: 'Bash' });
  const sent = f.sends().find((s) => s.op === `brain-permit:${p.id}`);
  expect(sent?.text).toContain(`批 ${p.short_code}`);
  expect(sent?.text).toContain('跑命令');
  const listed = await (await app.request('/api/brain')).json() as { permits: { id: string; verb: string }[] };
  expect(listed.permits).toEqual([expect.objectContaining({ id: p.id, verb: '跑命令' })]);
  permits.decide(permits.byCode(p.short_code)?.id ?? '', 'approve', 'chat:telegram');
  await y.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: 'allow' });
  expect(statuses()).toEqual(['approved']);
  expect((await (await app.request('/api/brain')).json() as { permits: unknown[] }).permits).toEqual([]);
});

it('Claude：网页里不经渠道发卡，看板点「拒」CLI 收到拒绝；同一张卡再点给 409', async () => {
  const { f, y, say, card, board, statuses } = setup('claude');
  say('帮我跑个命令');
  const p = await card();
  expect(f.sends().filter((s) => s.op.startsWith('brain-permit:'))).toEqual([]);
  expect((await board(p.id, 'reject')).status).toBe(200);
  await y.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: 'deny' });
  expect(statuses()).toEqual(['denied']);
  expect((await board(p.id, 'approve')).status).toBe(409);
  const audit = f.ledger.db.prepare("SELECT action, actor_session FROM board_audit WHERE action LIKE 'brain_permit.%'").all();
  expect(audit).toEqual([{ action: 'brain_permit.reject', actor_session: 'board' }]);
});

it('卡上是完整的命令：六百多字的一字不差，长到放不下才切，切了写明还剩多少', async () => {
  const { y, say, permits, card, board } = setup('claude');
  say('帮我跑个命令', 'telegram');
  const p = await card();
  expect(p.detail).toBe(`echo ${'a'.repeat(600)}`);
  await board(p.id, 'reject');
  await y.settled();
  void permits.approve({ brain: 'codex', channel: 'web', turnId: null, tool: 'Bash', detail: 'b'.repeat(3010) }, new AbortController().signal);
  expect(permits.pending()[0]?.detail).toBe(`${'b'.repeat(3000)}\n…（后面还有 10 字没显示）`);
});

it('五分钟没人理按不放', async () => {
  const { f, y, say, statuses } = setup('claude', 50);
  say('帮我跑个命令');
  await y.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: 'deny' });
  expect(statuses()).toEqual(['expired']);
});

it('停掉这一轮：等着的卡收成过期', async () => {
  const { y, say, card, statuses } = setup('claude');
  say('帮我跑个命令');
  await card();
  await y.stop('web');
  await y.settled();
  expect(statuses()).toEqual(['expired']);
});

it.each([true, false])('Codex：命令、改文件、联网逐张出卡，看板批=%s，CLI 收到对应答复', async (allow) => {
  const { f, y, say, card, board, statuses } = setup('codex');
  say('帮我跑个命令');
  for (let n = 0; n < 5; n++) { const p = await card(); expect(p.brain).toBe('codex'); await board(p.id, allow ? 'approve' : 'reject'); }
  await y.settled();
  expect(statuses()).toEqual(Array(5).fill(allow ? 'approved' : 'denied'));
  const rpc = readFileSync(join(f.dataDir, 'brain', 'codex', 'web', 'fake-log.jsonl'), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l) as { stdin?: string }).flatMap((l) => l.stdin ? [JSON.parse(l.stdin) as { id?: string; result?: unknown }] : []);
  expect(rpc.find((m) => m.id === 'command')?.result).toEqual({ decision: allow ? 'accept' : 'decline' });
  expect(f.turns().at(-1)?.status).toBe('replied');
});

it('两件活同时等批：看板和渠道的卡都写明是哪个任务，前台自己要的不写', async () => {
  const { f, permits, app, board } = setup('claude');
  const add = (id: string, title: string) => f.ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,?,'g','running','{}','x','x')").run(id, title);
  add('tkt-a', '修登录'); add('tkt-b', '写周报');
  const ask = { brain: 'claude', turnId: null, tool: 'Bash' }; const stop = new AbortController();
  const answers = [
    permits.approve({ ...ask, channel: 'web', ticketId: 'tkt-a', detail: 'rm a' }, stop.signal),
    permits.approve({ ...ask, channel: 'telegram', ticketId: 'tkt-b', detail: 'rm b' }, stop.signal),
    permits.approve({ ...ask, channel: 'telegram', detail: 'rm c' }, stop.signal)];
  const listed = async () => ((await (await app.request('/api/brain')).json()) as { permits: { id: string; task?: { id: string; title: string } }[] }).permits;
  const cards = await listed();
  expect(cards.map((p) => p.task)).toEqual([{ id: 'tkt-a', title: '修登录' }, { id: 'tkt-b', title: '写周报' }, undefined]);
  const sent = f.sends().filter((s) => s.op.startsWith('brain-permit:')).map((s) => s.text);
  expect(sent[0]).toContain('要你批：跑命令\n任务：写周报\n动作：rm b');
  expect(sent[1]).toContain('前台要你批：跑命令\n动作：rm c');
  await board(cards[1]?.id as string, 'approve');
  expect(await answers[1]).toMatchObject({ allow: true });
  expect((await listed()).map((p) => p.task?.title)).toEqual(['修登录', undefined]);
  stop.abort(); await Promise.all(answers);
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const clickAsk = { brain: '元', channel: 'web', turnId: null, tool: 'mcp__computer__click', detail: '在微信里点「发送按钮」' };
type Listed = { permits: { id: string; detail: string; shot?: { x?: number; y?: number } }[] };

it.each(['approve', 'reject'] as const)('批准卡带截图：等批时看得到图和位置，看板点完（%s）就没了', async (decision) => {
  const { permits, app, board } = setup('claude');
  const done = permits.approve({ ...clickAsk, shot: { data: PNG, x: 12.5, y: 25 } }, new AbortController().signal);
  const id = permits.pending()[0]?.id as string;
  const listed = await (await app.request('/api/brain')).json() as Listed;
  expect(listed.permits).toEqual([expect.objectContaining({ id, detail: clickAsk.detail, shot: { x: 12.5, y: 25 } })]);
  const image = await app.request(`/api/brain/permits/${id}/shot`);
  expect(image.status).toBe(200);
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await image.arrayBuffer()).toString('base64')).toBe(PNG);
  await board(id, decision);
  await done;
  expect((await app.request(`/api/brain/permits/${id}/shot`)).status).toBe(404);
  expect(permits.shot(id)).toBeUndefined();
});

it('批准卡过期：截图 404，内存里也没了', async () => {
  const { permits, app } = setup('claude', 50);
  const done = permits.approve({ ...clickAsk, shot: { data: PNG } }, new AbortController().signal);
  const id = permits.pending()[0]?.id as string;
  expect((await app.request(`/api/brain/permits/${id}/shot`)).status).toBe(200);
  await done;
  expect((await app.request(`/api/brain/permits/${id}/shot`)).status).toBe(404);
  expect(permits.shot(id)).toBeUndefined();
});

it('进门卡多一个「始终允许」的钮：字在列表里，点了算批准并带上 always；普通的卡没有这个钮', async () => {
  const { permits, app, board, statuses } = setup('claude');
  const listed = async () => ((await (await app.request('/api/brain')).json()) as { permits: { always?: string }[] }).permits;
  const done = permits.approve({ ...clickAsk, always: '始终允许微信' }, new AbortController().signal);
  expect((await listed())[0]?.always).toBe('始终允许微信');
  expect((await board(permits.pending()[0]?.id as string, 'always')).status).toBe(200);
  expect(await done).toMatchObject({ allow: true, always: true });
  expect(statuses()).toEqual(['approved']);
  const plain = permits.approve(clickAsk, new AbortController().signal);
  expect((await listed())[0]).not.toHaveProperty('always');
  await board(permits.pending()[0]?.id as string, 'approve');
  expect(await plain).toEqual({ allow: true, reason: '主人批准了' });
});

it('没有截图的批准卡：列表里不带 shot，取图 404', async () => {
  const { permits, app, board } = setup('claude');
  const done = permits.approve(clickAsk, new AbortController().signal);
  const id = permits.pending()[0]?.id as string;
  expect(((await (await app.request('/api/brain')).json()) as Listed).permits[0]).not.toHaveProperty('shot');
  expect((await app.request(`/api/brain/permits/${id}/shot`)).status).toBe(404);
  await board(id, 'reject');
  await done;
});
