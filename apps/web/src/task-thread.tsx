import { PanelMore } from './task-panel.tsx';
import { elapsedWords } from './format.ts';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { ChangesResponse, DelegationView, DeliveryCheck, DeliveryNote, InboxItem, ResultCardResponse, ReviewFile, SteerView, TakeoverResponse, TaskHandover, TaskThreadResponse, TaskTranscriptEntry, TaskTranscriptResponse, TaskView, WorkerEvent } from '@yuan/shared';
import { REPORT_MODE_LABELS, REPORT_MODES, bodyField, describeApproval, grantRows, inboxSentence, questionPills, type TaskGrantDetail } from '@yuan/shared';
import { getJson } from './get-json.ts';
import { splitEvidence } from './conclusion.ts';
import { AttachButton, encodeFile, FileChips, pastedFiles, useAttached, useFileDrop } from './attach.tsx';
import { DiffView } from './diff.tsx';
import { SentFiles } from './msg-files.tsx';
import { TaskFiles } from './task-files.tsx';
import { currentFilesRev, onFilesChanged } from './file-url.ts';
import { useHoldPlace } from './hold-place.ts';
import { Icon } from './icon.tsx';
import { isBad } from './task-state.ts';
import { nextPinned } from './stick.ts';
import { PushReview } from './push-review.tsx';
import { StatusMark } from './status-mark.tsx';
import { ResultRate } from './rate.tsx';
import { formatThreadTime } from './thread-state.ts';
import { NodeDetail, Report, Trail } from './task-trail.tsx';
import { ThreadBody } from './thread-body.tsx';
import { TooLong, overAbout, overText } from './too-long.tsx';
import { flowBlocks, type FlowBlock } from './trail-blocks.ts';
import { useZoom } from './use-zoom.ts';
import { awaitingDone, canAcceptPending, elapsed, latestEventId, markSegments, statusOf, steerLabel, workLine } from './ui-state.ts';
import type { Tone } from './ui-state.ts';
import { chainLabel, workerIdLabel, type WorkerLabel } from './workers.ts';
import { flowAction, taskActions, type PanelAction, type TaskOps } from './task-panel-actions.ts';

export type BoardRead = (path: string, init?: RequestInit) => Promise<Response>;

