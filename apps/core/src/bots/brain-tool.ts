// 主人一句话换 bot 的模型：元那几轮按名字换某个 bot 的，bot 那几轮换它自己的。结果和在看板它资料里点出来的一样。
// bot 挑的存在 bots 表、不走设置流水，所以撤不了。
import { z } from 'zod';
import type { BotBrain, BrainView } from '@yuan/shared';
import type { ToolFactory } from '../agent/types.ts';
import { choices, nextEffort, usable } from '../agent/tools/brain-setting.ts';
import type { BrainDesk } from '../http/brain.ts';
import type { Bots } from './service.ts';
import { named } from './store.ts';

const change = { brain: z.string().nullable().optional(), model: z.string().nullable().optional(), effort: z.string().optional() };
const yuanArgs = z.strictObject({ bot: z.string(), ...change });
const selfArgs = z.strictObject(change);
/** brain：null 是跟元走，不填是不动；model：null 是跟这家默认走，不填是不动；effort 不填是不动。 */
export type BotBrainChange = z.infer<typeof selfArgs>;

const nullable = { anyOf: [{ type: 'string' }, { type: 'null' }] };
const props = { brain: nullable, model: nullable, effort: { type: 'string' } };
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

/** 这家在这个 bot 手上实际用的型号和档位，和看板 bot-brain.ts 的 botBrain 一样算：没挑型号就是这家在模型页的默认（不是元当大脑专门挑的）。 */
function using(b: BrainView, pick: Pick<BotBrain, 'model' | 'effort'> | null) {
  const chosen = pick?.model ? b.models.find((m) => m.id === pick.model) : undefined;
  const model = chosen ?? b.models.find((m) => m.id === b.pick?.model) ?? b.models[0];
  const effort = chosen ? pick?.effort ?? chosen.defaultEffort ?? null : b.pick?.effort ?? model?.defaultEffort ?? null;
  return { model, effort, text: [b.label, model?.label, effort].filter(Boolean).join(' · ') + (chosen || b.kind === 'api' ? '' : '（跟这家默认走）') };
}

/** who 是回话里怎么称呼它：元那几轮是「名字」，bot 那几轮是「你」。 */
export async function changeBotBrain(desk: BrainDesk, bots: Bots, botId: string, who: string, want: BotBrainChange): Promise<string> {
  const list = usable(await desk.snapshot());
  const bot = bots.live(botId);
  if (!bot) throw new Error('没有这个 bot');
  // 挑的那家现在用不了，看板上也当它跟元。
  const cur = bot.brain ? list.find((b) => b.id === bot.brain?.brain) : undefined;
  const no = (why: string) => `没改：${why}。\n${choices(list)}`;
  const status = `${who}现在${cur ? `用 ${using(cur, bot.brain).text}` : '跟元走'}。\n${choices(list)}`;
  if (want.brain === undefined && want.model === undefined && want.effort === undefined) return status;

  if (want.brain === null) {
    if (want.model !== undefined || want.effort !== undefined) return no('跟元走就是用元的模型，不另定型号和档位');
    const r = bots.patch(botId, { brain: null });
    if ('error' in r) throw new Error(r.error);
    return `改好了：${who}现在跟元走，下一轮起生效。`;
  }

  const target = want.brain === undefined ? cur : list.find((b) => b.id === want.brain);
  if (!target) return no(want.brain === undefined ? `${who}现在跟元走，先说用哪家` : `没有能用的「${want.brain}」`);
  if (target.kind === 'api' && (typeof want.model === 'string' || want.effort !== undefined)) return no(`${target.label} 只有一个型号，不用挑型号和档位`);
  const moved = target !== cur;
  // 换了一家就从这家的默认算起，和看板上先点这家再点型号、档位一样。
  const now = using(target, moved ? null : bot.brain);

  let model: string | null;
  let effort: string | null;
  if (want.model === null) {
    if (want.effort !== undefined) return no('跟这家默认走就不另定档位；要定档位请一起说型号');
    model = null; effort = null;
  } else if (want.model !== undefined) {
    const m = target.models.find((x) => x.id === want.model);
    model = want.model; effort = want.effort ?? (m ? nextEffort(m, now.effort) : null);
  } else if (want.effort !== undefined) {
    // 只说档位：落在实际在用的那个型号上。
    model = now.model?.id ?? null; effort = want.effort;
  } else if (moved) {
    model = null; effort = null;
  } else return status;

  if (model !== null) {
    const checked = await desk.checkPick(target.id, { model, effort });
    if ('error' in checked) return no(`${[target.label, model, effort].filter(Boolean).join(' · ')} ${checked.error}`);
  }
  const r = bots.patch(botId, { brain: { brain: target.id, model, effort } });
  if ('error' in r) throw new Error(r.error);
  return `改好了：${who}现在用 ${using(target, { model, effort }).text}，下一轮起生效。这一项撤不了，要换回去就再调一次；要跟元走，brain 填 null。`;
}

