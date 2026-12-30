/** 工人的命令能借用的主人登录。只有这一家：别的命令行工具读自己的登录不经命令垫片，本来就通。 */
export const LOGIN_APPS = { claude: 'Claude Code' } as const;
export type LoginApp = keyof typeof LOGIN_APPS;
/** 任务内临时授权放开的那一项。path、files 是真实绝对路径；site 是精确主机名，不含子域。 */
export type GrantTarget = { can: 'read'; path: string; dir?: true } | { can: 'tool'; tool: string; site?: string; files?: string[] } | { can: 'login'; app: LoginApp };
/** once：批了以后接着做的那一轮；ticket：到这张票结束。 */
export type GrantScope = 'once' | 'ticket';
/** task_grant 审批卡的 detail。targets 是给人看的目标（家目录写成 ~），text 是合成的一句。 */
export type TaskGrantDetail = { action: 'task_grant'; assignment_id: string; grant: GrantTarget; scope: GrantScope; why: string; targets: string[]; text: string; reject_reason?: string };

export const GRANT_SCOPES: Record<GrantScope, string> = { once: '仅本单一次', ticket: '本单全程' };

export function grantVerb(g: GrantTarget): string {
  if (g.can === 'read') return g.dir ? '只读一个目录' : '只读一个文件';
  if (g.can === 'login') return '在命令里用你的登录';
  if (g.tool !== 'browser') return '用一个外部工具';
  return g.files ? '用浏览器打开一个网站，上传指定文件' : '用浏览器打开一个网站';
}

/** 卡上的几行：做什么、目标、有效期、理由。 */
export function grantRows(d: TaskGrantDetail): { label: string; value: string }[] {
  return [
    { label: '要做什么', value: grantVerb(d.grant) },
    { label: '目标', value: d.targets.join('\n') },
    { label: '有效期', value: GRANT_SCOPES[d.scope] },
    { label: '理由', value: d.why },
  ];
}
