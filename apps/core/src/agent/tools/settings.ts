// 元在聊天里替主人改设置：只开几样不碰权限的；上限只许调紧；接话的模型能换。别的一律请主人去看板的设置里改。
import { z } from 'zod';
import { CHANNEL_IDS, REPORT_MODES, REPORT_MODE_LABELS } from '@yuan/shared';
import type { BrainDesk } from '../../http/brain.ts';
import type { Ledger } from '../../ledger/db.ts';
import { describeChange, undoLatest } from '../../settings/changes.ts';
import { change, type SettingsDeps } from '../../settings/http.ts';
import { getSetting } from '../../settings/store.ts';
import { NotRun, type ToolFactory } from '../types.ts';
import { changeBrain } from './brain-setting.ts';

const positive = z.number().int().positive();
const args = z.discriminatedUnion('setting', [
  z.strictObject({ setting: z.literal('report_mode'), value: z.enum(REPORT_MODES) }),
  z.strictObject({ setting: z.literal('channel_order'), value: z.array(z.enum(CHANNEL_IDS)).refine(o => new Set(o).size === o.length) }),
  z.strictObject({ setting: z.literal('name'), value: z.string().trim().min(1).max(20) }),
  z.strictObject({ setting: z.literal('keep_awake'), value: z.boolean() }),
  z.strictObject({ setting: z.literal('pulse'), value: z.boolean() }),
  z.strictObject({ setting: z.literal('ticket_limit'), value: positive }),
  z.strictObject({ setting: z.literal('day_limit'), value: positive }),
  z.strictObject({ setting: z.literal('brain'), value: z.strictObject({ brain: z.string().optional(), model: z.string().nullable().optional(), effort: z.string().optional() }) }),
]);
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

/** brain 给的是看板的模型接口；接口挂上之前（和不挂看板的测试里）是 undefined。 */
export const settingTools = (deps: Pick<SettingsDeps, 'ledger' | 'live' | 'emit'> & { ledger: Ledger; brain?: () => BrainDesk | undefined }): ToolFactory => (env) => [{
  name: 'change_setting', label: '改设置',
  description: '主人在聊天里要改设置时用。能改这几样：report_mode（汇报方式：phase「' + REPORT_MODE_LABELS.phase + '」，工人做完清单里的一步就说；mute「' + REPORT_MODE_LABELS.mute + '」，不说进展，每件做完说；all_done「' + REPORT_MODE_LABELS.all_done + '」，这条对话里派的任务全部结束才说。失败、卡住、待批，和工人没问就先定下的选择，哪一档都当场说，没有完全不说的档，别答应主人）、channel_order（主动消息先发哪个渠道，value 是渠道 id 数组，telegram、feishu、weixin、whatsapp）、name（你的名字，1 到 20 个字）、keep_awake（干活时不让电脑休眠，true 或 false）、pulse（true 或 false）、ticket_limit 和 day_limit（每张票、每天的用量上限，词元数；只许调小，要调高或取消的不要试，请主人去设置里改）。换接话的模型：setting 填 brain，value 是 { brain?, model?, effort? }。brain 是哪家（id），model 是型号（id；null 是跟这家默认走），effort 是档位；只填要换的。value 填 {} 是只看现在用的和能选的，主人问「你现在用什么模型」或你不确定 id 时先这样看一眼。换了下一句起生效，撤不了，要换回去就再调一次。pulse：你自己先做和看到就说这两样，主人说别自己做了、别主动发了就关，说恢复就开。只说某个专岗别主动找他的，不改这个，用 set_bot_pulse。别的设置你改不了：能碰哪些文件夹、规则、外部工具的批准方式、调高上限、设备、搜索的 key；主人要改这些，请他去看板左下角的「设置」。改完用一句话告诉主人改成了什么。',
  parameters: { type: 'object', properties: { setting: { type: 'string', enum: ['report_mode', 'channel_order', 'name', 'keep_awake', 'pulse', 'ticket_limit', 'day_limit', 'brain'] }, value: { anyOf: [{ type: 'string' }, { type: 'boolean' }, { type: 'integer' }, { type: 'array', items: { type: 'string' } },
    { type: 'object', properties: { brain: { type: 'string' }, model: { anyOf: [{ type: 'string' }, { type: 'null' }] }, effort: { type: 'string' } }, additionalProperties: false }] } }, required: ['setting', 'value'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = args.safeParse(raw);
    if (!p.success) throw new NotRun('这一项我改不了，或者值不对。能改的是：汇报方式、渠道先后、名字、不休眠、主动、上限调小、接话的模型。其余请主人去设置里改。');
    const a = p.data;
    if (a.setting === 'brain') {
      const desk = deps.brain?.();
      if (!desk) throw new NotRun('现在换不了模型，请主人去设置里换。');
      return say(await changeBrain(desk, a.value));
    }
    const opts = { turnId: env.turn.turnId };
    const { config, watchdog } = deps.live;
    const was = getSetting(deps.ledger, 'budget');
    const budget = { ticket_tokens: watchdog.budget.tokens, day_tokens: was?.day_tokens ?? null, month_usd: was?.month_usd ?? null };
    let id: number;
    if (a.setting === 'report_mode') id = change(deps, 'report.mode', a.value, 'yuan', { ...opts, before: config.report.default_mode });
    else if (a.setting === 'channel_order') id = change(deps, 'channels.order', a.value, 'yuan', { ...opts, before: [] });
    else if (a.setting === 'name') id = change(deps, 'agent.name', a.value, 'yuan', { ...opts, before: config.agent.name });
    else if (a.setting === 'keep_awake') id = change(deps, 'mac.keep_awake', a.value, 'yuan', { ...opts, before: false });
    else if (a.setting === 'pulse') id = change(deps, 'pulse', a.value, 'yuan', { ...opts, before: true });
    else {
      const field = a.setting === 'ticket_limit' ? 'ticket_tokens' : 'day_tokens';
      const current = budget[field];
      if (current !== null && a.value >= current) return say('把上限调高要主人自己在设置里改。');
      id = change(deps, 'budget', { ...budget, [field]: a.value }, 'yuan', { ...opts, before: budget });
    }
    const row = deps.ledger.db.prepare('SELECT key, before, after FROM setting_changes WHERE id = ?').get(id) as { key: Parameters<typeof describeChange>[0]; before: string | null; after: string };
    return say(`改好了：${describeChange(row.key, row.before, row.after)}。主人可以在这句话下面点「撤销」，或者跟你说撤销。`);
  },
}, {
  name: 'undo_setting', label: '撤销设置',
  description: '主人说「撤销」「改回去」，想撤掉你刚改的设置时用，撤最近一次。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  execute: async () => {
    const done = undoLatest(deps);
    return say(done ? `撤掉了：${done}` : '没有可以撤的');
  },
}];
