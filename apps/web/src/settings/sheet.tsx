import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { ChannelView } from '@yuan/shared';
import type { useProfile } from '../agent-pane.tsx';
import { DUTIES, type useBrain } from '../brain.tsx';
import { Icon, type IconName } from '../icon.tsx';
import { channelPage } from '../channel-text.ts';
import { navigate } from '../nav.ts';
import { Segmented } from '../segmented.tsx';
import { Sheet, SheetHead } from '../sheet.tsx';
import { speechBridge } from '../speech.ts';
import { readLocal, writeLocal, type ThemeChoice } from '../ui-state.ts';
import { ACCESS_ITEMS, AccessSection } from './access.tsx';
import { ArchiveSection } from './archive.tsx';
import { BROWSER_API, BROWSER_ITEMS, BrowserSection } from './browser.tsx';
import { CHANNEL_ITEMS, ChannelPage, ChannelsSection } from './channels.tsx';
import { COMPUTER_API, ComputerSection } from './computer.tsx';
import { ConnectorPage, ConnectorsSection } from './connectors.tsx';
import { DEVICES_LABEL, Devices } from './devices.tsx';
import { ModelPage, ModelsSection } from './models.tsx';
import { noticeBridge } from '../notices.ts';
import { NOTICES_LABEL, NoticesRow } from './notices.tsx';
import { OWNER_LABEL, OwnerRow } from './owner.tsx';
import { Group } from './parts.tsx';
import { RUNTIME_ITEMS, RuntimeSection } from './runtime.tsx';
import { SkillsSection } from './skills.tsx';
import { SPEECH_LABEL, SpeechPermissions } from './speech.tsx';
import { LIMITS_LABEL } from './usage-limits.tsx';
import { UsageSection } from './usage.tsx';

type Brain = ReturnType<typeof useBrain>;
const SECTION_KEY = 'yuan.settings';
const THEMES = [['system', '跟随系统'], ['light', '日间'], ['dark', '夜间']] as const;

/** 各分区拿得到的东西。加分区时往这里加字段，别让分区自己去摸看板的状态。 */
export type SettingsContext = {
  theme: ThemeChoice; setTheme: (theme: ThemeChoice) => void;
  debug: boolean; setDebug: (debug: boolean) => void;
  read: (path: string, init?: RequestInit) => Promise<Response>;
  brain: Brain; channels: ChannelView[]; mergeChannel: (view: ChannelView) => void;
  profile: ReturnType<typeof useProfile>; onProfileChanged: () => void;
  /** 设置每被改一次加一：开着的分区据此重拉。 */
  stamp: number;
};
/** 卡里往下推一页、退一页。推的是这个分区自己认得的页名。land 换掉整摞：只剩那一页（退一下回分区首页），null 直接回首页。 */
export type SettingsNav = { push: (page: string) => void; back: () => void; land: (page: string | null) => void };
/** 搜得到的一条设置：id 是页面上那一处的 data-setting，名字和页面上画的是同一份；page 是它自己有一页的。 */
export type SettingItem = { id: string; label: string; page?: string };
const listed = (names: Record<string, string>): SettingItem[] => Object.entries(names).map(([id, label]) => ({ id, label }));
export type Section = {
  id: string; label: string; icon: IconName;
  /** item：从搜索直接落到这一条；那一处平时收着的，分区据此先摊开。 */
  render: (ctx: SettingsContext, nav: SettingsNav, item?: string) => ReactNode;
  /** 这个分区里搜得到的几条；眼下没画出来的不列。 */
  items?: (ctx: Pick<SettingsContext, 'channels'>) => SettingItem[];
  /** 推进来的页；页名是 render 里 push 的那个。 */
  page?: (ctx: SettingsContext, page: string, nav: SettingsNav) => ReactNode;
  /** core 不一定有的分区：开卡时问一下这个地址，回得上来才出。 */
  probe?: string;
};

const GENERAL = { theme: '主题', raw: '显示原始数据', hotkey: '全局快捷键' };

