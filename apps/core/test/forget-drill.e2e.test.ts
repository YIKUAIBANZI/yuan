// forget 演练：同一个词种进每一处存储，走提议 → 签 nonce → 确认，之后整个数据目录（含备份、账本和 -wal）和留出集按字节一处都搜不到。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { assignEpisode, chars, recordAttention } from '../src/episodes/episodes.ts';
import { signal } from '../src/feedback/index.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { createBackup } from '../src/ops/backup.ts';
import { propose as proposeVersion } from '../src/versions/index.ts';
import { memoryFixture } from './memory-fixture.ts';
import { boardClient, present } from './helpers.ts';

vi.setConfig({ testTimeout: 60000 });
const post = (body: object): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const WORD = '蓝鲸计划';

it('同一个词种满所有存储，确认忘掉后数据目录和留出集按字节搜不到', async () => {
  const heldout = mkdtempSync(join(tmpdir(), 'yuan-heldout-'));
  const f = memoryFixture(false, heldout); f.writer.ensureMemoryRepo();
  const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

  // 主人一句话 → archive、inbound、episodes.title、attention_events。
  const said = f.writer.user(`${WORD}周五前要交初稿`); f.ledger.recordUser(said);
  const episode = assignEpisode(f.ledger, said.event_id);
  recordAttention(f.ledger, { episodeId: episode, kind: 'type', units: chars(said.text), via: 'web', ref: `${WORD}初稿` });
  const kept = f.writer.user('保留：明早跑步'); f.ledger.recordUser(kept);
  // 一轮：turns.intent、agent_steps、agent_files 及其上一版正文。
  f.ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at,episode_id,intent) VALUES ('turn-seed','web','chat','replied',?,?,?)")
    .run(said.recorded_at, episode, JSON.stringify({ kind: 'do', goal: `${WORD}初稿` }));
  f.ledger.db.prepare("INSERT INTO agent_steps (id,turn_id,seq,tool,verb,title,status,detail,started_at) VALUES ('step-seed','turn-seed',1,'write_file','write',?,'done',?,?)")
    .run(`写 ${WORD}.md`, `${WORD} 大纲`, said.recorded_at);
  f.ledger.db.prepare("INSERT INTO agent_files (id,turn_id,path,name,size,created_at) VALUES ('file-seed','turn-seed',?,?,1,?)").run(`/out/${WORD}.md`, `${WORD}.md`, said.recorded_at);
  f.ledger.db.prepare("INSERT INTO agent_file_text (file_id,body) VALUES ('file-seed',?)").run(`# ${WORD}\n大纲`);
  // 一张带验收的票、一个版本、一条反馈、一条记忆。
  new Tickets(f.ledger).dispatch('dispatch-seed', { title: `${WORD}初稿`, goal: `写${WORD}`, repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac',
    srcEventIds: [said.event_id], acceptance: [{ kind: 'command', cmd: `grep ${WORD} README.md` }, { kind: 'criterion', name: 'tests_pass' }] });
  proposeVersion(f.ledger, { artifact: 'skill:outline', body: `${WORD}的大纲写法`, author: 'yuan', reason: `主人说${WORD}要短` });
  signal(f.ledger, { episodeId: episode, targetKind: 'reply', targetId: 'turn-seed', signal: 'correct', detail: `不是${WORD}，是初稿` });
  f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'stated', text: `在做${WORD}`, src: [said.event_id], at: '2026-11-25' }],
    { by: 'yuan', message: '记下在做的事', srcEventIds: [said.event_id] });
  // 评测目录、留出集。
  put(join(f.dataDir, 'eval/intent/intent-2026-11-25.jsonl'), `${JSON.stringify({ text: said.text, kind: 'do' })}\n${JSON.stringify({ text: kept.text, kind: 'chat' })}\n`);
  put(join(f.dataDir, 'eval/tasks/report.md'), `# 报告\n题目：${WORD}\n`);
  put(join(heldout, 'task-07/prompt.md'), `帮我把${WORD}拆成三步\n`);
  put(join(heldout, 'task-08/prompt.md'), '帮我订明早的跑步计划\n');
  createBackup({ dataDir: f.dataDir, timezone: f.config.timezone, reason: 'manual' });
  const hits = () => spawnSync('rg', ['-a', '--hidden', '--no-ignore', '-F', '-l', WORD, f.dataDir, heldout], { encoding: 'utf8' });
  // 种下去的确实搜得到：账本（主库或 -wal）、原话、记忆、备份、评测、留出集都在。
  const before = hits().stdout.split('\n').filter(Boolean).map(p => p.startsWith(heldout) ? 'heldout' : p.slice(f.dataDir.length + 1).split(/[\\/]/)[0]?.replace(/-wal$/, ''));
  expect(new Set(before)).toEqual(new Set(['ledger.db', 'archive', 'memory', 'backups', 'eval', 'heldout']));

  // 主人说忘掉 → 元提议（同一轮的步骤也写进账本）→ 看板读预览、签 nonce、确认。
  const ask = f.writer.user(`忘掉${WORD}`); f.ledger.recordUser(ask);
  const tool = present(memoryTools({ ...f, turnId: 'turn-forget', batch: [{ id: ask.event_id, source: 'chat', body: ask.text, thread_id: 'thr-main', ticket_id: null, processed: 0, created_at: ask.recorded_at, via: 'web', turn_id: null, schedule_name: null, episode_id: null }] })
    .find(t => t.name === 'propose_forget'));
  const { proposal_id } = (await tool.execute('drill', { terms: [WORD] })).details as { proposal_id: string };
  f.ledger.db.prepare("INSERT INTO agent_steps (id,turn_id,seq,tool,verb,title,status,detail,started_at) VALUES ('step-forget','turn-forget',1,'propose_forget','forget',?,'done',?,?)")
    .run(`忘掉 ${WORD}`, JSON.stringify({ terms: [WORD] }), ask.recorded_at);
  const client = await boardClient(f.dataDir, 8765, f.send);
  const preview = (await (await client('/api/memory/forget/proposals')).json() as { proposals: { proposal_id: string; counts: Record<string, number> }[] }).proposals[0];
  expect(preview).toMatchObject({ proposal_id, counts: { files: 3 } });
  const { nonce } = await (await client('/api/privileged/memory/nonces', post({ proposal_id }))).json() as { nonce: string };
  const done = await client(`/api/privileged/memory/forget/${proposal_id}`, post({ nonce, confirm_method: 'session_nonce' }));
  expect(done.status).toBe(200);

  const after = hits();
  expect(after.stdout, '还搜得到的文件').toBe('');
  expect(after.status).toBe(1);
  expect(f.git('log', '--all', '-p')).not.toContain(WORD);
  // 没命中的行和文件原样留着。
  expect(readFileSync(join(f.dataDir, 'eval/intent/intent-2026-11-25.jsonl'), 'utf8')).toBe(`${JSON.stringify({ text: kept.text, kind: 'chat' })}\n`);
  expect(existsSync(join(f.dataDir, 'eval/tasks/report.md'))).toBe(false);
  expect(existsSync(join(heldout, 'task-07/prompt.md'))).toBe(false);
  expect(readFileSync(join(heldout, 'task-08/prompt.md'), 'utf8')).toBe('帮我订明早的跑步计划\n');
});
