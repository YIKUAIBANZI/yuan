// bot 挑的大脑在界面上怎么摆：胶囊和资料里「模型」那一页共用。
import type { BotBrain, BrainModelView, BrainResponse, BrainView } from '@yuan/shared';
import { nextEffort } from './brain-page.tsx';

/** bot 能挑的各家：连上、没停用的，不限于元挑来当大脑的那几家。 */
export const usableBrains = (data: BrainResponse): BrainView[] =>
  data.order.flatMap(id => data.brains.find(b => b.id === id && !b.unavailable && !b.off) ?? []);

/** 能挑的型号：停用的不出现，常用的排前面，其余按模型页里的先后。 */
export const pickableModels = (b: BrainView): BrainModelView[] =>
  b.models.filter(m => !m.off).sort((a, b) => Number(!!b.starred) - Number(!!a.starred));

export type BotBrainShape = {
  usable: BrainView[];
  /** 元打头的那家。 */
  yuan: BrainView | null;
  /** 现在用的那家；没挑或挑的那家用不了是 null（跟元）。 */
  head: BrainView | null;
  models: BrainModelView[];
  /** 挑的型号；null 是「默认」。 */
  model: BrainModelView | null;
  /** 「默认」是这家在模型页的默认（不是元当大脑专门挑的那个）。 */
  fallback: BrainModelView | null;
  /** 实际用的型号和档位。 */
  using: BrainModelView | null;
  effort: string | null;
  /** 胶囊上的字：家 · 型号 · 档位。 */
  text: string;
  /** 资料行的字：家 · 型号。 */
  short: string;
};

/** 旧 core 不给 bot.brain（undefined）也当跟元。 */
export function botBrain(pick: BotBrain | null | undefined, data: BrainResponse): BotBrainShape {
  const usable = usableBrains(data);
  const yuan = data.chain.flatMap(id => usable.find(b => b.id === id) ?? [])[0] ?? null;
  const head = pick ? usable.find(b => b.id === pick.brain) ?? null : null;
  if (!head) return { usable, yuan, head: null, models: [], model: null, fallback: null, using: null, effort: null, text: '跟随元', short: '跟随元' };
  const model = pick?.model ? head.models.find(m => m.id === pick.model) ?? null : null;
  const fallback = head.models.find(m => m.id === head.pick?.model) ?? head.models[0] ?? null;
  const using = model ?? fallback;
  const effort = model ? pick?.effort ?? model.defaultEffort ?? null : head.pick?.effort ?? fallback?.defaultEffort ?? null;
  return {
    usable, yuan, head, models: pickableModels(head), model, fallback, using, effort,
    text: [head.label, using?.label, effort].filter(Boolean).join(' · '),
    short: [head.label, using?.label].filter(Boolean).join(' · '),
  };
}

/** 点一家：这家的默认型号和档位。 */
export const pickBrain = (id: BotBrain['brain']): BotBrain => ({ brain: id, model: null, effort: null });
/** 点一个型号：档位尽量留着，没这一档回到它自己的默认。null 是「默认」。 */
export const pickModel = (s: BotBrainShape, m: BrainModelView | null): BotBrain | null =>
  s.head && { brain: s.head.id, model: m?.id ?? null, effort: m ? nextEffort(m, s.effort) : null };
/** 点一个档位：落在实际用的那个型号上。 */
export const pickEffort = (s: BotBrainShape, effort: string): BotBrain | null =>
  s.head && s.using && { brain: s.head.id, model: s.using.id, effort };
