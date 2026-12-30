import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { type FilesResponse, type OutputFile, type PlanStepView, type PlanView } from '@yuan/shared';
import { getJson } from './get-json.ts';
import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import { isRelay, RelayLog } from './relay.tsx';
import { StatusMark } from './status-mark.tsx';
import { command, type BoardRead } from './task-thread.tsx';
import { ThreadBody } from './thread-body.tsx';
import { formatThreadTime } from './thread-state.ts';
import { TooLong, overAbout } from './too-long.tsx';
import { judgingWord, type Mark } from './ui-state.ts';
import type { WorkerLabel } from './workers.ts';

export const STEP_WORDS: Record<Exclude<PlanStepView['status'], 'judging'>, string> = { pending: '未开始', running: '进行中', passed: '完成', stopped: '已停止', dropped: '已取消' };

/** 计划走到第几步：不做了的那几步不算进总数。 */
export function planCount(plan: PlanView): { done: number; total: number } {
  const steps = plan.steps.filter(s => s.status !== 'dropped');
  return { done: steps.filter(s => s.status === 'passed').length, total: steps.length };
}

/** 任务在计划里是第几步（从 1 数）。 */
export const stepNumber = (plan: PlanView, ticket: string) => plan.steps.findIndex(s => s.ticket_id === ticket) + 1;

/** 停掉整份清单：先领一次性令牌再停。 */
export async function cancelPlan(read: BoardRead, id: string): Promise<void> {
  const { nonce } = await command(read, `/api/privileged/plans/${id}/nonce`, {}) as { nonce: string };
  await command(read, `/api/privileged/plans/${id}/cancel`, { nonce, confirm_method: 'session_nonce' });
}

const STEP_MARKS: Record<PlanStepView['status'], Mark> = { pending: 'todo', running: 'run', judging: 'run', passed: 'ok', stopped: 'paused', dropped: 'drop' };

// 接力群的 RelayLog 要管贴底，自己给这一框接了 useHoldPlace，这里不能再挂一份。
const RelayBody = ({ children }: { children: ReactNode }) => <div className="thread-body">{children}</div>;

