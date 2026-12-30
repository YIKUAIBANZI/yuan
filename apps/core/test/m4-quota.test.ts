import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { CLAUDE_LIMIT_PREFIXES, needsTopUp, parseApiQuota, parseThirdQuota, parseWorkerQuota, quotaUntil, quotaWindowMins, usageQuota } from '../src/workers/quota.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { blockedWorkers } from '../src/workers/status.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { present, waitFor } from './helpers.ts';

const raw = "You've hit your weekly limit · resets Nov 10 at 3am";
const message = '工人额度用完，Nov 10 at 3am重置';
afterEach(() => vi.unstubAllEnvs());
function setup(scene = 'quota') {
  const f = fixture(scene); vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d); return f;
}
async function quota(f: ReturnType<typeof fixture>) {
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'completed' || f.latest().status === 'unknown');
  return present(listInbox(f.ledger)[0]);
}
it.each(['quota', 'quota-crash', 'quota-error'])('FakeAcpAgent %s pauses the ticket with raw reset time and no retry', async scene => {
  const f = setup(scene); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(card).toMatchObject({ kind: 'alert', body: { type: 'worker_quota', raw, reset_text: 'Nov 10 at 3am', message }, quota: { workers: [] } });
  const events = f.ledger.db.prepare('SELECT kind,payload FROM worker_events WHERE kind IN (\'worker_quota\',\'unknown\')').all();
  expect(events).toEqual([{ kind: 'worker_quota', payload: expect.stringContaining('Nov 10 at 3am') }]);
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment']);
  expect(f.tickets.view(f.ticket.id)?.wording.confirmed).toBe(message);
  stageReports(f.ledger, Date.now());
  expect(f.ledger.db.prepare('SELECT text FROM report_batches').all()).toEqual([expect.objectContaining({ text: expect.stringContaining(message) })]);
  await f.restart();
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(listInbox(f.ledger)).toHaveLength(1);
});
it('wait records the choice and closes the card without queuing work; repeat is idempotent', async () => {
  const f = setup(); const card = await quota(f); await f.auth();
  for (let i = 0; i < 2; i++) expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'wait' })).status).toBe(200);
  expect(listInbox(f.ledger)).toHaveLength(0);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(f.effects()).toHaveLength(1);
  expect(f.ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='worker_quota_choice'").all()).toEqual([{ payload: expect.stringContaining('wait') }]);
  // 主人说等：续上以后再撞，元也不自己换人。
  expect(JSON.parse(present(f.tickets.get(f.ticket.id)).mandate)).toMatchObject({ keep_worker: true });
});
it('switch is rejected without a configured alternative or a paired session', async () => {
  const f = setup(); const card = await quota(f);
  expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'switch', worker: 'invented' })).status).toBe(401);
  await f.auth();
  expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'switch', worker: 'invented' })).status).toBe(409);
  expect(listInbox(f.ledger)).toHaveLength(1); expect(f.effects()).toHaveLength(1);
});
it('switch queues a fresh session for the specified configured worker, preserving mandate/worktree and replay safety', async () => {
  const f = setup(); f.workers.workers.other = { adapter: 'claude-agent-acp', executable: process.execPath };
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const card = await quota(f); await f.auth();
  expect(card).toMatchObject({ quota: { workers: ['other'] } });
  const previous = f.latest(); const session = f.tickets.session(previous.session_id);
  const target = `/api/inbox/${card.id}/quota`;
  for (let i = 0; i < 2; i++) expect((await f.req(target, { choice: 'switch', worker: 'other' })).status).toBe(200);
  expect(f.latest()).toMatchObject({ worker: 'other', status: 'queued' });
  expect(f.latest().session_id).not.toBe(previous.session_id);
  expect(f.tickets.session(f.latest().session_id)).toMatchObject({ cwd: session.cwd, branch: session.branch, baseline: session.baseline, external_id: null });
  expect(JSON.parse(present(f.tickets.get(f.ticket.id)).mandate)).toEqual({ ...JSON.parse(f.ticket.mandate) as object, keep_worker: true });
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment', 'start_assignment']);
  expect(listInbox(f.ledger)).toHaveLength(0);
  expect((await f.req(target, { choice: 'wait' })).status).toBe(409);
});
it.each(['normal', 'message:示例：You\'ve hit your weekly limit · resets Nov 10 at 3am', 'message:我没有额度问题，已完成'])('%s is not quota', async scene => {
  const f = setup(scene); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'completed');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'end' });
  expect(listInbox(f.ledger)).toHaveLength(0);
});
it('ordinary disconnection still schedules recovery', async () => {
  const f = setup('crash'); await f.execute('start_assignment'); await waitFor(() => f.effects().some(e => e.kind === 'resume'));
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment', 'resume']);
  expect(f.ledger.db.prepare("SELECT * FROM worker_events WHERE kind='worker_quota'").all()).toHaveLength(0);
  // 断开的真实原因留在账本里，不只是「连接中断」。
  // 进程退出和管道关闭谁先到不一定，两种原话都算。
  expect(f.ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='worker_error'").all()).toEqual([{ payload: expect.stringMatching(/connection closed|工人进程退出/) }]);
});
it('an exact quota notice without a readable reset time keeps the original rather than inventing a time', async () => {
  const f = setup("message:You've hit your weekly limit"); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(card.body).toMatchObject({ reset_text: null, raw: "You've hit your weekly limit", message: "工人额度用完；You've hit your weekly limit" });
});
it('switch must be both offered by this runner and still configured on disk', async () => {
  const f = setup(); const card = await quota(f); await f.auth();
  const config = { ...f.workers, workers: { ...f.workers.workers, later: { adapter: 'claude-agent-acp', executable: process.execPath } } };
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(config));
  expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'switch', worker: 'later' })).status).toBe(409);
  expect(f.effects()).toHaveLength(1);
});
it('a chosen alternative actually starts with a new session in the same worktree', async () => {
  let starts = 0;
  const f = fixture('quota', async (input, adapter) => {
    if (++starts === 1) return adapter.start(input);
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), 'normal', f.log] } }).start(input);
  });
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d);
  f.workers.workers.other = { adapter: 'claude-agent-acp', executable: process.execPath };
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  const card = await quota(f); const previous = f.tickets.session(f.latest().session_id); await f.auth();
  expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'switch', worker: 'other' })).status).toBe(200);
  await f.execute('start_assignment'); await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  expect(f.latest()).toMatchObject({ worker: 'other', status: 'completed' });
  expect(f.tickets.session(f.latest().session_id)).toMatchObject({ cwd: previous.cwd, branch: previous.branch, baseline: previous.baseline });
  expect(f.rows().filter(row => row.method === 'session/new')).toHaveLength(2);
  expect(f.rows().filter(row => row.method === 'session/resume')).toHaveLength(0);
});
it('after wait, only an explicit continue queues a resume; cancel closes the quota card', async () => {
  const f = setup(); const card = await quota(f); await f.auth();
  expect((await f.req(`/api/inbox/${card.id}/quota`, { choice: 'wait' })).status).toBe(200);
  expect(f.effects()).toHaveLength(1);
  expect((await f.req(`/api/tasks/${f.ticket.id}/steer`, { text: '继续原任务' })).status).toBe(202);
  await f.execute('send_steer'); expect(f.effects().some(e => e.kind === 'resume')).toBe(true);
  const cancelled = setup(); await quota(cancelled);
  cancelled.tickets.cancel('cancel-quota', cancelled.ticket.id);
  expect(listInbox(cancelled.ledger)).toHaveLength(0);
  expect(cancelled.tickets.get(cancelled.ticket.id)?.outcome).toBe('cancelled');
});