/** 工人数据里的工作区路径和票号换成人话；账本原文不动。 */
export const taskText = (text: string, title: string, worktree?: string | null): string => {
  const short = worktree ? text.replaceAll(worktree, '任务工作区') : text;
  return short.replace(/(?:\/[^\s"'<>]*)?\/worktrees\/tkt[-_][0-9A-Za-z_-]+/g, '任务工作区').replace(/\btkt[-_][0-9A-Za-z_-]+/g, title);
};

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function command(read: BoardRead, path: string, body: unknown): Promise<unknown> {
  const response = await read(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const value = await response.json() as { error?: string; code?: string };
  if (!response.ok) throw new HttpError(response.status, value.error ?? value.code ?? `请求被拒绝（${response.status}）`);
  return value;
}
/** 要你点头的动作：先领一次性令牌，再带着令牌去做。 */
export async function privilegedCommand(read: BoardRead, kind: string, id: string, path: string, extra: Record<string, unknown> = {}): Promise<unknown> {
  const n = await command(read, '/api/privileged/nonces', { ...extra, card_kind: kind, card_id: id }) as { nonce: string };
  return command(read, path, { ...extra, nonce: n.nonce, confirm_method: 'session_nonce' });
}

/** 待你处理项的标题：任务名 · 一句谁要做什么。 */
export function inboxHeading(item: InboxItem, workerLabel: WorkerLabel = workerIdLabel): string {
  const title = item.context?.task_title;
  // 关联不到任务的卡只说那一句。
  if (title === undefined) return taskText(inboxSentence(item, workerLabel), '任务', item.context?.worktree);
  return taskText(`${title} · ${inboxSentence(item, workerLabel)}`, title, item.context?.worktree);
}
/** 待你确认行右侧的小字：批准或回答，其余告警不标。 */
export const waitWord = (item: InboxItem | undefined): string | null => item?.kind === 'approval' ? '待批准' : item?.kind === 'question' ? '待回答' : null;
/** 批准卡标题只说要干什么；任务名在上面的页头里。 */
const approvalVerb = (item: InboxItem): string | null => {
  const action = (item.approval?.detail as { action?: unknown } | null | undefined)?.action;
  return ({ push: '请求推送代码', merge: '请求合并分支', publish: '请求发布', deploy: '请求部署' } as Record<string, string>)[String(action)] ?? null;
};

/** 拒绝理由的上限，core 超了整条不收。 */
const REASON_MAX = 500;
export function InboxCard({ item, read, changed, bare = false, workerLabel = workerIdLabel }: {
  item: InboxItem; read: BoardRead; changed: () => void; bare?: boolean;
  workerLabel?: WorkerLabel;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [answer, setAnswer] = useState('');
  const [reason, setReason] = useState('');
  const [gone, setGone] = useState('');
  const [quotaWorker, setQuotaWorker] = useState(item.quota?.workers[0] ?? '');
  const answerOver = overText(answer);
  const reasonOver = overText(reason.trim(), REASON_MAX);
  const act = async (action: string, said?: string) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (action === 'wait' || action === 'switch') await command(read, `/api/inbox/${item.id}/quota`, { choice: action, ...(action === 'switch' && { worker: quotaWorker }) });
      else if (action === 'answer') { await command(read, `/api/inbox/${item.id}/answer`, { text: said ?? answer }); setAnswer(''); }
      else if (action === 'retry') await command(read, `/api/inbox/${item.id}/retry`, {});
      else if (action === 'approve' && item.approval) await privilegedCommand(read, 'approval_approve', item.approval.id, `/api/privileged/approvals/${item.approval.id}/approve`);
      else if (item.kind === 'approval' && item.approval) await privilegedCommand(read, 'approval_reject', item.approval.id, `/api/privileged/approvals/${item.approval.id}/reject`, reason.trim() ? { reason } : {});
      else await command(read, `/api/inbox/${item.id}/resolve`, {});
      changed();
    } catch (e) {
      // 409 说明卡片状态已落后或已在别处处理。审批卡先把原因留在卡上、撤掉按钮，主人看过再收；别的卡立即对账刷新，避免僵尸卡滞留。
      if (e instanceof HttpError && e.status === 409) {
        if (item.kind === 'approval' && e.message !== 'nonce_invalid') { setGone(e.message); return; }
        changed();
      }
      setError(e instanceof Error ? e.message : '没有收到确认，请查看卡片的最新状态');
    }
    finally { setBusy(false); }
  };
  const approval = item.approval ? describeApproval(item, workerLabel) : null;
  const heading = inboxHeading(item, workerLabel);
  const display = (text: string) => taskText(text, item.context?.task_title ?? '任务', item.context?.worktree);
  const failure = error && <p className="form-error" role="alert">{error}</p>;
  if (item.kind === 'question' && !item.quota) {
    const asked = bodyField(item, 'question');
    return <article className="ask" aria-label={heading} data-inbox-id={item.id} data-inbox-kind={item.kind}>
      <p className="ask-bubble">{display(typeof asked === 'string' && asked.trim() ? asked : inboxSentence(item, workerLabel))}</p>
      <div className="ask-pills" role="group" aria-label="快捷回答">
        {questionPills(item).map(pill => <button key={pill} type="button" className="pill" disabled={busy} onClick={() => act('answer', pill)}>{pill}</button>)}
        <button type="button" className="pill pill-quiet" disabled={busy} onClick={() => act('resolve')}>已处理</button>
      </div>
      {!bare && <form className="bar" onSubmit={event => { event.preventDefault(); if (answer.trim() && answerOver === 0) void act('answer'); }}>
        <input className="bar-input" aria-label="回答" placeholder="回答" value={answer} disabled={busy} onChange={event => setAnswer(event.target.value)} />
        {answer.trim() !== '' && <button className="bar-go" type="submit" aria-label="发送" title="发送" disabled={busy || answerOver > 0}><Icon name="send" /></button>}
      </form>}
      {!bare && <TooLong over={answerOver} />}
      {failure}
    </article>;
  }
  // 不算数了的审批卡：只说为什么，不留点了没用的「批准」。
  const dead = gone || (item.expired ? `已失效：${item.expired}` : '');
  if (dead) return <article className="card" aria-label={heading} data-inbox-id={item.id} data-inbox-kind={item.kind}>
    <p className="card-title inbox-title">{approvalVerb(item) ?? display(heading)}</p>
    <p className="card-note" role="status">{dead}</p>
    <div className="card-actions"><button className="btn" disabled={busy} onClick={() => gone ? changed() : void act('resolve')}>关闭</button></div>
    {failure}
  </article>;
  const grant = item.approval?.action === 'task_grant' ? item.approval.detail as TaskGrantDetail : null;
  if (grant) return <article className="card" aria-label={heading} data-inbox-id={item.id} data-inbox-kind={item.kind}>
    <p className="card-title inbox-title">{approval?.title}</p>
    <dl className="grant">
      {[{ label: '任务', value: item.context?.task_title ?? '' }, ...grantRows(grant)].map(row => <div key={row.label} className="grant-row"><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
    </dl>
    <input className="grant-reason" aria-label="拒绝理由" placeholder="拒绝理由（选填）" value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
    <TooLong over={reasonOver} max={REASON_MAX} />
    <div className="card-actions">
      <button className="btn btn-danger" disabled={busy || reasonOver > 0} onClick={() => act('resolve')}>拒绝</button>
      {item.approvable && <button className="btn btn-primary" disabled={busy} onClick={() => act('approve')}>批准</button>}
    </div>
    {failure}
  </article>;
  // 核实没过的卡只报一句：收下、不做了在任务页头上。
  return <article className="card" aria-label={heading} data-inbox-id={item.id} data-inbox-kind={item.kind}>
    <p className="card-title inbox-title">{approvalVerb(item) ?? display(heading)}</p>
    {approval?.scope && <pre className="approval-cmd" aria-label="要执行的原始命令">{display(approval.scope)}</pre>}
    {item.push && <PushReview push={item.push} />}
    {approval?.attempted === false && <p className="card-note">工人尚未执行，正在等待批准</p>}
    {item.quota ? <>
      {item.quota.workers.length > 1 && <label className="card-field">换给<select aria-label="换给工人" value={quotaWorker} disabled={busy} onChange={event => setQuotaWorker(event.target.value)}>{item.quota.workers.map(worker => <option key={worker} value={worker}>{workerLabel(worker)}</option>)}</select></label>}
      <div className="card-actions">
        <button className="btn" disabled={busy} onClick={() => act('wait')}>等待</button>
        {item.quota.workers.length > 0 && <button className="btn" disabled={busy} onClick={() => act('switch')}>{item.quota.workers.length === 1 ? `换给 ${workerLabel(quotaWorker)}` : '换工人'}</button>}
      </div>
    </> : item.recovery ? null : <div className="card-actions">{item.kind === 'approval' ? <>
      <button className="btn btn-danger" disabled={busy} onClick={() => act('resolve')}>拒绝</button>
      {item.approvable && <button className="btn btn-primary" disabled={busy} onClick={() => act('approve')}>批准</button>}
    </> : <>
      <button className="btn" disabled={busy} onClick={() => act('resolve')}>已处理</button>
      {item.retryable && <button className="btn btn-primary" disabled={busy} onClick={() => act('retry')}>重试</button>}
    </>}</div>}
    {failure}
  </article>;
}

// 结果卡按任务 id + rev 缓存：rev 变了（验收、丢分支）重取。
const resultCache = new Map<string, { rev: number; files: number; card: Promise<ResultCardResponse | null> }>();
function loadResultCard(read: BoardRead, task: TaskView): Promise<ResultCardResponse | null> {
  const filesRev = currentFilesRev();
  const hit = resultCache.get(task.id);
  if (hit && hit.rev === task.rev && hit.files === filesRev) return hit.card;
  const card = getJson<ResultCardResponse>(read, `/api/ui/tasks/${encodeURIComponent(task.id)}/result`).then(got => got.ok ? got.value : null);
  // 读失败不缓存，下次重试。
  void card.then(value => { if (value === null && resultCache.get(task.id)?.card === card) resultCache.delete(task.id); });
  resultCache.set(task.id, { rev: task.rev, files: filesRev, card });
  return card;
}
function useResultCard(read: BoardRead, task: TaskView): ResultCardResponse | null {
  const [card, setCard] = useState<ResultCardResponse | null>(null);
  const ended = task.ticket_status === 'ended';
  useEffect(() => {
    if (!ended) { setCard(null); return; }
    let live = true;
    const load = () => { void loadResultCard(read, task).then(value => { if (live) setCard(value); }); };
    load();
    // 文件归档、恢复后开着的详情当场重取，文档卡跟着变。
    const off = onFilesChanged(load);
    return () => { live = false; off(); };
  }, [read, ended, task.id, task.rev]);
  return card;
}
/** 结果格里的值：把 core 的整句压成短值（"提交 2 次" → "2 次"）；括号和冒号后的话进依据。认不出原样给。 */
export function compactFact(id: string, text: string): { value: string; why: string[] } {
  const { head, evidence } = splitEvidence(text);
  const colon = head.indexOf('：');
  const why = colon >= 0 ? [head.slice(colon + 1).trim(), ...evidence].filter(Boolean) : evidence;
  const words = colon >= 0 ? head.slice(0, colon) : head;
  const pick = (): string => {
    let m: RegExpMatchArray | null;
    if (id === 'files') { if ((m = words.match(/改了\s*(\d+)\s*个文件[，,]?\s*(.*)$/))) return `${m[1]} 个文件${m[2] ? ` ${m[2]}` : ''}`; if (words.includes('没有')) return '没有'; }
    if (id === 'commits') { if ((m = words.match(/提交\s*(\d+)\s*次/))) return `${m[1]} 次`; if (words.includes('没有')) return '没有'; }
    if (id === 'push') { if (words.startsWith('推送了')) return '已推送'; if (words.includes('没有')) return '没有'; }
    if (id === 'tests') { if (words.includes('没通过')) return '没通过'; if (words.includes('通过')) return '通过'; if (words.includes('没跑')) return '没跑'; }
    if (id === 'uncommitted' && (m = words.match(/(\d+)\s*个文件/))) return `${m[1]} 个文件`;
    if (id === 'denied' && (m = words.match(/(\d+)\s*个动作/))) return `${m[1]} 个`;
    if (id === 'scope' && words.includes('任务目录')) return '只在任务目录';
    if (id === 'verify') return words.replace(/^验收/, '');
    if (id === 'tamper' && (m = words.match(/(\d+)\s*个/))) return `${m[1]} 个`;
    return words;
  };
  return { value: pick(), why };
}
const FACTS = [['files', '改动'], ['commits', '提交'], ['push', '推送'], ['tests', '测试']] as const;
const EXTRA_FACTS = [['verify', '验收'], ['tamper', '改测试'], ['uncommitted', '未提交'], ['scope', '范围'], ['denied', '被拦']] as const;
type Fact = { id: string; label: string; value: string; kind: 'did' | 'no' | 'none'; why: string[]; source?: string; code?: string; files?: ReviewFile[] };
/** 会以你的权限运行的文件（pnpm check 时执行的测试、配置、脚本、依赖）：undefined 是还在读。 */
export type ReviewState = { files: ReviewFile[] | null; reason?: string } | undefined;
const NOTE_GROUPS = [[false, '可能未完成'], [true, '工人说明未完成']] as const;
/** 元看交付觉得可能没做到的几件，工人自己说了没做的另成一组；没有就不画。 */
export function DeliveryNotes({ notes }: { notes: DeliveryNote[] }) {
  return NOTE_GROUPS.map(([disclosed, title]) => {
    const list = notes.filter(n => n.disclosed === disclosed);
    return list.length > 0 && <section key={title} className="push-section" data-notes={disclosed ? 'disclosed' : 'missing'} data-tone={disclosed ? undefined : 'warn'} aria-label={title}>
      <h4 className="push-title">{title}</h4>
      <ul className="push-items">{list.map(n => <li key={n.item} className="push-ask"><span>{n.item}</span><span className="push-answer">{n.why}</span></li>)}</ul>
    </section>;
  });
}
const CheckGroup = ({ title, tone, list }: { title?: string; tone?: 'bad'; list: DeliveryCheck[] }) => list.length > 0 && <section className="push-section" data-tone={tone} aria-label={title}>
  {title && <h4 className="push-title">{title}</h4>}
  <ul className="push-items">{list.map(c => <li key={`${c.kind}:${c.target}`} className="push-ask"><span>{c.target}</span><span className="push-answer">{c.text}</span></li>)}</ul>
</section>;
/** core 亲手查过的成品：没过的直接列出来；过了的和没法判断的收成一行，点开分开列。网址是外面来的，只当字显示。 */
export function DeliveryChecks({ checks }: { checks: DeliveryCheck[] }) {
  const [open, setOpen] = useState(false);
  if (checks.length === 0) return null;
  const of = (status: DeliveryCheck['status']) => checks.filter(c => c.status === status);
  const failed = of('fail'), passed = of('pass'), skipped = of('skipped');
  const allPassed = passed.length === checks.length;
  const counts = [passed.length > 0 && `${passed.length} 项通过`, skipped.length > 0 && `${skipped.length} 项无法判断`].filter(Boolean).join('，');
  return <section className="push-review" data-checks={failed.length > 0 ? 'fail' : allPassed ? 'pass' : 'skipped'} aria-label="检查结果">
    <CheckGroup title="检查未通过" tone="bad" list={failed} />
    {counts && <div><button type="button" className="steps-line" aria-expanded={open} onClick={() => setOpen(!open)}>
      {allPassed && <span className="row-mark" data-mark="ok"><StatusMark mark="ok" /></span>}
      <span className="steps-text">{allPassed ? `检查通过 · ${passed.length} 项` : `${failed.length > 0 ? '其他' : '检查'} · ${counts}`}</span>
      <span className="steps-chevron" aria-hidden="true"><Icon name="chevron" /></span>
    </button></div>}
    {open && <><CheckGroup {...!allPassed && { title: '通过' }} list={passed} /><CheckGroup title="无法判断" list={skipped} /></>}
  </section>;
}
/** 结果卡：2×2 事实格（改动/提交/推送/测试）加权限文件格，点格子看依据。 */
export function ResultCard({ card, review }: { card: ResultCardResponse | null; review?: ReviewState }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!card) return null;
  const rows = [...card.did, ...card.not];
  const fact = (id: string, label: string): Fact => {
    const row = rows.find(r => r.id === id);
    if (!row) return { id, label, value: '—', kind: 'none', why: [] };
    return { id, label, ...compactFact(id, row.text), kind: row.kind, source: row.source, code: row.evidence };
  };
  const files = review?.files;
  const facts: Fact[] = [...FACTS.map(([id, label]) => fact(id, label)), ...EXTRA_FACTS.filter(([id]) => rows.some(r => r.id === id)).map(([id, label]) => fact(id, label)),
    ...(typeof card.elapsed_ms === 'number' ? [{ id: 'elapsed', label: '用时', value: elapsedWords(card.elapsed_ms), kind: 'did' as const, why: [] }] : []),
    { id: 'perm', label: '会以你的权限运行的文件', kind: files && files.length > 0 ? 'did' : 'none', why: files === null ? (review?.reason ? [review.reason] : []) : files && files.length > 0 ? ['普通源码被测试引用时同样会执行'] : [],
      value: review === undefined || files === undefined ? '…' : files === null ? '没读到' : files.length === 0 ? '没有' : `${files.length} 个文件`, ...(files && files.length > 0 && { files }) }];
  const current = facts.find(f => f.id === open);
  return <section className="result-card" aria-label="结果">
    <div className="facts">{facts.map(f => {
      const body = <><span className="fact-label">{f.label}</span><strong className="fact-value">{f.value}</strong></>;
      // 点开没有东西可看的格子不做成按钮。
      return f.why.length > 0 || f.files || f.source || f.code
        ? <button key={f.id} type="button" className="fact" data-row={f.id} data-kind={f.kind} aria-expanded={open === f.id} onClick={() => setOpen(open === f.id ? null : f.id)}>{body}</button>
        : <div key={f.id} className="fact" data-row={f.id} data-kind={f.kind}>{body}</div>;
    })}</div>
    {current && <div className="fact-evidence" data-row={current.id}>
      {current.why.length > 0 && <p>{current.why.join('；')}</p>}
      {current.files && <ul className="fact-files">{current.files.map(file => <li key={file.path}><code>{file.path}</code></li>)}</ul>}
      {current.source && <p className="card-note">来源 · {current.source}</p>}
      {current.code && <code className="fact-code">{current.code}</code>}
    </div>}
    <DeliveryNotes notes={card.judge} />
  </section>;
}
// git diff --stat 的最后一行 → "3 个文件 +3 −0"；结果卡没读到时用。
function statSummary(stat?: string): string | null {
  const m = stat?.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
  return m ? `${m[1]} 个文件 +${m[2] ?? 0} −${m[3] ?? 0}` : null;
}
// 离底不到这么多像素就算还在底下。
const END_SLACK = 40;

// 工人事件成串推过来：对话流最多隔这么久重取一次。
const TRANSCRIPT_EVERY = 400;
/** 任务详情的对话流（core 折好的）：打开就取；version 变了再取，取到之前旧的照常显示。 */
function useTranscript(read: BoardRead, id: string, version: string): { entries: TaskTranscriptEntry[]; handovers: TaskHandover[] } {
  const [entries, setEntries] = useState<TaskTranscriptEntry[]>([]);
  const [handovers, setHandovers] = useState<TaskHandover[]>([]);
  // 间隔从上一次取算起，不从上一条事件算：工人一直在出事件时也跟得上。
  const fetchedAt = useRef(0);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      fetchedAt.current = Date.now();
      void getJson<TaskTranscriptResponse>(read, `/api/ui/tasks/${encodeURIComponent(id)}/transcript`).then(got => { if (live && got.ok) { setEntries(got.value.entries); setHandovers(got.value.handovers ?? []); } });
    }, Math.max(0, TRANSCRIPT_EVERY - (Date.now() - fetchedAt.current)));
    return () => { live = false; clearTimeout(timer); };
  }, [read, id, version]);
  return { entries, handovers };
}

