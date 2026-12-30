import { expect, it } from 'vitest';
import { FinalWorkerMessage, looksLikeUnmarkedQuestion } from '../../src/workers/question.ts';
import { forAll, type Draw } from './kit.ts';
import { rig, said } from './workers2-rig.ts';

// 一段段拼，哪段算问题在生成时就定了。
type Block = { text: string; asks: boolean };
const prose = (d: Draw): Block => ({ text: d.pick(['做完了。', '改了两个文件', '见上面？的说明', '问号在中间?吗没有', '']), asks: false });
const question = (d: Draw): Block => ({ text: d.pick(['要用哪个库？', 'Should I continue?', '**继续吗？**', '- 删掉旧表吗?', '（要不要顺手改了？）', '> 用 A 还是 B？'.slice(2)]), asks: true });
const code = (d: Draw): Block => {
  const fence = '`'.repeat(d.int(3, 5));
  const inner = d.list(() => d.pick(['select ?', '这是代码里的问题？', '``', ...(fence.length > 3 ? ['`'.repeat(fence.length - 1), '`'.repeat(fence.length - 1) + 'js'] : []), 'x = a ? b : c']), 0, 4);
  return { text: [`${fence}${d.pick(['', 'ts'])}`, ...inner, fence].join('\n'), asks: false };
};
const padding = (d: Draw): Block => ({ text: `${d.pick(['填充', 'y'])}`.repeat(d.pick([3000, 9000, 17000])), asks: false });
const block = (d: Draw): Block => d.pick([prose, question, code, ...(d.int(0, 9) === 0 ? [padding] : [prose])])(d);
function chunked(d: Draw, text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length;) { const n = d.pick([1, 2, 7, 40, 500, 8000]); out.push(text.slice(at, at + n)); at += n; }
  return out;
}

it('代码块外任一行在问就认得出，问在开头、超长、怎么分块都一样', async () => {
  const seen = { asks: 0, quiet: 0, long: 0, fenced: 0 };
  await forAll((d) => { const blocks = d.list(() => block(d), 1, 6); const text = blocks.map((b) => b.text).join(d.pick(['\n', '\n\n'])); return { blocks, chunks: chunked(d, text) }; }, ({ blocks, chunks }) => {
    const want = blocks.some((b) => b.asks); const text = chunks.join('');
    const m = new FinalWorkerMessage(); for (const c of chunks) m.append(c);
    expect(m.hasUnmarkedQuestion()).toBe(want);
    expect(looksLikeUnmarkedQuestion(text)).toBe(want);
    seen[want ? 'asks' : 'quiet']++;
    if (text.length > 16000) seen.long++;
    if (blocks.some((b) => b.text.startsWith('```'))) seen.fenced++;
  }, { runs: 250 });
  expect(Math.min(seen.asks, seen.quiet, seen.fenced)).toBeGreaterThan(40);
  expect(seen.long).toBeGreaterThan(10);
});

it('没按格式问的同一张票只追问一次，再问就原文转给主人，不算做完', async () => {
  const r = rig();
  const seen = { asked: 0, long: 0 };
  let n = 0;
  await forAll((d) => {
    const blocks = [...d.list(() => block(d), 0, 2), question(d), ...d.list(() => prose(d), 0, 3), ...(d.bool() ? [padding(d)] : [])];
    const text = blocks.map((b) => b.text).join('\n');
    return { first: chunked(d, text), second: chunked(d, text) };
  }, async ({ first, second }) => {
    const ticket = r.dispatch(`ask-${n++}`);
    const status = () => r.tickets.get(ticket.id);
    await r.run('start_assignment', ticket.id);
    r.rounds.at(-1)?.end(said(first)); await r.settled(ticket.id);
    expect(status()?.status).not.toBe('ended');
    await r.run('resume', ticket.id);
    r.rounds.at(-1)?.end(said(second)); await r.settled(ticket.id);
    expect(status()?.status).toBe('waiting_user');
    expect(r.effect('resume', ticket.id)).toBeUndefined();
    const asked = r.ledger.db.prepare('SELECT question FROM delegations WHERE ticket_id=?').all(ticket.id) as { question: string }[];
    expect(asked).toHaveLength(1);
    const text = second.join('');
    expect(asked[0]?.question).toContain(text.trim().slice(0, 2000).trim());
    seen.asked++; if (text.length > 16000) seen.long++;
  }, { runs: 8 });
  expect(seen.asked).toBe(8);
  expect(seen.long).toBeGreaterThan(0);
});
