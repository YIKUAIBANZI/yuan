import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { present } from './helpers.ts';
import { recordReport, stageReports, workerSaid, REPORT_DEDUP_MS } from '../src/ledger/reports.ts';

const TEMPLATE = '做了什么：把登录页改成了新样式\n没做什么：没动注册页\n怎么验的：跑了单测，全绿\n要主人知道的：旧样式的截图还在 old/ 里';
type F = ReturnType<typeof fixture>;
let seq = 0;
function say(f: F, ticketId: string, text: string) {
  f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,ticket_id,body,created_at,processed) VALUES(?,?,?,?,?,?,1)")
    .run(`w-${++seq}`, 'worker', 'thr-main', ticketId, JSON.stringify({ report_managed: true, worker_claim: { text, note: '工人自述，未核实' } }), new Date().toISOString());
}
const end = (f: F, id: string, outcome = 'done') => f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, id);
const reports = (f: F) => (f.ledger.db.prepare("SELECT text FROM report_batches ORDER BY rowid").all() as { text: string }[]).map(r => r.text);
function second(f: F) {
  const t = f.tickets.dispatch('dispatch:second', { title: 'second', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  return t.id;
}

it('一张票结束：汇报那句话不变，后面空一行带工人说，不超过 300 字', () => {
  const f = fixture(); end(f, f.ticket.id); say(f, f.ticket.id, `做了什么：${'长'.repeat(500)}\n要主人知道的：无`);
  stageReports(f.ledger, Date.now());
  const text = present(reports(f)[0]); const [head, said = '', ...rest] = text.split('\n\n');
  expect(head).toBe('1 个任务：task 完成了。'); expect(rest).toEqual([]);
  expect(said).toMatch(/^「task」工人说（未核实）：/);
  expect(said.split('：').slice(1).join('：').length).toBeLessThanOrEqual(300);
  expect(said.endsWith('…')).toBe(true);
  expect(f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report'").get()).toEqual({ body: text });
});

it('两张票一起结束：各一行', () => {
  const f = fixture(); const b = second(f);
  end(f, f.ticket.id); end(f, b); say(f, f.ticket.id, '改好了登录页'); say(f, b, '写完了文档');
  stageReports(f.ledger, Date.now());
  expect((present(reports(f)[0]).split('\n\n')[1] ?? '').split('\n')).toEqual(['「task」工人说（未核实）：改好了登录页', '「second」工人说（未核实）：写完了文档']);
});

it('没按模板写：取最后一条消息；按模板写：只有做了什么和要主人知道的', () => {
  expect(workerSaid('写完了\n换行\n都在 docs 里')).toBe('写完了 换行 都在 docs 里');
  expect(workerSaid('x'.repeat(400))).toHaveLength(300);
  const said = workerSaid(TEMPLATE);
  expect(said).toBe('把登录页改成了新样式 旧样式的截图还在 old/ 里');
  expect(said).not.toContain('单测');
  expect(workerSaid('## 1. 做了什么\n改了页面\n\n- **没做什么**：略\n**怎么验的：** 看了\n3、要主人知道的:\n有个坑')).toBe('改了页面 有个坑');
});

it('工人标了没验的：排在结论后面，话很长截短时也留得住', () => {
  const said = workerSaid(`首页改好了\n\n${'改了很多处样式。'.repeat(60)}\n- [x] 跑了单测\n- [ ] 支付按钮没测，要账号`);
  expect(said).toMatch(/^首页改好了 没验：支付按钮没测，要账号 /);
  expect(said).not.toContain('跑了单测');
  expect(said.length).toBeLessThanOrEqual(300);
});

it('没结束的状态变化不带这一段', () => {
  const f = fixture(); say(f, f.ticket.id, '做到一半');
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
  stageReports(f.ledger, Date.now());
  expect(reports(f)).toHaveLength(1); expect(reports(f)[0]).not.toContain('工人说');
});

it('工人没留话：不出这一行，汇报和以前一样', () => {
  const f = fixture(); end(f, f.ticket.id);
  stageReports(f.ledger, Date.now());
  expect(reports(f)).toEqual(['1 个任务：task 完成了。']);
});

it('上一条带着「工人说」，5 分钟内同一句卡住照样不重发', () => {
  const f = fixture(); const b = second(f); const now = Date.now();
  end(f, f.ticket.id); say(f, f.ticket.id, '完成了A');
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(b);
  stageReports(f.ledger, now);
  expect(reports(f)).toHaveLength(1); expect(reports(f)[0]).toContain('工人说');
  recordReport(f.ledger, 'again', b, 'blocked', now + 1000);
  stageReports(f.ledger, now + 2000);
  expect(reports(f)).toHaveLength(1);
  recordReport(f.ledger, 'later', b, 'blocked', now + 3000);
  stageReports(f.ledger, now + REPORT_DEDUP_MS + 5000);
  expect(reports(f)).toHaveLength(2);
});