// /usage 的 Markdown：Antigravity 实测输出，每组每个窗口一条。
const AGY_USAGE = `### Session Usage
- **Session total:** data not available yet

### Quota Limits
- **Gemini Models**
  *(Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen)*
  - **Weekly Limit Remaining:** 56% remaining (resets Dec 14, 2026, 14:53 UTC)
  - **Five Hour Limit Remaining:** 91% remaining (resets Dec 08, 2026, 17:35 UTC)
- **Claude and GPT models**
  *(Models within this group: Claude Opus 5.5, Claude Sonnet 5.5)*
  - **Weekly Limit Remaining:** 50% remaining (resets Dec 14, 2026, 19:25 UTC)
  - **Five Hour Limit Remaining:** 100% remaining
`;
it('/usage 的 Markdown：按组按窗口读出已用百分比和重置时间，没写重置就是 null', () => {
  expect(usageQuota(AGY_USAGE)).toEqual([
    { window: 'Gemini Models/10080', windowMins: 10080, usedPct: 44, resetsAt: '2026-12-14T14:53:00.000Z' },
    { window: 'Gemini Models/300', windowMins: 300, usedPct: 9, resetsAt: '2026-12-08T17:35:00.000Z' },
    { window: 'Claude and GPT models/10080', windowMins: 10080, usedPct: 50, resetsAt: '2026-12-14T19:25:00.000Z' },
    { window: 'Claude and GPT models/300', windowMins: 300, usedPct: 0, resetsAt: null },
  ]);
});
// 1.6.2 换了写法（12-26 实测原文）：remaining 只在百分比前面，时间带本机时区缩写，停用的窗口没有百分比。
const AGY_USAGE_162 = `### Session
- Context: 0 / 1048576 tokens (0%)
- Total tokens: 0

### Quota
- **Gemini Models**
  - Weekly Limit Remaining: 72% (resets 2026-12-30 19:01 CST)
  - Five Hour Limit Remaining: 13% (resets 2026-12-26 00:31 CST)
- **Claude and GPT models**
  - Weekly Limit Remaining: 0% (resets 2026-12-30 01:56 CST)
  - Five Hour Limit Remaining: disabled
`;
it('/usage 的新写法也读得出：Gemini 和 Claude/GPT 两组都在，重置时间按本机时间，停用的窗口不出', () => {
  expect(usageQuota(AGY_USAGE_162)).toEqual([
    { window: 'Gemini Models/10080', windowMins: 10080, usedPct: 28, resetsAt: new Date(2026, 11, 30, 19, 1).toISOString() },
    { window: 'Gemini Models/300', windowMins: 300, usedPct: 87, resetsAt: new Date(2026, 11, 26, 0, 31).toISOString() },
    { window: 'Claude and GPT models/10080', windowMins: 10080, usedPct: 100, resetsAt: new Date(2026, 11, 30, 1, 56).toISOString() },
  ]);
});
it('/usage：「N% used」直接是已用；认不出窗口长度的行跳过', () => {
  const md = '- **Pro**\n  - **Weekly Limit:** 30% used\n  - **Mystery Bucket:** 70% remaining\n';
  expect(usageQuota(md)).toEqual([{ window: 'Pro/10080', windowMins: 10080, usedPct: 30, resetsAt: null }]);
});

