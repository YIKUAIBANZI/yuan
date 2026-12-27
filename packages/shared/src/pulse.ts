/** 后台一拍在看板上的样子：元每小时的（do、watch），或某个 bot 每天的（follow）。 */
export type PulseRunView = {
  id: number;
  /** UTC ISO，这一拍判的时刻。 */
  at: string;
  kind: 'do' | 'watch' | 'follow';
  /** do、follow：这件事叫什么。 */
  title: string | null;
  /** null：起的那一轮还没结束。 */
  outcome: 'sent' | 'silent' | 'failed' | null;
  /** 起的那条来话；发了话的那次靠它跳到对话里那条。 */
  inbound_id: string | null;
  /** do：这一轮派出去的活。 */
  ticket_id: string | null;
};
/** runs 是最近 7 次起了轮的（先做、看到的），新的在前。 */
export type PulseView = { enabled: boolean; today: number; max: number; last_at: string | null; runs: PulseRunView[] };
export type PulseStreamEvent = { type: 'pulse.updated'; data: PulseView };
