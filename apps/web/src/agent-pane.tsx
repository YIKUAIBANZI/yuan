import { useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { ProfileResponse, TextFileResponse, TextName } from '@yuan/shared';
import type { MemoryListResponse } from '@yuan/shared/memory';
import { excerpt } from './format.ts';
import { Icon, type IconName } from './icon.tsx';
import { LookButton } from './look-page.tsx';
import { PROFILE_TABS, type ProfileTab } from './route.ts';
import { Segmented } from './segmented.tsx';
import { ThreadBody } from './thread-body.tsx';
import type { AvatarState } from './ui-state.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
const TEXTS = ['SOUL.md', 'AGENTS.md'] as const;
export const TEXT_TITLES: Record<TextName, string> = { 'SOUL.md': '人设', 'AGENTS.md': '规矩' };

export type Profile = {
  profile: ProfileResponse | 'loading' | 'failed';
  /** 卡上露的内容：两份文本的开头，记忆里的头几条。 */
  peek: Record<TextName | 'memory', string>;
};

/** 资料页要的数据：stamp 变了重读（元说完一轮可能改了自己）。 */
/** wanted 为假时不拉：上一次读到的留着，再打开先照它画。 */
export function useProfile(read: Read, stamp: string, wanted: boolean): Profile {
  const [profile, setProfile] = useState<Profile['profile']>('loading');
  const [peek, setPeek] = useState<Profile['peek']>({ 'SOUL.md': '', 'AGENTS.md': '', memory: '' });
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    read('/api/profile').then(async r => { if (!r.ok) throw new Error(); const body = await r.json() as ProfileResponse; if (live) setProfile(body); }).catch(() => { if (live) setProfile(p => p === 'loading' ? 'failed' : p); });
    const look = (key: keyof Profile['peek'], path: string, text: (body: unknown) => string) => {
      read(path).then(async r => {
        if (!r.ok) return;
        const next = text(await r.json());
        if (live) setPeek(p => ({ ...p, [key]: next }));
      }).catch(() => { /* 卡上少一段摘要 */ });
    };
    for (const name of TEXTS) look(name, `/api/texts/${name}`, body => excerpt((body as TextFileResponse).content));
    look('memory', '/api/memory/items', body => {
      const { preferences, profile: about } = body as MemoryListResponse;
      return [...preferences, ...about].slice(0, 4).map(m => m.text).join(' · ');
    });
    return () => { live = false; };
  }, [read, stamp, wanted]);
  return { profile, peek };
}

export type ProfilePage = 'memory' | 'intro' | 'look';

/** 头像下面分两格：做过的事，和原来那些卡。runs 是画好的活动列表。 */
export type ProfileTabs = { tab: ProfileTab; onTab: (tab: ProfileTab) => void; runs: ReactNode };
export function ProfileSwitch({ tab, onTab }: ProfileTabs) {
  return <Segmented className="ws-tabs" options={PROFILE_TABS} value={tab} onChange={onTab} label="资料" />;
}

/** 元的资料：大头像（点它去换）、名字（点上去就能改）；「配置」里人设（SOUL.md）、规矩（AGENTS.md）、记忆三张卡，直接露内容。技能、渠道、模型的家在设置。 */
export function ProfilePane({ name, avatar, data, forgets, tabs, onText, onPage, onRename }: {
  name: string; avatar: AvatarState; data: Profile; forgets: number; tabs: ProfileTabs;
  onText: (name: TextName) => void; onPage: (page: ProfilePage) => void; onRename: (name: string) => unknown;
}) {
  return <div className="profile" aria-label="元的资料">
    <div className="profile-who" aria-label="元的名字">
      <LookButton onClick={() => onPage('look')}><YuanAvatar state={avatar} size="l" animated /></LookButton>
      <NameEdit key={name} name={name} onRename={onRename} />
    </div>
    <ProfileSwitch {...tabs} />
    {tabs.tab === 'runs' ? tabs.runs : <>
      {data.profile === 'failed' && <p className="ws-empty" role="alert">资料读取失败</p>}
      <ul className="profile-cards">
        <ProfileCard icon="heart" tone={1} label={TEXT_TITLES['SOUL.md']} body={data.peek['SOUL.md']} text="SOUL.md" onClick={() => onText('SOUL.md')} />
        <ProfileCard icon="book" tone={2} label={TEXT_TITLES['AGENTS.md']} body={data.peek['AGENTS.md']} text="AGENTS.md" onClick={() => onText('AGENTS.md')} />
        <ProfileCard wide icon="layers" tone={5} label="记忆" body={data.peek.memory} warn={forgets > 0 ? `${forgets} 条要忘` : undefined} page="memory" onClick={() => onPage('memory')} />
      </ul>
    </>}
  </div>;
}

/** 名字：点上去就是在改，回车或移开保存，Esc 或清空就还原。元和自己加的工人共用。 */
export function NameEdit({ name, onRename }: { name: string; onRename: (name: string) => unknown }) {
  const [text, setText] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  const commit = () => { const next = text.trim(); if (!next) setText(name); else if (next !== name) void Promise.resolve(onRename(next)).catch(() => setText(name)); };
  return <input ref={input} className="profile-name-input" aria-label="名字" value={text} maxLength={20} onChange={e => setText(e.target.value)} onBlur={commit}
    onKeyDown={e => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) input.current?.blur();
      if (e.key === 'Escape') { e.stopPropagation(); setText(name); requestAnimationFrame(() => input.current?.blur()); }
    }} />;
}

/** 资料里的一张卡：图标（或头像）、名字，底下露里面的内容；wide 占满一行。page、text 是退回来时焦点找它用的。 */
export function ProfileCard({ icon, tone, label, body, warn, wide, page, text, hint, onClick }: {
  icon: IconName | ReactElement; tone?: 1 | 2 | 3 | 4 | 5; label: string; body?: string; warn?: string; wide?: boolean; page?: string; text?: TextName; hint?: string; onClick: () => void;
}) {
  return <li data-wide={wide || undefined}><button type="button" className="profile-card" data-page={page} data-text={text} title={hint} onClick={onClick}>
    <span className="profile-mark" data-tone={tone}>{typeof icon === 'string' ? <Icon name={icon} /> : icon}</span>
    <span className="profile-card-text">
      <span className="profile-card-label">{label}{warn && <span className="profile-card-warn">{warn}</span>}</span>
      {body && <span className="profile-card-body">{body}</span>}
    </span>
  </button></li>;
}

/** 资料页推进去的一页：返回钮 + 标题（+ 标题右边一样东西，比如保存状态）+ 内容。 */
export function SubPage({ title, onBack, backLabel = '返回资料', tail, children }: { title: string; onBack: () => void; backLabel?: string; tail?: ReactNode; children: ReactNode }) {
  return <section className="thread" aria-label={title}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label={backLabel} title={backLabel} onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">{title}</span></h2></div>
      {tail}
    </header>
    <ThreadBody>{children}</ThreadBody>
  </section>;
}
