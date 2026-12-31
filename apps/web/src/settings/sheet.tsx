import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { ArchiveResponse, ChannelView, MachineInfo } from '@yuan/shared';
import { imeKey } from '../ime.ts';
import { getJson } from '../get-json.ts';
import type { useProfile } from '../agent-pane.tsx';
import { DUTIES, type useBrain } from '../brain.tsx';
import { Icon, type IconName } from '../icon.tsx';
import { channelPage } from '../channel-text.ts';
import { useMachine } from '../machine.ts';
import { navigate } from '../nav.ts';
import { Sheet, SheetHead } from '../sheet.tsx';
import { readLocal, writeLocal, type ColorChoice, type ThemeChoice } from '../ui-state.ts';
import { AccessSection, accessItems } from './access.tsx';
import { ArchiveSection } from './archive.tsx';
import { CHANNEL_ITEMS, ChannelPage, ChannelsSection } from './channels.tsx';
import { ConnectorPage } from './connector-page.tsx';
import { ConnectorsSection } from './connectors.tsx';
import { DESKTOP_APIS, DesktopSection, desktopItems } from './desktop.tsx';
import { GeneralSection, generalItems } from './general.tsx';
import { ModelPage, ModelsSection } from './models.tsx';
import { SkillsSection } from './skills.tsx';
import { LIMITS_LABEL } from './usage-limits.tsx';
import { UsageSection, WEEK_LABEL, WeekPage } from './usage.tsx';

type Brain = ReturnType<typeof useBrain>;
const SECTION_KEY = 'yuan.settings';
const FOUND_KEY = 'yuan.settings.found';

/** 各分区拿得到的东西。加分区时往这里加字段，别让分区自己去摸看板的状态。 */
export type SettingsContext = {
  theme: ThemeChoice; setTheme: (theme: ThemeChoice) => void;
  color: ColorChoice; setColor: (color: ColorChoice) => void;
  showBrain: boolean; setShowBrain: (show: boolean) => void;
  showSteps: boolean; setShowSteps: (show: boolean) => void;
  read: (path: string, init?: RequestInit) => Promise<Response>;
  brain: Brain; channels: ChannelView[]; mergeChannel: (view: ChannelView) => void;
  profile: ReturnType<typeof useProfile>; onProfileChanged: () => void;
  /** 设置每被改一次加一：开着的分区据此重拉。 */
  stamp: number;
};
/** 卡里往下推一页、退一页。推的是这个分区自己认得的页名。swap 原地换成另一页，退一下还是回原来那里。land 换掉整摞：只剩那一页（退一下回分区首页），null 直接回首页。under 是退一下会回到的那一页，没有就是分区首页。 */
export type SettingsNav = { under?: string; push: (page: string) => void; swap: (page: string) => void; back: () => void; land: (page: string | null) => void };
/** 搜得到的一条设置：id 是页面上那一处的 data-setting，名字和页面上画的是同一份；page 是它自己有一页的。 */
export type SettingItem = { id: string; label: string; page?: string };
const listed = (names: Record<string, string>): SettingItem[] => Object.entries(names).map(([id, label]) => ({ id, label }));
type FindIn = { channels: ChannelView[]; machine: MachineInfo };
export type Section = {
  id: string; label: string; icon: IconName;
  /** item：从搜索直接落到这一条；那一处平时收着的，分区据此先摊开。 */
  render: (ctx: SettingsContext, nav: SettingsNav, item?: string) => ReactNode;
  /** 这个分区里搜得到的几条；眼下没画出来的不列。 */
  items?: (ctx: FindIn) => SettingItem[];
  /** 推进来的页；页名是 render 里 push 的那个。 */
  page?: (ctx: SettingsContext, page: string, nav: SettingsNav) => ReactNode;
  /** 不一定有的分区：开卡时问一下，有才出。 */
  probe?: (read: SettingsContext['read']) => Promise<boolean>;
};

