import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryFixture } from './memory-fixture.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { getForgetProposal } from '../src/memory/forget.ts';
import { present } from './helpers.ts';

export function forgetFixture() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const source = f.writer.user('我做过外贸，这是要删除的原话'); f.ledger.recordUser(source);
  const other = f.writer.user('保留这条跑步原话'); f.ledger.recordUser(other);
  f.writer.assistant('外贸相关回复', 'turn-old', [source.event_id]);
  f.writer.toolSummary('外贸工具摘要', 'turn-old', 'old-summary');
  for (const [text, src] of [['外贸经历', source.event_id], ['外贸进展', source.event_id], ['文字没有关键词的派生事实', source.event_id], ['每周跑步', other.event_id]]) {
    f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'stated', text: text ?? '', src: [src ?? ''], at: '2026-11-07' }],
      { by: 'yuan', message: text ?? '', srcEventIds: [src ?? ''] });
  }
  // 旧线索卡已不再写，库里还留着的照旧要能被忘掉：直接放一张静态卡当夹具。
  mkdirSync(join(f.dataDir, 'memory', 'threads'), { recursive: true });
  const card = (threadId: string, topic: string, src: string) => {
    const u = f.writer.user(topic, threadId); f.ledger.recordUser(u);
    const file = `threads/${threadId}.md`;
    writeFileSync(join(f.dataDir, 'memory', file), `---\ntopic: ${JSON.stringify(topic)}\nstatus: open\nlast: ${JSON.stringify(u.recorded_at)}\nrevision: 1\nanchors: ${JSON.stringify([u.event_id])}\ntickets: []\npinned: false\nchannel: null\n---\n已定：没有关键词的派生决定（来源 ${src}）\n`);
    f.ledger.db.prepare('UPDATE threads SET card_path=? WHERE id=?').run(`memory/${file}`, threadId);
    return file;
  };
  const directCard = card('thr-direct', '外贸话题', source.event_id);
  const derivedCard = card('thr-derived', '待撤回话题', source.event_id);
  const keptCard = card('thr-kept', '跑步话题', other.event_id);
  f.writer.commitHumanEdits();
  const ticket = new Tickets(f.ledger).dispatch('dispatch-old', { title: '没有关键词的任务', goal: '没有关键词的目标', repo: f.dataDir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  f.ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(ticket.mandate), src_event_ids: [source.event_id] }), ticket.id);
  const put = (path: string, text: string | Buffer) => { mkdirSync(join(f.dataDir, path, '..'), { recursive: true }); writeFileSync(join(f.dataDir, path), text); };
  put('backups/private.bin', Buffer.from('binary\0外贸\0private')); put('backups/keep.txt', '保留备份');
  put('logs/core-test.log', '保留日志\r\n外贸旧日志\r\n');
  f.ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('fake','message',?,?)").run('{"text":"外贸工人"}', source.recorded_at);
  f.ledger.db.prepare("INSERT INTO inbox_items(id,kind,body,status,created_at) VALUES('fake','question',?,'pending',?)").run('外贸卡片', source.recorded_at);
  f.ledger.db.prepare('UPDATE inbound SET processed=1').run();
  const propose = async (terms = ['外贸'], turnId = 'turn-forget') => {
    const tool = present(memoryTools({ ...f, turnId, batch: [{ id: source.event_id, source: 'chat', body: '忘掉', thread_id: 'thr-main', ticket_id: null, processed: 0, created_at: source.recorded_at, via: 'web', turn_id: null, schedule_name: null, episode_id: null }] }).find(t => t.name === 'propose_forget'));
    const out = await tool.execute('test', { terms });
    const details = out.details as { proposal_id: string; counts: Record<string, number> };
    const proposal = present(getForgetProposal(f.ledger, details.proposal_id));
    if (proposal.status !== 'pending') throw new Error('测试预览未 pending');
    return { out, details, proposal };
  };
  const confirmation = (proposalId: string, digest: string) => {
    const at = new Date().toISOString(); const nonceHash = createHash('sha256').update(proposalId).digest('hex');
    f.ledger.db.prepare("INSERT OR IGNORE INTO board_sessions(id,token_hash,created_at,expires_at) VALUES('test-session','test-token',?,'2099-01-01')").run(at);
    f.ledger.db.prepare("INSERT INTO card_nonces(nonce_hash,session_id,card_kind,card_id,action_digest,issued_at,used_at,confirm_method) VALUES(?,'test-session','forget',?,?,?,?, 'session_nonce')").run(nonceHash, proposalId, digest, at, at);
    return present(f.ledger.db.prepare('SELECT * FROM card_nonces WHERE nonce_hash=?').get(nonceHash)) as import('../src/memory/forget.ts').ForgetConfirmation;
  };
  return { ...f, source, other, directCard, derivedCard, keptCard, ticket, propose, confirmation };
}

// 拒绝路径比较全部业务文件，包括 memory git；会话/nonce 审计允许写账本。
export function contentHash(dataDir: string, roots = ['archive', 'memory', 'backups', 'logs']): string {
  const hash = createHash('sha256');
  for (const root of roots) {
    if (!existsSync(join(dataDir, root))) continue;
    const files = readdirSync(join(dataDir, root), { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)).sort();
    for (const file of files) hash.update(file).update(readFileSync(file));
  }
  return hash.digest('hex');
}

export function ledgerContentHash(ledger: import('../src/ledger/db.ts').Ledger): string {
  const data = ['inbound', 'worker_events', 'inbox_items', 'tickets', 'threads', 'effects', 'forget_proposals'].map(table => ledger.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
