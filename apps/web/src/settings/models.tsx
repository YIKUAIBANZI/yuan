// 设置 → 模型：元自己的大脑（分工、提供方、最近换过），点一行推进它自己的页。连着的提供方就是元能派的工人，不另设。
import { ModelsPage } from '../brain.tsx';
import { BrainOrderPage, ConsolidatePage, IntentForm, NoticePage } from '../brain-duties.tsx';
import { BrainPage } from '../brain-page.tsx';
import { ModelForm } from '../model-form.tsx';
import { AddProviderPage } from '../provider-add.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';

export function ModelsSection({ ctx, nav }: { ctx: SettingsContext; nav: SettingsNav }) {
  return <div className="ws-groups">
    <ModelsPage brain={ctx.brain} onModel={nav.push} />
  </div>;
}

/** 推进来的那一页：分工的三页和「添加提供方」按固定页名（agent 的 id 没有这几个，自定义模型是 api- 开头）；
 *  new 和 new:<预置> 是从「添加提供方」进的 API 表单，存好回模型页；已连接的一家进它的页，自己加的 API 模型进表单。 */
export function ModelPage({ ctx, page, nav }: { ctx: SettingsContext; page: string; nav: SettingsNav }) {
  const data = ctx.brain.data;
  if (!data) return null;
  const props = { brain: ctx.brain, data, onBack: nav.back };
  if (page === 'brain-order') return <BrainOrderPage {...props} />;
  if (page === 'intent') return <IntentForm {...props} />;
  if (page === 'consolidate') return <ConsolidatePage {...props} />;
  if (page === 'notice') return <NoticePage {...props} />;
  if (page === 'add') return <AddProviderPage {...props} onOpen={nav.push} onLand={nav.land} />;
  if (page === 'new' || page.startsWith('new:')) return <ModelForm {...props} id={null} preset={page.slice('new:'.length)} from="添加提供方" onSaved={() => nav.land(null)} />;
  const view = data.brains.find(b => b.id === page);
  if (view?.custom) return <ModelForm {...props} id={page} onSaved={nav.back} />;
  return view && data.order.includes(view.id) ? <BrainPage brain={ctx.brain} view={view} onBack={nav.back} /> : null;
}
