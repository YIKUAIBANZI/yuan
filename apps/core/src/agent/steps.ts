import { homedir } from 'node:os';
import { basename } from 'node:path';
import type { JotArgs } from '../recents/jot.ts';

// 步骤行的写法照 docs/design/v1/ui.md 第 2 节；文字由代码生成，模型说什么不影响这一行。
export type StepLookups = { ticketTitle(id: string): string | undefined };
const DETAIL_BYTES = 2048;
// 没成的留得多：头上是报什么错，尾上常是真原因。
const FAILED_BYTES = 16_384;
const CUT = '\n…（中间省了）…\n';

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v));
const head = (s: string, n: number) => ([...s].length > n ? [...s].slice(0, n).join('') : s);
const tilde = (p: string) => { const home = homedir(); return p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p; };

/** MCP 工具在 pi 里叫 mcp__<服务>__<工具>；步骤行按服务归组。 */
export function stepTool(name: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  return m ? `mcp:${m[1]}` : name;
}

// 键就是 jot 的全部动作：加了新动作不在这里写一句，类型过不了。
const JOT: Record<JotArgs['op'], (text: string) => [string, string]> = {
  add: (text) => ['随手记', text],
  update: (text) => ['随手记', text],
  list: () => ['看随手记的', ''],
  close: () => ['划掉一笔', ''],
  asked: () => ['记下问过了', ''],
  archive: () => ['归档一笔', ''],
  restore: () => ['重开一笔', ''],
  remind: (text) => ['设提醒', text],
  reschedule: () => ['改提醒时间', ''],
  cancel: () => ['取消提醒', ''],
};

