// 元学到的东西：口味（从主人的反应里归纳的）和「学到的」那份摘要。

export type TasteDomain = 'communication' | 'work';
/** 一条证据：主人的一句原话，或他做的一个动作（改了文件、点了 👎）。有原话的带 event_id，能跳回去。 */
export type TasteEvidenceView = { quote: string; at: string; event_id: string | null };
export type TasteView = {
  id: string; domain: TasteDomain; rule: string; status: 'candidate' | 'active';
  evidence: TasteEvidenceView[];
  /** 最近一条反例之后，证据来自几件不同的事；到 need 就生效。 */
  episodes: number; need: number;
};
/** 生效的在前，再按最近有证据的在前；否决掉的不列。 */
export type TasteResponse = { rules: TasteView[] };

export type LearnedKind =
  | 'taste_active'         // 一条口味生效了；撤 = 否决
  | 'taste_back'           // 一条口味因为反例退回观察
  | 'memory_consolidated'  // 整理改了记忆；撤 = 回到整理前
  | 'skill_live'           // 学会一个技能、已生效；撤 = 归档
  | 'skill_pending'        // 以前夜里归纳的技能等主人在设置里点头；现在不再有新的
  | 'skill_trial_pass'     // 技能试用三次没被纠正
  | 'skill_archive'        // 提议归档：试用时被纠正过，或 90 天没用；批 = 归档
  | 'skill_revise'         // 提议改一个主人写的技能；批 = 换上这一版
  | 'skill_revised'        // 元改了自己学的技能；撤 = 换回改之前那版
  | 'prompt_proposed'      // 发新版带的提示词改动，主人改过这段所以没自动换
  | 'intro_read';          // 初识读完了一遍；撤 = 这次读出的、还没认的条目全划掉
export type LearnedAction = 'undo' | 'approve';
export type LearnedView = { id: number; kind: LearnedKind; artifact: string; line: string; action: LearnedAction | null; at: string };
export type LearnedResponse = { items: LearnedView[] };

/** 技能上线后的头三次使用：没被纠正过就转正。 */
export type SkillTrial = { uses: number; corrected: number; status: 'trial' | 'live' | 'failed' };
/** 设置「技能」里等主人定的提议：改一个技能（带改前改后全文），或归档一个技能。learned_id 用来批和拒。 */
export type SkillProposal = { learned_id: number; kind: 'revise' | 'archive'; name: string; line: string; before?: string; after?: string };
