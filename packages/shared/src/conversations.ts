// 对话：左栏里的每一行。元的主线只有一条（id 固定是 MAIN_CONV）；别的都是主人自己开的。
// 每条对话各有各的历史、各跑各的一轮，互不等。

export const MAIN_CONV = 'main';

/** main：元的主线。side：旁聊，挂在另一条对话下面，跟那条是同一个对象在说话。agent：直接跟本机的一个 agent（Claude Code、Codex、OpenCode……）说话，它在一个文件夹里干活。bot：一个 bot 的那条对话（见 bots.ts），由元的引擎换上它的岗位来答。 */
export type ConversationKind = 'main' | 'side' | 'agent' | 'bot';

export type ConversationView = {
  id: string;
  kind: ConversationKind;
  /** 主线是元的名字；bot 的对话是 bot 的名字；旁聊和直连对话没起名时是主人第一句话的开头，一句都没说时是空串。 */
  title: string;
  /** 旁聊挂在谁下面；别的是 null。旁聊不能再开旁聊，所以只有一层。 */
  parent: string | null;
  /** 直连对话才有，它的旁聊也带（和上面那条同一家、同一个文件夹）。model、effort 为 null 是跟模型页里那一家的默认。 */
  agent?: { id: string; label: string; cwd: string; model: string | null; effort: string | null;
    /** 这一家能挑的型号和档位；列不出来就是空的。 */
    models: { id: string; label: string; efforts: string[] }[] };
  /** bot 的对话才有，它的旁聊也带：哪个 bot。 */
  bot?: { id: string; name: string };
  /** 在左栏上面那一区。主线和 bot 的对话永远是；旁聊跟着它上面那条，不单独算。 */
  pinned: boolean;
  /** 同一区里的先后，小的在前。 */
  position: number;
  status: 'idle' | 'running' | 'failed';
  /** 正在做什么的那句（和 AgentStatus.doing 同一句），没在跑是 null。 */
  doing: string | null;
  /** 这一轮在等哪一家（和 AgentStatus.brain 同一份）；没在等不给。 */
  brain?: { label: string; switched: boolean };
  /** 最后一句话（谁说的都算）和它的时间；还没人说话是 null。mine：这句是主人说的。 */
  last: { text: string; at: string; mine: boolean } | null;
  /** 主人在任务栏里添加的任务：一条带任务标记的旁聊，任务面板列它，主线里有一张指过来的卡；归档就是做完。 */
  task?: true;
};

/** 能开直连对话的本机 agent。ok 为假时 word 是给主人看的原因（没装、没登录）。 */
export type ConversationAgent = { id: string; label: string; ok: boolean; word: string };

export type ConversationsResponse = { conversations: ConversationView[]; agents: ConversationAgent[] };

/** 开一条：旁聊只要说挂在谁下面；直连对话要说哪家、在哪个文件夹。任务是带 task 的旁聊，开完看板接着把这句话当第一句发进去。 */
export type NewConversation = { kind: 'side'; parent: string; /** 任务栏里添加的任务：值是任务的名字，当这条旁聊的标题。 */ task?: string } | { kind: 'agent'; agent: string; cwd: string };

/** 改一条：没给的不动。model、effort 只有带 agent 的对话能改。bot 的对话改 title 就是给 bot 改名（重名回 409），pinned 改不了。 */
export type ConversationPatch = { title?: string; pinned?: boolean; position?: number; model?: string | null; effort?: string | null };

/** 列表有变（开了、改了、归档了、最后一句变了、状态变了）：看板重读 GET /api/conversations。 */
export type ConversationStreamEvent = { type: 'conversations.changed'; data: Record<string, never> };

export const byPosition = (a: ConversationView, b: ConversationView) => a.position - b.position;

// bot 的对话永远在上区，和固定的直连对话一起按 position 排。
export const inTop = (c: ConversationView) => c.kind === 'bot' || (c.kind === 'agent' && c.pinned);

/** 左栏的摆法：上区是 bot 和固定的直连对话，下区是没固定的；旁聊按挂在谁下面分。 */
export function layout(list: readonly ConversationView[]) {
  const sides = new Map<string, ConversationView[]>();
  for (const c of list.filter(c => c.kind === 'side').sort(byPosition)) if (c.parent !== null) sides.set(c.parent, [...sides.get(c.parent) ?? [], c]);
  return { top: list.filter(inTop).sort(byPosition), bottom: list.filter(c => c.kind === 'agent' && !c.pinned).sort(byPosition), sides };
}

/** 没起名的：旁聊叫「新旁聊」，直连对话叫那一家的名字；bot 的对话 title 就是它的名字。 */
export const convTitle = (c: ConversationView) => c.title || (c.kind === 'side' ? '新旁聊' : c.agent?.label ?? '');
/** 路径的最后一段；元跑在 Windows 上时路径里是反斜杠。 */
export const lastPart = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** 左栏从上往下看得见的那几条（折起来的旁聊不算）：换到第几条的快捷键按这个数。 */
export function visibleOrder(list: readonly ConversationView[], folded: (id: string) => boolean) {
  const { top, bottom, sides } = layout(list);
  return [MAIN_CONV, ...top.map(c => c.id), ...bottom.map(c => c.id)].flatMap(id => [id, ...folded(id) ? [] : (sides.get(id) ?? []).map(c => c.id)]);
}

/** 主人那句里「> 」开头的是引的别人的话：回复它、在别处露一行时只要自己说的。 */
export const ownWords = (text: string) => text.split('\n').filter(l => !l.startsWith('> ')).join('\n').trim() || text.trim();