type Line = { at: string; steer: SteerView } | { at: string; delegation: DelegationView } | { at: string; handover: TaskHandover };

/** 换人那一处的分隔：「codex 没做完（原因）→ claude-code 接手」，点前半句回原票。 */
function Handover({ h, label, onTask }: { h: TaskHandover; label: WorkerLabel; onTask: ((id: string) => void) | undefined }) {
  const was = `${label(h.worker)} 未完成（${h.reason}）`;
  return <div className="handover" role="separator" data-handover={h.from}>
    {onTask ? <button type="button" className="link-btn" onClick={() => onTask(h.from)}>{was}</button> : <span>{was}</span>}
    <span aria-hidden="true">→</span><span>{label(h.next)} 接手</span>
  </div>;
}

/** 没做成的单接着做：原来那个续做，或换一个接手（元推荐的在最前，带一句理由）。点了就交出去，跳到接手的那张。 */
export function TakeoverCard({ task, read, label, onTask }: { task: TaskView; read: BoardRead; label: WorkerLabel; onTask: ((id: string) => void) | undefined }) {
  const [choices, setChoices] = useState<TakeoverResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void getJson<TakeoverResponse>(read, `/api/tasks/${encodeURIComponent(task.id)}/takeover`).then(got => { if (live) { if (got.ok) setChoices(got.value); else setError(got.error); } });
    return () => { live = false; };
  }, [read, task.id]);
  const go = async (worker: string) => {
    setBusy(true); setError('');
    try { const r = await command(read, `/api/tasks/${task.id}/takeover`, { worker }) as { ticket_id: string }; onTask?.(r.ticket_id); }
    catch (e) { setError(e instanceof Error ? e.message : '没有收到确认，请查看任务的最新状态'); }
    finally { setBusy(false); }
  };
  if (!choices?.options.length) return error ? <p className="form-error" role="alert">{error}</p> : null;
  const rec = choices.options.find(o => o.recommended);
  return <section className="card takeover-card" aria-label="重新执行" data-takeover={task.id}>
    <p className="card-body">{label(choices.worker)} 未完成{choices.reason && `：${choices.reason}`}</p>
    {rec?.why && <p className="card-note">推荐 {label(rec.worker)}：{rec.why}</p>}
    <div className="card-actions">
      {choices.options.map(o => <button key={o.worker} type="button" className={o.recommended ? 'btn btn-primary' : 'btn'} data-takeover-worker={o.worker} disabled={busy} onClick={() => void go(o.worker)}>
        {label(o.worker)} {o.same ? '重试' : '接手'}
      </button>)}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}

