// 看板和 Mac 壳之间说通知和角标的那几句（桥名 yuanNotify）。发不发、发什么由看板定，壳只管交给系统。
/** 点了通知落到哪件事；壳原样存着、原样还回来，不看里面。 */
export type NoticeTarget = { kind: 'task' | 'plan' | 'inbox' | 'wait' | 'conv'; id: string };
/** ask：系统还没问过主人。 */
export type NoticePermission = 'allowed' | 'denied' | 'ask';
export type NoticeCommand =
  /** 程序坞角标；0 是不显示。 */
  | { op: 'badge'; count: number }
  /** 没问过授权时，第一条会让系统弹框问；被拒了就安静。回 NoticePermission。 */
  | { op: 'notify'; id: string; title: string; body: string; open: NoticeTarget }
  /** 回 NoticePermission，不弹框。 */
  | { op: 'state' }
  /** 打开系统设置里的通知那页。 */
  | { op: 'settings' }
  /** 取走主人刚点的那条通知的落点（NoticeTarget，没有是 null），取一次就没了。壳有新的会发 yuan:notice 事件叫看板来取。 */
  | { op: 'take' };