/** desk 是看板的模型接口；挂上之前（和不挂看板的测试里）是 undefined。 */
export const botBrainTools = (bots: Bots, desk: () => BrainDesk | undefined): ToolFactory => (env) => {
  const self = env.bot;
  const deskNow = () => {
    const d = desk();
    if (!d) throw new Error('现在换不了模型，请主人去看板上它的资料里换。');
    return d;
  };
  if (self) return [{
    name: 'set_bot_model', label: '换 bot 的模型',
    description: [
      '换你自己用的模型：主人让你换模型时用（「你换成 Claude」）。',
      '参数：brain 哪家（id），null 是跟元走（用元接话的模型，清掉你自己挑的）；model 型号（id），null 是跟这家在模型页的默认走；effort 档位。只填要换的，不填的不动。',
      '全不填是只看你现在用的和能选的；主人问你用什么模型、或你不确定 id 时先这样看一眼。换了下一轮起生效，撤不了，要换回去就再调一次。',
    ].join('\n'),
    parameters: { type: 'object', properties: props, additionalProperties: false },
    execute: async (_id, raw) => {
      const p = selfArgs.safeParse(raw);
      if (!p.success) throw new Error('brain 填家的 id 或 null，model 填型号 id 或 null，effort 填档位；都不填是看现在用的。');
      return say(await changeBotBrain(deskNow(), bots, self.id, '你', p.data));
    },
  }];

  if (!bots.list().bots.length) return [];
  return [{
    name: 'set_bot_model', label: '换 bot 的模型',
    description: [
      '换某个专岗（bot）用的模型：主人说「让研究员用 Claude」这类话时用。换你自己接话的模型用 change_setting。',
      '参数：bot 专岗的名字，必填；brain 哪家（id），null 是让它跟你走（用你接话的模型，清掉它自己挑的）；model 型号（id），null 是跟这家在模型页的默认走；effort 档位。只填要换的，不填的不动。',
      '除了 bot 全不填是只看它现在用的和能选的；主人问它用什么模型、或你不确定 id 时先这样看一眼。换了它下一轮起生效，撤不了，要换回去就再调一次。',
    ].join('\n'),
    parameters: { type: 'object', properties: { bot: { type: 'string' }, ...props }, required: ['bot'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = yuanArgs.safeParse(raw);
      if (!p.success) throw new Error('要 bot（专岗的名字）；brain 填家的 id 或 null，model 填型号 id 或 null，effort 填档位。');
      const { bot: name, ...want } = p.data;
      const all = bots.list().bots;
      const bot = named(all, name.trim());
      if (!bot) throw new Error(`没有叫「${name}」的专岗。现有的：${all.map((b) => b.name).join('、')}`);
      return say(await changeBotBrain(deskNow(), bots, bot.id, `「${bot.name}」`, want));
    },
  }];
};