function delegationNote(d: DelegationView): string {
  if (d.superseded) return '任务状态已变，未代答';
  if (d.status === 'pending') return '工人提了问题，元正在处理';
  if (d.status === 'answered') return '元已答';
  if (d.status === 'escalated') return d.closed ? '已上报给你 · 已收口' : '已上报给你';
  return '你推翻了';
}

/** 工人问、元代答或上报的一条记录，排在对话流里它发生的位置；Banz 的回答是紧跟着的那条补充。 */
function DelegationCard({ d, title, busy, onOverturn }: { d: DelegationView; title: string; busy: boolean; onOverturn: () => void }) {
  return <section className="card" aria-label="元代答记录" data-delegation={d.id}>
    <p className="card-body">问题：{taskText(d.question, title)}</p>
    {d.answer && <p className="card-body">回答：{taskText(d.answer, title)}</p>}
    {d.basis && <p className="card-body">依据：{taskText(d.basis, title)}</p>}
    <p className="card-note">{delegationNote(d)} · {formatThreadTime(d.created_at)}{d.answered_at && ` · 答复 ${formatThreadTime(d.answered_at)}`}{d.overturned_at && ` · 推翻 ${formatThreadTime(d.overturned_at)}`}</p>
    {d.status === 'answered' && <button className="btn" disabled={busy} onClick={onOverturn}>推翻</button>}
  </section>;
}

