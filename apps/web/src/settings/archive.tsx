// 设置 → 归档：收起来的直连对话、bot、旁聊、Space 文件。搜索框、分段、一类一组，一行一个「恢复」。
import { useState } from 'react';
import type { ArchiveKind, ArchiveResponse, ArchivedItem } from '@yuan/shared';
import { imeKey } from '../ime.ts';
import { Avatar } from '../avatar.tsx';
import { extOf } from '../task-files.tsx';
import { filesChanged } from '../file-url.ts';
import { Icon } from '../icon.tsx';
import { Segmented } from '../segmented.tsx';
import { shortTime } from '../side-rows.tsx';
import { Group, Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useSettings, type Send } from './use-settings.ts';

type Tab = ArchiveKind | 'all';

export function ArchiveSection({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, send } = useSettings<ArchiveResponse>(ctx.read, '/api/archive', ctx.stamp);
  const [tab, setTab] = useState<Tab>('all');
  const [query, setQuery] = useState('');
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  if (data.groups.length === 0) return <p className="set-none" role="status">暂无归档</p>;
  // 选的那类恢复光了，回「全部」。
  const page = data.groups.some(g => g.kind === tab) ? tab : 'all';
  if (page !== tab) setTab(page);
  const q = query.trim().toLowerCase();
  const hit = (item: ArchivedItem) => !q || [item.title, item.note ?? ''].some(f => f.toLowerCase().includes(q));
  const groups = data.groups.filter(g => page === 'all' || g.kind === page).map(g => ({ ...g, items: g.items.filter(hit) })).filter(g => g.items.length > 0);
  const tabs = data.groups.length > 1;
  return <div className="set-groups">
    <div className="arc-head">
      <label className="set-search">
        <Icon name="search" />
        <input type="search" aria-label="搜索归档" placeholder="搜索" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape' && query && !imeKey(e)) { e.preventDefault(); setQuery(''); } }} />
      </label>
      {tabs && <Segmented label="归档" options={[['all', '全部'], ...data.groups.map(g => [g.kind, g.label] as const)]} value={page} onChange={setTab} />}
    </div>
    <div key={page} className="set-groups">
      {groups.length === 0
        ? <p className="set-none">没有找到</p>
        : groups.map(g => <Group key={g.kind} title={page === 'all' || !tabs ? g.label : undefined} label={g.label}>
          <ul className="set-rows">{g.items.map(item => <Row key={item.id} kind={g.kind} item={item} send={send} />)}</ul>
        </Group>)}
    </div>
  </div>;
}

function Row({ kind, item, send }: { kind: ArchiveKind; item: ArchivedItem; send: Send }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const restore = async () => {
    setBusy(true); setFailed(null);
    const error = await send(`/api/archive/${kind}/${encodeURIComponent(item.id)}/restore`, 'POST');
    if (error === null && kind === 'file') filesChanged();
    setFailed(error);
    setBusy(false);
  };
  return <li className="cat" data-archived={item.id} data-kind={kind}>
    <div className="cat-row">
      <Mark kind={kind} item={item} />
      <span className="cat-text"><span className="cat-name">{item.title}</span>{item.note !== null && <span className="cat-blurb">{item.note}</span>}</span>
      <time className="arc-time" dateTime={item.archived_at}>{shortTime(item.archived_at)}</time>
      <button type="button" className="btn btn-soft cat-btn" disabled={busy} aria-label={`恢复 ${item.title}`} onClick={() => void restore()}>
        {busy && <i className="pulse-ring" aria-hidden="true" />}恢复
      </button>
    </div>
    <Why text={failed} />
  </li>;
}

/** 左边的标：直连对话是那一家的头像，bot 是它自己的头像，旁聊一枚图标，文件写扩展名。 */
function Mark({ kind, item }: { kind: ArchiveKind; item: ArchivedItem }) {
  if (kind === 'agent' || kind === 'bot') return <Avatar name={item.agent ?? item.title} size="m" />;
  const ext = kind === 'file' ? extOf(item.title).toUpperCase() : '';
  return <span className="cat-mark">{ext ? <span className="arc-ext">{ext}</span> : <Icon name={kind === 'side' ? 'branch' : 'file'} />}</span>;
}