function verbTitle(tool: string, a: Record<string, unknown>, lookups: StepLookups): [string, string] {
  const task = () => { const id = str(a.ticket_id); return id ? lookups.ticketTitle(id) ?? id : ''; };
  switch (tool) {
    case 'bash': return ['跑', str(a.command).split('\n')[0] ?? ''];
    case 'read_file': return ['读', tilde(str(a.path))];
    case 'write_file': return ['写文件', str(a.path)];
    case 'web_search': return ['搜', str(a.query)];
    case 'web_fetch': return ['读网页', str(a.url).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')];
    case 'remember': return ['记', head(str(a.text), 24)];
    case 'propose_forget': return ['提议忘掉', head(Array.isArray(a.terms) ? a.terms.map(str).join('、') : str(a.terms), 24)];
    case 'read_memory': return ['翻记忆', basename(str(a.path))];
    case 'recall': return ['翻记忆', str(a.query)];
    case 'consolidate_now': return ['整理记忆', ''];
    case 'dispatch_task': return ['派', str(a.title)];
    case 'list_tasks': return ['看任务', ''];
    case 'list_worker_tools': return ['看外部工具', ''];
    case 'get_task': return ['看任务', task()];
    case 'steer_task': return ['补一句', task()];
    case 'takeover_task': return ['换人接着做', task()];
    case 'cancel_task': return ['停', task()];
    case 'accept_task': return ['验收', task()];
    case 'land_task': return ['合进来', task()];
    case 'schedule': return [a.action === 'create' ? '建日程' : a.action === 'delete' ? '删日程' : '看日程', str(a.name)];
    case 'send_file': return ['发文件', basename(str(a.path))];
    case 'skill': return a.name ? ['用技能', str(a.name)] : ['看技能', '没列出来的'];
    case 'propose_skill': return ['存技能', str(a.name)];
    case 'wait_owner': return ['等你回话', head(str(a.about), 24)];
    case 'list_waits': return ['看等回话的事', ''];
    case 'list_origins': return ['查来历', ''];
    case 'settle_wait': return [a.outcome === 'later' ? '先放着' : a.outcome === 'drop' ? '不做了' : '接着办', ''];
    case 'change_setting': {
      if (a.setting === 'pulse') return [a.value ? '开主动' : '关主动', ''];
      if (a.setting !== 'brain') return ['改设置', ''];
      const v = a.value && typeof a.value === 'object' ? a.value as Record<string, unknown> : {};
      return Object.keys(v).length ? ['换模型', [v.brain, v.model, v.effort].filter((x) => typeof x === 'string').join(' · ')] : ['看模型', ''];
    }
    case 'create_bot': return ['建 bot', str(a.name)];
    case 'propose_bot': return ['提议 bot', str(a.name)];
    case 'propose_routine': return ['提议定时', str(a.name)];
    case 'assign_bot': return ['交活', [a.bot, a.title].filter((x) => typeof x === 'string').join(' · ')];
    case 'steer_bot': return ['补充给 bot', head(str(a.text), 24)];
    case 'answer_bot': return ['回 bot', head(str(a.answer), 24)];
    case 'ask_yuan': return ['问元', head(str(a.question), 24)];
    case 'set_bot_kit': return [a.mcp || a.skills ? '分工具' : '看工具', str(a.bot)];
    case 'hand_back': return ['填交接单', head(str(a.summary), 24)];
    case 'ask_peer': return ['问上一步', head(str(a.question), 24)];
    case 'open_side': return ['开旁聊', str(a.title)];
    case 'set_bot_model': {
      const bot = str(a.bot);
      if (Object.keys(a).every((k) => k === 'bot')) return ['看模型', bot];
      if (a.brain === null) return ['换模型', [bot, '跟随元'].filter(Boolean).join(' · ')];
      return ['换模型', [a.bot, a.brain, a.model, a.effort].filter((x) => typeof x === 'string').join(' · ')];
    }
    case 'set_bot_pulse': return [a.on ? '开主动' : '关主动', str(a.bot)];
    case 'read_activity': return ['看活动', str(a.bot)];
    case 'undo_setting': return ['撤回设置', ''];
    case 'intro': return a.op === 'list' ? ['看读来的', ''] : a.op === 'start' ? ['再读一次', ''] : a.op === 'strike' ? ['划掉读来的', ''] : a.op === 'fix' ? ['改读来的', head(str(a.text), 24)] : ['认下读来的', ''];
    // 模型可能填错动作，那一步会被工具退回，照「随手记」写。
    case 'jot': return (Object.hasOwn(JOT, str(a.op)) ? JOT[a.op as JotArgs['op']] : JOT.add)(head(str(a.text), 24));
    case 'get_quota': return ['看额度', ''];
    case 'plan': return [a.plan_id ? '改清单' : '列清单', str(a.title)];
    case 'judge_step': return ['检查步骤', a.verdict === 'pass' ? '通过' : a.verdict === 'redo' ? '返工' : a.verdict === 'stop' ? '停下' : ''];
    case 'cancel_plan': return ['停清单', ''];
    case 'list_learned': return ['看学到的', ''];
    case 'undo_learned': return ['撤回学到的', ''];
    case 'set_role': return ['定岗位说明', head(str(a.role), 24)];
    case 'setup_delivery_team': return ['建 bot', [a.product_bot, a.review_bot].filter((x) => typeof x === 'string').join(' · ')];
    case 'delegate_external_ai': return ['派给外部 AI', head(str(a.text), 24)];
    case 'track_external_ai': return ['看外部 AI 进度', ''];
  }
  // 走到这里的只该是直连对话里别家 agent 自己的工具，报什么名写什么名。元的工具漏写一句，steps-words-law 会红。
  return ['用', tool];
}

export function describeStep(name: string, args: unknown, result: { text: string; failed: boolean } | undefined, lookups: StepLookups): { verb: string; title: string; detail: string } {
  const a = args && typeof args === 'object' ? args as Record<string, unknown> : {};
  const tool = stepTool(name);
  const [verb, title] = tool.startsWith('mcp:') ? ['调', name.replace(/^mcp__/, '').replace('__', '.')] : verbTitle(tool, a, lookups);
  let detail = Object.entries(a).map(([k, v]) => `${k}: ${str(v)}`).join('\n');
  if (result?.failed) {
    // 参数和结果各省各的：审技能时按分隔线取参数，不能连它一起省掉。
    const asked = `${headBytes(detail, DETAIL_BYTES)}\n——\n`;
    return { verb, title, detail: asked + middleBytes(result.text, FAILED_BYTES - Buffer.byteLength(asked)) };
  }
  if (result) detail += `\n——\n${result.text}`;
  return { verb, title, detail: headBytes(detail, DETAIL_BYTES) };
}
// 按字节切可能切在一个字中间，解出来的半个字去掉。
const headBytes = (s: string, n: number) => Buffer.byteLength(s) <= n ? s : Buffer.from(s).subarray(0, n).toString().replace(/\uFFFD+$/, '');
const tailBytes = (s: string, n: number) => Buffer.from(s).subarray(-n).toString().replace(/^\uFFFD+/, '');
function middleBytes(s: string, n: number): string {
  if (Buffer.byteLength(s) <= n) return s;
  const half = Math.floor((n - Buffer.byteLength(CUT)) / 2);
  return headBytes(s, half) + CUT + tailBytes(s, half);
}