// 左栏分三段：元本身、它能用什么、你在哪找它。段与段之间空一格。
const BLOCKS: Section[][] = [
  [
    { id: 'general', label: '通用', icon: 'settings', render: ctx => <GeneralSection ctx={ctx} />, items: () => listed(generalItems()) },
    { id: 'models', label: '模型', icon: 'models', render: (ctx, nav) => <ModelsSection ctx={ctx} nav={nav} />, page: (ctx, page, nav) => <ModelPage ctx={ctx} page={page} nav={nav} />, items: () => listed(DUTIES) },
    { id: 'usage', label: '用量', icon: 'usage', render: (ctx, nav) => <UsageSection ctx={ctx} nav={nav} />, page: (ctx, _page, nav) => <WeekPage ctx={ctx} nav={nav} />,
      items: () => [...listed({ limits: LIMITS_LABEL }), { id: 'week', label: WEEK_LABEL, page: 'week' }] },
  ],
  [
    { id: 'connectors', label: '连接器', icon: 'connectors', render: (ctx, nav) => <ConnectorsSection ctx={ctx} nav={nav} />, page: (ctx, page, nav) => <ConnectorPage ctx={ctx} page={page} nav={nav} /> },
    { id: 'desktop', label: '浏览器与电脑', icon: 'computer', render: ctx => <DesktopSection ctx={ctx} />, items: ({ machine }) => listed(desktopItems(machine)),
      probe: async read => (await Promise.all(DESKTOP_APIS.map(api => getJson(read, api)))).some(got => got.ok) },
    { id: 'skills', label: '技能', icon: 'skills', render: ctx => <SkillsSection ctx={ctx} /> },
    { id: 'access', label: '权限', icon: 'access', render: (ctx, _nav, item) => <AccessSection ctx={ctx} item={item} />, items: ({ machine }) => listed(accessItems(machine)) },
  ],
  [
    { id: 'channels', label: '渠道', icon: 'channels', render: (ctx, nav) => <ChannelsSection ctx={ctx} nav={nav} />, page: (ctx, page, nav) => <ChannelPage ctx={ctx} page={page} nav={nav} />,
      items: ({ channels }) => [...channels.map(c => ({ id: c.id, label: c.label, page: channelPage(c.id) })),
        // 连着不止一个，才有先发哪个好排。
        ...listed(channels.filter(c => c.state === 'connected').length > 1 ? CHANNEL_ITEMS : {})] },
    { id: 'archive', label: '归档', icon: 'archive', render: ctx => <ArchiveSection ctx={ctx} />,
      probe: async read => { const got = await getJson<ArchiveResponse>(read, '/api/archive'); return got.ok && got.value.groups.length > 0; } },
  ],
];
export const SECTIONS: Section[] = BLOCKS.flat();
/** 操作不了电脑的系统上，这个分区里只有浏览器。 */
const labelOf = (s: Section, machine: MachineInfo) => s.id === 'desktop' && !machine.can.computer ? '浏览器' : s.label;
const isSection = (v: unknown): v is string => typeof v === 'string' && SECTIONS.some(s => s.id === v);
const areSections = (v: unknown): v is string[] => Array.isArray(v) && v.every(isSection);

/** 那几个不一定有的分区，现在有哪些。 */
export async function probeSections(read: SettingsContext['read']): Promise<string[]> {
  const asked = await Promise.all(SECTIONS.map(async s => s.probe && await s.probe(read) ? [s.id] : []));
  return asked.flat();
}

/** 这次打开直接落在哪：哪个分区，再推进它的哪一页，或者停在它的哪一条。null 是上次停的那个分区。 */
export type SettingsAt = { section: string; page?: string; item?: string } | null;
/** 搜到的一条。note：它在哪个分区，分区自己那条没有。 */
export type SettingHit = { key: string; text: string; icon: IconName; note?: string; at: NonNullable<SettingsAt> };

/** 分区和里面的每一条里搜：左栏的总搜索和设置里的搜索是同一份。found 是 probeSections 问到的。 */
export const findSettings = (found: string[], ctx: FindIn, hit: (text: string) => boolean): SettingHit[] => SECTIONS.filter(s => !s.probe || found.includes(s.id)).map(s => ({ ...s, label: labelOf(s, ctx.machine) })).flatMap(s => [
  ...hit(s.label) ? [{ key: s.id, text: s.label, icon: s.icon, at: { section: s.id } }] : [],
  ...(s.items?.(ctx) ?? []).filter(i => hit(i.label)).map(({ id, label, page }) => ({
    key: `${s.id}:${id}`, text: label, icon: s.icon, note: s.label, at: page === undefined ? { section: s.id, item: id } : { section: s.id, page },
  })),
]);

