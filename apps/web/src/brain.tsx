// 前台大脑：设置 → 模型页（分工、提供方、最近换过）和 CLI 要权限时的审批卡。
// 能连什么、能选什么全听 core 的 /api/brain：本机有哪些 agent、各走哪条连接、有哪些模型和档位，前端不自己编。看板连上 SSE 时和别的快照一起拉。
import { useCallback, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { AgentInput, BrainId, BrainLoginResponse, BrainModelError, BrainModelPrefs, BrainModelView, BrainPick, BrainResponse, BrainView, CustomModelInput, IntentInput, LinkMode, RegistryResponse } from '@yuan/shared';
import { VIA_LABELS } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { ProvidersGroup } from './providers.tsx';
import { UNCONFIRMED } from './settings/use-settings.ts';
import { formatThreadTime } from './thread-state.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
/** 正在批或拒的权限卡：回来之前再点（连点、先批后拒）不发第二次。卡号全局唯一，放模块里不用多一个 hook。 */
const deciding = new Set<string>();

export type Brain = {
  data: BrainResponse | null;
  /** 最近一次即点即存写操作（换大脑顺序、挑模型、换连接方式等）失败时的原因；成功或换页后清空。 */
  error: string | null;
  /** 首次或手动拉取 /api/brain 是否进行中。 */
  loading: boolean;
  /** 最近一次拉取 /api/brain 失败的原因；拉通后清空。 */
  loadError: string | null;
  clearError: () => void;
  refresh: () => void;
  /** 这家的默认：当工人、当大脑都用。 */
  pick: (id: BrainId, pick: BrainPick) => void;
  /** 这家当大脑时专门用的；清掉就跟默认走。 */
  brainPick: (id: BrainId, pick: BrainPick) => void;
  clearBrainPick: (id: BrainId) => void;
  /** 主人挑来当大脑的几家和先后，整份换掉。 */
  setChain: (chain: BrainId[]) => void;
  decide: (id: string, decision: 'approve' | 'always' | 'reject') => void;
  login: (id: BrainId, methodId?: string) => Promise<LoginResult>;
  /** 重新扫一遍本机，把连着的几家再问一遍（主人在终端里装好、登好以后点）。 */
  detect: () => Promise<void>;
  refreshClaude: () => Promise<string | null>;
  /** 把本机扫到的一家连上（排到次序最后）；连不上回那句原因。 */
  connect: (id: BrainId) => Promise<string | null>;
  /** 扫到的几家一次连上；连不上的留在 found 里。 */
  connectAll: (ids: BrainId[]) => Promise<string | null>;
  /** 从次序里拿掉一家；本机 agent 的进程一起关。core 不肯（比如它手上还有活）时回那句原因。 */
  disconnect: (id: BrainId) => Promise<string | null>;
  /** 两条连接都有的那家走哪条。 */
  link: (id: BrainId, mode: LinkMode) => void;
  /** 加（id 为 null）或改一个自己的模型；core 先真连一次，没过就把那句原因交回来，过了回 null。 */
  saveModel: (id: BrainId | null, input: CustomModelInput) => Promise<string | null>;
  removeModel: (id: BrainId) => Promise<string | null>;
  /** 接上或改判断意图用的 Jev；core 先试一次，没过回那句原因。 */
  saveIntent: (input: IntentInput) => Promise<string | null>;
  removeIntent: () => Promise<string | null>;
  /** 整理记忆换成哪家；pick 是订阅 CLI 点的型号档位，不给就跟那家的默认。 */
  consolidate: (id: BrainId, pick?: BrainPick) => void;
  /** 系统回复换成哪家；id 为 null 回到默认（当前大脑模型的 medium 档）。 */
  notice: (id: BrainId | null, pick?: BrainPick) => void;
  /** 已经删掉的模型没有名字。 */
  label: (id: BrainId) => string | null;
  /** 停用或启用一家；core 不肯（比如它手上还有活）时回那句原因。 */
  enable: (id: BrainId, on: boolean) => Promise<string | null>;
  /** 改显示名；空串回到它本来的名字。 */
  rename: (id: BrainId, label: string) => Promise<string | null>;
  /** 这家型号的停用、常用、先后，整份换。 */
  modelPrefs: (id: BrainId, prefs: BrainModelPrefs) => Promise<string | null>;
  /** 加一条本机 ACP 命令；成了回新那家的 id。 */
  addAgent: (input: AgentInput) => Promise<Added>;
  editAgent: (id: BrainId, input: AgentInput) => Promise<string | null>;
  /** ACP 登记处：哪几家能加。 */
  registry: () => Promise<RegistryResponse | null>;
  /** 从登记处加一家，已经加过的是更新到最新；成了回新那家的 id（更新时是 null）。 */
  addRegistry: (id: string) => Promise<Added>;
};
export type Added = { id: BrainId | null } | { error: string };
export type LoginResult = { ok?: true; pending?: true; error?: string };

/** 先把型号偏好摆成提交的样子：拖完、点完当场就是新样子，不等 core 回来。 */
function arrange(models: BrainModelView[], prefs: BrainModelPrefs): BrainModelView[] {
  const rank = (id: string) => { const i = prefs.order.indexOf(id); return i < 0 ? prefs.order.length : i; };
  return [...models].sort((a, b) => rank(a.id) - rank(b.id)).map(m => {
    const next = { ...m };
    delete next.off; delete next.starred;
    if (prefs.off.includes(m.id)) next.off = true;
    if (prefs.starred.includes(m.id)) next.starred = true;
    return next;
  });
}

export function useBrain(read: Read): Brain {
  const [data, setData] = useState<BrainResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  // 加完要跳进新那家的页、乐观写失败时要回滚：ref 始终指着最近一次落下的快照，seq 防止晚到的旧请求盖掉新操作。
  const latest = useRef(data);
  latest.current = data;
  const seq = useRef(0);
  const loadSeq = useRef(0);
  const apply = (next: BrainResponse | null) => {
    latest.current = next; setData(next);
    if (next !== null) { setLoading(false); setLoadError(null); }
  };
  const refresh = useCallback(() => {
    const mySeq = ++loadSeq.current;
    setLoading(true);
    setLoadError(null);
    void read('/api/brain').then(async r => {
      if (loadSeq.current !== mySeq) return;
      if (!r.ok) {
        const why = await r.json().then((b: BrainModelError) => b.error).catch(() => `读取失败（${r.status}）`);
        setLoading(false);
        setLoadError(why);
        return;
      }
      const next = await r.json() as BrainResponse;
      latest.current = next; setData(next); setLoading(false); setLoadError(null);
    }, () => {
      if (loadSeq.current !== mySeq) return;
      setLoading(false);
      setLoadError(UNCONFIRMED);
    });
  }, [read]);
  const mutate = (path: string, body: unknown, optimistic?: (d: BrainResponse) => BrainResponse, method: 'PUT' | 'DELETE' = 'PUT') => {
    const id = ++seq.current;
    const prev = latest.current;
    setError(null);
    if (prev && optimistic) apply(optimistic(prev));
    void read(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => {
      if (r.ok) {
        const next = await r.json() as BrainResponse;
        if (seq.current === id) { apply(next); setError(null); }
        return;
      }
      const why = await r.json().then((b: BrainModelError) => b.error).catch(() => UNCONFIRMED);
      if (seq.current === id) { if (prev) apply(prev); setError(why); }
      refresh();
    }, () => {
      if (seq.current === id) { if (prev) apply(prev); setError(UNCONFIRMED); }
    });
  };
  const send = async (path: string, method: string, body: unknown = {}): Promise<string | null> => {
    const r = await read(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    if (r === null) return UNCONFIRMED;
    if (!r.ok) return (await r.json() as BrainModelError).error;
    apply(await r.json() as BrainResponse);
    setError(null);
    return null;
  };
  const add = async (path: string, body: unknown = {}): Promise<Added> => {
    const before = new Set(latest.current?.brains.map(b => b.id));
    const r = await read(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    if (r === null) return { error: UNCONFIRMED };
    if (!r.ok) return { error: (await r.json() as BrainModelError).error };
    const next = await r.json() as BrainResponse;
    apply(next);
    setError(null);
    return { id: next.brains.find(b => !before.has(b.id))?.id ?? null };
  };
  const registry = useCallback(async () => { const r = await read('/api/brain/registry'); return r.ok ? await r.json() as RegistryResponse : null; }, [read]);
  const patchBrain = (id: BrainId, edit: (b: BrainView) => BrainView) => (d: BrainResponse): BrainResponse => ({
    ...d, brains: d.brains.map(b => b.id === id ? edit(b) : b),
  });
  return {
    data, error, loading, loadError, clearError, refresh,
    refreshClaude: () => send('/api/brain/claude/models/refresh', 'POST'),
    detect: async () => { await send('/api/brain/detect', 'POST'); },
    connect: id => send(`/api/brain/agents/${id}/connect`, 'POST'),
    connectAll: ids => send('/api/brain/agents/connect', 'POST', { ids }),
    disconnect: id => send(`/api/brain/agents/${id}`, 'DELETE'),
    link: (id, mode) => mutate(`/api/brain/${id}/link`, { mode }, patchBrain(id, b => b.link ? { ...b, link: { ...b.link, mode } } : b)),
    saveModel: (id, input) => id === null ? send('/api/brain/models', 'POST', input) : send(`/api/brain/models/${id}`, 'PUT', input),
    removeModel: id => send(`/api/brain/models/${id}`, 'DELETE'),
    saveIntent: input => send('/api/brain/intent', 'PUT', input),
    removeIntent: () => send('/api/brain/intent', 'DELETE'),
    consolidate: (id, pick) => mutate('/api/brain/consolidate', { id, ...pick }, d => ({
      ...d, background: { ...d.background, consolidate: { ...d.background.consolidate, value: id, ...(pick && { pick }) } },
    })),
    notice: (id, pick) => mutate('/api/brain/notice', id === null ? { id: null } : { id, ...pick }, d => ({
      ...d, background: { ...d.background, notice: { ...d.background.notice, custom: id !== null, ...(id !== null && { value: id }), ...(pick && { pick }) } },
    })),
    pick: (id, pick) => mutate(`/api/brain/${id}/pick`, pick, patchBrain(id, b => ({ ...b, pick }))),
    brainPick: (id, pick) => mutate(`/api/brain/${id}/brain-pick`, pick, patchBrain(id, b => ({ ...b, brain_pick: pick }))),
    clearBrainPick: id => mutate(`/api/brain/${id}/brain-pick`, {}, patchBrain(id, b => { const next = { ...b }; delete next.brain_pick; return next; }), 'DELETE'),
    // 先按拖完的样子摆好再告诉 core，行不会弹回去再跳过来；失败或断线立刻回滚并报错。
    setChain: chain => mutate('/api/brain/chain', { chain }, d => ({ ...d, chain })),
    decide: (id, decision) => {
      if (deciding.has(id)) return;
      deciding.add(id);
      const done = () => { deciding.delete(id); refresh(); };
      void read(`/api/brain/permits/${id}/${decision}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(done, done);
    },
    login: async (id, methodId) => {
      // 无 methodId（如 Codex）先同步开空标签再拿授权页地址，免得被浏览器当弹窗拦；带 methodId 的 ACP authenticate 由 agent 自己跑，不开空标签。
      const tab = methodId === undefined ? window.open('', '_blank') : null;
      const body = methodId === undefined ? '{}' : JSON.stringify({ methodId });
      const r = await read(`/api/brain/${id}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => null);
      if (r === null) { tab?.close(); return { error: UNCONFIRMED }; }
      if (!r.ok) { tab?.close(); const e = await r.json().catch(() => null) as BrainModelError | null; return { error: e?.error || '登录失败' }; }
      const res = await r.json() as BrainLoginResponse;
      if (res.url) {
        // Mac 壳不给空标签（tab 是 null），拿到地址再开，壳把它交给默认浏览器。
        if (!tab) { window.open(res.url, '_blank', 'noopener'); return { pending: true }; }
        tab.opener = null;
        tab.location.href = res.url;
        return { pending: true };
      }
      tab?.close();
      if (res.ok) refresh();
      return res.pending ? { pending: true } : { ok: true };
    },
    label: id => data?.brains.find(b => b.id === id)?.label ?? null,
    enable: (id, on) => send(`/api/brain/${id}/enabled`, 'PUT', { on }),
    rename: (id, label) => send(`/api/brain/${id}/label`, 'PUT', { label }),
    modelPrefs: async (id, prefs) => {
      const op = ++seq.current;
      const prev = latest.current;
      if (prev) apply(patchBrain(id, b => ({ ...b, models: arrange(b.models, prefs) }))(prev));
      const why = await send(`/api/brain/${id}/models`, 'PUT', prefs);
      if (why !== null) {
        if (seq.current === op && prev) apply(prev);
        refresh();
      }
      return why;
    },
    addAgent: input => add('/api/brain/agents', input),
    editAgent: (id, input) => send(`/api/brain/agents/${id}`, 'PUT', input),
    registry,
    addRegistry: id => add(`/api/brain/registry/${id}/add`),
  };
}

/** 连着、没停用的几家：能挑来当大脑的就这些。 */
export function enabledIds(data: BrainResponse): BrainId[] {
  return data.order.filter(id => !data.brains.find(b => b.id === id)?.off);
}

/** 拖一行换次序。按下后竖着挪过几像素才算拖，没挪就是点；行等高，落点只用位移算。 */
export function useDragOrder<T extends string>(order: T[], commit: (next: T[]) => void) {
  type Drag = { id: T; from: number; to: number; dy: number; h: number };
  const [drag, setDrag] = useState<Drag | null>(null);
  // 拖完松手那一下浏览器还会补一个 click：吞掉，不然会顺手点进那一行。
  const dragged = useRef(false);
  const moved = (from: number, to: number) => { const next = [...order]; const [id] = next.splice(from, 1); if (id !== undefined) next.splice(to, 0, id); return next; };
  return {
    active: drag !== null,
    row: (id: T, index: number) => ({
      'data-dragging': drag?.id === id ? '' : undefined,
      style: (drag === null ? undefined
        : drag.id === id ? { transform: `translateY(${drag.dy}px)` }
        : drag.from < index && index <= drag.to ? { transform: `translateY(${-drag.h}px)` }
        : drag.to <= index && index < drag.from ? { transform: `translateY(${drag.h}px)` } : undefined) as CSSProperties | undefined,
      onPointerDown: (event: ReactPointerEvent<HTMLLIElement>) => {
        if (event.button !== 0 || order.length < 2) return;
        dragged.current = false;
        const y = event.clientY; const h = event.currentTarget.offsetHeight;
        const top = -index * h; const bottom = (order.length - 1 - index) * h;
        // 移动和松手听整个窗口：指针甩得快会一步跨出这一行，松手也可能紧跟着最后一下移动、还没等到重画。
        let live: Drag | null = null;
        const move = (e: PointerEvent) => {
          const dy = e.clientY - y;
          if (live === null && Math.abs(dy) < 5) return;
          const within = Math.min(Math.max(dy, top), bottom);
          live = { id, from: index, to: index + Math.round(within / h), dy: within, h };
          setDrag(live);
        };
        const end = () => {
          window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end);
          setDrag(null);
          if (live === null) return;
          dragged.current = true;
          if (live.to !== live.from) commit(moved(live.from, live.to));
        };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
      },
      onClickCapture: (event: MouseEvent) => { if (dragged.current) { dragged.current = false; event.preventDefault(); event.stopPropagation(); } },
      // 键盘：Alt 加上下键挪一格。
      onKeyDown: (event: KeyboardEvent) => {
        const step = !event.altKey ? 0 : event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        const to = index + step;
        if (step === 0 || to < 0 || to >= order.length) return;
        event.preventDefault();
        commit(moved(index, to));
      },
    }),
  };
}

/** 设置 → 模型：分工（大脑、意图、整理记忆各用谁）、提供方、最近换过。点一行推进它自己的页，页名交给 onModel。 */
export function ModelsPage({ brain, onModel }: { brain: Brain; onModel: (page: string) => void }) {
  const data = brain.data;
  if (!data) {
    return <div className="set-empty prov-state" role={brain.loadError ? 'alert' : 'status'}>
      <p>{brain.loadError ? `读取模型列表失败：${brain.loadError}` : '正在读取模型…'}</p>
      {brain.loadError && <button type="button" className="btn btn-soft" onClick={brain.refresh}>重试</button>}
    </div>;
  }
  return <div className="ws-groups">
    <Duties data={data} onModel={onModel} />
    <ProvidersGroup brain={brain} data={data} onModel={onModel} />
    {data.switches.length > 0 && <section className="ws-group" aria-label="最近换过">
      <h3 className="ws-group-title">最近换过</h3>
      <dl className="info">
        {data.switches.slice(0, 5).map(s => <div key={`${s.at}-${s.channel}`} className="info-row" title={s.reason}>
          <dt><time dateTime={s.at}>{formatThreadTime(s.at)}</time> · {VIA_LABELS[s.channel]}</dt>
          <dd>{brain.label(s.from) ?? s.from} → {brain.label(s.to) ?? s.to}</dd>
        </div>)}
      </dl>
    </section>}
  </div>;
}

/** 分工里的几件事：键是推进去的页名。 */
export const DUTIES = { 'brain-order': '大脑', intent: '意图', consolidate: '整理记忆', notice: '系统回复' };

/** 分工：三件事各用谁。能换的整行是按钮，推进它自己的页；只有一个可选的是一行字。 */
function Duties({ data, onModel }: { data: BrainResponse; onModel: (page: string) => void }) {
  const first = data.brains.find(b => b.id === data.chain[0]);
  const using = first && (first.brain_pick ?? first.pick);
  const pick = first?.models.find(m => m.id === using?.model);
  const { intent, consolidate, notice } = data.background;
  const cliModel = data.brains.find(b => b.id === consolidate.value)?.models.find(m => m.id === consolidate.pick?.model);
  const noticeModel = data.brains.find(b => b.id === notice.value)?.models.find(m => m.id === notice.pick?.model);
  return <section className="ws-group" aria-label="分工">
    <h3 className="ws-group-title">分工</h3>
    <ul className="info brain-list">
      {first
        ? <Duty duty="brain-order" page tone={first.unavailable ? 'warn' : undefined} onModel={onModel}>
          {[first.label, first.unavailable?.reason ?? pick?.label, !first.unavailable && using?.effort].filter(Boolean).join(' · ')}
        </Duty>
        : enabledIds(data).length > 0 ? <Duty duty="brain-order" page tone="no" onModel={onModel}>未设置</Duty>
        : <Duty duty="brain-order" page={false} tone="no" onModel={onModel}>没连</Duty>}
      <Duty duty="intent" page tone={intent ? undefined : 'no'} onModel={onModel}>{intent?.model ?? '未设置'}</Duty>
      {consolidate.options.length > 0 && <Duty duty="consolidate" page={consolidate.options.length >= 2 || consolidate.pick !== null} onModel={onModel}>
        {[consolidate.options.find(o => o.id === consolidate.value)?.label, cliModel?.label ?? consolidate.pick?.model, consolidate.pick?.effort].filter(Boolean).join(' · ')}
      </Duty>}
      {notice.options.length > 0 && <Duty duty="notice" page={notice.options.length >= 2 || notice.pick !== null || notice.custom} onModel={onModel}>
        {[notice.custom ? null : '默认', notice.options.find(o => o.id === notice.value)?.label, noticeModel?.label ?? notice.pick?.model, notice.pick?.effort].filter(Boolean).join(' · ')}
      </Duty>}
    </ul>
  </section>;
}

/** page：推得进去才是按钮，不然是一行字。 */
function Duty({ duty, page, tone, onModel, children }: { duty: keyof typeof DUTIES; page: boolean; tone?: 'warn' | 'no'; onModel: (page: string) => void; children: ReactNode }) {
  const name = DUTIES[duty];
  const body = <><span className="brain-name">{name}</span><span className="brain-duty" data-tone={tone}>{children}</span></>;
  return <li className="brain-row" data-duty={name} data-setting={duty}>
    {!page ? <span className="brain-main">{body}</span>
      : <button type="button" className="brain-main" data-page={`model-${duty}`} onClick={() => onModel(duty)}>{body}<Icon name="chevron" /></button>}
  </li>;
}

/** 一家大脑那一行的字：序号（悬停变成拖的把手）、家、用的模型和档位（或者为什么用不了）、倒下的原因、走哪条连接。
 *  pick 默认是这家的默认；大脑页传它当大脑实际用的。 */
export function BrainLine({ view: b, index, pick = b.pick }: { view: BrainView; index?: number; pick?: BrainPick }) {
  const model = b.models.find(m => m.id === pick?.model);
  const via = b.kind === 'api' ? 'API' : b.connection?.label;
  return <>
    {index !== undefined && <span className="brain-index"><span>{index + 1}</span><Icon name="grip" /></span>}
    <span className="brain-name">{b.label}</span>
    {b.unavailable ? <span className="brain-warn">{b.unavailable.reason}</span>
      : <span className="brain-pick">{model?.label}{pick?.effort && ` · ${pick.effort}`}</span>}
    {b.down && <span className="brain-warn">{b.down}</span>}
    {via && <span className="brain-via">{via}</span>}
  </>;
}

/** 前台或工人要跑命令、改文件时的卡；批了才放，不理五分钟按不放。工人的写明是哪个任务，点了去那个任务。 */
export function PermitCards({ brain, onTask }: { brain: Brain; onTask: (id: string) => void }) {
  const permits = brain.data?.permits ?? [];
  if (!permits.length) return null;
  return <div className="permit-cards">
    {permits.map(p => <div key={p.id} className="permit" role="alert" aria-label={`${p.task ? `「${p.task.title}」：` : ''}${brain.label(p.brain) ?? p.brain}要${p.verb}`}>
      <p className="permit-head" data-task={p.task ? '' : undefined}>
        {p.task && <button type="button" className="link-btn permit-task" onClick={() => onTask(p.task?.id ?? '')}>{p.task.title}</button>}
        <span>{brain.label(p.brain) ?? p.brain} 要{p.verb}</span>{p.channel !== 'web' && <span className="permit-via">{VIA_LABELS[p.channel]}</span>}
      </p>
      <code className="permit-detail">{p.detail}</code>
      {p.shot && <div className="permit-shot" style={{ '--x': `${p.shot.x}%`, '--y': `${p.shot.y}%` } as CSSProperties}>
        <img src={`/api/brain/permits/${p.id}/shot`} alt="要操作的窗口" />
        {p.shot.x !== undefined && <i />}
      </div>}
      <div className="permit-actions">
        <button type="button" className="btn" onClick={() => brain.decide(p.id, 'reject')}>拒</button>
        {p.always && <button type="button" className="btn" onClick={() => brain.decide(p.id, 'always')}>{p.always}</button>}
        <button type="button" className="btn btn-primary" onClick={() => brain.decide(p.id, 'approve')}>批</button>
      </div>
    </div>)}
  </div>;
}
