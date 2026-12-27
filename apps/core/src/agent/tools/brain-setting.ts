// 元在聊天里换接话的模型，规矩和看板的模型胶囊一样：挑哪家是把它挪到大脑第一（不在大脑里就加进去）；型号、档位只改它当大脑专门挑的，这家当工人的默认不动。
import type { BrainModelView, BrainPick, BrainResponse, BrainView } from '@yuan/shared';
import type { BrainDesk } from '../../http/brain.ts';

/** model 不填是不动，null 是跟这家默认走；effort 不填是不动。 */
export type BrainChange = { brain?: string; model?: string | null; effort?: string };

/** 能接话的：连着、能用、没停用的；当大脑的几家按先后排前面。 */
export const usable = (data: BrainResponse): BrainView[] => [...data.chain, ...data.order.filter((id) => !data.chain.includes(id))]
  .flatMap((id) => data.brains.find((b) => b.id === id && !b.unavailable && !b.off) ?? []);
export const pickable = (b: BrainView): BrainModelView[] => b.models.filter((m) => !m.off).sort((x, y) => Number(!!y.starred) - Number(!!x.starred));
/** 换型号时档位能留就留，这个型号没有这一档就用它的默认。 */
export const nextEffort = (m: BrainModelView, keep: string | null): string | null => keep && m.efforts.includes(keep) ? keep : m.defaultEffort ?? null;

/** 这家当大脑现在用的：专门挑的，没挑就是这家的默认。 */
function using(b: BrainView): { model: BrainModelView | undefined; effort: string | null } {
  const p = b.brain_pick ?? b.pick;
  const model = b.models.find((m) => m.id === p?.model) ?? b.models[0];
  return { model, effort: p?.effort ?? model?.defaultEffort ?? null };
}
export const named = (id: string, label: string) => label === id ? id : `${id}（${label}）`;
const now = (b: BrainView) => {
  const { model, effort } = using(b);
  return [b.label, model?.label, effort].filter(Boolean).join(' · ') + (b.brain_pick ? '' : '（跟这家默认走）');
};
export const choices = (list: BrainView[]) => `能选的：\n${list.map((b) => `- ${named(b.id, b.label)}${b.down ? `（这会儿${b.down}）` : ''}：${
  pickable(b).map((m) => `${named(m.id, m.label)}${m.efforts.length ? ` 档位 ${m.efforts.join('/')}` : ''}`).join('；')}`).join('\n')}`;

export async function changeBrain(desk: BrainDesk, want: BrainChange): Promise<string> {
  const data = await desk.snapshot();
  const list = usable(data);
  if (!list.length) return '现在没有能接话的模型，请主人去设置里看看。';
  const head = list.find((b) => b.id === data.chain[0]);
  const no = (why: string) => `没改：${why}。\n${choices(list)}`;
  const target = want.brain === undefined ? head : list.find((b) => b.id === want.brain);
  if (!target) return no(want.brain === undefined ? '现在没有当大脑的，要说换成哪家' : `没有能用的「${want.brain}」`);

  // undefined 是不动，null 是清掉。
  let pick: BrainPick | null | undefined;
  if (want.model === null) {
    if (want.effort !== undefined) return no('跟这家默认走就不另定档位；要定档位请一起说型号');
    pick = null;
  } else if (want.model !== undefined || want.effort !== undefined) {
    if (target.kind === 'api') return no(`${target.label} 只有一个型号，不用挑型号和档位`);
    const cur = using(target);
    const model = want.model ?? cur.model?.id ?? '';
    const m = target.models.find((x) => x.id === model);
    const body = { model, effort: want.effort ?? (m ? nextEffort(m, cur.effort) : null) };
    const checked = await desk.checkPick(target.id, body);
    if ('error' in checked) return no(`${[target.label, model, body.effort].filter(Boolean).join(' · ')} ${checked.error}`);
    pick = checked;
  }
  if (target === head && pick === undefined) return `现在接话的是 ${now(head)}。\n${choices(list)}`;

  if (target !== head) desk.chain.setChain([target.id, ...desk.chain.chain().filter((id) => id !== target.id)]);
  if (pick === null) desk.chain.setBrainPick(target.id);
  else if (pick) desk.chain.setBrainPick(target.id, pick);
  if (target !== head) desk.warm?.();
  const after = (await desk.done()).brains.find((b) => b.id === target.id) ?? target;
  return `改好了：现在接话的是 ${now(after)}，下一句起生效。这一项撤不了，要换回去就再调一次。`;
}
