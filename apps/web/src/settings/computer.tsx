// 设置 → 电脑操控：自带那台的开关；开着时两项系统权限（没给的当场去要，授完自己变）和操作前需要确认的应用（从本机应用里挑）。
import { useEffect, useState } from 'react';
import type { ComputerApp, ComputerRequest, ComputerResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { AppIcon, AppPicker } from './app-picker.tsx';
import { Group, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

export const COMPUTER_API = '/api/settings/computer';
// 主人去系统设置里点授权，回来不用刷新。
const RECHECK_MS = 2000;

export function ComputerSection({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send, reload } = useSettings<ComputerResponse>(ctx.read, COMPUTER_API, ctx.stamp);
  const [busy, setBusy] = useState(false);
  const [why, flash] = useFlash();
  const waiting = data?.permissions?.some(p => !p.granted) ?? false;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(reload, RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [waiting, reload]);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const put = (body: ComputerRequest) => send(COMPUTER_API, 'PUT', body);
  const save = (apps: ComputerApp[]) => void put({ apps }).then(flash);
  const toggle = async () => { setBusy(true); flash(await put({ on: data.state === 'off' })); setBusy(false); };
  const flip = (app: ComputerApp) => save(data.apps.some(a => a.bundle === app.bundle) ? data.apps.filter(a => a.bundle !== app.bundle) : [...data.apps, app]);
  return <div className="set-groups">
    <Group label="电脑操控">
      <div className="set-row">
        <label className="set-row-label" htmlFor="computer-on">电脑操控</label>
        <Switch id="computer-on" on={data.state !== 'off'} disabled={busy} onToggle={() => void toggle()} />
      </div>
    </Group>
    <Why text={why ?? (data.state === 'failed' && !busy ? data.why ?? null : null)} />
    {data.permissions && <Group title={data.titles.permissions}>
      <ul className="set-rows">
        {data.permissions.map(p => <li key={p.id} className="set-row" data-permission={p.id}>
          <i className="set-dot" data-tone={p.granted ? 'ok' : 'warn'} aria-hidden="true" />
          <span className="set-row-label">{p.label}</span>
          <span className="set-row-value">{p.state}</span>
          {p.action && <button type="button" className="btn btn-soft" onClick={() => void send(`${COMPUTER_API}/permissions/${p.id}/request`, 'POST').then(flash)}>{p.action}</button>}
        </li>)}
      </ul>
    </Group>}
    {data.state === 'on' && <Group title={data.titles.apps}>
      <ul className="set-rows">
        {data.apps.map(a => <li key={a.bundle} className="rule" data-app={a.bundle}>
          <AppIcon app={a} />
          <span className="rule-text">{a.name}</span>
          <button type="button" className="icon-btn set-remove" aria-label={`移除 ${a.name}`} title="移除" onClick={() => flip(a)}><Icon name="close" /></button>
        </li>)}
      </ul>
      <AppPicker read={ctx.read} picked={data.apps} onToggle={flip} />
    </Group>}
  </div>;
}
