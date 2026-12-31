import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IntroResponse, RecentView, RecentsResponse, TasteResponse, TasteView, ThreadView } from '@yuan/shared';
import type { ForgetCounts, ForgetPreview } from '@yuan/shared/forget';
import type { MemoryEntry, MemoryListResponse, MemorySource } from '@yuan/shared/memory';
import { SaveState, type SaveStatus } from './autosave.tsx';
import { ChannelMark } from './channel-mark.tsx';
import { DocPage, useDocTools } from './doc-page.tsx';
import type { DocHandle } from './doc-view.tsx';
import { Icon } from './icon.tsx';
import { hasIntro } from './intro.tsx';
import { getJson } from './get-json.ts';
import { forgetSample } from './format.ts';
import { MemoryUsage, isOver, type MemoryStatusView } from './memory-status.tsx';
import { NotebookRow } from './notebook.tsx';
import { RecentsGroup } from './recents.tsx';
import type { MemFileName } from './route.ts';
import { command } from './task-thread.tsx';
import { TasteGroup } from './taste.tsx';
import { MemoryDoc } from './text-editor.tsx';
import { ThreadBody } from './thread-body.tsx';
import { MAIN_THREAD, formatThreadTime } from './thread-state.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;

const COUNT_NAMES: Record<keyof ForgetCounts, string> = { archive_lines: '原话', memory_items: '记忆', thread_cards: '线索卡', backups: '备份', ledger_rows: '账本', mandates: '任务书', logs: '日志', files: '文件' };
const COUNT_KEYS = Object.keys(COUNT_NAMES) as (keyof ForgetCounts)[];
const WORST: SaveStatus[] = ['failed', 'saving', 'saved'];
const total = (counts: ForgetCounts) => COUNT_KEYS.reduce((sum, key) => sum + counts[key], 0);
/** 要忘的那一行写什么：最先命中的那句原话或那条记忆。 */
const forgetTitle = (p: ForgetPreview) => { const key = COUNT_KEYS.find(k => p.samples[k].length > 0); return key ? forgetSample(key, p.samples[key][0]?.summary ?? '') : ''; };

/** 记忆页：最上面几个入口（随记与待办、读来的、要忘的），下面档案和偏好就是两份能直接写的文档，再往下是元自己攒的近况、口味、线索，页脚是占用。
 *  stamp 变了重读一次（元每说完一轮都可能记了新东西，手改存上了也变）。 */
export function MemoryPage({ read, stamp, introStamp, threads, forgets, onBack, onJump, onForget, onIntro, onSaved }: {
  read: Read; stamp: string; introStamp: string; threads: ThreadView[]; forgets: ForgetPreview[]; onBack: () => void;
  onJump: (eventId: string) => void; onForget: (id: string) => void; onIntro: () => void; onSaved: () => void;
}) {
  const [items, setItems] = useState<ReadonlyMap<string, MemoryEntry>>(new Map());
  const [status, setStatus] = useState<MemoryStatusView | null>(null);
  const [recents, setRecents] = useState<RecentView[]>([]);
  const [taste, setTaste] = useState<TasteView[]>([]);
  const [intro, setIntro] = useState<IntroResponse | null>(null);
  // 撤了一次整理：状态和条目都变了，整页重读。
  const [reloads, setReloads] = useState(0);
  const at = `${stamp}:${reloads}`;
  useEffect(() => {
    let live = true;
    // 每一块各读各的：取不到就不画那一块，不拖累别的。
    const load = <T,>(path: string, set: (body: T) => void) => void getJson<T>(read, path).then(got => { if (got.ok && live) set(got.value); });
    load<MemoryListResponse>('/api/memory/items', body => setItems(new Map([...body.profile, ...body.preferences].map(m => [m.id, m]))));
    load<MemoryStatusView>('/api/memory/status', setStatus);
    load<RecentsResponse>('/api/recents', body => setRecents(body.recents));
    load<TasteResponse>('/api/taste', body => setTaste(body.rules));
    return () => { live = false; };
  }, [read, at]);
  useEffect(() => {
    let live = true;
    void getJson<IntroResponse>(read, '/api/intro').then(got => { if (got.ok && live) setIntro(got.value); });
    return () => { live = false; };
  }, [read, introStamp]);

  const profile = useRef<DocHandle>(null); const preferences = useRef<DocHandle>(null);
  const tools = useDocTools(profile);
  const sources = useMemo(() => new Set([...items.values()].filter(m => m.source).map(m => m.id)), [items]);
  const renderSource = (id: string) => { const source = items.get(id)?.source; return source && <Said source={source} onJump={onJump} />; };
  const [saves, setSaves] = useState<Partial<Record<MemFileName, { status: SaveStatus; retry: () => void }>>>({});
  const onStatus = useCallback((name: MemFileName, status: SaveStatus, retry: () => void) => setSaves(all => ({ ...all, [name]: { status, retry } })), []);
  const save = WORST.flatMap(s => Object.values(saves).find(x => x.status === s) ?? [])[0];
  const doc = { read, stamp: at, tools, sources, renderSource, onSaved, onStatus };

  // 主对话不算线索。
  const jumpable = threads.filter(t => t.first_event_id && t.id !== MAIN_THREAD);
  const over = status !== null && isOver(status);
  const usage = status && <MemoryUsage status={status} read={read} onChanged={() => setReloads(n => n + 1)} />;
  return <DocPage title="记忆" className="memory-page" backLabel="返回资料" onBack={onBack} mode="memory" tools={tools} tail={save && <SaveState status={save.status} onRetry={save.retry} />}>
    <div className="mem" aria-label="记忆">
      {over && usage}
      <ul className="ws-rows mem-links">
        <NotebookRow />
        {intro && hasIntro(intro) && <li><button type="button" className="ws-row" data-page="intro" onClick={onIntro}>
          <Icon name="book" /><span className="ws-row-title">导入信息</span>
          {intro.run?.status === 'running' ? <span className="ws-row-meta"><i className="pulse-ring" aria-hidden="true" />读取中</span> : intro.items.length > 0 && <span className="ws-row-meta">{intro.items.length} 条待确认</span>}
          <span className="mem-go" aria-hidden="true"><Icon name="chevron" /></span>
        </button></li>}
        {forgets.map(p => <li key={p.proposal_id}><button type="button" className="ws-row" data-forget={p.proposal_id} onClick={() => onForget(p.proposal_id)}>
          <Icon name="archive" /><span className="ws-row-title">待删除的记忆：{forgetTitle(p)}</span><span className="ws-row-meta" data-tone="warn">{total(p.counts)} 处</span>
          <span className="mem-go" aria-hidden="true"><Icon name="chevron" /></span>
        </button></li>)}
      </ul>
      <MemoryDoc name="profile.md" handle={profile} {...doc} />
      <MemoryDoc name="preferences.md" handle={preferences} {...doc} />
      {recents.length > 0 && <RecentsGroup recents={recents} read={read} onClosed={id => setRecents(list => list.filter(r => r.id !== id))} />}
      {taste.length > 0 && <TasteGroup rules={taste} read={read} onJump={onJump} onVetoed={id => setTaste(list => list.filter(t => t.id !== id))} />}
      {jumpable.length > 0 && <section className="ws-group" aria-label="线索">
        <h3 className="ws-group-title">线索</h3>
        <nav className="ws-rows" aria-label="线索目录">{jumpable.map(thread => <button key={thread.id} type="button" className="ws-row" aria-label={`跳到线索：${thread.title}`} onClick={() => onJump(thread.first_event_id as string)}>
          <span className="ws-row-title">{thread.title}</span>
        </button>)}</nav>
      </section>}
      {!over && usage}
    </div>
  </DocPage>;
}

