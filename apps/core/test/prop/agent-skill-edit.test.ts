import { expect, it } from 'vitest';
import { reviewSkill } from '../../src/agent/skill-review.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { forAll, type Draw } from './kit.ts';

type Basis = 'owner' | 'did' | 'note' | 'none';
const WORDS = ['打开主页', '记下标题', '发给小王', '对一遍数', '传到网盘', '回给 Banz', '只看最近三条', '先登录'];

it('任意局部改写：改之前就有的行一个不删，审查请求带着改前全文、只让审新写的行', async () => {
  const f = yuanFixture();
  const deps = { config: f.config, env: { YUAN_TEST_KEY: 'fake' }, ledger: f.ledger, dataDir: f.dataDir };
  const seen = { kept: 0, cutNew: 0, half: 0, removed: 0, inserted: 0 };
  const line = (d: Draw) => d.list(() => d.pick(WORDS), 1, 3).join('，');
  await forAll((d) => {
    const before = d.list(line, 2, 6);
    const draft = [...before];
    for (let k = d.int(1, 4); k > 0; k--) {
      const at = d.int(0, draft.length); const how = d.pick(['half', 'add', 'drop'] as const);
      if (how === 'add') draft.splice(at, 0, line(d));
      else if (how === 'drop') draft.splice(at, 1);
      else if (draft[at] !== undefined) draft[at] = `${draft[at]}（${d.pick(WORDS)}）`;
    }
    return { before, draft, basis: d.list(() => d.pick<Basis>(['none', 'none', 'owner', 'did', 'note']), 10, 10) };
  }, async ({ before, draft, basis }) => {
    const fresh = draft.map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => !before.includes(l));
    const asked = f.fake.requests.length;
    f.fake.plan.length = 0;
    f.fake.plan.push({ text: JSON.stringify({ lines: draft.map((_, i) => ({ n: String(i + 1), basis: basis[i % basis.length] })) }) });
    const out = await reviewSkill(deps, draft.join('\n'), { owner: '', did: '' }, before.join('\n'));
    const kept = out.body === '' ? [] : out.body.split('\n');
    for (const l of draft.filter((x) => before.includes(x))) { expect(kept).toContain(l); seen.kept++; }
    const cut = fresh.filter(({ n }) => basis[(n - 1) % basis.length] === 'none');
    expect(out.cut).toEqual(cut.map((c) => c.l));
    seen.cutNew += cut.length;
    if (!fresh.length) { expect(f.fake.requests.length).toBe(asked); return; }
    const sent = (f.body(f.fake.requests.length - 1).messages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n'));
    const block = (kind: string) => new RegExp(`<yuan_data kind="${kind}">([\\s\\S]*?)</yuan_data>`).exec(sent)?.[1]?.trim().split('\n') ?? [];
    expect(block('before')).toEqual(before);
    expect(block('draft').filter((l) => /^\[\d+\] /.test(l))).toEqual(fresh.map(({ l, n }) => `[${n}] ${l}`));
    if (fresh.some(({ l }) => l.includes('（'))) seen.half++;
    if (draft.length < before.length) seen.removed++;
    if (draft.length > before.length) seen.inserted++;
  }, { runs: 80 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});
