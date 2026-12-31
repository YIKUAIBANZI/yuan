// 待你处理卡上的措辞：看板和终端 yuan chat 共用一份，说法只在这里改。
import type { CompletionCriterion, InboxItem } from './ledger.ts';

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const APPROVAL_ACTIONS: Record<string, string> = {
  push: '推送代码', merge: '合并分支', publish: '发布包', deploy: '部署', external_send: '对外发送', spend: '花钱',
  delete_outside: '删除任务目录外的文件', install_software: '安装软件', credentials: '动用凭据', rewrite_memory: '改写记忆',
  site: '打开网站', app: '操作应用', task_grant: '这一单的临时权限',
};
// 和 ledger.ts 的 actionLabel 不是一张表：看板卡上一直只认这几样，别的原样给。
export const inboxActionLabel = (action: unknown): string | null => {
  const key = text(action);
  return key === null ? null : Object.hasOwn(APPROVAL_ACTIONS, key) ? APPROVAL_ACTIONS[key] ?? key : key;
};

/** git push 命令里推到哪：取 push 后面第二个非选项参数（refspec 取冒号后），只有远端时返回 null。 */
export function pushTarget(command: string | null): string | null {
  if (command === null) return null;
  const words = command.trim().split(/\s+/);
  const at = words.indexOf('push');
  if (at < 0 || !words.slice(0, at).some(word => word === 'git' || word.endsWith('/git'))) return null;
  const args = words.slice(at + 1).filter(word => !word.startsWith('-'));
  const ref = args[1];
  if (ref === undefined) return null;
  const target = ref.includes(':') ? ref.slice(ref.lastIndexOf(':') + 1) : ref;
  return target.replace(/^refs\/heads\//, '') || null;
}

/** 审批详情是工人数据：只取已知字段，一律当纯文本；取不到就说没有，不猜。标题不带括号解释（c），"工人未尝试"走 attempted。
 *  workerName：自定义工人的名字只有调用方查得到，不给就原样写内部编号。 */
export function describeApproval(item: InboxItem, workerName = (id: string) => id): { title: string; scope: string | null; attempted: boolean | null } {
  const raw = item.approval?.detail;
  const detail = (raw !== null && typeof raw === 'object' ? raw : {}) as {
    action?: unknown; text?: unknown; categories?: unknown; attempted?: unknown; category?: unknown;
    request?: { toolCall?: { title?: unknown; rawInput?: { command?: unknown; file_path?: unknown; path?: unknown } } };
  };
  const worker = item.context?.worker ? workerName(item.context.worker) : '工人';
  if (item.approval?.action === 'steer_action') {
    const categories = Array.isArray(detail.categories) ? detail.categories.map(inboxActionLabel).filter(value => value !== null) : [];
    return { title: `你补的这句要让工人${categories.length > 0 ? categories.join('、') : '做超范围的事'}`, scope: text(detail.text), attempted: null };
  }
  if (item.approval?.action === 'task_grant') return { title: `${worker} 请求临时权限`, scope: text(detail.text), attempted: null };
  // 外部工具往外发、花钱，或进主人设了先问的网站：core 没执行，卡上给工具名和参数。
  if (detail.action === 'external_tool') return { title: `${worker} 要${inboxActionLabel(detail.category) ?? '用外部工具'}`, scope: text(detail.text), attempted: null };
  const tool = detail.request?.toolCall;
  const input = tool?.rawInput;
  const command = text(input?.command);
  const attempted = typeof detail.attempted === 'boolean' ? detail.attempted : null;
  if (detail.action === 'push') {
    const target = pushTarget(command) ?? item.context?.branch ?? null;
    return { title: target === null ? `${worker} 请求推送代码` : `${worker} 请求推送到 ${target} 分支`, scope: command ?? text(tool?.title) ?? (attempted === false ? '推送代码' : null), attempted };
  }
  return {
    title: `${worker} 要${inboxActionLabel(detail.action) ?? '做超范围的操作'}`,
    scope: command ?? text(input?.file_path) ?? text(input?.path) ?? text(tool?.title) ?? (attempted === false ? inboxActionLabel(detail.action) : null),
    attempted,
  };
}

export const CRITERIA_NAMES: Record<CompletionCriterion, string> = { new_commit: '有新提交', clean_tree: '工作区干净', tests_prove: '测试证明了改动', tests_pass: '测试通过' };

type RefsBody = { name: string; before?: string | null; after?: string | null; by?: 'worker' }[];
/** 一处变化的白话：哪个分支、标签还是目录，新建、删掉还是改了。认不出的不甩原名。 */
function refChange({ name, before, after }: RefsBody[number]): string {
  const verb = before === null ? '新建' : after === null ? '删掉' : '改动';
  const [, kind, rest = ''] = /^refs\/(heads|tags|remotes)\/(.+)$/.exec(name) ?? [];
  if (kind === 'heads') return `${verb}了 ${rest} 分支`;
  if (kind === 'tags') return `${verb}了 ${rest} 标签`;
  if (kind === 'remotes') return `${verb}了远端的 ${rest.replace(/^[^/]+\//, '')} 分支`;
  if (name === 'refs/stash') return '改动了 git 暂存的内容';
  if (name.startsWith('/')) return before === null || after === null ? `${verb}了工作目录 ${name.split('/').at(-1)}` : `${name.split('/').at(-1)} 目录切到了别的提交`;
  return `${verb}了 git 的内部记录`;
}
/** 工人停下后发现仓库里别处变了：变了什么、该做什么。 */
export function refsSentence(body: RefsBody): string {
  const known = body.filter(d => d.name.startsWith('refs/') || d.name.startsWith('/'));
  if (known.length === 0) return '没能核对仓库里别的分支有没有被动过，看过没问题就标记为已完成';
  const all = [...new Set(known.map(refChange))];
  const what = `${all.slice(0, 3).join('、')}${all.length > 3 ? `等 ${all.length} 处` : ''}`;
  return known.every(d => d.by === 'worker')
    ? `工人${what}，不在这单范围内。没问题就标记为已完成，不该动就让工人改回去`
    : `任务期间仓库里${what}，查不出是谁动的。是你动的或没问题，就标记为已完成；不该动就让工人改回去`;
}

/** 告警卡在哪一步：结构已知的才说具体步骤，其余原话。 */
function stuckAt(item: InboxItem): string {
  const body = item.body;
  if (body !== null && typeof body === 'object' && !Array.isArray(body) && 'type' in body) {
    if (body.type === 'completion_failed') {
      // core 逐条写好了哪条没过、改了哪个旧测试，有就照说。
      const lines = 'lines' in body && Array.isArray(body.lines) ? body.lines.filter((l): l is string => typeof l === 'string') : [];
      if (lines.length > 0) return `核实未通过：${lines.join('；')}`;
      const evidence = 'evidence' in body ? body.evidence as { verification?: { criterion?: unknown; status?: unknown }[] } | null : null;
      const failed = evidence?.verification?.find(v => v.status === 'fail') ?? evidence?.verification?.find(v => v.status === 'unknown');
      const name = typeof failed?.criterion === 'string' ? CRITERIA_NAMES[failed.criterion as CompletionCriterion] ?? failed.criterion : null;
      return name === null ? '核实未通过' : `${failed?.status === 'unknown' ? '无法核实' : '核实未通过'}：${name}`;
    }
    if (body.type === 'model_down') { const { title, text } = body as unknown as { title: string; text: string }; return `${title}，${text}`; }
    if (body.type === 'plan_stopped') return `清单已停在这一步：${'note' in body ? text(body.note) ?? '未说明原因' : '未说明原因'}`;
    if (body.type === 'plan_unjudged') return `这一步的审核未得出结论：${'note' in body ? text(body.note) ?? '未说明原因' : '未说明原因'}`;
  }
  if (Array.isArray(body) && body.every(d => d !== null && typeof d === 'object' && 'name' in d)) {
    return refsSentence(body as RefsBody);
  }
  // 「任务分发失败」是库里的旧卡；现在的卡自己写明是哪个动作，原样给。
  if (typeof body === 'string' && body !== '') return body.startsWith('任务分发') ? `派发失败：${body}` : body.includes('没成功，已尝试') ? body : `任务受阻：${body}`;
  const note = body !== null && typeof body === 'object' && 'text' in body ? text(body.text) : null;
  return note === null ? '任务受阻，请查看原始详情' : `任务受阻：${note}`;
}

/** 待你处理卡的那句"谁要做什么"（Banz 11-08 b）：审批说推到哪，提问给原话，告警说卡在哪一步。 */
export function inboxSentence(item: InboxItem, workerName = (id: string) => id): string {
  const worker = item.context?.worker ? workerName(item.context.worker) : '工人';
  const body = item.body;
  const field = (key: string): string | null => body !== null && typeof body === 'object' && key in body ? text((body as Record<string, unknown>)[key]) : null;
  if (item.quota) return field('message') ?? '工人额度已用完，请选择处理方式';
  if (item.kind === 'approval') return item.approval ? describeApproval(item, workerName).title : `${worker} 要做超范围的操作：${field('text') ?? '没读到具体操作'}`;
  if (item.kind === 'question') return `${worker} 问：${field('question') ?? field('text') ?? '没读到问题原话'}`;
  return stuckAt(item);
}

export const bodyField = (item: InboxItem, key: string): unknown => typeof item.body === 'object' && item.body !== null && !Array.isArray(item.body) ? (item.body as Record<string, unknown>)[key] : undefined;
// 「你定」对任何问题都成立；别的快捷回答只用 core 给的，不自己编。
const DELEGATE = '你定';
/** 问题卡上的快捷回答：core 猜的、core 给的选项、「你定」，最多四个。 */
export function questionPills(item: InboxItem): string[] {
  const options = bodyField(item, 'options'); const guess = bodyField(item, 'guess');
  const list = Array.isArray(options) ? options.filter((o): o is string => typeof o === 'string' && o.trim() !== '') : [];
  return [...new Set([...(typeof guess === 'string' && guess.trim() ? [guess] : []), ...list, DELEGATE])].slice(0, 4);
}

/** 待你确认行右侧的小字：批准或回答，其余告警不标。 */
export const waitWord = (item: InboxItem | undefined): string | null => item?.kind === 'approval' ? '待批准' : item?.kind === 'question' ? '待回答' : null;
/** 批准卡标题只说要干什么；任务名在上面的页头里。 */
export const approvalVerb = (item: InboxItem): string | null => {
  const action = (item.approval?.detail as { action?: unknown } | null | undefined)?.action;
  return ({ push: '请求推送代码', merge: '请求合并分支', publish: '请求发布', deploy: '请求部署' } as Record<string, string>)[String(action)] ?? null;
};