export const SECTIONS: Section[] = [
  { id: 'usage', label: '用量', icon: 'usage', render: (ctx, _nav, item) => <UsageSection ctx={ctx} item={item} />, items: () => listed({ limits: LIMITS_LABEL }) },
  { id: 'models', label: '模型', icon: 'models', render: (ctx, nav) => <ModelsSection ctx={ctx} nav={nav} />, page: (ctx, page, nav) => <ModelPage ctx={ctx} page={page} nav={nav} />, items: () => listed(DUTIES) },
  { id: 'runtime', label: '运行', icon: 'runtime', render: ctx => <RuntimeSection ctx={ctx} />, items: () => listed(RUNTIME_ITEMS) },
  { id: 'connectors', label: '连接器', icon: 'connectors', render: ctx => <ConnectorsSection ctx={ctx} />, page: (ctx, page, nav) => <ConnectorPage ctx={ctx} page={page} nav={nav} /> },
  { id: 'browser', label: '浏览器', icon: 'globe', render: ctx => <BrowserSection ctx={ctx} />, probe: BROWSER_API, items: () => listed(BROWSER_ITEMS) },
  { id: 'computer', label: '电脑操控', icon: 'computer', render: ctx => <ComputerSection ctx={ctx} />, probe: COMPUTER_API },
  { id: 'skills', label: '技能', icon: 'skills', render: ctx => <SkillsSection ctx={ctx} /> },
  { id: 'access', label: '权限', icon: 'access', render: (ctx, _nav, item) => <AccessSection ctx={ctx} item={item} />, items: () => listed(ACCESS_ITEMS) },
  { id: 'channels', label: '渠道', icon: 'channels', render: (ctx, nav) => <ChannelsSection ctx={ctx} nav={nav} />, page: (ctx, page, nav) => <ChannelPage ctx={ctx} page={page} nav={nav} />,
    items: ({ channels }) => [...channels.map(c => ({ id: c.id, label: c.label, page: channelPage(c.id) })),
      // 连着不止一个，才有先发哪个好排。
      ...listed(channels.filter(c => c.state === 'connected').length > 1 ? CHANNEL_ITEMS : { report: CHANNEL_ITEMS.report })] },
  { id: 'general', label: '通用', icon: 'settings', render: ctx => <General ctx={ctx} />,
    items: () => listed({ owner: OWNER_LABEL, theme: GENERAL.theme, raw: GENERAL.raw, ...shellOf() && { hotkey: GENERAL.hotkey }, ...noticeBridge() && { notices: NOTICES_LABEL }, ...speechBridge() && { speech: SPEECH_LABEL }, devices: DEVICES_LABEL }) },
  { id: 'archive', label: '归档', icon: 'archive', render: ctx => <ArchiveSection ctx={ctx} /> },
];
const isSection = (v: unknown): v is string => typeof v === 'string' && SECTIONS.some(s => s.id === v);

/** core 有没有这几个不一定有的分区：问得到的分区 id。 */
export async function probeSections(read: SettingsContext['read']): Promise<string[]> {
  const asked = await Promise.all(SECTIONS.map(async s => s.probe && (await read(s.probe)).ok ? [s.id] : []));
  return asked.flat();
}

/** 这次打开直接落在哪：哪个分区，再推进它的哪一页，或者停在它的哪一条。null 是上次停的那个分区。 */
export type SettingsAt = { section: string; page?: string; item?: string } | null;

