// 主人点在元（或 bot、直连 agent）某一句上的表情，和对某一句的回复。
import type { Rating } from './index.ts';

/** 一点就上的那一排，顺序就是界面上的顺序。 */
export const QUICK_REACTIONS = ['👍', '👎', '❤️', '😂', '😮', '🙏'] as const;

/** 同时是评价信号的两个（B20）：按轮记在 feedback，两个只留一个；别的表情按那一句记在 reactions。 */
export const REACTION_RATING: Readonly<Record<string, Rating>> = { '👍': 'praise', '👎': 'reject' };

/** PUT /api/messages/:event_id/reactions 的体：on 为假是收回。只认元这边说的话。 */
export type ReactionPut = { emoji: string; on: boolean };
/** 改完之后那一句上的全部表情（👍 / 👎 在前）。 */
export type ReactionsResponse = { reactions: string[] };
