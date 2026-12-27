// Mac 应用里才有的一层，不画东西：程序坞角标跟着「等你」走；窗口不在眼前时，有事要主人、任务做完、任务卡住各说一次。
import { useEffect, useRef, useState } from 'react';
import type { InboxItem, NoticeTarget, PlanView, TaskView } from '@yuan/shared';
import { findNotices, noticeBridge, noticesOn, readTold, settle, writeTold } from './notices.ts';
import { useTaskPanel } from './task-panel.tsx';
import type { Grouped } from './ui-state.ts';
import { countWaiting, type Waiting } from './waiting.ts';

// 一件事往往几条推送前后脚到（票结束、清单走完、卡片出来），等它们落定再说。
const SETTLE_MS = 1000;
const inFront = () => !document.hidden && document.hasFocus();

export function DesktopNotices({ tasks, inbox, plans, waiting, onOpen }: {
  tasks: TaskView[]; inbox: InboxItem[]; plans: PlanView[]; waiting: Waiting & { grouped: Grouped }; onOpen: (target: NoticeTarget) => void;
}) {
  const [bridge] = useState(noticeBridge);
  const items = useTaskPanel()?.snapshot?.items ?? [];
  // 两张表都从空的换成读回来的，才算读到；没读到时算出来的 0 件不能拿去清角标、记账。
  const blank = useRef({ tasks, inbox });
  const loaded = tasks !== blank.current.tasks && inbox !== blank.current.inbox;
  const count = countWaiting(waiting, items);
  const found = findNotices({ grouped: waiting.grouped, plans, taskConvs: waiting.taskConvs });
  const now = useRef({ found, onOpen });
  // 上次记账以后跑起来过的：有的活不到一秒就做完，等落定时已经看不到它在跑了。
  const ran = useRef(new Set<string>());
  now.current = { found, onOpen };

  useEffect(() => {
    if (!bridge || !loaded) return;
    const timer = window.setTimeout(() => void bridge.postMessage({ op: 'badge', count }), SETTLE_MS / 4);
    return () => window.clearTimeout(timer);
  }, [bridge, loaded, count]);

  const keys = [...found.open.map(n => n.key), '', ...found.live, '', ...found.over.map(n => n.key)].join('\n');
  useEffect(() => {
    if (!bridge || !loaded) return;
    for (const key of now.current.found.live) ran.current.add(key);
    const timer = window.setTimeout(() => {
      const { told, due } = settle(readTold(), { ...now.current.found, live: [...ran.current] }, Date.now());
      writeTold(told); ran.current.clear();
      // 眼前看得到的、关了通知的，只记下来，不补发。
      if (inFront() || !noticesOn()) return;
      for (const { key, title, body, open } of due) void bridge.postMessage({ op: 'notify', id: key, title, body, open });
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [bridge, loaded, keys]);

  // 主人点了通知：应用可能是被它叫起来的，那时看板还没开，所以读到数据后也问一次。
  useEffect(() => {
    if (!bridge || !loaded) return;
    const take = () => void (bridge.postMessage({ op: 'take' }) as Promise<NoticeTarget | null>).then(target => { if (target) now.current.onOpen(target); });
    take();
    window.addEventListener('yuan:notice', take);
    return () => window.removeEventListener('yuan:notice', take);
  }, [bridge, loaded]);
  return null;
}