/** 等那一条画出来（分区的数据是现拉的）就滚到眼前、亮一下，焦点放到它的第一个控件上，接着就能按。 */
function useLanding(root: RefObject<HTMLElement | null>, item: string | undefined) {
  useEffect(() => {
    const box = root.current;
    if (!box || item === undefined) return;
    const land = () => {
      const row = box.querySelector<HTMLElement>(`[data-setting="${item}"]`);
      if (!row) return false;
      row.scrollIntoView({ block: 'center' });
      row.dataset.found = '';
      (row.matches('button') ? row : row.querySelector<HTMLElement>('button:not(:disabled, [tabindex="-1"]), input'))?.focus({ preventScroll: true });
      return true;
    };
    const watch = new MutationObserver(() => { if (land()) watch.disconnect(); });
    // 等一帧：卡自己开的时候也要摆一次焦点，得在它之后。
    const frame = requestAnimationFrame(() => { if (!land()) watch.observe(box, { childList: true, subtree: true }); });
    // 主人已经自己动手了：晚到的数据不再把页面拽走。
    const quit = () => { cancelAnimationFrame(frame); watch.disconnect(); };
    for (const type of ['pointerdown', 'keydown', 'wheel'] as const) box.addEventListener(type, quit, { once: true });
    return () => { quit(); for (const type of ['pointerdown', 'keydown', 'wheel'] as const) box.removeEventListener(type, quit); };
  }, [root, item]);
}

/** 设置大卡：左边分区，右边内容；记得上次停在哪个分区。 */
export function SettingsSheet({ open, at, onClose, ctx }: { open: boolean; at: SettingsAt; onClose: () => void; ctx: SettingsContext }) {
  return <Sheet id="settings" label="偏好设置" open={open} onClose={onClose} className="sheet-wide" focusContainer>
    <SettingsBody key={at ? `${at.section}:${at.page ?? ''}:${at.item ?? ''}` : ''} at={at} ctx={ctx} onClose={onClose} />
  </Sheet>;
}