// 交代得很长的目标先露出几行，点一下看全。
const GOAL_LONG = 160;
function Goal({ long, children }: { long: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="said">
    <p className="said-bubble thread-goal" data-clamp={long && !open ? '' : undefined}>{children}</p>
    {long && <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '全文'}</button>}
  </div>;
}

/** 任务线程：头部、Banz 原话，然后按时间一轮轮排：过程一条线、工人的交代、你补的话；再是问题气泡、文件、结果；底部输入补给这个任务。放大后过程在左，点哪站右边看哪站。 */
export function TaskStrip({ task, events, read, changed, items = [], previewId = null, onOpenFile = () => undefined, onBack, onSay, plan, workerLabel = workerIdLabel, focusInput = false, onTask, ops }: {
  task: TaskView;
  /** 打开另一张票：接管链上的原票和接手票互相跳。 */
  onTask?: (id: string) => void;
  /** 页头 ⋯ 和暂停钮要用的，和列表右键同一份。 */
  ops: TaskOps;
  /** 这件任务属于哪份计划：标题下一行点回计划详情。 */
  plan?: { id: string; title: string; step: number; onOpen: () => void };
  events: WorkerEvent[];
  workerLabel?: WorkerLabel;
  read: BoardRead;
  changed: () => void;
  items?: InboxItem[];
  previewId?: string | null;
  onOpenFile?: (id: string) => void;
  onBack?: () => void;
  onSay?: (text: string, files: File[]) => void;
  focusInput?: boolean;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changes, setChanges] = useState<ChangesResponse | null>(null);
  const [showChanges, setShowChanges] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [detail, setDetail] = useState<TaskThreadResponse | null>(null);
  const [now, setNow] = useState(0);
  const card = useResultCard(read, task);
  const { entries: transcript, handovers } = useTranscript(read, task.id, `${latestEventId(events)}:${task.rev}`);
  // 还在做的打开就落在最底下，内容接着长就跟着；做完的停在最后那段交代的开头，结论先看到。你翻过、点过里面的东西就不再动。
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [big, setBig] = useZoom(bodyRef, () => inputRef.current?.focus());
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => { if (focusInput) inputRef.current?.focus(); }, [focusInput]);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const ended = task.ticket_status === 'ended';
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !atEnd.current) return;
    const said = ended ? [...body.querySelectorAll('.handback')].at(-1) : undefined;
    body.scrollTop = said ? body.scrollTop + said.getBoundingClientRect().top - body.getBoundingClientRect().top - parseFloat(getComputedStyle(body).rowGap) : body.scrollHeight;
    lastTop.current = body.scrollTop;
  });
  useHoldPlace(bodyRef, () => !ended && atEnd.current, lastTop);
  // 提问气泡已经在线程里的代答不再重复列一遍。
  const delegations = task.delegations.filter(d => !items.some(item => item.kind === 'question' && item.status === 'open' && item.ref_id === d.id));
  const discarded = task.branch_discarded_at !== null;
  // 目标句、意图帧、起止时间只读账本；状态变了重取一次（起止时间会变）。
  useEffect(() => {
    let live = true;
    // 读不到就只显示任务名，不猜目标。
    void getJson<TaskThreadResponse>(read, `/api/ui/tasks/${encodeURIComponent(task.id)}/thread`).then(got => { if (live && got.ok) setDetail(got.value); });
    return () => { live = false; };
  }, [read, task.id, task.status, task.ticket_status]);
  // 结束后先读一次改动：喂结果卡的权限文件格和产物卡的统计。
  useEffect(() => {
    if (!ended || discarded) return;
    let live = true;
    void read(`/api/tasks/${task.id}/changes`).then(async response => {
      const value: ChangesResponse = response.ok ? await response.json() as ChangesResponse : { available: false, review_files: null, reason: `改动读取被拒绝（${response.status}）` };
      if (live) setChanges({ ...value, review_files: Array.isArray(value.review_files) ? value.review_files : null });
    }).catch(() => { if (live) setChanges({ available: false, review_files: null, reason: '改动读取失败' }); });
    return () => { live = false; };
  }, [read, ended, discarded, task.id, task.rev]);
  useEffect(() => {
    setNow(Date.now());
    if (ended) return;
    const timer = setInterval(() => { setNow(Date.now()); }, 1000);
    return () => { clearInterval(timer); };
  }, [ended]);
  const act = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); changed(); }
    catch (e) { setError(e instanceof Error ? e.message : '没有收到确认，请查看任务的最新状态'); }
    finally { setBusy(false); }
  };
  const toggleChanges = async () => {
    if (showChanges) { setShowChanges(false); return; }
    if (changes && ended) { setShowChanges(true); return; }
    await act(async () => {
      const response = await read(`/api/tasks/${task.id}/changes`);
      if (!response.ok) throw new Error(`改动读取被拒绝（${response.status}）`);
      setChanges(await response.json() as ChangesResponse);
      setShowChanges(true);
    });
  };
  const status = statusOf(task, items);
  // 状态行按组上色：进行中青、待你确认暖沙、已结束灰；失败另算。
  const work = task.activity && now ? workLine(task, [], now) : null;
  const tone: Tone = work?.stuck ? 'wait' : status.tone === 'bad' ? 'bad' : status.group === 'running' ? 'run' : status.group === 'pending' ? 'wait' : 'done';
  const statusText = work?.stuck && work.text ? work.text : status.text === '运行中' ? '进行中' : taskText(status.text, task.title);
  const startedAt = detail?.started_at ?? null;
  const took = elapsed(startedAt, detail?.ended_at ?? (now || null));
  const live = !ended && task.status === 'running';
  const goal = detail?.intent_frame?.text ?? detail?.goal ?? null;
  const marks = detail?.intent_frame?.assumptions ?? [];
  // 意图帧里没原样出现的假设，接在目标句后面，同样加底色。
  const extra = goal ? marks.filter(m => !goal.includes(m)) : [];
  const question = ended ? null : items.find(item => item.kind === 'question' && !item.quota) ?? null;
  const filesRow = card ? [...card.did, ...card.not].find(row => row.id === 'files') : undefined;
  const summary = filesRow ? compactFact('files', filesRow.text).value : statSummary(changes?.stat);
  const review: ReviewState = discarded ? { files: null, reason: '分支已丢弃' } : changes ? { files: changes.review_files, reason: changes.reason } : undefined;
  const attached = useAttached(setError);
  const drop = useFileDrop(files => void attached.add(files), () => setError('任务补充说明不支持文件夹'), true);
  const filled = text.trim() !== '' || attached.files.length > 0;
  const over = ended ? overAbout('task', task.title, text.trim()) : overText(text.trim());
  const sent = () => { setText(''); attached.clear(); };
  // 文件转码要一会儿：和发送算同一下，中途不能再按第二次。
  const speak = (path: string, value: string) => act(async () => { await command(read, path, { text: value, files: await Promise.all(attached.files.map(encodeFile)) }); sent(); });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (!filled || over > 0) return;
    if (ended) { onSay?.(value, attached.files); sent(); return; }
    // 有没答的问题时，输入框就是回答（和点胶囊同一个接口）。
    void speak(question ? `/api/inbox/${question.id}/answer` : `/api/tasks/${task.id}/steer`, value);
  };
  // 输入框上写的就是按回车会发生的事。
  const place = ended ? '给元发消息' : question ? '回答' : `补充给「${task.title}」`;
  const rate = card ? <ResultRate key={`${card.id}:${card.feedback ?? ''}`} read={read} taskId={task.id} initial={card.feedback ?? null} /> : null;
  // 工人的过程、你补的话和代答记录按时间排成一条（sort 稳定，同一时刻保持原序）；代答记录不钉在底部，等你的那张是上面的提问卡。
  const flow = [...handovers.map(handover => ({ at: handover.at, handover })), ...transcript.map(entry => ({ at: entry.at, entry })), ...task.steers.map(steer => ({ at: steer.created_at, steer })), ...delegations.map(delegation => ({ at: delegation.created_at, delegation }))]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const blocks = flowBlocks<Line>(flow);
  const clean = (value: string) => taskText(value, task.title);
  const trail = { read, from: startedAt, clean };
  // 正在走的是最后一段：后面已经有交代或你补的话，就不再转。
  const isLive = (block: FlowBlock<Line>) => live && block === blocks.at(-1);
  // 换过人的，那句交代是当时那个工人说的。
  const saidBy = (at: string) => handovers.find(h => Date.parse(h.at) > Date.parse(at))?.worker ?? task.worker;
  const trails = blocks.flatMap(b => b.kind === 'trail' ? [b] : []);
  const node = big ? trails.flatMap(b => b.nodes).find(n => n.id === picked) : undefined;
  const control = flowAction(task, ops);
  const accept = canAcceptPending(task, items) || awaitingDone(task) ? () => privilegedCommand(read, 'accepted', task.id, `/api/privileged/tasks/${task.id}/accepted`) : undefined;
  // 页头露着的两颗（暂停或继续、标记完成）菜单里不重复；「补充说明」就是底下的输入框。
  const menu: PanelAction[] = [
    ...taskActions(task, { ...ops, say: () => inputRef.current?.focus() }, accept).filter(a => a.id !== control?.id && a.id !== 'accept' && a.id !== 'say'),
    ...task.bot ? [] : [{ id: 'report', label: '汇报方式', icon: 'bell' as const, group: 'keep' as const,
      more: () => REPORT_MODES.map(mode => ({ id: mode, label: REPORT_MODE_LABELS[mode], checked: task.report_mode === mode, run: async () => { await command(read, `/api/tasks/${task.id}/report-mode`, { report_mode: mode }); changed(); } })) }],
  ];
  return (<section className="thread task-page" data-zoom={big || undefined} aria-label={`任务详情：${task.title}`} data-thread-id={task.id} data-task-detail={task.id} data-status={task.status} data-bad={isBad(task)} {...((!ended || onSay) && drop.handlers)}>
    <header className="thread-head">
      {onBack && <button type="button" className="icon-btn" aria-label="返回任务列表" title="返回任务列表" onClick={onBack}><Icon name="back" /></button>}
      <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text">{task.title}</span></h2>
        {plan && <button type="button" className="link-btn thread-plan" data-row-plan={plan.id} onClick={plan.onOpen}><span className="thread-plan-title">{plan.title}</span><span className="thread-plan-step">第 {plan.step} 步</span></button>}
        <p className="thread-sub" data-tone={tone} aria-live="polite"><span className="thread-status">{statusText}</span>{took && <> · <span className="thread-elapsed">{took}</span></>}{task.worker && <> · <span className="thread-worker">{chainLabel(task, workerLabel)}</span></>}{task.tools && task.tools.length > 0 && <> · <span className="thread-tools">外部工具 {task.tools.join('、')}</span></>}{work && !work.stuck && work.text && <> · <span className="thread-activity">{taskText(work.text, task.title)}</span></>}</p>
      </div>
      <button type="button" className="icon-btn task-zoom" aria-label={big ? '缩小' : '放大'} title={big ? '缩小' : '放大'} onClick={() => setBig(!big)}><Icon name={big ? 'shrink' : 'expand'} /></button>
      {control && <button type="button" className="icon-btn" data-flow={control.id} aria-label={control.label} title={control.label} disabled={busy} onClick={() => void act(async () => { await control.run?.(); })}><Icon name={control.icon} /></button>}
      {accept && <button type="button" className="icon-btn" aria-label="标记为已完成" title="标记为已完成" disabled={busy} onClick={() => void act(async () => { await accept(); })}><Icon name="check" /></button>}
      <PanelMore item={{ kind: 'task', id: task.id }} actions={menu} removable={ended} />
    </header>
    <div className="task-cols">
    {big && trails.length > 0 && <nav className="trail-side" aria-label="过程">
      {trails.map(b => <Trail key={b.id} nodes={b.nodes} running={isLive(b)} picked={picked} onPick={n => setPicked(n.id)} {...trail} />)}
      <button type="button" className="trail-head trail-home" aria-current={node ? undefined : 'true'} onClick={() => setPicked(null)}>
        <span className="trail-mark" aria-hidden="true"><Icon name={ended ? 'check' : 'list'} /></span><span className="trail-title">{ended ? '结果' : '现在'}</span>
      </button>
    </nav>}
    <div className="task-main">
    {node && <ThreadBody><h3 className="handback-lead">{clean(node.title)}</h3><NodeDetail key={node.id} node={node} {...trail} /></ThreadBody>}
    <div className="thread-body" hidden={node !== undefined} ref={bodyRef} onClickCapture={() => { atEnd.current = false; }}
      onScroll={event => { const body = event.currentTarget; if (body.scrollTop === lastTop.current) return; const up = body.scrollTop < lastTop.current; lastTop.current = body.scrollTop; atEnd.current = !ended && nextPinned(atEnd.current, up, body.scrollHeight - body.scrollTop - body.clientHeight, END_SLACK); }}
      // 滚动事件下一帧才到，中间工人又吐一段就先被拉回底了：滚轮往上当场松开。
      onWheel={event => { if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) atEnd.current = false; }}>
      {goal && <Goal long={goal.length > GOAL_LONG}>{markSegments(goal, marks).map((part, index) => part.mark ? <mark key={index} title="元替你定的">{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}{extra.map(m => <Fragment key={m}>；<mark title="元替你定的">{m}</mark></Fragment>)}</Goal>}
      {blocks.map(block => {
        // 放大时过程在左边那栏。
        if (block.kind === 'trail') return big ? null : <Trail key={`t${block.id}`} nodes={block.nodes} past={block.past} running={isLive(block)} {...trail} />;
        if (block.kind === 'report') return <Report key={`r${block.id}`} report={block.report} by={workerLabel(saidBy(block.at))} clean={clean} />;
        const { line } = block;
        return 'handover' in line
        ? <Handover key={`h${line.handover.from}`} h={line.handover} label={workerLabel} onTask={onTask} />
        : 'delegation' in line
        ? <DelegationCard key={`d${line.delegation.id}`} d={line.delegation} title={task.title} busy={busy}
          onOverturn={() => act(async () => {
            const result = await command(read, `/api/tasks/${task.id}/delegations/${line.delegation.id}/overturn`, {}) as { text?: string };
            setNotice(result.text ?? '推翻已记下');
          })} />
        : <div className="said steer" key={`s${line.steer.id}`} data-steer-status={line.steer.status}>
          {line.steer.attachments && <SentFiles files={line.steer.attachments} read={read} openId={previewId} onOpen={onOpenFile} />}
          {line.steer.text !== '' && <p className="said-bubble steer-bubble">{taskText(line.steer.text, task.title)}</p>}
          <p className="steer-label">{steerLabel(line.steer)}</p>
        </div>;
      })}
      {items.map(item => <InboxCard key={item.id} item={item} read={read} changed={changed} bare workerLabel={workerLabel} />)}
      {control?.id === 'resume' && <section className="held" aria-label={statusText}>
        <Icon name="pause" /><p>{task.waiting_on === 'paused' ? '已暂停，进度已保留' : statusText}</p>
        <button type="button" className="btn btn-primary btn-pill" disabled={busy} onClick={() => void act(async () => { await control.run?.(); })}>继续</button>
      </section>}
      {notice && <p className="card-note" role="status">{notice}</p>}
      {task.taken_over_by && <div className="handover" role="separator" data-handover={task.id}>
        <span>{workerLabel(task.worker)} 未完成</span><span aria-hidden="true">→</span>
        {onTask ? <button type="button" className="link-btn" onClick={() => onTask(task.taken_over_by?.id ?? '')}>{workerLabel(task.taken_over_by.worker)} 接手</button> : <span>{workerLabel(task.taken_over_by.worker)} 接手</span>}
      </div>}
      {ended && task.controls?.includes('switch') && <TakeoverCard task={task} read={read} label={workerLabel} onTask={onTask} />}
      {ended && card && <TaskFiles taskId={task.id} docs={card.plain?.docs ?? []} folder={card.folder} count={card.plain ? card.plain.artifacts.length : null} read={read} openId={previewId} onOpen={onOpenFile} />}
      {ended && card?.plain && <DeliveryChecks checks={card.plain.checks} />}
      {ended && card?.plain && <DeliveryNotes notes={card.judge} />}
      {ended && !card?.plain && <ResultCard card={card} review={review} />}
      {!card?.plain && <div className="artifact">
        <button type="button" className="artifact-main" aria-expanded={showChanges} disabled={busy && !showChanges} onClick={() => void toggleChanges()}>
          <span className="artifact-icon"><Icon name="file" /></span>
          <span className="artifact-text">改动{summary && ` · ${summary}`}</span>
          <Icon name="chevron" />
        </button>
        {ended && !discarded && (confirming
          ? <p className="confirm-inline artifact-confirm" role="alert">丢弃这个分支？<button type="button" className="link-btn link-danger" disabled={busy} onClick={() => { setConfirming(false); void act(() => privilegedCommand(read, 'discard_branch', task.id, `/api/privileged/tasks/${task.id}/discard-branch`)); }}>丢弃</button><button type="button" className="link-btn" onClick={() => setConfirming(false)}>取消</button></p>
          : <button type="button" className="link-btn artifact-discard" disabled={busy} onClick={() => setConfirming(true)}>丢弃分支</button>)}
        {ended && discarded && <p className="card-note">分支已丢弃</p>}
      </div>}
      {showChanges && changes && <DiffView changes={changes} />}
      {ended && (task.accepted_at || rate) && <div className="thread-end">
        {task.accepted_at && <span role="status">已完成 · {formatThreadTime(task.accepted_at)}</span>}
        {rate}
      </div>}
    </div>
    {error && <p className="form-error thread-error" role="alert">{error}</p>}
    {(!ended || onSay) && <TooLong className="thread-error" over={over} />}
    {(!ended || onSay) && <form className="bar thread-input" data-drop={drop.over ? '' : undefined} onSubmit={submit}>
      <FileChips files={attached.files} folders={[]} onRemove={attached.remove} onRemoveFolder={() => undefined} />
      <AttachButton onFiles={files => void attached.add(files)} />
      <input ref={inputRef} className="bar-input" aria-label={place} placeholder={place} value={text} onChange={event => setText(event.target.value)} disabled={busy}
        onPaste={event => { const pasted = pastedFiles(event); if (pasted.length === 0) return; event.preventDefault(); void attached.add(pasted); }} />
      {filled && <button className="bar-go" type="submit" aria-label="发送" title="发送" disabled={busy || over > 0}><Icon name="send" /></button>}
    </form>}
    </div>
    </div>
  </section>);
}
