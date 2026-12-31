// 设置 → 通用：称呼；外观；对话里显示什么；任务怎么汇报；这台电脑（开机自启、防休眠、快捷键、通知）；哪些设备登着；哪一版。
import { useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { HealthResponse, MacResponse, UpdateResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { noticeBridge } from '../notices.ts';
import { shellOf } from '../shell.ts';
import { COLORS } from '../ui-state.ts';
import type { ColorChoice, ThemeChoice } from '../ui-state.ts';
import { DEVICES_LABEL, Devices } from './devices.tsx';
import { NOTICES_LABEL, NoticesRow } from './notices.tsx';
import { OWNER_LABEL, OwnerRow } from './owner.tsx';
import { Group, Row, Switch, Why } from './parts.tsx';
import { REPORTS_LABEL, Reports } from './reports.tsx';
import type { SettingsContext } from './sheet.tsx';
import { SpeechPermissions } from './speech.tsx';
import { useFlash, useSettings } from './use-settings.ts';

const MAC = '/api/settings/mac';
// 和 core 的心跳同拍。
const POLL_MS = 15000;
const THEMES: [ThemeChoice, string][] = [['light', '日间'], ['dark', '夜间'], ['system', '跟随系统']];
const COLOR_NAMES: Record<ColorChoice, string> = { lilac: '淡紫', mono: '黑白', blue: '蓝', cyan: '青', pink: '粉' };
const LABELS = { theme: '外观', color: '颜色', brain: '显示回复来源模型', steps: '显示对话中的工具调用', report: REPORTS_LABEL, autostart: '开机时自动启动', awake: '执行任务时防止休眠', 'awake-plugged': '接通电源时防止休眠', hotkey: '全局快捷键', version: '版本' };

/** 搜得到的几条；快捷键和通知只有元.app 里有。 */
export const generalItems = (): Record<string, string> => {
  const { hotkey, ...always } = LABELS;
  return { owner: OWNER_LABEL, ...always, ...shellOf() && { hotkey }, ...noticeBridge() && { notices: NOTICES_LABEL }, devices: DEVICES_LABEL };
};

export function GeneralSection({ ctx }: { ctx: SettingsContext }) {
  return <div className="set-groups">
    <Trouble ctx={ctx} />
    <Group label="称呼"><OwnerRow ctx={ctx} /></Group>
    <Themes ctx={ctx} />
    <Group title="对话">
      <Row setting="brain" label={LABELS.brain} htmlFor="show-brain"><Switch id="show-brain" on={ctx.showBrain} onToggle={() => ctx.setShowBrain(!ctx.showBrain)} /></Row>
      <Row setting="steps" label={LABELS.steps} htmlFor="show-steps"><Switch id="show-steps" on={ctx.showSteps} onToggle={() => ctx.setShowSteps(!ctx.showSteps)} /></Row>
    </Group>
    <Reports ctx={ctx} />
    <Mac ctx={ctx} />
    <SpeechPermissions />
    <Devices ctx={ctx} />
    <Version ctx={ctx} />
  </div>;
}

/** 元不对劲时才有的一条：账本写不进，或者后台不响应。 */
function Trouble({ ctx }: { ctx: SettingsContext }) {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  // 不健康时 core 回 503，身上照样是这份 JSON。
  useEffect(() => {
    let live = true;
    const pull = () => void ctx.read('/api/health').then(async r => { if (r.status !== 200 && r.status !== 503) return; const body = await r.json() as HealthResponse; if (live) setHealth(body); }).catch(() => undefined);
    pull();
    const timer = window.setInterval(pull, POLL_MS);
    return () => { live = false; window.clearInterval(timer); };
  }, [ctx.read, ctx.stamp]);
  if (!health || health.healthy) return null;
  return <p className="set-trouble" role="alert">{health.db_writable ? '后台无响应' : '数据库无法写入'}</p>;
}

/** 三张小样，点哪张就是哪种；下面一排圆点换颜色，小样跟着变。 */
function Themes({ ctx }: { ctx: SettingsContext }) {
  return <section className="set-group" aria-label={LABELS.theme} data-setting="theme">
    <div className="set-group-head"><h3 className="set-group-title">{LABELS.theme}</h3></div>
    <div className="themes" role="radiogroup" aria-label={LABELS.theme}>
      {THEMES.map(([id, label]) => <button key={id} type="button" className="theme" role="radio" aria-checked={ctx.theme === id} data-theme-choice={id} onClick={() => ctx.setTheme(id)}>
        <span className="theme-shot" aria-hidden="true">{(id === 'system' ? ['light', 'dark'] : [id]).map(scheme => <span key={scheme} className="theme-window" data-scheme={scheme}>
          <i className="theme-side" /><i className="theme-you" /><i className="theme-yuan" /><i className="theme-bar" />
        </span>)}</span>
        <span className="theme-label"><span className="pick-check"><Icon name="check" /></span>{label}</span>
      </button>)}
    </div>
    <div className="set-card">
      <Row setting="color" label={LABELS.color}>
        <span className="set-row-value">{COLOR_NAMES[ctx.color]}</span>
        <div className="swatches" role="radiogroup" aria-label={LABELS.color}>
          {COLORS.map(id => <button key={id} type="button" className="swatch" role="radio" aria-checked={ctx.color === id} aria-label={COLOR_NAMES[id]} title={COLOR_NAMES[id]} data-color={id} onClick={() => ctx.setColor(id)}>
            <span className="swatch-dot"><Icon name="check" /></span>
          </button>)}
        </div>
      </Row>
    </div>
  </section>;
}

function Mac({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<MacResponse>(ctx.read, MAC, ctx.stamp);
  const [why, flash] = useFlash();
  return <div>
    <Group title="本机">
      {data && <>
        <Row setting="autostart" label={LABELS.autostart} htmlFor="mac-autostart">
          <Switch id="mac-autostart" on={data.autostart} onToggle={() => void send(MAC, 'PUT', { autostart: !data.autostart }).then(flash)} />
        </Row>
        <Row setting="awake" label={LABELS.awake} htmlFor="mac-awake">
          {data.keep_awake.awake && <span className="set-row-value">生效中</span>}
          <Switch id="mac-awake" on={data.keep_awake.on} onToggle={() => void send(MAC, 'PUT', { keep_awake: !data.keep_awake.on }).then(flash)} />
        </Row>
        <Row setting="awake-plugged" label={LABELS['awake-plugged']} htmlFor="mac-awake-plugged">
          <Switch id="mac-awake-plugged" on={data.awake_plugged} onToggle={() => void send(MAC, 'PUT', { awake_plugged: !data.awake_plugged }).then(flash)} />
        </Row>
      </>}
      <NoticesRow />
      <Hotkey />
    </Group>
    <Why text={why ?? (failed ? '读取失败' : null)} />
  </div>;
}

function Version({ ctx }: { ctx: SettingsContext }) {
  const { data, failed } = useSettings<UpdateResponse>(ctx.read, '/api/settings/update', ctx.stamp);
  if (!data && !failed) return null;
  return <Group label={LABELS.version}>
    <Row setting="version" label={LABELS.version}>
      <span className="set-row-value">{data?.current ?? '读取失败'}</span>
      {data?.url && <a className="btn btn-primary btn-pill" href={data.url} target="_blank" rel="noopener noreferrer">下载 {data.latest}</a>}
    </Row>
  </Group>;
}

const MODS = [['ctrlKey', 'Control'], ['altKey', 'Alt'], ['shiftKey', 'Shift'], ['metaKey', 'Meta']] as const;
const SYMBOLS: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
// 按 event.code 认键：⌥ 按住时 event.key 会变成特殊字符。
const keyOf = (code: string) => code.replace(/^Key|^Digit/, '');
const shown = (hotkey: string) => hotkey.split('+').map(p => SYMBOLS[p] ?? p).join('');

/** 全局快捷键：只有 Mac 壳里有。点一下开始录，按下组合键就存；壳认不了就把它那句话摆出来。 */
function Hotkey() {
  const [shell] = useState(shellOf);
  const [hotkey, setHotkey] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void shell?.postMessage({ op: 'get' }).then(r => setHotkey(r.hotkey)); }, [shell]);
  if (!shell) return null;
  const set = (next: string | null) => {
    setError(null);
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
  return <>
    <Row setting="hotkey" label={LABELS.hotkey}>
      {hotkey && !recording && <button type="button" className="link-btn" onClick={() => set(null)}>清除</button>}
      <button type="button" className="btn hotkey" aria-label={LABELS.hotkey} data-recording={recording ? '' : undefined}
        onClick={() => setRecording(r => !r)} onBlur={() => setRecording(false)} onKeyDown={onKeyDown}>
        {recording ? '按下组合键' : hotkey ? shown(hotkey) : '设置快捷键'}
      </button>
    </Row>
    <Why text={error} />
  </>;
}
