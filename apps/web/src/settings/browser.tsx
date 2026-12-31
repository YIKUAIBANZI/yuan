// 设置 → 浏览器与电脑 → 浏览器：元自己那台（开关；用独立环境还是本机浏览器里的哪个 Profile，选了就写着连没连上、差哪一步；独立环境能开窗口让主人在里面登录网站，开着时元用不了）；主人自己的 Chrome（开关，扩展连没连上、去安装）；网站权限一站一行，第一行是没写到的网站走的默认档，最后一行输入网站或网址就加。
import { useState } from 'react';
import type { BrowserProfileRequest, BrowserRequest, BrowserResponse, BrowserSites, BrowserWindowRequest, SiteMode } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { Segmented } from '../segmented.tsx';
import { ProfileCard, type ProfileActs } from './browser-profile.tsx';
import { AddRow, Group, Row, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

export const BROWSER_API = '/api/settings/browser';
const LABEL = '浏览器';
export const BROWSER_ITEMS = { browser: LABEL, profile: 'Profile', chrome: '你的 Chrome', sites: '网站权限' };

export function BrowserGroups({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send, set } = useSettings<BrowserResponse>(ctx.read, BROWSER_API, ctx.stamp);
  // 正在动哪一样：元的开关、登录窗口、Chrome 的开关。
  const [busy, setBusy] = useState<'on' | 'window' | 'chrome' | null>(null);
  const [why, flash] = useFlash();
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const during = async (what: NonNullable<typeof busy>, act: Promise<string | null>) => { setBusy(what); const why = await act; setBusy(null); return why; };
  const put = (body: BrowserRequest) => send(BROWSER_API, 'PUT', body);
  const save = (sites: BrowserSites) => put({ sites }).then(why => { flash(why); return why; });
  const acts: ProfileActs = {
    pick: id => put({ profile: id }),
    link: action => send(`${BROWSER_API}/profile`, 'POST', { action } satisfies BrowserProfileRequest),
    window: open => during('window', send(`${BROWSER_API}/window`, 'POST', { open } satisfies BrowserWindowRequest)),
    refresh: async () => {
      const r = await ctx.read(BROWSER_API).catch(() => null);
      if (!r?.ok) return '读取失败';
      set(await r.json() as BrowserResponse);
      return null;
    },
  };
  const { sites, window: login, profile, chrome: own } = data;
  const on = data.state !== 'off';
  // 元自己那台的开关和登录窗口会互相顶掉，一次只动一样。
  const locked = busy === 'on' || busy === 'window';
  const options = data.modes.map(m => [m.id, m.label] as const);
  // 加一站多半是要它和默认档不一样。
  const add = (site: string) => save({ ...sites, rules: [...sites.rules, { site, mode: sites.default === 'allow' ? 'ask' : 'allow' }] });
  const broken = busy ? null : (data.state === 'failed' ? data.why : null) ?? own?.why ?? null;
  return <>
    <div className="browser-cards">
      <Group title={LABEL}>
        {/* 两台都关着时没有「网站权限」那一组：搜它就落到这个开关上，开了才有。「更换」没画出来时，搜 Profile 也落在这。 */}
        <Row setting={['browser', !(on || own?.on) && 'sites', !(profile && on && !login?.open) && 'profile'].filter(Boolean).join(' ')} label={login?.title ?? LABEL} htmlFor="browser-on" line={profile ? undefined : login?.state}>
          {!profile && on && login?.action && <button type="button" className="btn btn-soft" data-window={login.open ? 'open' : 'closed'} disabled={locked} onClick={() => void acts.window(!login.open).then(flash)}>{login.action}</button>}
          <Switch id="browser-on" on={on} disabled={locked} onToggle={() => void during('on', put({ on: !on })).then(flash)} />
        </Row>
        {profile && <ProfileCard profile={profile} login={login} on={on} disabled={locked} acts={acts} />}
      </Group>
      {own && <Group label={own.title}>
        <Row setting="chrome" label={own.title} line={own.label} htmlFor="chrome-on">
          <Switch id="chrome-on" on={own.on} disabled={busy === 'chrome'} onToggle={() => void during('chrome', put({ chrome: !own.on })).then(flash)} />
        </Row>
        {own.link && !own.link.ok && <Row label={own.link.label} line={own.link.state} warn>
          {own.link.action && <button type="button" className="btn btn-soft" onClick={() => void send(`${BROWSER_API}/extension`, 'POST').then(flash)}>{own.link.action}</button>}
        </Row>}
        {own.link?.hint && <p className="set-steps">{own.link.hint}</p>}
      </Group>}
      <Why text={why ?? broken} />
    </div>
    {(on || own?.on) && <Group title={BROWSER_ITEMS.sites} className="sites" setting="sites">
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
    </Group>}
  </>;
}
