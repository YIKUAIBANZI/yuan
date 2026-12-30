// 设置 → 浏览器与电脑 → 电脑操控：开关；开着时还没给的系统权限（当场去要，授完自己变，都给了就不占地方）和操作前需要确认的应用（从本机应用里挑）。
import { useEffect, useState } from 'react';
import type { ComputerApp, ComputerRequest, ComputerResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { AppIcon, AppPicker } from './app-picker.tsx';
import { Group, Row, Switch, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useFlash, useSettings } from './use-settings.ts';

export const COMPUTER_API = '/api/settings/computer';
export const COMPUTER_ITEMS = { computer: '电脑操控' };
// 主人去系统设置里点授权，回来不用刷新。
const RECHECK_MS = 2000;

export function ComputerGroups({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send, reload } = useSettings<ComputerResponse>(ctx.read, COMPUTER_API, ctx.stamp);
  const [busy, setBusy] = useState(false);
  const [why, flash] = useFlash();
  const missing = data?.permissions?.filter(p => !p.granted) ?? [];
  const waiting = missing.length > 0;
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
  return <>
    <div>
      <Group title="电脑">
        <Row setting="computer" label={COMPUTER_ITEMS.computer} line={data.line} htmlFor="computer-on">
          <Switch id="computer-on" on={data.state !== 'off'} disabled={busy} onToggle={() => void toggle()} />
        </Row>
        {missing.map(p => <Row key={p.id} label={p.label} line={p.state} warn>
          {p.action && <button type="button" className="btn btn-soft" data-permission={p.id} onClick={() => void send(`${COMPUTER_API}/permissions/${p.id}/request`, 'POST').then(flash)}>{p.action}</button>}
        </Row>)}
      </Group>
      <Why text={why ?? (data.state === 'failed' && !busy ? data.why ?? null : null)} />
    </div>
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
  </>;
}