// 12-11–12-13 四次修元自己失败的真原话：5 小时额度、后面还挂一段「out of usage credits」。原来只认 weekly，当成连接中断续跑两次后判失败。
const fiveHour = "You've hit your 5-hour limit · resets 5:10am (Asia/Shanghai) · out of usage credits";
it('认得 Claude 5 小时额度的原话：重置时间取到「5:10am (Asia/Shanghai)」，按它算恢复时间', () => {
  const quota = parseWorkerQuota(fiveHour) ?? expect.unreachable();
  expect(quota).toEqual({ raw: fiveHour, reset_text: '5:10am (Asia/Shanghai)', message: '工人额度用完，5:10am (Asia/Shanghai)重置' });
  expect(quotaUntil(quota, new Date(2026, 11, 11, 17, 28))).toEqual(new Date(2026, 11, 12, 5, 10));
  expect(parseWorkerQuota("You've hit your weekly limit · resets Nov 10 at 3am · out of usage credits")?.reset_text).toBe('Nov 10 at 3am');
  expect(parseWorkerQuota('示例：' + fiveHour)).toBeNull();
});
it('5 小时额度的原话到了：单子停下等额度，不当连接中断续跑', async () => {
  const f = setup(`message:${fiveHour}`); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(card).toMatchObject({ kind: 'alert', body: { type: 'worker_quota', reset_text: '5:10am (Asia/Shanghai)' } });
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment']);
});

