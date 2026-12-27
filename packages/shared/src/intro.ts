// 初识（TECH B31）：元从本机编码工具的对话、规则文件和邮箱读来的东西。主人认了才写进档案和偏好。
export type IntroSource = 'rules' | 'claude' | 'codex' | 'notes' | 'mail';
export type IntroKind = 'who' | 'doing' | 'how' | 'people';
/** 一段出处。where 是工作目录或哪封信；quote 是原话，带上文的是「AI：…… / 他：……」。 */
export type IntroRef = { source: IntroSource; where: string; at: string; quote: string };
/** 看板只列 live 的：认过的已经在档案和偏好里，划掉的不再出现。 */
export type IntroItemView = { id: string; kind: IntroKind; text: string; refs: IntroRef[] };
/**
 * 这台电脑上找到的一路来源；本机没有的不给。label、detail 是 core 拼好的字（「Claude Code」「485 段对话 · 10 月至今」）。
 * mail 没连时 connected 是 false，server 是连接器目录里邮箱所在那一行的 id（Google 几家合成一行），看板拿它去走授权。
 */
export type IntroSourceView = { source: IntroSource; label: string; detail: string; connected?: boolean; server?: string };
/** parts.read 数的是工人已经读完的份数。ticket_id 是派出去的那张票。 */
export type IntroRunView = {
  id: string; status: 'running' | 'done' | 'failed'; ticket_id: string | null;
  parts: { total: number; read: number }; started_at: string; finished_at: string | null;
};
/** run 是最近一次；从没读过是 null。groups 是四类的标题，按这个次序画。 */
export type IntroResponse = {
  sources: IntroSourceView[]; run: IntroRunView | null; items: IntroItemView[];
  groups: { kind: IntroKind; title: string }[];
};
export type IntroStreamEvent = { type: 'intro.updated' };
