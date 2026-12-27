import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { MemoryEntry, MemoryFileResponse, MemoryListResponse } from '@yuan/shared/memory';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { receiptViews } from '../ledger/receipts.ts';
import { readArchive, zonedTimestamp } from '../memory/archive.ts';
import { parseMemory } from '../memory/format.ts';
import { memoryFile, memoryPath } from '../memory/paths.ts';
import { MemoryConflict, type MemoryWriter } from '../memory/writer.ts';
import { ForgetError, forgetPreview, freshForgetProposal, getForgetProposal, refreshForgetProposal } from '../memory/forget.ts';
import type { Yuan } from '../agent/yuan.ts';
import { logFailure } from '../log.ts';
import { boardSession, confirmBody, consumeNonce, foreignOrigin, hostAllowed, issueNonce, jsonContent, sameOrigin } from './guard.ts';

export function isMemoryPath(pathname: string): boolean {
  return pathname.startsWith('/api/memory/') || pathname.startsWith('/api/privileged/memory/') || pathname === '/api/receipts' || pathname === '/api/context/last';
}
/** 等主人确认的忘掉预览，范围按眼下的数据重算。 */
export function pendingForgets(ledger: Ledger, dataDir: string, writer: MemoryWriter) {
  const ids = ledger.db.prepare("SELECT id FROM forget_proposals WHERE status='pending' ORDER BY created_at,id").all() as { id: string }[];
  return ids.flatMap(({ id }) => { const p = getForgetProposal(ledger, id); return p?.status === 'pending' ? [forgetPreview(refreshForgetProposal(dataDir, writer.heldoutDir, p))] : []; });
}
export function createMemoryApp({ dataDir, config, ledger, writer, yuan, port, afterForget }: {
  dataDir: string; config: Config; ledger: Ledger; writer: MemoryWriter; yuan: Yuan; port: () => number;
  /** forget 成功后调用：旧快照已整套删掉，core 用它立刻重做一份干净的备份。失败由它自己出告警卡。 */
  afterForget?: () => void;
}): Hono<{ Variables: { sessionId: string } }> {
  const app = new Hono<{ Variables: { sessionId: string } }>();
  app.onError((error, c) => c.json({ error: logFailure(dataDir, config.timezone, 'http_failed', error, { method: c.req.method, path: c.req.path }) }, 500));
  app.use('*', async (c, next) => {
    if (!hostAllowed(c, port())) return c.json({ error: 'Host 不允许' }, 403);
    const writes = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
    if (writes && foreignOrigin(c, port())) return c.json({ error: 'Origin 不允许' }, 403);
    if (writes && !jsonContent(c)) return c.json({ error: '需要 application/json' }, 415);
    const session = boardSession(c, ledger.db, port());
    if (!session) return c.json({ error: '需要看板配对' }, 401);
    // 过了会话再要求必须带 Origin（OPTIONS 也要）。
    if (!['GET', 'HEAD'].includes(c.req.method) && !sameOrigin(c, port())) return c.json({ error: 'Origin 不允许' }, 403);
    c.set('sessionId', session.id);
    await next();
  });
  app.get('/api/memory/forget/proposals', c => c.json({ proposals: pendingForgets(ledger, dataDir, writer) }));
  app.post('/api/privileged/memory/nonces', async c => {
    let input: unknown; try { input = await c.req.json(); } catch { return c.json({ error: 'JSON 无效' }, 400); }
    const p = z.strictObject({ proposal_id: z.string().min(1) }).safeParse(input);
    if (!p.success) return c.json({ error: '预览参数无效' }, 400);
    const proposal = getForgetProposal(ledger, p.data.proposal_id);
    if (!proposal) return c.json({ error: '预览不存在' }, 404);
    try { freshForgetProposal(dataDir, writer.heldoutDir, proposal); }
    catch (e) { if (e instanceof ForgetError && e.code === 'forget_preview_stale') return c.json({ code: e.code }, 409); throw e; }
    const nonce = issueNonce(ledger.db, { sessionId: c.get('sessionId'), kind: 'forget', id: proposal.id, digest: proposal.digest });
    return c.json({ nonce, action_digest: proposal.digest });
  });
  app.post('/api/privileged/memory/forget/:id', async c => {
    let input: unknown; try { input = await c.req.json(); } catch { return c.json({ error: 'JSON 无效' }, 400); }
    const confirm = confirmBody.safeParse(input);
    if (!confirm.success) return c.json({ error: '确认方式无效' }, 400);
    const id = c.req.param('id');
    const confirmation = ledger.db.transaction(() => consumeNonce(ledger.db, confirm.data.nonce, { sessionId: c.get('sessionId'), kind: 'forget', id }))();
    if (!confirmation) return c.json({ code: 'nonce_invalid' }, 409);
    const proposal = getForgetProposal(ledger, id);
    if (!proposal || proposal.digest !== confirmation.action_digest) return c.json({ code: 'nonce_invalid' }, 409);
    try {
      const result = await writer.forget(confirmation, proposal);
      try { afterForget?.(); } catch { /* 重做备份失败只影响备份，forget 本身已完成；告警由 afterForget 自己出 */ }
      return c.json(result);
    }
    catch (e) {
      if (e instanceof ForgetError) {
        if (e.code === 'forget_preview_stale' || e.code === 'nonce_invalid') return c.json({ code: e.code }, 409);
        return c.json({ code: 'forget_failed', ...(e.code === 'filter_repo_missing' && { reason: e.code }) }, 500);
      }
      throw e;
    }
  });
  app.get('/api/receipts', c => c.json({ receipts: receiptViews(ledger, dataDir, c.req.query('thread_id') ?? 'thr-main') }));
  app.get('/api/memory/items', c => {
    const archive = readArchive(dataDir, config.agent.device_id);
    const said = new Map(archive.flatMap(e => e.type === 'user_message' || e.type === 'assistant_message' ? [[e.event_id, e] as const] : []));
    const list = (file: string): MemoryEntry[] => {
      const path = memoryPath(dataDir, `memory/${file}`, ['memory']);
      if (!existsSync(path)) return [];
      return parseMemory(readFileSync(path, 'utf8')).items.filter(i => !i.supersededBy).map(i => {
        // 出处可能有好几处，列最近一处还在的。
        const hit = i.src.flatMap(id => said.get(id) ?? []).sort((a, b) => b.device_seq - a.device_seq)[0];
        return { id: i.id ?? `${file}:${i.lineIndex + 1}`, text: i.text, section: i.section, status: i.status ?? null,
          source: hit ? { event_id: hit.event_id, text: hit.text, occurred_at: hit.occurred_at, via: hit.channel ?? null } : null,
          source_gone: i.src.length > 0 && !hit } as MemoryEntry;
      });
    };
    return c.json({ profile: list('profile.md'), preferences: list('preferences.md') } satisfies MemoryListResponse);
  });
  app.get('/api/memory/status', c => {
    const progress = ledger.db.prepare('SELECT * FROM memory_progress WHERE device_id=?').get(config.agent.device_id) as { last_consolidated_at?: string | null } | undefined;
    // C 将新增 consolidation_runs；B 单独启动时该表还不存在。
    const hasRuns = ledger.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='consolidation_runs'").get();
    const today = zonedTimestamp(new Date(), config.timezone).slice(0, 10);
    const consolidated = hasRuns ? ledger.db.prepare("SELECT COUNT(*) AS n FROM consolidation_runs WHERE device_id=? AND day=? AND status='ok'").get(config.agent.device_id, today) as { n: number } : { n: 0 };
    let memoryRepo = false;
    try { const git = join(dirname(memoryPath(dataDir, 'memory/probe.md', ['memory'])), '.git'); memoryRepo = existsSync(git) && lstatSync(git).isDirectory() && !lstatSync(git).isSymbolicLink(); } catch { /* 不跟随越界仓库。 */ }
    // 只让撤最近一次成功的整理：更早的撤了会和之后的整理打架。
    const last = hasRuns ? ledger.db.prepare("SELECT commit_sha FROM consolidation_runs WHERE status='ok' AND commit_sha IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT 1").get() as { commit_sha: string } | undefined : undefined;
    const undo = last ? (ledger.db.prepare("SELECT id FROM learned WHERE kind='memory_consolidated' AND artifact=? AND settled_at IS NULL").get(`memory:${last.commit_sha}`) as { id: number } | undefined)?.id ?? null : null;
    return c.json({ ...yuan.memoryStatus(), last_consolidated_at: progress?.last_consolidated_at ?? null, consolidated_today: consolidated.n, memory_repo: memoryRepo, undo });
  });
  // 最近一轮上下文各层估了多少；启动后还没跑过一轮是 null。
  app.get('/api/context/last', c => c.json(yuan.lastContext ?? null));
  // 看板手改前先拿原文和 hash，edit 时作 base_hash；文件还没有时是空文本加空文本的 hash。
  app.get('/api/memory/file', c => {
    let file: string;
    try { file = memoryFile(dataDir, c.req.query('file') ?? ''); } catch { return c.json({ error: '记忆路径越界' }, 400); }
    const { text, hash } = writer.readMemory(file);
    return c.json({ text, hash } satisfies MemoryFileResponse);
  });
  app.post('/api/memory/edit', async c => {
    let input: unknown;
    try { input = await c.req.json(); } catch { return c.json({ error: 'JSON 无效' }, 400); }
    const parsed = z.strictObject({ file: z.string().min(1), base_hash: z.string().regex(/^[a-f0-9]{64}$/), text: z.string() }).safeParse(input);
    if (!parsed.success) return c.json({ error: '编辑参数无效' }, 400);
    let file: string;
    try { file = memoryFile(dataDir, parsed.data.file); } catch { return c.json({ error: '记忆路径越界' }, 400); }
    try {
      const saved = writer.replaceMemory(file, parsed.data.base_hash, parsed.data.text);
      return c.json({ hash: saved.hash, commit: saved.commit });
    } catch (error) {
      if (error instanceof MemoryConflict) return c.json({ code: 'memory_conflict', hash: writer.readMemory(file).hash }, 409);
      throw error;
    }
  });
  return app;
}