/** 计划详情：总进度、步骤时间线、用到的工人、产出；没结束能取消（特权两步）；底下跟元说，带着这份清单，改步骤、接着跑、转给在做的工人都由元办。 */
export function PlanPage({ plan, name, read, onBack, onTask, onFile, onSay, workerLabel }: {
  plan: PlanView; name: string; read: BoardRead; onBack: () => void; onTask: (id: string) => void; onFile: (id: string) => void; onSay: (text: string) => void; workerLabel: WorkerLabel;
}) {
  const [text, setText] = useState('');
  const over = overAbout('plan', plan.title, text.trim());
  const say = (event: FormEvent) => { event.preventDefault(); const value = text.trim(); if (!value || over > 0) return; onSay(value); setText(''); };
  const [files, setFiles] = useState<OutputFile[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const tickets = plan.steps.flatMap(s => s.ticket_id ?? []);
  // 工人的产出按票找，专岗的按交接单里写的路径找；又交了一份、或哪一步换了状态（工人刚交活）就重取。
  const wantKey = [...tickets, ...plan.steps.flatMap(s => s.hand?.outputs.map(o => o.path) ?? [])].join('\n');
  const stages = plan.steps.map(s => s.status).join();
  useEffect(() => {
    void getJson<FilesResponse>(read, '/api/files').then(got => { if (got.ok) setFiles(got.value.files.filter(f => wantKey.split('\n').includes(f.ticket_id ?? '-') || wantKey.split('\n').includes(f.path))); });
  }, [read, wantKey, stages]);
  const count = planCount(plan);
  // 第 1 版是最初那份，不算修订。
  const revisions = plan.revisions.filter(r => r.rev > 1);
  const workers = [...new Set(plan.steps.flatMap(s => s.worker ?? []))];
  const doing = (name: string) => plan.steps.find(s => s.worker === name && (s.status === 'running' || s.status === 'judging'))?.title ?? null;
  const cancel = () => {
    if (!confirm) { setConfirm(true); return; }
    setError('');
    void cancelPlan(read, plan.id).then(() => setConfirm(false), (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); setConfirm(false); });
  };
  const Body = isRelay(plan) ? RelayBody : ThreadBody;
  return <section className="thread plan-page" aria-label={plan.title}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回任务列表" title="返回任务列表" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">{plan.title}</span></h2></div>
    </header>
    <Body>
      <div className="plan-total">
        <span className="progress-bar" aria-hidden="true"><span style={{ '--done': count.done / Math.max(count.total, 1) } as CSSProperties} /></span>
        <span className="progress-count">{count.done}/{count.total}</span>
      </div>
      {isRelay(plan) ? <RelayLog plan={plan} name={name} files={files} workerLabel={workerLabel} onFile={onFile} onTask={onTask} /> : <section className="ws-group" aria-label="步骤">
        <h3 className="ws-group-title">步骤</h3>
        <ol className="plan-steps">
          {plan.steps.map(s => {
            // 最多两段：谁在做，加一句话；有备注就用备注替掉状态词，状态已经由左边的记号说了；等审核的记号和进行中一样，只能靠字说。
            const sub = [s.worker && workerLabel(s.worker), s.status === 'judging' ? judgingWord(name) : s.note ?? STEP_WORDS[s.status]].filter(Boolean).join(' · ');
            // 做成了或不做了的步骤，「怎样算过」已经没用了。
            const expect = s.status !== 'passed' && s.status !== 'dropped' && s.expect ? s.expect : null;
            const body = <><StatusMark mark={STEP_MARKS[s.status]} /><span className="ws-row-lines">
              <span className="plan-step-head"><span className="ws-row-title">{s.title}</span>{s.redo_of !== null && <span className="plan-tag">重做</span>}</span>
              {s.collaboration && <span className="plan-expect">{s.collaboration.product} → {s.worker ? workerLabel(s.worker) : '开发'} → {s.collaboration.review} · {s.collaboration.phase}</span>}
              <span className="ws-row-sub">{sub}</span>
              {expect && <span className="plan-expect">{expect}</span>}
            </span></>;
            return <li key={s.key} className="plan-step" data-status={s.status}>
              {s.ticket_id !== null
                ? <button type="button" className="ws-row ws-row-two" data-row-task={s.ticket_id} onClick={() => onTask(s.ticket_id as string)}>{body}</button>
                : <div className="ws-row ws-row-two">{body}</div>}
            </li>;
          })}
        </ol>
      </section>}
      {!isRelay(plan) && workers.length > 0 && <section className="ws-group" aria-label="工人">
        <h3 className="ws-group-title">工人</h3>
        <ul>{workers.map(name => <li key={name}>
          <div className="ws-row ws-row-two">
            <Avatar name={name} size="m" />
            <span className="ws-row-lines"><span className="ws-row-title">{workerLabel(name)}</span>{doing(name) && <span className="ws-row-sub">{doing(name)}</span>}</span>
          </div>
        </li>)}</ul>
      </section>}
      {!isRelay(plan) && files.length > 0 && <section className="ws-group" aria-label="产出">
        <h3 className="ws-group-title">产出<span className="ws-count">{files.length}</span></h3>
        <ul>{files.map(f => <li key={f.id}><button type="button" className="ws-row" data-row-file={f.id} onClick={() => onFile(f.id)}><span className="ws-row-title">{f.name}</span></button></li>)}</ul>
      </section>}
      {revisions.length > 0 && <section className="ws-group" aria-label="修订">
        <h3 className="ws-group-title">修订</h3>
        <ul className="plan-revs">{revisions.map(r => <li key={r.rev} className="plan-rev" data-rev={r.rev}>
          <span className="plan-rev-n">第 {r.rev} 版</span>
          {r.reason && <span className="plan-rev-why">{r.reason}</span>}
          <time className="ws-row-meta">{formatThreadTime(r.at)}</time>
        </li>)}</ul>
      </section>}
      {plan.status === 'stopped' && <section className="held" aria-label="清单已停止">
        <Icon name="pause" /><p>已停止，进度已保留</p>
        <button type="button" className="btn btn-primary btn-pill" onClick={() => { setError(''); void command(read, `/api/plans/${plan.id}/resume`, {}).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))); }}>继续</button>
        {error && <p className="form-error" role="alert">{error}</p>}
      </section>}
      {plan.status === 'active' && <div className="plan-cancel">
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="button" className="link-btn" data-danger={confirm ? '' : undefined} onClick={cancel}>{confirm ? '确认停止' : '停止清单'}</button>
      </div>}
    </Body>
    <TooLong className="thread-error" over={over} />
    <form className="bar thread-input" onSubmit={say}>
      <input className="bar-input" aria-label="给元发消息" placeholder="给元发消息" value={text} onChange={event => setText(event.target.value)} />
      {text.trim() !== '' && <button className="bar-go" type="submit" aria-label="发送" title="发送" disabled={over > 0}><Icon name="send" /></button>}
    </form>
  </section>;
}
