// 推荐：元从主人说过的话、近期的事、任务和记忆里想出来的「接下来可以做」，任务面板上最多三条。
export type SuggestionView = {
  id: string;
  /** 这件事叫什么。 */
  title: string;
  /** 为什么现在提，对主人说的一句。 */
  why: string;
  /** 主人点了之后替他发给元的那句话。 */
  ask: string;
};
/** 只给 live 的，按元排的先后。 */
export type SuggestionsResponse = { suggestions: SuggestionView[] };
/** 这一组换了（重新想过、点了去做、点了不要）就推一次，带的是换完之后的整组。 */
export type SuggestionStreamEvent = { type: 'suggestions.updated'; data: SuggestionsResponse };
