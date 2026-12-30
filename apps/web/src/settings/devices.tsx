// 设置 → 通用 → 设备：哪些地方登着看板。一台一行，久没用的收着；点「撤销」后有几秒能反悔，过了才真的撤。
import { useEffect, useRef, useState } from 'react';
import type { DeviceView, DevicesResponse } from '@yuan/shared';
import { Cmd } from '../cmd.tsx';
import { Icon } from '../icon.tsx';
import { formatThreadTime } from '../thread-state.ts';
import { Fold, Group } from './parts.tsx';
import { PhoneInvite } from './phone-invite.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useSettings } from './use-settings.ts';

const API = '/api/settings/devices';
export const DEVICES_LABEL = '设备';
// 每配对一次就多一台，攒多了先收着：正用着的和最近用过的几台够看。
const RECENT = 4;
const cutOf = (read: SettingsContext['read'], id: string) => read(`/api/privileged/sessions/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: '{}' });
/** 点了撤销以后能收回多久；和样式里那条从满到空的线同长（tokens.css 的 --undo）。 */
const undoMs = () => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--undo')) * 1000;

export function Devices({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, reload } = useSettings<DevicesResponse>(ctx.read, API, ctx.stamp);
  const [leaving, setLeaving] = useState<string[]>([]);
  const [pairing, setPairing] = useState(false);
  const [open, setOpen] = useState(false);
  // 记下点「连手机」时有几台：多出一台就是扫成了，码收起来。
  const [inviting, setInviting] = useState<number | null>(null);
  const timers = useRef(new Map<string, number>());
  const read = useRef(ctx.read);
  read.current = ctx.read;
  const start = (id: string) => {
    setLeaving(list => [...list, id]);
    timers.current.set(id, window.setTimeout(() => {
      timers.current.delete(id);
      void cutOf(read.current, id).then(() => { setLeaving(list => list.filter(x => x !== id)); void reload(); });
    }, undoMs()));
  };
  const undo = (id: string) => { window.clearTimeout(timers.current.get(id)); timers.current.delete(id); setLeaving(list => list.filter(x => x !== id)); };
  // 没等到时间就离开：已经点了撤销的照撤。
  useEffect(() => {
    const pending = timers.current;
    return () => { for (const [id, timer] of pending) { window.clearTimeout(timer); void cutOf(read.current, id); } pending.clear(); };
  }, []);
  const count = data?.devices.length ?? 0;
  useEffect(() => { if (inviting !== null && count > inviting) setInviting(null); }, [count, inviting]);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const rows = (list: DeviceView[]) => <ul className="set-rows">
    {list.map(d => <Device key={d.id} device={d} leaving={leaving.includes(d.id)} onRevoke={() => start(d.id)} onUndo={() => undo(d.id)} />)}
  </ul>;
  const older = data.devices.slice(RECENT);
  // 只多一台，不值得收。
  const fold = older.length > 1;
  return <Group title={DEVICES_LABEL} className="devices" setting="devices">
    {rows(data.devices.slice(0, RECENT))}
    {fold && <Fold label="其他设备" value={`${older.length} 台`} open={open} onToggle={() => setOpen(!open)} />}
    {(open || !fold) && older.length > 0 && rows(older)}
    {pairing ? <div className="device-pair"><Cmd text={data.pair} /></div>
      : <button type="button" className="set-add" onClick={() => setPairing(true)}><span className="set-add-mark"><Icon name="plus" /></span>添加设备</button>}
    {data.phone && (inviting !== null ? <PhoneInvite read={ctx.read} />
      : <button type="button" className="set-add" onClick={() => setInviting(count)}><span className="set-add-mark"><Icon name="plus" /></span>连接手机</button>)}
  </Group>;
}

function Device({ device: d, leaving, onRevoke, onUndo }: { device: DeviceView; leaving: boolean; onRevoke: () => void; onUndo: () => void }) {
  return <li className="set-row device" data-device={d.id} data-online={d.online ? '' : undefined} data-leaving={leaving ? '' : undefined}>
    <i className="set-dot" data-tone={d.online ? 'ok' : undefined} aria-hidden="true" />
    <span className="set-row-label">{d.label}</span>
    <span className="set-row-value">{leaving ? '已撤销' : d.current ? '本机' : d.online ? '在线' : d.last_seen && <time dateTime={d.last_seen}>{formatThreadTime(d.last_seen)}</time>}</span>
    {!d.current && (leaving
      ? <button type="button" className="link-btn link-accent device-act" onClick={onUndo}>撤销移除</button>
      : <button type="button" className="link-btn device-act" onClick={onRevoke}>撤销</button>)}
    {leaving && <i className="device-undo" aria-hidden="true" />}
  </li>;
}
