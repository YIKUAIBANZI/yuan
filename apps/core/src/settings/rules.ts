// 设置 →「这些事先问我」：最上面是地板三条（只读），下面是主人写的规则。
// 主人的规则不做字面校验，只拼成一段话交给模型：元自己、派出去的工人、代答，碰到了先问主人。
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { RuleRow, RulesResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { change, type SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';

// 意思照 PRD 4.1，地板的硬校验在 policy/pdp.ts、工人权限策略和推送审批，这里只是给主人看。
const FLOOR: RuleRow[] = [
  { id: 'floor-1', text: '推送、合并、发布、部署、对外发帖与评论：按「执行权限」；其他对外发送、付款：需要确认' },
  { id: 'floor-2', text: '永久删除记忆和原话：仅可在看板确认' },
  { id: 'floor-3', text: '读取密钥和登录凭据：始终禁止' },
];
const HINT = '例如：修改 main 分支前先确认';

export const ownerRules = (ledger: Ledger): RuleRow[] => getSetting(ledger, 'rules') ?? [];

/** 给模型看的那段：没有主人的规则就是空串。 */
export function rulesBlock(ledger: Ledger): string {
  const rules = ownerRules(ledger);
  if (!rules.length) return '';
  return `主人定的规矩：下面这些事，动手之前先问主人，等他明确说可以再做；拿不准算不算，就问。\n${rules.map((r) => `- ${r.text}`).join('\n')}`;
}

const view = (ledger: Ledger): RulesResponse => ({ floor: FLOOR, rules: ownerRules(ledger), hint: HINT });
const ruleBody = z.strictObject({ text: z.string().transform((s) => s.trim()).pipe(z.string().min(1).max(200)) });
const textOf = async (c: Context) => {
  const body = ruleBody.safeParse(await c.req.json().catch(() => null));
  return body.success ? body.data.text : null;
};
const isFloor = (id: string) => FLOOR.some((r) => r.id === id);

export function mountRules(app: Hono, deps: SettingsDeps): void {
  const { ledger } = deps;
  app.get('/api/settings/rules', (c) => c.json(view(ledger)));

  app.post('/api/settings/rules', async (c) => {
    const text = await textOf(c); if (text === null) return c.json({ error: '规则要 1 到 200 个字' }, 400);
    change(deps, 'rules', [...ownerRules(ledger), { id: newId('rule'), text }]);
    return c.json(view(ledger));
  });

  app.put('/api/settings/rules/:id', async (c) => {
    const id = c.req.param('id');
    if (isFloor(id)) return c.json({ error: '安全底线不能修改' }, 400);
    const text = await textOf(c); if (text === null) return c.json({ error: '规则要 1 到 200 个字' }, 400);
    const rules = ownerRules(ledger);
    if (!rules.some((r) => r.id === id)) return c.json({ error: '没有这条规则' }, 404);
    change(deps, 'rules', rules.map((r) => (r.id === id ? { id, text } : r)));
    return c.json(view(ledger));
  });

  app.delete('/api/settings/rules/:id', (c) => {
    const id = c.req.param('id');
    if (isFloor(id)) return c.json({ error: '安全底线不能修改' }, 400);
    const rules = ownerRules(ledger);
    if (rules.some((r) => r.id === id)) change(deps, 'rules', rules.filter((r) => r.id !== id));
    return c.json(view(ledger));
  });
}
