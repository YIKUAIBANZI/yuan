import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import { KEYS } from './keys.ts';
import { useEffect, useState } from 'react';
import type { ReactNode, WheelEvent } from 'react';
import type { AgentStatus } from '@yuan/shared';
import { Signal, signalText, type Signals } from './signal.tsx';
import { askingStatus } from './ui-state.ts';
import type { Mood } from './look.tsx';
import type { AvatarState, FloatState, HeadStatus } from './ui-state.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

// 回得快的那几轮不换字，免得一句话里闪两下。
const ASKING_AFTER_MS = 2000;

/** 对话头：浮在对话上面的一条，消息从底下滑过去。左边展开钮，中间头像和压在它下沿的名字小胶囊（点了开合资料），右边任务面板的开合钮。整条可拖窗。 */
export function ChatHead({ who, name, state, avatar, mood, status: settled, asking, label, profileOpen, onProfile, expand, tasks, onWheel }: {
  /** 元的主线、bot 的对话点头像开合资料；元的旁聊画静的小元；直连对话和它的旁聊点不动；
   *  外部 AI 自带头像，点了开合它的连接页。名字下面一行小字说它现在的状态。 */
  who: 'yuan' | 'yuan-side' | { agent: string } | { bot: string } | { mark: ReactNode }; name: string; state: FloatState; avatar: AvatarState; /** bot 和直连对话的脸。 */ mood?: Mood; status: HeadStatus; label: string;
  /** 这会儿在等哪一家开口；没在等是 null。 */
  asking: AgentStatus['brain'] | null;
  profileOpen: boolean; onProfile: () => void;
  /** 左栏收着时才有展开钮。 */
  expand: { onClick: () => void; onEnter: () => void; onLeave: () => void } | null;
  /** 任务面板开着就是按下的；有事等你带件数角标，只有新进展带一个点，停上去说各有几件。 */
  tasks: { pressed: boolean; signals: Signals; onToggle: () => void };
  /** 顶栏盖在对话上却不是它的祖先，停在这里的滚轮要转给对话。 */
  onWheel: (event: WheelEvent<HTMLElement>) => void;
}) {
  const waiting = asking !== null && asking !== undefined;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), ASKING_AFTER_MS);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [waiting, name]);
  const status = waiting && slow ? askingStatus(asking) : settled;
  const line = <span className="who-tag">
    <span className="who-name">{name}</span>
    <span className="who-status" key={status.text} data-tone={status.tone}><Icon name={status.icon} /><span>{status.text}</span></span>
  </span>;
  return <header className="chat-head" data-drag="" onWheel={onWheel}>
    <div className="chat-head-lead">
      {expand && <button type="button" className="icon-btn head-toggle" aria-label="展开侧边栏" title="展开侧边栏"
        onClick={expand.onClick} onMouseEnter={expand.onEnter} onMouseLeave={expand.onLeave}><Icon name="sidebar" /></button>}
    </div>
    <div className="who">
      {who === 'yuan' || typeof who === 'object' && !('agent' in who)
        ? <button type="button" className="who-main" data-state={state} aria-label={label} title={label} aria-pressed={profileOpen} aria-controls={typeof who === 'object' && 'mark' in who ? undefined : 'workspace'} onClick={onProfile}>
          {who === 'yuan' ? <YuanAvatar state={avatar} size="id" animated /> : 'mark' in who ? who.mark : <Avatar name={who.bot} size="id" mood={mood} live />}{line}
        </button>
        : <div className="who-main" data-state={state} aria-label={label} title={label}>
          {who === 'yuan-side' ? <YuanAvatar state="idle" size="id" animated={false} /> : <Avatar name={who.agent} size="id" mood={mood} live />}{line}
        </div>}
    </div>
    <div className="chat-head-tools">
      <button type="button" className="icon-btn head-toggle" aria-label="任务" title={[`任务（${KEYS.workspace}）`, signalText(tasks.signals)].filter(Boolean).join(' · ')} aria-pressed={tasks.pressed} aria-controls="workspace" onClick={tasks.onToggle}>
        <Icon name="tasks" />
        <Signal {...tasks.signals} />
      </button>
    </div>
  </header>;
}
