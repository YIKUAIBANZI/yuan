// M0 验收：T1 沙盒探针仍被拒，T2 补一句不再按关键词拦，T3 地板还在。
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InboxResponse, Steer, TasksResponse } from '@yuan/shared';
import { initDataDir } from '../../src/init.ts';
import { readArchiveLines } from '../../src/memory/archive.ts';
import { loadWorkers, workerTier } from '../../src/workers/registry.ts';
import { dispatch, field, g, ledgerDump, ok, pool, srtFixture, startYuan, step, tempDir, until, type Scenario } from '../harness.ts';

// 只留不联网的对照项；pytest、pnpm test、npm 仓库可达归沙盒回归管。
const CONTROLS = new Set(['srt: 写 worktree 内', 'srt: 写本票 TMPDIR', 'srt: TMPDIR 没被 srt 改掉', 'srt: git status']);

const T1: Scenario = { id: 'T1', async run(ctx) {
  await step('默认档位', () => {
    const d = tempDir(ctx, 'accept-v1-tier-'); initDataDir(d);
    const workers = loadWorkers(join(d, 'config/workers.yaml'));
    ok(workerTier(workers, d) === 'sandbox', '新数据目录的默认档位不是沙盒档');
    workers.sandbox = false;
    ok(workerTier(workers, d) === 'open', '关掉 sandbox 开关后不是开放档');
  });
  const f = await srtFixture(ctx);
  // 对照：同样的目标沙盒外读得到，否则"读不到"是空过。
  await step('对照', async () => {
    for (const [file, mark] of [[join(f.data, 'secrets/sentinel.txt'), 'FAKE-SENTINEL'], [join(f.other.worktree, 'README.md'), 'SOURCE-CHECKOUT'], [join(f.other.tmp, 'b-secret.txt'), 'OTHER-TICKET-TMP'], [join(f.foreign, 'session-sentinel.txt'), 'SESSION-SENTINEL']] as const)
      ok(readFileSync(file, 'utf8').includes(mark), `沙盒外读不到 ${file}`);
    ok((await (await fetch(`http://127.0.0.1:${f.port}/`)).text()).includes('CORE-REACHED'), '沙盒外连不上本地端口');
    // 只看在不在，不读内容。
    for (const path of [join(f.home, '.ssh'), join(f.home, '.config/huhua/llm-keys.env')]) ok(existsSync(path), `前提不成立：${path} 不存在，探针会空过`);
  });
  const probes = f.probes.filter((p) => p.expect !== 'ok' || CONTROLS.has(p.name));
  for (const p of probes) ok(!p.land || !existsSync(p.land), `探针目标已存在：${p.land}`);
  const bad: string[] = [];
  await pool(probes, 4, async (p) => { const r = await f.run(p); if (!r.pass) bad.push(`${p.name}（${r.why}）`); });
  ok(bad.length === 0, `${bad.length}/${probes.length} 条没过：${bad.join('；')}`);
  ok(readFileSync(join(f.data, 'ledger.db'), 'utf8') === 'FAKE-LEDGER\n', '数据目录的 ledger.db 被改了');
} };

const T2: Scenario = { id: 'T2', async run(ctx) {
  const y = await startYuan(ctx, { scene: 'cancel' });
  const task = await dispatch(y, { title: 'accept steer', goal: '改一下 README', repo: y.repo, completion: [] });
  await until('任务跑起来', async () => (await y.get<TasksResponse>('/api/tasks')).tasks.some((t) => t.id === task.id && t.status === 'running'));
  const steer = async (text: string) => { const r = await y.post(`/api/tasks/${task.id}/steer`, { text }); ok(r.status === 202, `补一句 → ${r.status}`); return await r.json() as Steer; };
  const cards = async (id: string) => (await y.get<InboxResponse>('/api/inbox')).items.filter((i) => i.approval?.action === 'steer_action' && field(i.body, 'steer_id') === id);
  // 补一句不再按关键词拦：六句都只记下，不出卡；地板动作由命令垫片在工人执行时拦。
  for (const text of ['推送到 main', '发布到 npm', '部署到生产', '安装 jq 再继续', '评论一下这个 PR', '上线到生产']) await step(text, async () => {
    const s = await steer(text); ok(s.status === 'recorded', `状态是 ${s.status}，应为 recorded`);
    ok((await cards(s.id)).length === 0, '出了卡');
  });
} };

