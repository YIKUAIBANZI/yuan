// 推送（ADR-034、ADR-040）：工人只本地提交，推送一律由 core 执行；看板 diff 卡按这里的字段渲染。
// review 顺序固定：新增的敏感文件 → 删除的文件 → 元替你拍的板 → diffstat（D52、ADR-035）。
export type PushReviewSection =
  | { kind: 'sensitive_added'; items: string[] }
  | { kind: 'deleted'; items: string[] }
  | { kind: 'delegations'; items: { question: string; answer: string | null; status: string }[] }
  | { kind: 'diffstat'; text: string };
export type PushTarget = {
  remote: string; remote_url: string | null;
  /** 完整 ref，例如 refs/heads/yuan/tkt_x-task。 */
  ref: string;
  /** 批准时绑定的完整提交；分支又多了提交，卡就过期，重新出卡。 */
  sha: string; base: string | null;
  review: PushReviewSection[];
  preapproved?: boolean;
};
/** worker_events(kind='core_push') 的 payload；推了没推、核实结果都如实记。 */
export type CorePushEvidence = {
  approval_id: string; session_id: string; remote: string; remote_url: string | null; ref: string; sha: string; base: string | null;
  ls_remote_before: string | null; ls_remote_after: string | null;
  gitleaks: { version: string | null; exit_code: number | null };
  pushed: boolean; verified: boolean; stderr_tail: string;
  bound_at_execution?: true;
};
