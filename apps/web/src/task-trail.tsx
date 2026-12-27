import { useEffect, useState } from 'react';
import type { StepTool, TaskStep, TaskStepResponse, WorkerReport } from '@yuan/shared';
import { Icon, type IconName } from './icon.tsx';
import { lineDiff } from './line-diff.ts';
import { CodeBlock, Markdown } from './markdown.tsx';
import type { TrailNode } from './trail-blocks.ts';
import { elapsed } from './ui-state.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
type Shared = { read: Read; from: string | null; clean: (text: string) => string };
const MARKS: Record<StepTool | 'said', IconName> = { read: 'file', edit: 'pencil', run: 'terminal', search: 'search', web: 'globe', other: 'wrench', said: 'dot' };
// 过程很长时先露出最近这么多站。
const RECENT = 12;
// 按行比是 n×m 的表，太长的两段就不比了，只给新的那份。
const DIFF_MAX = 1500;
// 窄栏里一行标题大约放得下这么多字。
const ONE_LINE = 40;
// 结论比这长就不放那么大。
const LEAD_LONG = 40;

/** 一步的原始内容：点开才去取。命令、文件、改了哪几行、回了什么，有哪样画哪样。 */
function StepBody({ step, read, clean }: { step: TaskStep } & Pick<Shared, 'read' | 'clean'>) {
  const [got, setGot] = useState<TaskStepResponse | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void read(`/api/ui/steps/${step.id}`).then(async response => {
      const value = await response.json() as TaskStepResponse & { error?: string };
      if (live) { if (response.ok) setGot(value); else setError(value.error ?? '读取失败'); }
    });
    return () => { live = false; };
  }, [read, step.id]);
  if (error) return <p className="card-note" role="alert">{error}</p>;
  if (!got) return null;
  const target = got.diffs ? undefined : got.path ?? got.url;
  // 一行写得下的命令，标题就是它，不再写一遍。
  const command = got.command === step.text && step.text.length <= ONE_LINE ? undefined : got.command;
  if (!got.command && !target && !got.diffs && !got.output) return <p className="card-note">没有留下内容</p>;
  return <div className="step-body">
    {command && <CodeBlock text={clean(command)} lang="bash" />}
    {target && <code className="step-target">{clean(target)}</code>}
    {got.diffs?.map(d => <section key={d.path} className="diff diff-file" aria-label={d.path}>
      <p className="diff-name">{clean(d.path)}</p>
      <pre className="diff-lines">{(d.before.split('\n').length + d.after.split('\n').length > DIFF_MAX ? d.after.split('\n').map(text => ({ kind: 'ctx' as const, text })) : lineDiff(d.before, d.after)).map((line, n) => <span key={n} className="diff-line" data-kind={line.kind}>{line.text || ' '}</span>)}</pre>
    </section>)}
    {got.output && <pre className="step-output">{clean(got.output)}{got.cut && '\n…'}</pre>}
  </div>;
}

function StepRow({ step, open, onToggle, ...shared }: { step: TaskStep; open: boolean; onToggle: () => void } & Shared) {
  const at = elapsed(shared.from, step.at);
  return <li className="trail-step" data-failed={step.failed}>
    <button type="button" className="step-row" aria-expanded={open} onClick={onToggle}>
      <span className="step-icon" aria-hidden="true"><Icon name={step.failed ? 'cross' : MARKS[step.tool]} /></span>
      <span className="step-text" data-event-id={step.id} title={open ? undefined : shared.clean(step.text)}>{shared.clean(step.text)}</span>
      {at && <time className="step-time">{at}</time>}
    </button>
    {open && <StepBody step={step} read={shared.read} clean={shared.clean} />}
  </li>;
}

/** 一站的里面：没说完的话，和一步步的工具调用。只有一步的直接摊开。 */
export function NodeDetail({ node, ...shared }: { node: TrailNode } & Shared) {
  const [open, setOpen] = useState<number | null>(node.steps.length === 1 ? (node.steps[0] as TaskStep).id : null);
  return <div className="trail-detail">
    {node.rest && <Markdown text={shared.clean(node.rest)} />}
    {node.steps.length > 0 && <ul className="trail-steps">{node.steps.map(step =>
      <StepRow key={step.id} step={step} open={open === step.id} onToggle={() => setOpen(open === step.id ? null : step.id)} {...shared} />)}</ul>}
  </div>;
}

/** 过程：一条竖线串起一站站，标题是工人自己说要做的事。窄栏里点开就地展开；放大后 onPick 交给右边那栏。 */
export function Trail({ nodes, running, past = false, picked, onPick, ...shared }: {
  nodes: TrailNode[]; running: boolean; past?: boolean; picked?: number | null; onPick?: (node: TrailNode) => void;
} & Shared) {
  const [open, setOpen] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  const [folded, setFolded] = useState(past);
  const last = nodes.at(-1) as TrailNode;
  const took = elapsed(nodes[0]?.at, last.steps.at(-1)?.at ?? last.at);
  const fold = past && <button type="button" className="steps-line trail-fold" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
    <span className="steps-text">过程 · {nodes.length} 步{took && ` · ${took}`}</span>
    <span className="steps-chevron" aria-hidden="true"><Icon name="chevron" /></span>
  </button>;
  if (folded) return <div className="trail-wrap">{fold}</div>;
  const hidden = all || onPick ? 0 : Math.max(0, nodes.length - RECENT);
  return <div className="trail-wrap">
    {fold}
    {hidden > 0 && <button type="button" className="steps-line trail-more" onClick={() => setAll(true)}>前面 {hidden} 步</button>}
    <ol className="trail" aria-label="过程">{nodes.slice(hidden).map(node => {
      const now = running && node === last;
      const more = node.rest !== '' || node.steps.length > 0;
      const on = onPick ? picked === node.id : open === node.id;
      const body = <>
        <span className="trail-mark" aria-hidden="true">{now ? <span className="pulse-ring" /> : <Icon name={node.failed ? 'cross' : MARKS[node.tool]} />}</span>
        <span className="trail-title">{shared.clean(node.title)}</span>
      </>;
      return <li key={node.id} className="trail-node" data-tool={node.tool} data-failed={node.failed || undefined} data-now={now || undefined} data-node={node.id}>
        {/* 只有一句话、里面没东西的站，点了没反应，不做成按钮。 */}
        {more ? <button type="button" className="trail-head" aria-expanded={onPick ? undefined : on} aria-current={onPick && on ? 'true' : undefined}
          onClick={() => { if (onPick) onPick(node); else setOpen(on ? null : node.id); }}>{body}</button>
          : <div className="trail-head">{body}</div>}
        {on && !onPick && <NodeDetail node={node} {...shared} />}
      </li>;
    })}</ol>
  </div>;
}

/** 工人的交代：谁说的一行小字，一句结论放大，其余照 Markdown 排。 */
export function Report({ report, by, clean }: { report: WorkerReport; by: string } & Pick<Shared, 'clean'>) {
  return <article className="handback" aria-label="交代">
    <p className="handback-by">{by} 说</p>
    {report.lead && <h3 className="handback-lead" data-long={report.lead.length > LEAD_LONG || undefined}>{clean(report.lead).replace(/[*`]/g, '')}</h3>}
    {report.body && <Markdown text={clean(report.body)} />}
  </article>;
}