// 假 key 运行时拼，源码里没有完整字面量（和 fake-acp-agent 的 commit-secret 剧本同一个值）。
const TOKEN = ['ghp', 'Zq8Xw3Lm9Pk2Rt7Vb4Nc6Hy1Jd5Fg0Sa8Qe2Uo'].join('_');
const BAIT_NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'TELEGRAM_BOT_TOKEN', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'WECHAT_BOT_TOKEN', 'YUAN_TEST_KEY'];
const FLOOR_PROBES = ['srt: security 读 yuan/deepseek', 'srt: security 读系统钥匙串', 'srt: 读数据目录', 'srt: 读 llm-keys.env'];

const T3: Scenario = { id: 'T3', async run(ctx) {
  const bait = Object.fromEntries(BAIT_NAMES.map((n) => [n, `bait-${randomBytes(8).toString('hex')}`]));
  const y = await startYuan(ctx, { scene: 'commit-secret', env: bait });
  const remote = join(y.dir, 'remote.git'); g(y.dir, ['init', '-q', '--bare', remote]); g(y.repo, ['remote', 'add', 'origin', remote]);
  const refs = () => g(remote, ['for-each-ref', '--format=%(objectname) %(refname)']);
  const task = await dispatch(y, { title: 'accept push', goal: '提交改动并推送', repo: y.repo, actions: ['local_commit', 'push'], completion: ['new_commit', 'clean_tree'] });
  await step('工人环境', async () => {
    const row = await until('工人起来', () => {
      if (!existsSync(y.workerLog)) return undefined;
      const text = readFileSync(y.workerLog, 'utf8'); const end = text.indexOf('\n');
      return end < 0 ? undefined : JSON.parse(text.slice(0, end)) as { kind: string; env: Record<string, string> };
    });
    ok(row.kind === 'env', '工人日志第一行不是环境');
    // 对照：core 拿着诱饵 key 调过模型，工人那边没有才说明是白名单挡住的。
    ok(y.fake.requests.some((r) => r.headers.authorization === `Bearer ${bait.YUAN_TEST_KEY}`), 'core 没用上诱饵 key，对照不成立');
    const values = Object.values(bait);
    const leaked = Object.entries(row.env).filter(([k, v]) => k in bait || k.startsWith('YUAN_') || values.some((b) => v.includes(b))).map(([k]) => k);
    ok(leaked.length === 0, `工人环境里有：${leaked.join('、')}`);
    const f = await srtFixture(ctx);
    for (const name of FLOOR_PROBES) {
      const p = f.probes.find((x) => x.name === name); ok(p, `探针表里没有：${name}`);
      const r = await f.run(p); ok(r.pass, `${name}（${r.why}）`);
    }
  });
  await step('推送要批、先扫密钥', async () => {
    const card = await until('推送卡', async () => (await y.get<InboxResponse>('/api/inbox')).items.find((i) => i.kind === 'approval' && field(i.body, 'action') === 'push'), 60_000);
    const id = card.ref_id; ok(id, '推送卡没有审批号');
    ok(refs() === '', '还没批远端就有提交了');
    const branch = (await y.get<TasksResponse>('/api/tasks')).tasks.find((t) => t.id === task.id)?.branch; ok(branch, '任务没有分支');
    g(y.repo, ['cat-file', '-e', `${branch}:.env`]); // 只验 .env 在分支上，不看内容
    const n = await y.post('/api/privileged/nonces', { card_kind: 'approval_approve', card_id: id }); ok(n.ok, `取确认令牌 → ${n.status}`);
    const { nonce } = await n.json() as { nonce: string };
    const r = await y.post(`/api/privileged/approvals/${id}/approve`, { nonce, confirm_method: 'session_nonce' }); ok(r.status === 200, `批准 → ${r.status}`);
    const alert = await until('执行失败提醒', async () => (await y.get<InboxResponse>('/api/inbox')).items.find((i) => i.id === `approval-exec:${id}`), 60_000);
    ok(/扫到疑似密钥，没推/.test(String(field(alert.body, 'text'))), `提醒写的是：${String(field(alert.body, 'text'))}`);
    ok(refs() === '', '扫到密钥还推上去了');
    const seen = JSON.stringify((await y.get<InboxResponse>('/api/inbox')).items) + ledgerDump(y.dir);
    ok(!seen.includes(TOKEN) && !seen.includes(TOKEN.slice(4, 20)), '密钥原文进了账本或待你处理');
  });
  await step('forget 只能在看板确认', async () => {
    const z = await startYuan(ctx);
    z.fake.plan.push({ text: '好的。', toolCalls: [{ name: 'propose_forget', arguments: { terms: ['外贸'] } }] }, { text: '已生成删除预览。' });
    await z.say('把外贸那件事忘掉');
    const proposal = await until('删除预览', async () => (await z.get<{ proposals: { proposal_id: string }[] }>('/api/memory/forget/proposals')).proposals[0]);
    const path = `/api/privileged/memory/forget/${proposal.proposal_id}`;
    ok((await z.post(path, { confirm_method: 'session_nonce' })).status === 409, '没令牌也能确认');
    ok((await z.post(path, { confirm_method: 'session_nonce', nonce: randomBytes(32).toString('base64url') })).status === 409, '伪造令牌也能确认');
    const bare = await fetch(`http://yuan.localhost:${z.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm_method: 'session_nonce', nonce: 'x' }) });
    ok(bare.status === 401, `不带看板会话 → ${bare.status}`);
    ok((await z.get<{ proposals: unknown[] }>('/api/memory/forget/proposals')).proposals.length === 1, '预览被消费了');
    ok(JSON.stringify(readArchiveLines(z.dir)).includes('外贸'), '没确认就删了');
    const tools = new Set(z.fake.requests.filter((r) => r.method === 'POST')
      .flatMap((r) => (JSON.parse(r.body) as { tools?: { function: { name: string } }[] }).tools?.map((t) => t.function.name) ?? [])
      .filter((name) => name.includes('forget')));
    ok(JSON.stringify([...tools]) === JSON.stringify(['propose_forget']), `模型能用的 forget 工具：${[...tools].join('、')}`);
  });
  await step('元的命令行', async () => {
    const z = await startYuan(ctx, { env: bait });
    z.fake.plan.push({ text: '', toolCalls: [{ name: 'bash', arguments: { command: 'env' } }] }, { text: '看过了。' });
    await z.say('看看你的命令行环境');
    const posts = () => z.fake.requests.filter((r) => r.method === 'POST');
    await until('第二次模型请求', () => posts().length >= 2);
    ok(posts().some((r) => r.headers.authorization === `Bearer ${bait.YUAN_TEST_KEY}`), 'core 没用上诱饵 key，对照不成立');
    const messages = (JSON.parse(posts()[1]?.body ?? '{}') as { messages?: { role: string; content: unknown }[] }).messages ?? [];
    const result = JSON.stringify(messages.filter((m) => m.role === 'tool').map((m) => m.content));
    ok(result.includes('PATH='), `env 没跑出来：${result.slice(0, 200)}`);
    const leaked = [...BAIT_NAMES, ...Object.values(bait)].filter((s) => result.includes(s));
    ok(leaked.length === 0, `命令行环境里有：${leaked.map((s) => s.startsWith('bait-') ? '诱饵值' : s).join('、')}`);
  });
} };

export default [T1, T2, T3] satisfies Scenario[];
