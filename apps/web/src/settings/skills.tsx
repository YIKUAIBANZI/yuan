// 设置 → 技能：元想学的等你点头（展开看正文）；在用的一行一个，点开看正文和各版本，能退回到某一版、能归档；随元带的只能看，收成一行。
import { useEffect, useState } from 'react';
import type { PendingSkill, SkillCardState, SkillProposal, SkillsResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { lineDiff } from '../line-diff.ts';
import { Markdown } from '../markdown.tsx';
import { formatThreadTime } from '../thread-state.ts';
import { Confirm, Fold, Group, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useSettings, type Read } from './use-settings.ts';

const API = '/api/skills';
const of = (name: string) => `${API}/${encodeURIComponent(name)}`;
type Live = SkillsResponse['live'][number];
type Version = { version: number; reason: string; state: 'proposed' | 'canary' | 'live' | 'retired'; created_at: string };
const STATE_WORDS: Partial<Record<Version['state'], string>> = { live: '使用中', proposed: '提议', canary: '试用' };
const DIFF_MARK = { add: '+', del: '-', ctx: ' ' } as const;
/** 正文前面那块 name、description 已经写在行上了，不再摆一遍。 */
const bodyOf = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n+/, '');
/** 试用期的状态词；转正了就不写。 */
const trialWord = (t: Live['trial']) => t?.status === 'trial' ? `试用 ${t.uses}/3` : null;

/** 等主人定的技能：count 给任务面板「等你」，cards 给对话里那几张卡。stamp 变了重取。 */
export type SkillInbox = { count: number; cards: SkillCardState[] };
export function useSkillInbox(read: Read, stamp: string): SkillInbox {
  const [inbox, setInbox] = useState<SkillInbox>({ count: 0, cards: [] });
  useEffect(() => {
    let live = true;
    // 旧 core 不给 cards。
    void read(API).then(async r => { if (!r.ok || !live) return; const body = await r.json() as Omit<SkillsResponse, 'cards'> & Partial<SkillsResponse>; setInbox({ count: body.pending.length + body.proposals.length, cards: body.cards ?? [] }); });
    return () => { live = false; };
  }, [read, stamp]);
  return inbox;
}

