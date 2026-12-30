// 「元的浏览器」下面那一行：现在用哪个 Profile、连没连上、差哪一步；「更换」打开选择面板。名字、邮箱、状态都来自 core。
import { useEffect, useRef, useState } from 'react';
import type { BrowserProfileAction, BrowserResponse } from '@yuan/shared';
import { Sheet } from '../sheet.tsx';
import { ProfilePanel } from './browser-profile-panel.tsx';
import { BrowserIcon, Face, Mail, StatusWord, Unfold, isCalm, type Profile } from './browser-profile-parts.tsx';
import { Why } from './parts.tsx';

/** 交给 core 做的几件：成了回 null，没成回原因。 */
export type ProfileActs = {
  pick: (id: string | null) => Promise<string | null>; link: (action: BrowserProfileAction) => Promise<string | null>;
  window: (open: boolean) => Promise<string | null>; refresh: () => Promise<string | null>;
};

/** on：元的浏览器开着。disabled：开关或登录窗口那一下还没完。 */
export function ProfileCard({ profile, login, on, disabled, acts }: { profile: Profile; login: BrowserResponse['window']; on: boolean; disabled: boolean; acts: ProfileActs }) {
  const { value, options, status } = profile;
  const row = useRef<HTMLDivElement>(null); const change = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<{ open: boolean; start: 'grid' | 'link'; n: number }>({ open: false, start: 'grid', n: 0 });
  // picked：刚换好，等着接上去连；linking：连接或安装那一下还没回来。
  const [picked, setPicked] = useState(false); const [linking, setLinking] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  // 换了别的，前一个没回来的就不算数了。
  const run = useRef(0);
  const link = async (action: BrowserProfileAction) => {
    const mine = ++run.current;
    setLinking(true); setWhy(null);
    const failed = await acts.link(action);
    if (mine !== run.current) return;
    setLinking(false); setWhy(failed);
  };
  const pick = async (id: string | null) => {
    setWhy(null);
    const failed = await acts.pick(id);
    setWhy(failed);
    if (failed !== null) return false;
    run.current++;
    setLinking(false); setPicked(on);
    return true;
  };
  useEffect(() => {
    if (!picked) return;
    setPicked(false);
    if (status?.action?.id === 'connect') void link('connect');
  }, [picked]);
  // 先把焦点放到「更换」上：面板关了，焦点就回到打开它之前的地方。
  const open = (start: 'grid' | 'link') => { change.current?.focus(); setWhy(null); setPanel(p => ({ open: true, start, n: p.n + 1 })); };
  const close = () => { setPanel(p => ({ ...p, open: false })); setWhy(null); };
  const done = () => {
    close();
    if (!isCalm()) row.current?.animate([{ backgroundColor: 'var(--hl)' }, { backgroundColor: 'var(--hl)', offset: .4 }, {}], { duration: 900, easing: 'ease' });
  };
  const now = options.find(o => o.id === value);
  if (!now) return null;
  const quiet = (picked || linking) && status?.action?.id === 'connect';
  const app = profile.browsers.find(b => b.name === now.group);
  const action = quiet ? undefined : status?.action;
  const shown = on || login?.open === true;
  return <>
    <Unfold open={shown}>
      <div ref={row} className="pf-now" data-acts={!login?.open && (action || login?.action) ? 2 : 1}>
        <Face option={now} options={options} size="now"><BrowserIcon app={app} /></Face>
        <div className="pf-now-text">
          <div className="pf-now-top"><span className="pf-now-name">{now.label}</span>{status && <StatusWord status={status} quiet={quiet} />}</div>
          <span className="pf-now-line" data-warn={login?.warn}>{login?.state ?? (now.email ? <Mail text={now.email} /> : now.note ?? now.group)}</span>
        </div>
        <div className="pf-now-acts">
          {action && <button type="button" className="btn" data-profile-action={action.id} disabled={disabled} onClick={() => { open('link'); if (action.id === 'connect') void link('connect'); }}>{action.label}</button>}
          {login?.action && <button type="button" className="btn" data-window={login.open ? 'open' : 'closed'} disabled={disabled} onClick={() => void acts.window(!login.open).then(setWhy)}>{login.action}</button>}
          {!login?.open && <button ref={change} type="button" className="btn" data-setting={shown ? 'profile' : undefined} disabled={disabled} onClick={() => open('grid')}>更换</button>}
        </div>
      </div>
      {/* 面板关了才回来的原因，写在这一行下面。 */}
      <Why text={panel.open ? null : why} />
    </Unfold>
    <Sheet id="profile-panel" label={`更换 ${profile.label}`} open={panel.open} onClose={close} className="pf-sheet">
      <ProfilePanel key={panel.n} start={panel.start} profile={profile} login={login} on={on} why={why} setWhy={setWhy} quiet={quiet} linking={linking}
        acts={acts} pick={pick} link={action => void link(action)} onClose={close} onDone={done} />
    </Sheet>
  </>;
}
