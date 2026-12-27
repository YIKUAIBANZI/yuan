import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Approval, PairInfo, Ticket } from '@yuan/shared';
import { MAX_TEXT_LENGTH, REPORT_MODES } from '@yuan/shared';
import { recoveryCard } from '../ledger/inbox-actions.ts';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import type { WorkersRegistry } from '../workers/registry.ts';
import { chooseWorkerQuota } from '../ledger/worker-quota.ts';
import { requestSteer, SteerError } from '../ledger/steers.ts';
import { decideApproval, undecidable } from '../ledger/approval-decide.ts';
import { parseUploads, type Upload } from '../agent/attachments.ts';
import { emitInbox, lapsed, listInbox } from '../ledger/inbox.ts';
import { retryEffect } from '../ledger/effects.ts';
import { approvalApprovable } from '../ledger/approval-executors.ts';
import { changes, discardTarget } from '../ledger/task-files.ts';
import { Tickets } from '../ledger/tickets.ts';
import { acceptanceWaitReason, acceptTicket, canAcceptTicket, doubtCard } from '../ledger/accept.ts';
import { answerQuestion, overturnDelegation } from '../ledger/delegations.ts';
import { clearPairCode, normalizeCode, readPairCode } from '../pairing.ts';
import { BOARD_HOST, boardSession, CONFIRM_METHOD, confirmBody, consumeNonce, cookieName, hostAllowed, issueNonce, sameOrigin, sessionValid, sha256, type BoardSession } from './guard.ts';
import { yuanCommand } from '../command.ts';
import { deviceLabel } from '../settings/devices.ts';
import type { StreamHub } from './server.ts';
import { chars, recordAttention, ticketEpisode } from '../episodes/episodes.ts';
import { reopenIfDone, ticketSignal } from '../feedback/index.ts';

export { BOARD_HOST, CONFIRM_METHOD, cookieName };
// 连接器网页授权跳回来的地方，Host 守卫对它另认 localhost。
export const OAUTH_CALLBACK_PATH = '/oauth/callback';
// [Banz 定 11-04] 第 47 条：会话有效期 30 天。
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PAIR_FAILURES = 5;
const digest = (t: Ticket) => sha256(JSON.stringify(['accepted', t.id, t.title, t.goal, t.status, t.outcome, t.accepted_at, t.updated_at]));
const objectBody = z.looseObject({});
/** 请求体不是 JSON 对象给 undefined。 */
const body = async (c: Context) => objectBody.safeParse(await c.req.json().catch(() => null)).data;
const reportBody = z.object({ report_mode: z.enum(REPORT_MODES) });
// String() 之后再认：['wait'] 这种照旧当 wait 收下，值原样往下传。
const quotaBody = z.object({ choice: z.custom<'wait' | 'switch'>((v) => ['wait', 'switch'].includes(String(v))), worker: z.unknown().optional() })
  .refine((q) => q.choice !== 'switch' || typeof q.worker === 'string');