function SettingsBody({ at, ctx, onClose }: { at: SettingsAt; ctx: SettingsContext; onClose: () => void }) {
  const [id, setId] = useState(() => at && isSection(at.section) ? at.section : readLocal(SECTION_KEY, SECTIONS[0]?.id ?? '', isSection));
  useEffect(() => { writeLocal(SECTION_KEY, id); }, [id]);
  // 卡里推进来的页，最上面那页在最后；换分区就清空。
  const [stack, setStack] = useState<string[]>(() => at?.page ? [at.page] : []);
  const page = useRef<HTMLDivElement>(null);
  // 指明要去的那个分区，点的时候就知道有，不等问完。
  const [found, setFound] = useState<string[]>(() => at ? [at.section] : []);
  useEffect(() => { void probeSections(ctx.read).then(setFound); }, [ctx.read]);
  useLanding(page, at?.item);
  const sections = SECTIONS.filter(s => !s.probe || found.includes(s.id));
  const section = sections.find(s => s.id === id) ?? sections[0];
  const top = stack.at(-1);
  const nav: SettingsNav = {
    push: next => navigate('push', () => setStack(s => [...s, next])),
    back: () => navigate('pop', () => setStack(s => s.slice(0, -1))),
    land: next => navigate(next === null ? 'pop' : 'push', () => setStack(next === null ? [] : [next])),
  };
  const back = useRef(nav.back);
  back.current = nav.back;
  // 推进来的页上按 Esc 先退一页，退到底才关卡。里面的输入框自己吃掉的 Esc（还原、停录）不算。
  useEffect(() => {
    if (stack.length === 0) return;
    page.current?.focus({ preventScroll: true });
    const onKey = (e: globalThis.KeyboardEvent) => {
      const dialog = page.current?.closest('dialog');
      if (e.key !== 'Escape' || e.defaultPrevented || !dialog || !(e.target instanceof Node) || !dialog.contains(e.target)) return;
      // 菜单开着时这一下归菜单，不顺手退页。
      if (document.querySelector(':popover-open')) return;
      e.preventDefault();
      back.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stack.length]);
  if (!section) return null;
  return <div className="settings-sheet">
    <nav className="settings-nav" aria-label="分区" data-drag="">
      {sections.map(s => <button key={s.id} type="button" className="settings-tab" aria-current={s.id === section.id ? 'page' : undefined} onClick={() => { setStack([]); setId(s.id); }}>
        <Icon name={s.icon} /><span>{s.label}</span>
      </button>)}
    </nav>
    <section className="settings-main" aria-label={section.label} data-section={section.id}>
      <div ref={page} className="settings-page" tabIndex={-1}>
        {/* 推页时底下这一页不卸：退回来还停在原来的位置，展开的还展开着。 */}
        <div className="settings-root" hidden={top !== undefined}>
          <SheetHead title={section.label} onClose={onClose} />
          <div className="sheet-body">{section.render(ctx, nav, at?.item)}</div>
        </div>
        {top !== undefined && <div className="settings-pushed" key={top}>
          {section.page?.(ctx, top, nav)}
          <button type="button" className="icon-btn sheet-close settings-pushed-close" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="close" /></button>
        </div>}
      </div>
    </section>
  </div>;
}

function General({ ctx }: { ctx: SettingsContext }) {
  return <div className="set-groups">
    <Group label="称呼"><div className="settings-rows"><OwnerRow ctx={ctx} /></div></Group>
    <Group label="外观"><div className="settings-rows">
      <div className="settings-row" data-setting="theme">
        <span className="settings-label">{GENERAL.theme}</span>
        <Segmented options={THEMES} value={ctx.theme} onChange={ctx.setTheme} label="主题模式" />
      </div>
      <div className="settings-row" data-setting="raw">
        <label className="settings-label" htmlFor="debug-raw">{GENERAL.raw}</label>
        <button type="button" id="debug-raw" className="switch" role="switch" aria-checked={ctx.debug} onClick={() => ctx.setDebug(!ctx.debug)} />
      </div>
      <Hotkey />
      <NoticesRow />
    </div></Group>
    <SpeechPermissions />
    <Devices ctx={ctx} />
  </div>;
}

type Shell = { postMessage: (message: { op: 'get' } | { op: 'set'; hotkey: string | null }) => Promise<{ hotkey: string | null }> };
const shellOf = () => (window as unknown as { webkit?: { messageHandlers?: { yuanShell?: Shell } } }).webkit?.messageHandlers?.yuanShell ?? null;
const MODS = [['ctrlKey', 'Control'], ['altKey', 'Alt'], ['shiftKey', 'Shift'], ['metaKey', 'Meta']] as const;
const SYMBOLS: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
// 按 event.code 认键：⌥ 按住时 event.key 会变成特殊字符。
const keyOf = (code: string) => code.replace(/^Key|^Digit/, '');
const shown = (hotkey: string) => hotkey.split('+').map(p => SYMBOLS[p] ?? p).join('');

/** 全局快捷键：只有 Mac 壳里有。点一下开始录，按下组合键就存；壳认不了就把它那句话摆出来。 */
function Hotkey() {
  const [shell, setShell] = useState<Shell | null>(null);
  const [hotkey, setHotkey] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const s = shellOf();
    if (!s) return;
    setShell(s);
    void s.postMessage({ op: 'get' }).then(r => setHotkey(r.hotkey));
  }, []);
  if (!shell) return null;
  const set = (next: string | null) => {
    setError('');
    void shell.postMessage({ op: 'set', hotkey: next }).then(r => setHotkey(r.hotkey), (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { setRecording(false); return; }
    if (/^(Shift|Control|Alt|Meta)/.test(e.code)) return;
    setRecording(false);
    set([...MODS.flatMap(([flag, name]) => e[flag] ? [name] : []), keyOf(e.code)].join('+'));
  };
  return <div className="settings-row" data-setting="hotkey">
    <span className="settings-label">{GENERAL.hotkey}</span>
    <span className="settings-hotkey">
      <button type="button" className="btn hotkey" aria-label={GENERAL.hotkey} data-recording={recording ? '' : undefined}
        onClick={() => setRecording(r => !r)} onBlur={() => setRecording(false)} onKeyDown={onKeyDown}>
        {recording ? '按下组合键' : hotkey ? shown(hotkey) : '没有'}
      </button>
      {hotkey && !recording && <button type="button" className="link-btn" onClick={() => set(null)}>清除</button>}
    </span>
    {error && <p className="form-error settings-error" role="alert">{error}</p>}
  </div>;
}