// 11-28 和 12-27 两次漏认的真原话（Claude Code 2.1.330、2.1.357）：都被当成断线，续跑两次后判失败。
const fable = "You've hit your Fable limit · resets Dec 1 at 3am (Asia/Shanghai). Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
const credits = "You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
it('单个型号用完、余额用完的原话都认得；有重置时间的按它算，余额用完的说清要充值或换型号', () => {
  const model = parseWorkerQuota(fable) ?? expect.unreachable();
  expect(model.reset_text).toBe('Dec 1 at 3am (Asia/Shanghai)');
  expect(quotaUntil(model, new Date(2026, 10, 28, 17, 47))).toEqual(new Date(2026, 11, 1, 3));
  expect(needsTopUp(model)).toBe(false);
  const money = parseWorkerQuota(credits) ?? expect.unreachable();
  expect(money).toEqual({ raw: credits, reset_text: null, message: `工人额度用完，要充值或换型号；${credits}` });
  expect(needsTopUp(money)).toBe(true);
  const session = parseWorkerQuota("You've hit your session limit · resets 3pm") ?? expect.unreachable();
  expect([session.reset_text, quotaWindowMins(session)]).toEqual(['3pm', 300]);
  expect(parseWorkerQuota(`${credits}\n我先停在这里。`)).toBeNull();
});
it('额度提示的开头和装着的 claude-agent-sdk 一致：升级后说法变了，这里先红', async () => {
  const acp = createRequire(import.meta.url).resolve('@agentclientprotocol/claude-agent-acp/dist/index.js');
  const sdk = await import(pathToFileURL(createRequire(acp).resolve('@anthropic-ai/claude-agent-sdk')).href) as { USAGE_LIMIT_ERROR_PREFIXES: readonly string[] };
  expect(CLAUDE_LIMIT_PREFIXES).toEqual([...sdk.USAGE_LIMIT_ERROR_PREFIXES]);
});
it('余额用完的原话到了：单子停下出额度卡，不当断线续跑', async () => {
  const f = setup(`message:${credits}`); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(card).toMatchObject({ kind: 'alert', body: { type: 'worker_quota', raw: credits } });
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment']);
});
it('API 余额不足（402）认成额度，只留平台那句话；别的报错不认', () => {
  expect(parseApiQuota('Internal error：模型出错：402: {"message":"Insufficient Balance","type":"unknown_error","param":"sk-x"}')).toEqual({ raw: '402 Insufficient Balance', reset_text: null, message: '模型账户余额不足，充值后可以继续' });
  expect(parseApiQuota('Internal error：模型出错：500: {"message":"402 rows"}')).toBeNull();
});

// 第三方工人（ACP）的额度提示：账本里出现过的原话。
function third(agent: string, scene: string) {
  const f = setup(scene);
  // 第三方工人只在放开档跑。
  f.workers.sandbox = false; f.workers.workers.fake = { adapter: 'acp', agent, executable: process.execPath, model: null };
  return f;
}
const blockedAt = (f: ReturnType<typeof fixture>, now: number) => blockedWorkers(f.ledger, f.workers.workers, new Date(now)).has('fake');
const hitAt = (f: ReturnType<typeof fixture>) => Date.parse((f.ledger.db.prepare("SELECT at FROM worker_events WHERE kind='worker_quota'").get() as { at: string }).at);
const INDIVIDUAL = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h18m12s.';
it.each([['单独一句', INDIVIDUAL], ['跟在前面的话后头', `我先看了目录。\n${INDIVIDUAL}`]])('Antigravity 额度提示当正常的话说出来（%s）：停在额度卡上，恢复时间从记下时算', async (_name, said) => {
  const f = third('antigravity', `message:${said}`); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(card).toMatchObject({ kind: 'alert', body: { type: 'worker_quota', raw: INDIVIDUAL, reset_text: '4h18m12s' } });
  const reset = hitAt(f) + (4 * 3600 + 18 * 60 + 12) * 1000;
  expect(blockedAt(f, reset - 1000)).toBe(true);
  expect(blockedAt(f, reset + 1000)).toBe(false);
});
it('Antigravity 的恢复时长当场换成钟点写给主人，原文留着', () => {
  expect(parseThirdQuota(INDIVIDUAL.replace('4h18m12s', '98h13m12s'), new Date(2026, 11, 29, 15, 53))).toMatchObject({ reset_text: '98h13m12s', message: '工人额度用完，约 1月2日 18:06 恢复' });
});
it('Antigravity 只是第三方模型额度用完：单停在额度卡上；挑了 Gemini 的不挡，没挑的挡', async () => {
  const said = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 98h13m12s.';
  const f = third('antigravity', `message:${said}`); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(card).toMatchObject({ body: { type: 'worker_quota', raw: said, reset_text: '98h13m12s' } });
  expect(blockedAt(f, hitAt(f) + 60_000)).toBe(true);
  f.ledger.db.prepare("INSERT INTO brain_picks(brain,model,effort,updated_at) VALUES('antigravity','gemini-4-neon',NULL,'x')").run();
  expect(blockedAt(f, hitAt(f) + 60_000)).toBe(false);
});
it('OpenCode 免费额度用完走报错：停在额度卡上，不当断线续跑', async () => {
  const said = 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.';
  const f = third('opencode', `error:Internal error: ${said}`); const card = await quota(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(card).toMatchObject({ kind: 'alert', body: { type: 'worker_quota', raw: said } });
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment']);
});
