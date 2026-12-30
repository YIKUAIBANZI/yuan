import { MAIN_CONV } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import { Fold, currentMark, shortTime } from './side-rows.tsx';
import { Signal, signalText, type Signals } from './signal.tsx';
import type { ConversationView } from '@yuan/shared';
import type { AvatarState } from './ui-state.ts';
import type { teamOf } from './waiting.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

export type Team = ReturnType<typeof teamOf>;

const FACES = 3;

/** 左栏最上面的元：比下面每一行都大，不跟着列表滚。底下那一条是谁在给它干活、几件进行中，点了开任务。 */
export function ChiefRow({ avatar, name, last, signals, team, current, subs, folded, onFold, onOpen, onTasks }: {
  avatar: AvatarState; name: string; last: { text: string; at: string | null } | null; signals: Signals; team: Team;
  current: string; subs: ConversationView[]; folded: boolean; onFold: (on: boolean) => void; onOpen: () => void; onTasks: () => void;
}) {
  return <div className="side-item chief" data-fold={subs.length > 0 ? '' : undefined}>
    <button type="button" className="side-row side-yuan" data-conv={MAIN_CONV} aria-current={currentMark(MAIN_CONV, current, folded ? subs : [])} title={signalText(signals) || undefined} onClick={onOpen}>
      <YuanAvatar state={avatar} size="id" animated={false} />
      <span className="side-row-main">
        <span className="side-row-line"><span className="side-row-name">{name}</span>{last?.at && <time className="side-row-time" dateTime={last.at}>{shortTime(last.at)}</time>}</span>
        <span className="side-row-line"><span className="side-row-sub">{last?.text}</span><Signal {...signals} /></span>
      </span>
    </button>
    <button type="button" className="chief-team" title={team.names.join('、') || undefined} onClick={onTasks}>
      {team.names.length > 0 && <span className="faces" aria-hidden="true">{team.names.slice(0, FACES).map(n => <Avatar key={n} name={n} size="row" />)}</span>}
      <span className="chief-count">{team.count > 0 ? <><b>{team.count}</b> 件进行中</> : '暂无任务'}</span>
      <Icon name="tasks" />
    </button>
    {subs.length > 0 && <Fold folded={folded} count={subs.length} onFold={onFold} />}
  </div>;
}