/** 等那一条画出来（分区的数据是现拉的）就滚到眼前、亮一下，焦点放到它的第一个控件上，接着就能按。 */
function useLanding(root: RefObject<HTMLElement | null>, spot: { item?: string; n: number }) {
  useEffect(() => {
    const box = root.current;
    const { item } = spot;
    if (!box || item === undefined) return;
    const land = () => {
      const row = box.querySelector<HTMLElement>(`[data-setting~="${item}"]`);
      if (!row) return false;
      row.scrollIntoView({ block: 'center' });
      row.dataset.found = '';
      // 几样里挑一样的，焦点放在选中的那个上：落在第一个上，按一下空格就把设置改了。
      (row.matches('button') ? row : row.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ?? row.querySelector<HTMLElement>('button:not(:disabled, [tabindex="-1"]), input'))?.focus({ preventScroll: true });
      return true;
    };
    const watch = new MutationObserver(() => { if (land()) watch.disconnect(); });
    // 等一帧：卡自己开的时候也要摆一次焦点，得在它之后。
    const frame = requestAnimationFrame(() => { if (!land()) watch.observe(box, { childList: true, subtree: true }); });
    // 主人已经自己动手了：晚到的数据不再把页面拽走。
    const quit = () => { cancelAnimationFrame(frame); watch.disconnect(); };
    for (const type of ['pointerdown', 'keydown', 'wheel'] as const) box.addEventListener(type, quit, { once: true });
    return () => { quit(); for (const type of ['pointerdown', 'keydown', 'wheel'] as const) box.removeEventListener(type, quit); };
  }, [root, spot]);
}

/** 设置大卡：左边分区，右边内容；记得上次停在哪个分区。 */
export function SettingsSheet({ open, at, onClose, ctx }: { open: boolean; at: SettingsAt; onClose: () => void; ctx: SettingsContext }) {
  return <Sheet id="settings" label="偏好设置" open={open} onClose={onClose} className="sheet-wide" focusContainer>
    <SettingsBody key={at ? `${at.section}:${at.page ?? ''}:${at.item ?? ''}` : ''} at={at} ctx={ctx} onClose={onClose} />
  </Sheet>;
}

