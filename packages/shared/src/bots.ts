// bot：元的专岗。一套配置（名字、岗位说明、常用技能、先派给谁、资料文件夹），有自己一条对话；主人能直接跟它聊。
// 它不是另一个进程：它那条对话由元的引擎来答，只是换了岗位说明、先列它常用的技能。

export type BotView = {
  notes?: string; checks?: string;
  id: string;
  name: string;
  /** 岗位说明：这个岗做什么、怎么交代活。叠在系统提示后面。空串是刚建、还在问主人。 */
  role: string;
  /** 它常用的技能名（技能库里的）：排在它那份单子最前面，别的它也能用。已经不在库里的不列。 */
  skills: string[];
  /** 它认领的外部服务（连接器里的服务名）：元不再装这几台，它也只带这几台。空的是没认领，带没人认领的。 */
  mcp: string[];
  /** 它派活时先派给哪个工人；null 是照元平时的挑法。 */
  worker: string | null;
  /** 它那条对话的 id（ConversationView.id）。 */
  conv: string;
  /** 它专门用哪家当大脑；null 是跟元。存着的那家断开或停用了，core 这一轮照跟元办，这里原样给。 */
  brain: BotBrain | null;
  /** 头像，到岗时发一个，主人能换；null 是没发过的（已经不在岗），看板按 defaultLook 画。 */
  look: import('./look.ts').Look | null;
  /** 它自己每天回头看一眼：上次的事完没完、接着推什么（B34）。 */
  pulse: BotPulseView;
  /** 它的资料文件夹：放长期反复用的材料。默认的那个可能还没建。 */
  folder: BotFolder;
};

/** custom：不跟着名字走的，主人指过，或改名前就有资料、留在原处；false 是默认的 workspace/bots/<名字>。 */
export type BotFolder = import('./attachments.ts').FolderRef & { custom: boolean };

/** last_at 是上次看的时刻，看了没话说也算；runs 是最近 7 次真起了轮的，新的在前。 */
export type BotPulseView = { enabled: boolean; last_at: string | null; runs: import('./pulse.ts').PulseRunView[] };

/** bot 专门挑的大脑：哪一家（模型页连上的）、型号、档位。model 为 null 是用这家在模型页的默认，这时 effort 也是 null。 */
export type BotBrain = { brain: import('./index.ts').BrainId; model: string | null; effort: string | null };

/** 元提议设的一个 bot：跟在元那句话下面的卡上画的东西。是提议那一刻的样子，走到哪了看 BotsResponse.proposals。 */
export type BotProposal = { id: string; name: string; role: string; skills: string[] };

/** 一条提议走到哪了：open 等主人点；created 建了（conv 是它那条对话，归档了就不给）；declined 主人点了不用。 */
export type ProposalState = { id: string; name: string; state: 'open' | 'created' | 'declined'; conv?: string };

/** proposals、routines：元和 bot 提过的全部（不多），卡按 id 来这里查自己该画成哪样。 */
export type BotsResponse = { bots: BotView[]; proposals: ProposalState[]; routines: RoutineState[] };

/** bot 提议的一条定时：它那句话下面的卡。prompt 是到点交给它的原话，主人点「添加」等于认了这段话，卡上给全文。 */
export type RoutineProposal = { id: string; name: string; cron: string; prompt: string };

/** 走到哪了：open 等主人点；added 加了；declined 主人点了不用；replaced 它又提了一版，这张不画。tried：点过「先跑一次」。 */
export type RoutineState = { id: string; state: 'open' | 'added' | 'declined' | 'replaced'; schedule_id?: string; tried?: true };

/** 建一个：看板只给名字，岗位说明它在自己的对话里问清楚了自己定，再挑技能。
 *  给了 role 就直接用（元替主人建、测试），技能当场挑。怎么建的都一样：建好它马上在自己的对话里先开口。名字和现有的 bot 重了回 409。 */
export type NewBot = { name: string; role?: string };

/** 改一个：没给的不动。 */
export type BotPatch = { notes?: string; checks?: string; name?: string; role?: string; skills?: string[]; mcp?: string[]; worker?: string | null; /** null 是回到跟元。 */ brain?: BotBrain | null; look?: import('./look.ts').Look; /** 每天回头看一眼的开关。 */ pulse?: boolean; /** 已有文件夹的绝对路径；null 是回到默认的。 */ folder?: string | null };

/** bot 的配置变了（建了、改了、归档了、恢复了、回头看了一眼）：看板重读 GET /api/bots。对话列表另有 conversations.changed。 */
export type BotStreamEvent = { type: 'bots.changed'; data: Record<string, never> };

/** 元交给 bot 的东西，落在 bot 那条对话里：一张票、元对它提问的回答，或者元给在做的票补的话。看板把它画成一张「元交来」的卡。 */
export type Handoff =
  | { kind: 'ticket'; ticket_id: string; title: string; goal: string; deliverable: string; acceptance: string[]; context?: string; avoid?: string; /** 清单里的一步：直接上一步交来的。有这个字段（空的也算）就是接力里的活。 */ upstream?: Upstream[] }
  /** from 不给是元答的；给了是上一步那个专岗答的。 */
  | { kind: 'answer'; ticket_id: string; text: string; from?: string }
  /** 元给没做完的票补的一句：推进、补充、纠偏。 */
  | { kind: 'steer'; ticket_id: string; text: string }
  /** 下一步的专岗在问：ticket_id 是被问的那张旧票，asker 是在等的那张。 */
  | { kind: 'ask'; ticket_id: string; asker: string; from: string; to: string; title: string; text: string };

/** 交接单：专岗做完清单里自己那一步填的，下一步只看得到它和交的文件。都是专岗自己说的。 */
export type HandBack = { summary: string; outputs: { path: string; what: string }[]; checks: { item: string; met: 'yes' | 'no' | 'unknown'; how: string }[]; decisions: string[]; open: string[] };
export type Upstream = { key: string; title: string; by: string; hand: HandBack };
/** 做一步时问的一句；to 是哪个专岗，null 是问元。answer 不给是还在等。 */
export type PeerAsk = { to: string | null; question: string; at: string; answer?: string; answered_at?: string };

/** 一张票是交给哪个 bot 的（TaskView.bot）。这种票没有工人、没有分支，不用主人点验收。 */
export type TaskBot = { id: string; name: string; conv: string; /** 在等哪个专岗答它；没有就是在等元。 */ asking?: string; /** bot 归档了：它那条对话打不开，看板上这张票的行不能点。 */ archived?: true };