/** 一条记忆的出处：他当时说的那句。 */
function Said({ source, onJump }: { source: MemorySource; onJump: (eventId: string) => void }) {
  return <div className="mem-src">
    <p className="mem-quote">{source.text}</p>
    <p className="mem-foot">
      <ChannelMark via={source.via ?? undefined} dir="from" />
      <time>{formatThreadTime(source.occurred_at)}</time>
      <button type="button" className="link-btn" onClick={() => onJump(source.event_id)}>回到原话</button>
    </p>
  </div>;
}

/** 忘掉的预览：每一类会删几处、删的是什么；确认只能在这里点。确认前再问一次，因为找不回来。 */
export function ForgetDetail({ preview, read, onBack, onDone }: { preview: ForgetPreview; read: Read; onBack: () => void; onDone: () => void }) {
  const [open, setOpen] = useState<keyof ForgetCounts | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const kinds = COUNT_KEYS.filter(key => preview.counts[key] > 0);
  const forget = async () => {
    setBusy(true); setError('');
    try {
      const { nonce } = await command(read, '/api/privileged/memory/nonces', { proposal_id: preview.proposal_id }) as { nonce: string };
      await command(read, `/api/privileged/memory/forget/${preview.proposal_id}`, { nonce, confirm_method: 'session_nonce' });
      onDone();
    } catch (e) {
      // 预览之后数据又变了：core 不让按旧预览删，回去重新看。
      const stale = e instanceof Error && (e.message === 'forget_preview_stale' || e.message === 'nonce_invalid');
      setError(stale ? '预览已过期，请返回后重新查看' : '删除未完成，可能已删除一部分，请返回重新查看'); setConfirming(false);
    } finally { setBusy(false); }
  };
  return <section className="thread forget-detail" aria-label="待删除的记忆" data-forget={preview.proposal_id}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回记忆" title="返回记忆" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text">待删除的记忆</span></h2>
        <p className="thread-sub" data-tone="warn">{total(preview.counts)} 处</p>
      </div>
    </header>
    <ThreadBody>
      <section className="result-card" aria-label="范围">
        <div className="facts">{kinds.map(key => <button key={key} type="button" className="fact" data-row={key} aria-expanded={open === key} onClick={() => setOpen(open === key ? null : key)}>
          <span className="fact-label">{COUNT_NAMES[key]}</span>
          <strong className="fact-value">{preview.counts[key]} 处</strong>
        </button>)}</div>
        {open && <ul className="fact-evidence forget-samples" data-row={open}>
          {preview.samples[open].map((sample, n) => <li key={n}>{forgetSample(open, sample.summary)}</li>)}
          {preview.counts[open] > preview.samples[open].length && <li className="card-note">还有 {preview.counts[open] - preview.samples[open].length} 处</li>}
        </ul>}
      </section>
      <p className="card-note">{preview.boundary}</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {confirming
        ? <p className="confirm-inline" role="alert">删除后无法恢复<button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void forget()}>删除</button><button type="button" className="link-btn" disabled={busy} onClick={() => setConfirming(false)}>取消</button></p>
        : <button type="button" className="btn btn-danger btn-block" onClick={() => setConfirming(true)}>删除</button>}
    </ThreadBody>
  </section>;
}