function SettingsBody({ at, ctx, onClose }: { at: SettingsAt; ctx: SettingsContext; onClose: () => void }) {
  const machine = useMachine();
  const [id, setId] = useState(() => at && isSection(at.section) ? at.section : readLocal(SECTION_KEY, SECTIONS[0]?.id ?? '', isSection));
  useEffect(() => { writeLocal(SECTION_KEY, id); }, [id]);
  // 卡里推进来的页，最上面那页在最后；换分区就清空。
  const [stack, setStack] = useState<string[]>(() => at?.page ? [at.page] : []);
  const page = useRef<HTMLDivElement>(null);
  // 没问完之前照上次的画，左栏不会先少一项再冒出来；指明要去的那个，点的时候就知道有。
  const [found, setFound] = useState<string[]>(() => [...readLocal(FOUND_KEY, ['desktop'], areSections), ...at ? [at.section] : []]);
  useEffect(() => { void probeSections(ctx.read).then(now => { setFound(now); writeLocal(FOUND_KEY, now); }); }, [ctx.read]);
  // n：同一条接着再搜一次，也得重新落一次。
  const [spot, setSpot] = useState<{ item?: string; n: number }>({ item: at?.item, n: 0 });
  useLanding(page, spot);
  const has = (s: Section) => !s.probe || found.includes(s.id);
  const section = SECTIONS.find(s => s.id === id && has(s)) ?? SECTIONS[0];
  const top = stack.at(-1);
  const nav: SettingsNav = {
    under: stack.at(-2),
    push: next => navigate('push', () => setStack(s => [...s, next])),
    swap: next => navigate('tab', () => setStack(s => [...s.slice(0, -1), next])),
    back: () => navigate('pop', () => setStack(s => s.slice(0, -1))),
    land: next => navigate(next === null ? 'pop' : 'push', () => setStack(next === null ? [] : [next])),
  };
  const go = (to: NonNullable<SettingsAt>) => { setStack(to.page ? [to.page] : []); setId(to.section); setSpot(s => ({ item: to.item, n: s.n + 1 })); };
  const back = useRef(nav.back);
  back.current = nav.back;
  // 推进来的页上按 Esc 先退一页，退到底才关卡。里面的输入框自己吃掉的 Esc（还原、停录）不算。
  useEffect(() => {
    if (stack.length === 0) return;
    page.current?.focus({ preventScroll: true });
    const onKey = (e: globalThis.KeyboardEvent) => {
      const dialog = page.current?.closest('dialog');
      // 刚点的那颗按钮换掉了，焦点会落在 body 上：也算在卡里。
      if (e.key !== 'Escape' || imeKey(e) || e.defaultPrevented || !dialog?.open || !(e.target instanceof Node) || (e.target !== document.body && !dialog.contains(e.target))) return;
      // 菜单开着时这一下归菜单，不顺手退页。
      if (document.querySelector(':popover-open')) return;
      e.preventDefault();
      back.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stack.length, top]);
  if (!section) return null;
  return <div className="settings-sheet">
    <SettingsMenu current={section.id} has={has} find={hit => findSettings(found, { channels: ctx.channels, machine }, hit)} onGo={go} />
    <section className="settings-main" aria-label={labelOf(section, machine)} data-section={section.id}>
      <div ref={page} className="settings-page" tabIndex={-1}>
        {/* 推页时底下这一页不卸：退回来还停在原来的位置，展开的还展开着。 */}
        <div key={`${section.id}:${spot.n}`} className="settings-root" hidden={top !== undefined}>
          <SheetHead title={labelOf(section, machine)} onClose={onClose} />
          <div className="sheet-body">{section.render(ctx, nav, spot.item)}</div>
        </div>
        {top !== undefined && <div className="settings-pushed" key={top}>
          {section.page?.(ctx, top, nav)}
          <button type="button" className="icon-btn sheet-close settings-pushed-close" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="close" /></button>
        </div>}
      </div>
    </section>
  </div>;
}

/** 左栏：一格搜索，下面三段分区；搜着的时候换成搜到的几条，↑↓ 挑、回车去。 */
function SettingsMenu({ current, has, find, onGo }: { current: string; has: (s: Section) => boolean; find: (hit: (text: string) => boolean) => SettingHit[]; onGo: (to: NonNullable<SettingsAt>) => void }) {
  const machine = useMachine();
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const q = query.trim().toLowerCase();
  const hits = q ? find(text => text.toLowerCase().includes(q)) : [];
  const pick = (hit: SettingHit) => { setQuery(''); onGo(hit.at); };
  const onKeyDown = (e: KeyboardEvent) => {
    if (imeKey(e)) return;
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step && hits.length > 0) { e.preventDefault(); setAt((at + step + hits.length) % hits.length); }
    const hit = hits[at];
    if (e.key === 'Enter' && hit) { e.preventDefault(); pick(hit); }
    if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); }
  };
  return <nav className="settings-nav" aria-label="分区" data-drag="">
    <label className="side-search"><Icon name="search" /><input type="search" aria-label="搜索设置" placeholder="搜索" autoComplete="off" spellCheck={false} value={query} onChange={e => { setQuery(e.target.value); setAt(0); }} onKeyDown={onKeyDown} /></label>
    {q ? <div className="settings-block" role="listbox" aria-label="搜索结果">
      {hits.map((h, i) => <button key={h.key} type="button" role="option" aria-selected={i === at} className="settings-tab settings-hit" onPointerMove={() => setAt(i)} onClick={() => pick(h)}>
        <span className="settings-tile" data-tile={h.at.section}><Icon name={h.icon} /></span><span className="settings-hit-text"><span>{h.text}</span>{h.note && <small>{h.note}</small>}</span>
      </button>)}
      {hits.length === 0 && <p className="set-none">没有找到</p>}
    </div>
      : BLOCKS.map(block => <div key={block[0]?.id} className="settings-block">
        {block.filter(has).map(s => <button key={s.id} type="button" className="settings-tab" aria-current={s.id === current ? 'page' : undefined} onClick={() => onGo({ section: s.id })}>
          <span className="settings-tile" data-tile={s.id}><Icon name={s.icon} /></span><span>{labelOf(s, machine)}</span>
        </button>)}
      </div>)}
  </nav>;
}