// 不批的理由可填可不填，填了转给工人。
const rejectBody = z.object({ reason: z.string().trim().max(500).transform((s) => s || undefined).optional().catch(undefined) });
const pairBody = z.object({ code: z.string() });
const nonceBody = z.object({ card_kind: z.preprocess(String, z.enum(['accepted', 'discard_branch', 'approval_reject', 'approval_approve', 'inbox_abandon'])), card_id: z.string() });
/** 主人说给任务的一句：字、文件，至少有一样。 */
function spoken(input: Record<string, unknown> | undefined): { text: string; uploads: Upload[] } | { error: string; status: 400 | 413 } {
  const text = input?.text ?? '';
  const uploads = parseUploads(input?.files);
  if ('error' in uploads) return uploads;
  if (typeof text !== 'string' || !text.trim() && !uploads.files.length) return { error: 'text 不能为空', status: 400 };
  if ([...text].length > MAX_TEXT_LENGTH) return { error: `text 超过 ${MAX_TEXT_LENGTH} 字`, status: 413 };
  return { text, uploads: uploads.files };
}
declare module 'hono' { interface ContextVariableMap { boardSession: string } }
export function mountBoard(app: Hono, { dataDir, ledger, hub, port, wakeEffects = () => {}, workers = () => undefined, revoked = () => {} }: { dataDir: string; ledger: Ledger; hub: StreamHub; port: () => number; wakeEffects?: () => void; revoked?: (id: string) => void; workers?: () => WorkersRegistry | undefined}): { sessionLive: (c: Context) => () => boolean } {
  const db = ledger.db; const tickets = new Tickets(ledger);
  let failures = { hash: '', count: 0 };
  const strict = (c: Context): Response | undefined => {
    if (!hostAllowed(c, port())) return c.json({ error: 'Host 不允许' }, 403);
    if (!['GET', 'HEAD'].includes(c.req.method) && !sameOrigin(c, port())) return c.json({ error: 'Origin 不允许' }, 403);
  };
  const session = (c: Context): BoardSession | undefined => boardSession(c, db, port());
  app.use('/api/*', async (c, next) => {
    // 默认拒：所有方法都要会话，白名单只有配对入口的 GET、POST。尾斜杠、子路径不算白名单。
    const pairing = (c.req.method === 'GET' || c.req.method === 'POST') && c.req.path === '/api/pair';
    const found = pairing ? undefined : session(c);
    if (!pairing && !found) return c.json({ error: '需要看板配对' }, 401);
    if (found) c.set('boardSession', found.id);
    await next();
  });
  const sessionLive = (c: Context): (() => boolean) => {
    const token = getCookie(c, cookieName(port())); const tokenHash = token ? sha256(token) : undefined;
    let touched = 0;
    return () => {
      if (!tokenHash) return false;
      // 长连接每 15 秒心跳都会走到这里：顺手刷新 last_seen，设置里的「在线」才准。
      if (Date.now() - touched > 10000) { touched = Date.now(); db.prepare('UPDATE board_sessions SET last_seen=? WHERE token_hash=?').run(new Date().toISOString(), tokenHash); }
      const found = db.prepare('SELECT revoked_at,expires_at FROM board_sessions WHERE token_hash=?').get(tokenHash) as Pick<BoardSession, 'revoked_at' | 'expires_at'> | undefined;
      return sessionValid(found);
    };
  };
  const privileged = (c: Context): BoardSession | Response => strict(c) ?? session(c) ?? c.json({ error: '需要看板配对' }, 401);
  app.get('/api/pair', (c) => c.json({ open: yuanCommand(dataDir, 'open') } satisfies PairInfo));
  app.post('/api/pair', async (c) => {
    const denied = strict(c); if (denied) return denied;
    const input = await body(c); if (!input) return c.json({ error: 'JSON 无效' }, 400);
    const invalid = () => c.json({ error: '配对码无效或已过期' }, 401);
    const pair = readPairCode(dataDir);
    if (!pair) return invalid();
    if (Date.parse(pair.expires_at) <= Date.now()) { clearPairCode(dataDir); return invalid(); }
    if (failures.hash !== pair.hash) failures = { hash: pair.hash, count: 0 };
    const code = pairBody.safeParse(input).data?.code;
    if (code === undefined || !timingSafeEqual(Buffer.from(sha256(normalizeCode(code)), 'hex'), Buffer.from(pair.hash, 'hex'))) {
      if (++failures.count >= MAX_PAIR_FAILURES) clearPairCode(dataDir);
      return invalid();
    }
    clearPairCode(dataDir);
    const token = randomBytes(32).toString('base64url'); const id = newId('bss'); const now = Date.now();
    db.prepare('INSERT INTO board_sessions (id,token_hash,created_at,expires_at,label) VALUES (?,?,?,?,?)').run(id, sha256(token), new Date(now).toISOString(), new Date(now + SESSION_TTL_MS).toISOString(), deviceLabel(c.req.header('User-Agent')));
    setCookie(c, cookieName(port()), token, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return c.json({ session_id: id });
  });
  app.get('/api/session', (c) => {
    const found = privileged(c); if (found instanceof Response) return found;
    return c.json({ paired: true, session_id: found.id });
  });
  app.get('/api/privileged/sessions', (c) => {
    const current = privileged(c); if (current instanceof Response) return current;
    const sessions = db.prepare('SELECT id,created_at,expires_at,last_seen,revoked_at FROM board_sessions ORDER BY rowid').all() as BoardSession[];
    return c.json({ sessions: sessions.map((s) => ({ ...s, current: s.id === current.id })) });
  });
  app.post('/api/privileged/sessions/:id/revoke', (c) => {
    const current = privileged(c); if (current instanceof Response) return current;
    const found = db.transaction(() => {
      const id = c.req.param('id'); const target = db.prepare('SELECT revoked_at FROM board_sessions WHERE id=?').get(id) as { revoked_at: string | null } | undefined;
      if (!target) return false;
      if (target.revoked_at !== null) return true;
      const at = new Date().toISOString();
      db.prepare('UPDATE board_sessions SET revoked_at=? WHERE id=?').run(at, id);
      db.prepare('INSERT INTO board_audit (at,action,actor_session,target_id) VALUES (?,?,?,?)').run(at, 'session.revoke', current.id, id);
      return true;
    })();
    if (!found) return c.json({ error: '会话不存在' }, 404);
    revoked(c.req.param('id'));
    return c.json({ ok: true });
  });
  const refresh = (id: string) => {
    // 这一单验收或丢分支时，它用到的前几单（随它验收）的看板状态跟着变。
    for (const ticketId of [id, ...tickets.inputIds(id)]) {
      const view = tickets.view(ticketId);
      if (view)
        hub.publish({
          type: 'task.updated', data: view
        });
    }
    emitInbox(ledger, e => hub.publish(e));
  };
  // 看板上的决定（批、拒、选、答、点）落账后调用，顺带记一次确认。
  const updated = (id: string) => {
    recordAttention(ledger, { episodeId: ticketEpisode(ledger, id), kind: 'confirm', units: 1, via: 'web', ref: id });
    refresh(id);
  };
  const approval = (id: string) => db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as Approval | undefined;
  const approvalDigest = (a: Approval) => sha256(JSON.stringify(['approval_reject', a.id, a.ticket_id, a.action, a.detail, a.status]));
  // 批准另起前缀：拒绝的 nonce 不能拿来批准，反之亦然。
  const approveDigest = (a: Approval) => sha256(JSON.stringify(['approval_approve', a.id, a.ticket_id, a.action, a.detail, a.status]));
  const approvable = (a: Approval) => { try { return approvalApprovable(a, JSON.parse(a.detail)) && !lapsed(ledger, a.ticket_id); } catch { return false; } };
  const discardDigest = (id: string) => sha256(JSON.stringify(['discard_branch', tickets.get(id), discardTarget(tickets, dataDir, id)]));
  const acceptanceDigest = (ticket: Ticket) => {
    if (ticket.status === 'ended') return digest(ticket);
    const card = doubtCard(ledger, ticket);
    const a = tickets.latest(ticket.id);
    const stop = a && db.prepare("SELECT id,payload FROM worker_events WHERE assignment_id=? AND kind='stop' ORDER BY id DESC LIMIT 1").get(a.id);
    return sha256(JSON.stringify([digest(ticket), a?.id, stop, card, db.prepare('SELECT body FROM inbox_items WHERE id=?').get(card ?? '')]));
  };
  app.post('/api/tasks/:id/report-mode', async c => {
    const input = reportBody.safeParse(await c.req.json().catch(() => null)).data;
    if (!input) return c.json({error:'汇报模式无效'},400);
    const id = c.req.param('id'); const ticket = tickets.get(id);
    if (!ticket) return c.json({error:'任务不存在'},404);
    if (ticket.report_mode !== input.report_mode) db.prepare('UPDATE tickets SET report_mode=?,updated_at=? WHERE id=?').run(input.report_mode,new Date().toISOString(),id);
    updated(id);
    return c.json({task:tickets.view(id)});
  });
  const recoveryDigest = (id: string, kind: string) => {
    const card = recoveryCard(ledger,id);
    if (!card) throw new Error('nonce_invalid');
    return sha256(JSON.stringify([kind,card,db.prepare('SELECT body,status FROM inbox_items WHERE id=?').get(id),tickets.get(card.ticketId),tickets.latest(card.ticketId)]));
  };
  app.post('/api/inbox/:id/quota', async c => {
    const input = quotaBody.safeParse(await c.req.json().catch(() => null)).data;
    if (!input) return c.json({ error: '额度选择无效' }, 400);
    try {
      const id = chooseWorkerQuota(ledger, c.req.param('id'), input.choice, typeof input.worker === 'string' ? input.worker : undefined, workers());
      updated(id); if (input.choice === 'switch') wakeEffects();
      return c.json({ task: tickets.view(id) });
    } catch (e) { if (e instanceof SteerError) return c.json({ error: e.message }, e.status); throw e; }
  });
  app.post('/api/privileged/inbox/:id/abandon',async c => {
    const current = privileged(c); if (current instanceof Response) return current;
    const input = await body(c); if (!input) return c.json({error:'JSON 无效'},400);
    const id = c.req.param('id'); const kind = 'inbox_abandon';
    let ticketId: string;
    try {
      ticketId = db.transaction(() => {
        const card = recoveryCard(ledger,id); if (!card) throw new Error('nonce_invalid');
        consume(input,current.id,kind,id,recoveryDigest(id,kind));
        const ticket = tickets.get(card.ticketId); if (!ticket) throw new Error('nonce_invalid');
        const before = JSON.parse(ticket.mandate) as {completion:string[]};
        tickets.cancel(`inbox-abandon:${id}`,ticket.id);
        db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run(id);
        const audit = db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(new Date().toISOString(),'task.abandon',current.id,ticket.id);
        db.prepare('INSERT INTO board_audit_details(audit_id,detail) VALUES(?,?)').run(audit.lastInsertRowid,JSON.stringify({card_id:id,before:before.completion}));
        return ticket.id;
      })();
    } catch (e) { if (e instanceof Error && e.message === 'nonce_invalid') return c.json({code:'nonce_invalid'},409); throw e; }
    updated(ticketId); wakeEffects(); return c.json({task:tickets.view(ticketId)});
  });
  app.post('/api/tasks/:id/steer', async (c) => {
    const said = spoken(await body(c));
    if ('error' in said) return c.json({ error: said.error }, said.status);
    reopenIfDone(ledger, c.req.param('id'));
    try {
      const result = requestSteer(ledger, {
        ticketId: c.req.param('id'), source: 'card', ...said, op: newId('steer-http')
      });
      // 插话是打字，不是确认。
      recordAttention(ledger, { episodeId: ticketEpisode(ledger, result.ticket_id), kind: 'type', units: chars(said.text), via: 'web', ref: result.ticket_id });
      refresh(result.ticket_id);
      wakeEffects();
      return c.json(result, 202);
    }
    catch (error) {
      if (error instanceof SteerError)
        return c.json({
          error: error.message
        }, error.status);
      throw error;
    }
  });
  app.post('/api/inbox/:id/answer', async c => {
    const said = spoken(await body(c));
    if ('error' in said) return c.json({ error: said.error }, said.status);
    try {
      const result = answerQuestion(ledger, c.req.param('id'), said.text, said.uploads);
      recordAttention(ledger, { episodeId: ticketEpisode(ledger, result.ticket_id), kind: 'type', units: chars(said.text), via: 'web', ref: result.ticket_id });
      updated(result.ticket_id); wakeEffects(); return c.json(result, 202);
    } catch (e) { if (e instanceof SteerError) return c.json({ error: e.message }, e.status); throw e; }
  });
  app.post('/api/tasks/:id/delegations/:did/overturn', c => {
    const current = session(c); if (!current) return c.json({ error: '需要看板配对' }, 401);
    try {
      const result = overturnDelegation(ledger, c.req.param('id'), c.req.param('did'), current.id);
      updated(c.req.param('id')); wakeEffects(); return c.json(result);
    } catch (e) { if (e instanceof SteerError) return c.json({ error: e.message }, e.status); throw e; }
  });
  app.post('/api/tasks/:id/cancel', c => {
    const id = c.req.param('id');
    const ticket = tickets.get(id);
    if (!ticket)
      return c.json({
        error: '任务不存在'
      }, 404);
    if (ticket.status === 'ended')
      return c.json({
        error: '任务已结束'
      }, 409);
    const result = tickets.cancel(newId('cancel-http'), id);
    updated(id);
    wakeEffects();
    return c.json({
      ...result, task: tickets.view(id)
    }, 202);
  });
  app.get('/api/tasks/:id/changes', c => tickets.get(c.req.param('id')) ? c.json(changes(tickets, c.req.param('id'))) : c.json({
    error: '任务不存在'
  }, 404));
  app.get('/api/inbox', c => c.json({
    items: listInbox(ledger)
  }));
  app.post('/api/inbox/:id/retry', c => {
    const id = c.req.param('id');
    const retried = retryEffect(ledger, id);
    if (!retried) return c.json({ error: '这张卡已经处理过，或这个动作不能重试' }, 409);
    updated(retried.ticketId); wakeEffects();
    return c.json({ ok: true });
  });
  app.post('/api/inbox/:id/resolve', c => {
    const id = c.req.param('id');
    const item = db.prepare('SELECT kind,ref_id FROM inbox_items WHERE id=?').get(id) as {
      kind: string; ref_id: string | null;
    } | undefined;
    if (!item)
      return c.json({
        error: '卡片不存在'
      }, 404);
    if (item.kind !== 'alert' && item.kind !== 'question')
      return c.json({
        error: '审批卡只能走特权拒绝接口'
      }, 403);
    // 仍处于 waiting_user 的有效核实失败卡须通过卡片动作处理；已过期/脱离当前代际的旧失败卡允许直接收口，避免毒丸死锁。
    if (recoveryCard(ledger, id, true))
      return c.json({
        error: '核实失败卡请通过卡片按钮处理'
      }, 403);
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run(id);
    // 问题卡挂在委托上，提醒卡挂在任务上。
    const ticketId = (db.prepare('SELECT COALESCE((SELECT ticket_id FROM delegations WHERE id=?),?) AS id').get(item.ref_id, item.ref_id) as { id: string | null }).id;
    recordAttention(ledger, { episodeId: ticketId ? ticketEpisode(ledger, ticketId) : null, kind: 'confirm', units: 1, via: 'web', ref: id });
    emitInbox(ledger, e => hub.publish(e));
    return c.json({
      ok: true
    });
  });
  app.post('/api/privileged/nonces', async (c) => {
    const current = privileged(c);
    if (current instanceof Response)
      return current;
    const input = await body(c);
    if (!input)
      return c.json({
        error: 'JSON 无效'
      }, 400);
    const parsed = nonceBody.safeParse(input);
    if (!parsed.success)
      return c.json({
        error: '卡片参数无效'
      }, 400);
    const { card_kind: kind, card_id: id } = parsed.data;
    let actionDigest: string;
    if (kind === 'inbox_abandon') {
      try { actionDigest = recoveryDigest(id,kind); }
      catch { return c.json({code:'card_not_actionable'},409); }
    }
    else if (kind === 'approval_reject' || kind === 'approval_approve') {
      const a = approval(id);
      if (!a)
        return c.json({
          error: '审批不存在'
        }, 404);
      if (a.status !== 'pending' || (kind === 'approval_approve' && !approvable(a)))
        return c.json({
          code: 'card_not_actionable', error: undecidable(ledger, a)
        }, 409);
      actionDigest = kind === 'approval_approve' ? approveDigest(a) : approvalDigest(a);
    }
    else {
      const ticket = tickets.get(id);
      if (!ticket)
        return c.json({
          error: '任务不存在'
        }, 404);
      if (kind === 'accepted') {
        if (!canAcceptTicket(ledger, ticket)) {
          const reason = acceptanceWaitReason(ledger, ticket);
          return c.json({ code: 'card_not_actionable', ...(reason && { error: reason }) }, 409);
        }
        actionDigest = acceptanceDigest(ticket);
      }
      else {
        try {
          actionDigest = discardDigest(id);
        }
        catch {
          return c.json({
            code: 'card_not_actionable'
          }, 409);
        }
      }
    }
    const nonce = issueNonce(db, { sessionId: current.id, kind, id, digest: actionDigest });
    return c.json({
      nonce, action_digest: actionDigest
    });
  });
  app.post('/api/privileged/tasks/:id/accepted', async (c) => {
    const current = privileged(c); if (current instanceof Response) return current;
    const input = await body(c); if (!input) return c.json({ error: 'JSON 无效' }, 400);
    const confirm = confirmBody.safeParse(input);
    if (!confirm.success) return c.json({ error: '确认方式无效' }, 400);
    const invalid = new Error('nonce_invalid');
    let result: { accepted_at: string; outcome: Ticket['outcome'] };
    try {
      result = db.transaction(() => {
        const id = c.req.param('id'); const ticket = tickets.get(id);
        if (!ticket || !canAcceptTicket(ledger, ticket)) throw invalid;
        const at = new Date().toISOString();
        if (!consumeNonce(db, confirm.data.nonce, { sessionId: current.id, kind: 'accepted', id, digest: acceptanceDigest(ticket) }, at)) throw invalid;
        if (!acceptTicket(ledger, id, current.id, at)) throw invalid;
        return { accepted_at: at, outcome: tickets.get(id)?.outcome ?? null };
      })();
    } catch (error) {
      if (error !== invalid) throw error;
      const ticket = tickets.get(c.req.param('id'));
      const reason = ticket && acceptanceWaitReason(ledger, ticket);
      return c.json({ code: 'nonce_invalid', ...(reason && { error: reason }) }, 409);
    }
    updated(c.req.param('id'));
    return c.json(result);
  });
  const consume = (input: unknown, sessionId: string, kind: string, id: string, actionDigest: string) => {
    const confirm = confirmBody.safeParse(input).data;
    if (!confirm || !consumeNonce(db, confirm.nonce, { sessionId, kind, id, digest: actionDigest })) throw new Error('nonce_invalid');
  };
  // 看板批拒：鉴权、nonce、调共用的 decideApproval；不能批或已不在等都按 nonce 失效回 409，账本和 nonce 一起回滚。
  const decide = (c: Context, decision: 'approve' | 'reject', current: { id: string }, input: unknown) => {
    const id = c.req.param('id') ?? '';
    return db.transaction(() => {
      const a = approval(id);
      if (!a || a.status !== 'pending') throw new Error('nonce_invalid');
      // 没有执行器的动作不能批准：账本不动，nonce 也不消耗。
      if (decision === 'approve' && !approvable(a)) throw new Error('card_not_actionable');
      consume(input, current.id, decision === 'approve' ? 'approval_approve' : 'approval_reject', id, decision === 'approve' ? approveDigest(a) : approvalDigest(a));
      const why = decision === 'reject' ? rejectBody.parse(input).reason : undefined;
      const result = decideApproval(ledger, id, decision, current.id, why);
      if (!result.ok) throw new Error(result.reason === 'not_approvable' ? 'card_not_actionable' : 'nonce_invalid');
      return result;
    })();
  };
  for (const decision of ['reject', 'approve'] as const) app.post(`/api/privileged/approvals/:id/${decision}`, async (c) => {
    const current = privileged(c);
    if (current instanceof Response)
      return current;
    const input = await body(c);
    if (!input)
      return c.json({
        error: 'JSON 无效'
      }, 400);
    let result: ReturnType<typeof decide>;
    try {
      result = decide(c, decision, current, input);
    }
    catch (error) {
      if (error instanceof Error && (error.message === 'nonce_invalid' || error.message === 'card_not_actionable')) {
        const a = approval(c.req.param('id'));
        return c.json({ code: error.message, ...(a && (a.status !== 'pending' || !approvable(a)) && { error: undecidable(ledger, a) }) }, 409);
      }
      throw error;
    }
    updated(result.ticketId);
    wakeEffects();
    return c.json({
      status: decision === 'approve' ? 'approved' : 'denied'
    });
  });
  app.post('/api/privileged/tasks/:id/discard-branch', async (c) => {
    const current = privileged(c);
    if (current instanceof Response)
      return current;
    const input = await body(c);
    if (!input)
      return c.json({
        error: 'JSON 无效'
      }, 400);
    const id = c.req.param('id');
    try {
      db.transaction(() => {
        const actionDigest = discardDigest(id);
        consume(input, current.id, 'discard_branch', id, actionDigest);
        tickets.effect(`discard-branch:${id}`, 'discard_branch', {
          ticketId: id
        });
        db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(new Date().toISOString(), 'branch.discard', current.id, id);
        ticketSignal(ledger, id, 'result', 'reject');
      })();
    }
    catch (error) {
      if (error instanceof Error && error.message === 'nonce_invalid')
        return c.json({
          code: 'nonce_invalid'
        }, 409);
      throw error;
    }
    updated(id);
    wakeEffects();
    return c.json({
      status: tickets.get(id)?.branch_discarded_at ? 'discarded' : 'recorded', text: tickets.get(id)?.branch_discarded_at ? '分支已丢弃' : '丢弃请求已记录'
    }, 202);
  });
  return { sessionLive };
}
