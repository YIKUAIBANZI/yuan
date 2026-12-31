// 由代码直接发到聊天渠道的固定话（ui.md 第 12 节）。不经模型，字面固定。
import { actionLabel, type Approval } from '@yuan/shared';
import { platform } from '../platform/index.ts';
import { showPath } from '../platform/paths.ts';

const VERBS: Record<string, { word: string; doing: string; not: string }> = {
  push: { word: '推送', doing: '在推', not: '没推' },
  merge: { word: '合并', doing: '在合', not: '没合' },
  publish: { word: '发布', doing: '在发', not: '没发' },
  deploy: { word: '部署', doing: '在部署', not: '没部署' },
};

type Detail = { action?: string; categories?: string[]; text?: string; push?: { remote: string; ref: string }; request?: { title?: string } };

/** 审批里真正要做的动作：worker_permission 看 detail.action，超范围补充只有一类时看那一类，其余就是审批自己的 action。 */
export function approvalVerb(a: Pick<Approval, 'action' | 'detail'>): string {
  const detail = JSON.parse(a.detail) as Detail;
  if (a.action === 'worker_permission' && detail.action) return detail.action;
  const [only, ...more] = detail.categories ?? [];
  if (a.action === 'steer_action' && only && !more.length) return only;
  return a.action;
}
const word = (verb: string) => VERBS[verb]?.word ?? actionLabel(verb);

/** 「要你批」那段。动作一行是原始命令；数不出提交数就不带括号。 */
export function approvalMessage(code: string, a: Pick<Approval, 'action' | 'detail'>, title: string): string {
  const detail = JSON.parse(a.detail) as Detail;
  const command = detail.push ? `git push ${detail.push.remote} ${detail.push.ref.replace(/^refs\/heads\//, '')}`
    : detail.text ?? detail.request?.title ?? actionLabel(approvalVerb(a));
  return [`要你批：${word(approvalVerb(a))}`, `任务：${title}`, `动作：${command}`, `回「批 ${code}」放行，回「拒 ${code}」不放。差异在看板里。`].join('\n');
}

export function decidedText(code: string, decision: 'approve' | 'reject', verb: string): string {
  const v = VERBS[verb];
  if (decision === 'approve') return v ? `${code} 批了，${v.doing}。` : `${code} 批了。`;
  return v ? `${code} 拒了，${v.not}。` : `${code} 拒了。`;
}
export function unknownCodeText(code: string, pending: string[]): string {
  return pending.length ? `没有 ${code} 这个码。现在待批的是 ${pending.join('、')}。` : `没有 ${code} 这个码，现在没有待批的。`;
}
export const alreadyText = (code: string, status: Approval['status']) => `${code} 已经${status === 'approved' ? '批' : '拒'}过了。`;
export const expiredText = (code: string) => `${code} 过期了，那个任务已经不在等了。`;
export function severalText(pending: { code: string; verb: string; title: string }[]): string {
  return `有 ${pending.length} 个在等：${pending.map(p => `${p.code} ${word(p.verb)}「${p.title}」`).join('，')}。带上码再回。`;
}
export const NOTHING_PENDING = '现在没有待批的。';

export function idleText(tasksRunning: number): string {
  return tasksRunning ? `现在没在干活。后台有 ${tasksRunning} 个任务在跑，要停哪个说名字。` : '现在没在干活。';
}
export const BOUND_TEXT = '绑好了。以后只认这个号。';
/** WhatsApp 新扫上时发在主人自己的聊天里。 */
export const SCANNED_TEXT = '连上了。以后在这个聊天里跟我说就行。';

/** 微信发不了文件：换成路径和大小。 */
export function filesOnMacText(files: { path: string; size: number }[]): string {
  const on = platform.info.os === 'mac' ? ' Mac ' : '电脑';
  const line = (f: { path: string; size: number }) => `${showPath(f.path)}（${sizeText(f.size)}）`;
  const head = files.length === 1 ? `文件在${on}上：${files.map(line).join('')}。` : `文件在${on}上：\n${files.map(line).join('\n')}\n`;
  return `${head}微信里发不了文件，回到${on}在看板里能打开。`;
}
export function sizeText(bytes: number): string {
  // 先取整再看进不进位，不然差一点到 1 MB 的会写成 1024 KB。
  const kb = Math.max(1, Math.round(bytes / 1024));
  if (kb < 1024) return `${kb} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}
