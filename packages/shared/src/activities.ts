// 活动日志：元和每个 bot 做过的事，一件一行。从轮次、步骤、票现算出来，另存的只有标题、结果句和当时的岗位说明版本。

/**
 * 一件事走到哪了，全由账本判，不听模型自报：
 * done 有东西作证（交了文件、票做完、账本上有动作回执）；replied 办了、但没有东西作证；running 还有轮或派出去的活在跑；
 * wait 在等主人；failed 没做成；stopped 主人停的；silent 跑了没出声。
 */
export type ActivityState = 'done' | 'replied' | 'running' | 'wait' | 'failed' | 'stopped' | 'silent';
export const ACTIVITY_WORDS: Record<ActivityState, string> = { done: '已完成', replied: '已处理', running: '进行中', wait: '待处理', failed: '未完成', stopped: '已停止', silent: '无需提醒' };

/** 谁叫起来的：主人说的、定时、元交来的、自己接着做的（清单、工人汇报、每小时一拍）、到岗。 */
export type ActivitySource = 'chat' | 'schedule' | 'assign' | 'self' | 'opener';
export const ACTIVITY_SOURCES: Record<ActivitySource, string> = { chat: '你的要求', schedule: '定时', assign: '元交办', self: '自动继续', opener: '到岗' };

/** 一行。id 是头一轮的轮号；同一件事后来的几轮（工人汇报、答复、接着做）并在里面。 */
export type ActivityItem = {
  id: string; state: ActivityState; source: ActivitySource;
  /** 它做了什么。模型还没写、写不出时从文件、步骤、任务名里拼，不用主人的原话。 */
  title: string;
  /** 最后成了什么样，一句。没有话可写时是 null，看板只写状态词。 */
  result: string | null;
  /** 最后一轮结束的时刻；还在跑的是它开始的时刻。UTC。 */
  at: string;
  /** 主人按的 👍 / 👎，和对话里那句的是同一个。 */
  rating: 'praise' | 'reject' | null;
  /** 主人写的「哪里不对」。 */
  note: string | null;
};

/** GET /api/activities?conv=<对话号>&before=<next>。conv 给元的主线或某个 bot 的对话，它们的旁聊一起算。
 *  marked：上次复盘之后主人标过（👎 或写了话）的有几件。 */
export type ActivitiesResponse = { items: ActivityItem[]; next: string | null; marked: number };

export type ActivityRound = {
  turn_id: string; source: ActivitySource; started_at: string; ended_at: string | null;
  /** 叫起这一轮的那句：主人的原话、定时叫什么、票的标题。 */
  said: string | null;
  /** 主人那句或定时那次的来话号，跳回对话用；没有就不能跳。conv 是它在哪条对话。 */
  jump: { event_id: string; conv: string } | null;
  steps: import('./agent.ts').AgentStep[]; files: import('./agent.ts').AgentFile[];
  /** 用的哪个模型，显示名或型号；记录过了 400 天就没了。 */
  model: string | null;
};
/** GET /api/activities/:id */
export type ActivityDetail = ActivityItem & {
  /** 评价和批注落在哪一轮上（最后说了话的那轮）：看板拿它走 POST /api/feedback。 */
  rate_id: string;
  rounds: ActivityRound[];
  /** 派给工人的活，点开是任务详情。 */
  tasks: { id: string; title: string; word: string }[];
  /** 做这件事时岗位说明是第几版、现在是第几版；元自己的和以前没记的是 null。 */
  role: { version: number; latest: number } | null;
};
/** PUT /api/activities/:id/note → ActivityItem。空串是删掉。 */
export type ActivityNotePut = { note: string };
export const ACTIVITY_NOTE_MAX = 500;
/** 有几件标过的才值得归类：看板这时才给「复盘」。 */
export const REVIEW_MIN = 3;

/** 某条对话（元的主线或 bot 的）的活动变了：开着那一页的重读第一页。 */
export type ActivityStreamEvent = { type: 'activities.changed'; data: { conv: string } };