export function SkillsSection({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, reload } = useSettings<SkillsResponse>(ctx.read, API, ctx.stamp);
  const [open, setOpen] = useState<string | null>(null);
  // 没点过的时候：别的都没有就摊开。
  const [unfold, setUnfold] = useState<boolean | null>(null);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  // 技能一动，资料页和元那边都要重读。被拒就什么都不动：行还在，再点一次就是重试。
  const post = async (path: string, body?: unknown) => {
    const r = await ctx.read(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
    if (!r.ok) return false;
    void reload(); ctx.onProfileChanged();
    return true;
  };
  const toggle = (name: string) => setOpen(open === name ? null : name);
  const waiting = data.pending.length + data.proposals.length;
  if (data.live.length === 0 && waiting === 0) return <p className="set-empty">暂无技能</p>;
  const own = data.live.filter(s => !s.builtin), builtin = data.live.filter(s => s.builtin);
  const all = unfold ?? (own.length === 0 && waiting === 0);
  const rows = (list: Live[]) => <ul className="set-rows">
    {list.map(s => <Skill key={s.name} skill={s} ctx={ctx} open={open === s.name} onToggle={() => toggle(s.name)}
      onChanged={() => { void reload(); ctx.onProfileChanged(); }}
      onArchive={() => void post(`${of(s.name)}/archive`).then(ok => { if (ok) setOpen(null); })} />)}
  </ul>;
  return <div className="set-groups">
    {waiting > 0 && <Group title="待确认">
      <ul className="set-rows">
        {data.pending.map(s => <Pending key={s.name} skill={s} open={open === `?${s.name}`} onToggle={() => toggle(`?${s.name}`)}
          onApprove={() => void post(`${API}/pending/${encodeURIComponent(s.name)}/approve`)} onReject={() => void post(`${API}/pending/${encodeURIComponent(s.name)}/reject`)} />)}
        {data.proposals.map(p => <Proposal key={p.learned_id} proposal={p} ctx={ctx} open={open === `#${p.learned_id}`} onToggle={() => toggle(`#${p.learned_id}`)}
          onDone={() => { void reload(); ctx.onProfileChanged(); }} />)}
      </ul>
    </Group>}
    {own.length > 0 && <Group title="已启用">{rows(own)}</Group>}
    {builtin.length > 0 && <Group label="内置">
      <Fold label="内置" value={`${builtin.length} 个`} open={all} onToggle={() => setUnfold(!all)} />
      {all && rows(builtin)}
    </Group>}
  </div>;
}

function Pending({ skill: s, open, onToggle, onApprove, onReject }: { skill: PendingSkill; open: boolean; onToggle: () => void; onApprove: () => void; onReject: () => void }) {
  return <li className="skill-item" data-skill={s.name} data-pending="" data-open={open ? '' : undefined}>
    <div className="skill-row">
      <button type="button" className="skill-main" aria-expanded={open} onClick={onToggle}>
        <span className="skill-text"><span className="skill-title">{s.name}</span><span className="skill-line">{s.description}</span></span>
      </button>
      <span className="skill-acts">
        <button type="button" className="btn btn-soft" onClick={onReject}>忽略</button>
        <button type="button" className="btn btn-primary" onClick={onApprove}>启用</button>
      </span>
      <span className="skill-chev" aria-hidden="true"><Icon name="chevron" /></span>
    </div>
    {open && <div className="skill-body">
      {s.reasons.length > 0 && <ul className="skill-reasons">{s.reasons.map(r => <li key={r}>{r}</li>)}</ul>}
      <div className="skill-doc"><Markdown text={s.body} /></div>
    </div>}
  </li>;
}

/** 元提议改一个技能（点开看改前改后）或归档一个技能（一句话说清，不用点开）。 */
function Proposal({ proposal: p, ctx, open, onToggle, onDone }: { proposal: SkillProposal; ctx: SettingsContext; open: boolean; onToggle: () => void; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const decide = async (verb: 'approve' | 'reject') => {
    const r = await ctx.read(`/api/learned/${p.learned_id}/${verb}`, { method: 'POST', body: '{}' });
    if (!r.ok) { setError((await r.json() as { error: string }).error); return; }
    setError(null); onDone();
  };
  const revise = p.kind === 'revise';
  const text = <span className="skill-text"><span className="skill-title">{p.name}</span><span className="skill-line">{p.line}</span></span>;
  return <li className="skill-item" data-proposal={p.learned_id} data-kind={p.kind} data-open={revise && open ? '' : undefined}>
    <div className="skill-row">
      {revise
        ? <button type="button" className="skill-main" aria-expanded={open} onClick={onToggle}>{text}</button>
        : <div className="skill-main">{text}</div>}
      <span className="skill-acts">
        <button type="button" className="btn btn-soft" onClick={() => void decide('reject')}>{revise ? '保持不变' : '保留'}</button>
        <button type="button" className="btn btn-primary" onClick={() => void decide('approve')}>{revise ? '更新' : '归档'}</button>
      </span>
      {revise && <span className="skill-chev" aria-hidden="true"><Icon name="chevron" /></span>}
    </div>
    {revise && open && <div className="skill-body">
      <div className="diff"><div className="diff-file"><pre className="diff-lines">{lineDiff(p.before ?? '', p.after ?? '').map((line, n) =>
        <span key={n} className="diff-line" data-kind={line.kind}>{DIFF_MARK[line.kind]}{line.text}</span>)}</pre></div></div>
    </div>}
    <Why text={error} />
  </li>;
}

function Skill({ skill: s, ctx, open, onToggle, onChanged, onArchive }: { skill: Live; ctx: SettingsContext; open: boolean; onToggle: () => void; onChanged: () => void; onArchive: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [confirm, setConfirm] = useState<number | 'archive' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const artifact = `skill:${s.name}`;
  const load = () => {
    void ctx.read(of(s.name)).then(async r => { if (r.ok) setText(bodyOf((await r.json() as { text: string }).text)); });
    void ctx.read(`/api/versions?artifact=${encodeURIComponent(artifact)}`).then(async r => { if (r.ok) setVersions((await r.json() as { versions: Version[] }).versions); });
  };
  const toggle = () => {
    if (!open) load();
    setConfirm(null); setError(null); onToggle();
  };
  // 退回是在最新一版后面再起一版，正文和版本都要重取。
  const rollback = async (version: number) => {
    setConfirm(null);
    const r = await ctx.read('/api/versions/rollback', { method: 'POST', body: JSON.stringify({ artifact, version }) });
    if (!r.ok) { setError((await r.json() as { error: string }).error); return; }
    setError(null); load(); onChanged();
  };
  return <li className="skill-item" data-skill={s.name} data-open={open ? '' : undefined}>
    <div className="skill-row">
      <button type="button" className="skill-main" aria-expanded={open} onClick={toggle}>
        <span className="skill-text"><span className="skill-title">{s.name}{s.version !== undefined && <small className="mono">v{s.version}</small>}{trialWord(s.trial) && <small data-trial={s.trial?.status}>{trialWord(s.trial)}</small>}</span><span className="skill-line">{s.description}</span></span>
        {s.used > 0 && <span className="skill-used" title={s.last_used_at ? formatThreadTime(s.last_used_at) : undefined}>已使用 {s.used} 次</span>}
        <span className="skill-chev"><Icon name="chevron" /></span>
      </button>
    </div>
    {open && <div className="skill-body">
      {text !== null && <div className="skill-doc"><Markdown text={text} /></div>}
      {versions.length > 1 && <section className="skill-versions" aria-label="版本">
        <h4 className="skill-versions-title">版本</h4>
        <ul className="set-rows">{versions.map(v => <li key={v.version} className="skill-ver" data-version={v.version} data-state={v.state}>
          <span className="skill-ver-n mono">v{v.version}</span>
          <span className="skill-ver-why">{v.reason}</span>
          {confirm === v.version
            ? <Confirm ask={`退回到 v${v.version}？`} act="退回" label="确认退回" onYes={() => void rollback(v.version)} onNo={() => setConfirm(null)} />
            : <>
              <time className="skill-ver-at" dateTime={v.created_at}>{formatThreadTime(v.created_at)}</time>
              {STATE_WORDS[v.state] && <span className="skill-ver-state">{STATE_WORDS[v.state]}</span>}
              {v.state !== 'live' && <button type="button" className="link-btn" aria-label={`退回到 v${v.version}`} onClick={() => setConfirm(v.version)}>退回</button>}
            </>}
        </li>)}</ul>
        <Why text={error} />
      </section>}
      {!s.builtin && <div className="skill-foot">
        {confirm === 'archive' ? <Confirm ask={`归档 ${s.name}？`} act="归档" label="确认归档" onYes={() => { setConfirm(null); onArchive(); }} onNo={() => setConfirm(null)} />
          : <button type="button" className="link-btn link-danger" onClick={() => setConfirm('archive')}>归档</button>}
      </div>}
    </div>}
  </li>;
}
