// 设置 → 浏览器：自带那台的开关；登录窗口（主人在元的资料夹里登录，开着时元用不了浏览器）；主人自己的 Chrome（开关，扩展连没连上、去安装）；网站权限一站一行，第一行是没写到的网站走的默认档，最后一行输入网站或网址就加。
import { useState } from 'react';
import type { BrowserRequest, BrowserResponse, BrowserSites, BrowserWindowRequest, SiteMode } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { Segmented } from '../segmented.tsx';
import { AddRow, Group, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

export const BROWSER_API = '/api/settings/browser';
export const BROWSER_ITEMS = { sites: '网站权限' };

export function BrowserSection({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<BrowserResponse>(ctx.read, BROWSER_API, ctx.stamp);
  const [busy, setBusy] = useState(false);
  const [why, flash] = useFlash();
  const [flipping, setFlipping] = useState(false);
  const [windowWhy, flashWindow] = useFlash();
  const [ownBusy, setOwnBusy] = useState(false);
  const [ownWhy, flashOwn] = useFlash();
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const put = (body: BrowserRequest) => send(BROWSER_API, 'PUT', body);
  const save = (sites: BrowserSites) => put({ sites }).then(why => { flash(why); return why; });
  const toggle = async () => { setBusy(true); flash(await put({ on: data.state === 'off' })); setBusy(false); };
  const login = data.window;
  const flip = async (open: boolean) => {
    setFlipping(true);
    flashWindow(await send(`${BROWSER_API}/window`, 'POST', { open } satisfies BrowserWindowRequest));
    setFlipping(false);
  };
  const own = data.chrome;
  const flipOwn = async () => { setOwnBusy(true); flashOwn(await put({ chrome: !own?.on })); setOwnBusy(false); };
  const options = data.modes.map(m => [m.id, m.label] as const);
  const { sites } = data;
  // 加一站多半是要它和默认档不一样。
  const add = (site: string) => save({ ...sites, rules: [...sites.rules, { site, mode: sites.default === 'allow' ? 'ask' : 'allow' }] });
  const on = data.state !== 'off';
  return <div className="set-groups">
    <Group label="浏览器">
      <div className="set-row">
        <label className="set-row-label" htmlFor="browser-on">浏览器</label>
        <Switch id="browser-on" on={on} disabled={busy} onToggle={() => void toggle()} />
      </div>
    </Group>
    <Why text={why ?? (data.state === 'failed' && !busy ? data.why ?? null : null)} />
    {login && <Group title={login.title}>
      <div className="set-row" data-window={login.open ? 'open' : 'closed'}>
        <i className="set-dot" data-tone={login.open ? 'ok' : undefined} aria-hidden="true" />
        <span className="set-row-label">{login.label}</span>
        <span className="set-row-value">{login.state}</span>
        <button type="button" className="btn btn-soft" disabled={flipping} onClick={() => void flip(!login.open)}>{login.action}</button>
      </div>
    </Group>}
    <Why text={windowWhy} />
    {own && <Group title={own.title}>
      <div className="set-row">
        <label className="set-row-label" htmlFor="chrome-on">{own.label}</label>
        <Switch id="chrome-on" on={own.on} disabled={ownBusy} onToggle={() => void flipOwn()} />
      </div>
      {own.link && <div className="set-row" data-extension={own.link.ok ? 'on' : 'off'}>
        <i className="set-dot" data-tone={own.link.ok ? 'ok' : 'warn'} aria-hidden="true" />
        <span className="set-row-label">{own.link.label}</span>
        <span className="set-row-value">{own.link.state}</span>
        {own.link.action && <button type="button" className="btn btn-soft" onClick={() => void send(`${BROWSER_API}/extension`, 'POST').then(flashOwn)}>{own.link.action}</button>}
      </div>}
      {own.link?.hint && <p className="set-steps">{own.link.hint}</p>}
    </Group>}
    <Why text={ownWhy ?? (ownBusy ? null : own?.why ?? null)} />
    <Group title={BROWSER_ITEMS.sites} className="sites" setting="sites">
      <ul className="set-rows">
        <li className="rule" data-site="">
          <span className="rule-mark"><Icon name="globe" /></span>
          <span className="rule-text">{data.other}</span>
          <Segmented label={data.other} options={options.filter(([id]) => id !== 'block')} value={sites.default}
            onChange={mode => void save({ ...sites, default: mode as BrowserSites['default'] })} />
        </li>
        {sites.rules.map(r => <li key={r.site} className="rule" data-site={r.site}>
          <span className="rule-mark"><Icon name="globe" /></span>
          <span className="rule-text">{r.site}</span>
          {/* × 放在档位前面：各行的档位才和第一行右边对齐。 */}
          <button type="button" className="icon-btn set-remove" aria-label={`移除 ${r.site}`} title="移除"
            onClick={() => void save({ ...sites, rules: sites.rules.filter(x => x.site !== r.site) })}><Icon name="close" /></button>
          <Segmented<SiteMode> label={r.site} options={options} value={r.mode}
            onChange={mode => void save({ ...sites, rules: sites.rules.map(x => x.site === r.site ? { ...x, mode } : x) })} />
        </li>)}
      </ul>
      <AddRow label="添加网站" hint={data.hint} onAdd={add} />
    </Group>
  </div>;
}
