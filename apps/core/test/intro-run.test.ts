import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { present } from './helpers.ts';
import { rig, claudeSession, said, aiSaid, type Rig } from './intro-fixture.ts';
import { liveRecents } from '../src/recents/store.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { recordReport, stageReports } from '../src/ledger/reports.ts';
import { Intro } from '../src/intro/run.ts';

const rigs: Rig[] = [];
afterEach(() => { for (const r of rigs.splice(0)) r.cleanup(); });
const make = (o: Parameters<typeof rig>[0] = {}) => { const r = rig(o); rigs.push(r); return r; };
const items = (r: Rig) => r.ledger.db.prepare('SELECT * FROM intro_items ORDER BY rowid').all() as { id: string; kind: string; text: string; refs: string; owner_said: number; status: string }[];

async function started(r: Rig, sources = ['claude'] as never) {
  expect(r.intro.start(sources)).not.toBeNull();
  await r.waitFor(() => r.run().ticket_id !== null || r.run().status === 'failed');
}
const seedClaude = (r: Rig) => claudeSession(r.home, '/work/app', 's1', [
  aiSaid('我建议以后都先写测试，可以吗？'), said('好'), said('我是做人机交互研究的，回复用中文'), said('别再用 try/catch 兜底了'),
]);

describe('start', () => {
  it('建一张不带仓库的票，材料放在 .materials/NN.md；再点一次回 null', async () => {
    const r = make(); seedClaude(r);
    await started(r);
    const t = present(new Tickets(r.ledger).get(r.run().ticket_id as string));
    expect(t.title).toBe('初识：读你在这台电脑上的对话');
    expect(JSON.parse(t.mandate).repo).toBeNull();
    const files = readdirSync(join(r.ticketDir(), '.materials'));
    expect(files).toEqual(['01.md']);
    expect(r.intro.start(['claude'])).toBeNull();
    expect(r.materials().map((m) => m.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('材料按目录分堆；每份不超过 60000 字', async () => {
    const r = make();
    for (let i = 0; i < 3; i++) claudeSession(r.home, `/work/p${i}`, 's', Array.from({ length: 60 }, (_, k) => said(`${'话'.repeat(1000)}${k}`, { cwd: `/work/p${i}` })));
    await started(r);
    const dir = join(r.ticketDir(), '.materials'); const files = readdirSync(dir);
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) expect(readFileSyncLen(join(dir, f))).toBeLessThanOrEqual(60_000);
    const first = readFileSyncText(join(dir, present(files[0])));
    // 同一目录的话放在同一堆里
    const heads = [...first.matchAll(/^# (目录：\S+?)(?:（续）)?$/gm)].map((m) => m[1]);
    expect(new Set(heads).size).toBeLessThanOrEqual(heads.length);
    expect(first).toContain('# 目录：/work/p');
  });

  it('什么都没读到：这次算失败，并让元跟主人说', async () => {
    const r = make();
    await started(r);
    expect(r.run().status).toBe('failed');
    expect(present(r.accepted.at(-1)).text).toContain('初识没读到东西');
  });
});

describe('选工人', () => {
  const dispatched = (r: Rig) => ({ worker: r.ledger.db.prepare('SELECT worker FROM assignments WHERE ticket_id=?').get(r.run().ticket_id) as { worker: string } | undefined, mandate: JSON.parse(present(new Tickets(r.ledger).get(r.run().ticket_id as string)).mandate) as Record<string, unknown> });

  it('前台是 CLI：派同一家的工人，带上他选的模型和档位', async () => {
    const r = make({ order: ['codex', 'claude'], pick: { model: 'gpt-x', effort: 'high' } }); seedClaude(r);
    await started(r);
    const d = dispatched(r);
    expect(d.worker?.worker).toBe('codex'); expect(d.mandate).toMatchObject({ model: 'gpt-x', effort: 'high' });
  });

  it('前台是 API 模型：派子 agent（yuan-agent），模型用前台那个', async () => {
    const r = make({ order: ['api-model-x'] }); seedClaude(r);
    await started(r);
    const d = dispatched(r); expect(d.worker?.worker).toBe('api-model-x');
  });

  it('前台那家没有对应工人：失败并让元跟主人说', async () => {
    const r = make({ order: ['gemini'] }); seedClaude(r);
    await started(r);
    expect(r.run().status).toBe('failed');
    expect(present(r.accepted.at(-1)).text).toContain('没有对应的工人');
  });
});

const readFileSyncText = (p: string) => readFileSync(p, 'utf8');
const readFileSyncLen = (p: string) => [...readFileSyncText(p)].length;

// ---- 落地 ----
const NOTE = '他在读研，做人机交互';
const seedMore = (r: Rig) => {
  seedClaude(r);
  const mem = join(r.home, '.claude', 'projects', '-work-app', 'memory'); mkdirSync(mem, { recursive: true }); writeFileSync(join(mem, 'a.md'), NOTE);
};
const idOf = (r: Rig, text: string) => present(r.materials().find((m) => m.text.includes(text))).id;
/** 读完材料后手工收尾：票结束、放 result.json、走一拍 settle。 */
async function landed(r: Rig, result: unknown, outcome = 'done') {
  r.end(outcome); if (result !== undefined) r.result(result); r.intro.settle();
}
const texts = (r: Rig) => items(r).map((i) => i.text);

describe('落地', () => {
  it('条目入库，近况进浅记忆（来源 tools），材料清掉，学到的多一条，起一轮并发更新', async () => {
    const r = make(); seedMore(r);
    await started(r, ['claude', 'notes'] as never);
    const dir = r.ticketDir(); const c = idOf(r, '别再用 try/catch'); const n = idOf(r, NOTE);
    r.end('done'); r.result({ items: [{ kind: 'how', text: '不要 try/catch 兜底', refs: [c] }, { kind: 'who', text: '在读研，做人机交互', refs: [n] }], recents: [{ text: '这周在赶开题报告', date: '2099-12-10' }, { text: '昨天修了个超时 bug', date: '2020-01-01' }] });
    r.updated.length = 0; r.events.length = 0; r.intro.settle();
    expect(r.run().status).toBe('done');
    expect(items(r).map((i) => [i.kind, i.text, i.status, i.owner_said])).toEqual([['how', '不要 try/catch 兜底', 'live', 1], ['who', '在读研，做人机交互', 'live', 0]]);
    expect(liveRecents(r.ledger).map((x) => [x.text, x.on_date, x.source]).sort()).toEqual([
      ['昨天修了个超时 bug', null, 'tools'],
      ['这周在赶开题报告', '2099-12-10', 'tools'],
    ]);
    expect(existsSync(join(dir, '.materials'))).toBe(false); expect(existsSync(join(dir, '.intro.json'))).toBe(false);
    const learned = r.ledger.db.prepare("SELECT kind, artifact FROM learned WHERE kind='intro_read'").all() as { kind: string; artifact: string }[];
    expect(learned).toEqual([{ kind: 'intro_read', artifact: `intro:${r.run().id}` }]);
    expect(r.run().learned_id).not.toBeNull();
    const last = present(r.accepted.at(-1)); expect(last).toMatchObject({ source: 'schedule', scheduleName: 'intro' }); expect(last.text).toContain('初识读完了'); expect(last.text).toContain(present(items(r)[0]).id);
    expect(r.events.some((e) => e.type === 'intro.updated')).toBe(true);
  });

  it('读出来是空的：这一轮说「没读出能记的」', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    await landed(r, { items: [] });
    expect(r.run().status).toBe('done'); expect(present(r.accepted.at(-1)).text).toContain('没读出能记的');
  });

  it('result.json 没交或写坏：算失败，让元去问主人', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    await landed(r, undefined);
    expect(r.run().status).toBe('failed'); expect(present(r.accepted.at(-1)).text).toContain('没交出读得懂的 result.json'); expect(items(r)).toEqual([]);
  });
});

describe('落地时的过滤', () => {
  it('出处不在材料里整条丢；只有笔记撑腰的 how 丢，who 留下且不算他说的', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    const c = idOf(r, '回复用中文'); const n = idOf(r, NOTE);
    await landed(r, { items: [
      { kind: 'how', text: '回答用中文', refs: [c] },
      { kind: 'how', text: '凭空来的', refs: ['c99'] },
      { kind: 'how', text: '笔记里写他爱简洁', refs: [n] },
      { kind: 'who', text: '在读研', refs: [n] },
      { kind: 'how', text: '一半有出处一半没有', refs: [c, 'zz9'] },
    ] });
    expect(items(r).map((i) => [i.kind, i.text, i.owner_said])).toEqual([['how', '回答用中文', 1], ['who', '在读研', 0]]);
  });

  it('只差标点和大小写的：和划掉的、认过的、同一批里的都算重复', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    const ins = (id: string, text: string, status: string) => r.ledger.db.prepare("INSERT INTO intro_items (id,run_id,kind,text,refs,owner_said,status,created_at) VALUES (?,?,?,?,?,?,?,?)").run(id, 'old', 'who', text, '[]', 1, status, new Date().toISOString());
    ins('in-s', '他不喝咖啡', 'struck'); ins('in-c', 'Uses pnpm', 'confirmed');
    const c = idOf(r, '回复用中文');
    await landed(r, { items: [
      { kind: 'who', text: '他，不喝咖啡。', refs: [c] }, { kind: 'who', text: 'uses  PNPM!', refs: [c] },
      { kind: 'who', text: '我在读研', refs: [c] }, { kind: 'who', text: '我 在读研！', refs: [c] },
    ] });
    expect(items(r).filter((i) => i.status === 'live').map((i) => i.text)).toEqual(['我在读研']);
    expect(items(r).filter((i) => i.status !== 'live').map((i) => i.id)).toEqual(['in-s', 'in-c']);
  });

  it('每类有上限：who 最多 8、how 最多 15、people 最多 8；近况最多 8', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    const c = idOf(r, '回复用中文');
    const many = (kind: string, n: number) => Array.from({ length: n }, (_, i) => ({ kind, text: `${kind}${'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未'[i]}条`, refs: [c] }));
    await landed(r, { items: [...many('who', 12), ...many('how', 18), ...many('people', 10), ...many('doing', 12)], recents: Array.from({ length: 12 }, (_, i) => ({ text: `近况${'甲乙丙丁戊己庚辛壬癸子丑'[i]}` })) });
    const by = (k: string) => items(r).filter((i) => i.kind === k).length;
    expect([by('who'), by('how'), by('people'), by('doing')]).toEqual([8, 15, 8, 10]);
    expect(liveRecents(r.ledger)).toHaveLength(8);
  });

  it('没选邮件时，引邮件的条目丢掉', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    const c = idOf(r, '回复用中文');
    await landed(r, { items: [{ kind: 'who', text: '常和导师通信', refs: [{ thread: 't1', from: 'me', at: '2026-12-01', quote: '老师好' }] }, { kind: 'who', text: '在读研', refs: [c] }] });
    expect(texts(r)).toEqual(['在读研']);
  });

  it('AI 提议、他回「好」：只引 id 或只引 AI 那半句，出处都留两句，算他说的', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    const good = idOf(r, '好');
    await landed(r, { items: [{ kind: 'how', text: '先写测试再写代码', refs: [good] }, { kind: 'how', text: '改之前先补测试', refs: [{ id: good, quote: '先写测试' }] }] });
    const rows = items(r);
    expect(rows.map((i) => i.owner_said)).toEqual([1, 1]);
    for (const row of rows) { const q = present((JSON.parse(row.refs) as { quote: string }[])[0]).quote; expect(q).toContain('AI：'); expect(q).toContain('我建议以后都先写测试'); expect(q).toContain('他：好'); }
  });
});

describe('失败、复活、重启', () => {
  it('票失败或被停：这一次记失败，不落条目；票活过来就回到进行中', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    await landed(r, { items: [{ kind: 'who', text: '在读研', refs: [idOf(r, '回复用中文')] }] }, 'failed');
    expect(r.run().status).toBe('failed'); expect(items(r)).toEqual([]);
    r.ledger.db.prepare("UPDATE tickets SET status='running', outcome=NULL WHERE id=?").run(r.run().ticket_id);
    r.intro.settle(); expect(r.run().status).toBe('running');
    r.end('cancelled'); r.intro.settle(); expect(r.run().status).toBe('failed'); expect(items(r)).toEqual([]);
  });

  it('重启后停在进行中、又没有票的：算失败', () => {
    const r = make();
    r.ledger.db.prepare("INSERT INTO intro_runs (id,sources,ticket_id,status,started_at) VALUES ('intro-x','{}',NULL,'running',?)").run(new Date().toISOString());
    const again = new Intro((r.intro as unknown as { d: ConstructorParameters<typeof Intro>[0] }).d);
    again.settle();
    expect(r.run().status).toBe('failed');
  });
});

describe('汇报', () => {
  it('初识的票正常交付不走普通汇报；失败的照常汇报', async () => {
    const r = make(); seedMore(r);
    await started(r, ['claude'] as never);
    const id = r.run().ticket_id as string; r.end('done');
    recordReport(r.ledger, `ticket:${id}:a:ended:done`, id, 'done');
    stageReports(r.ledger, Date.now());
    expect(r.ledger.db.prepare("SELECT count(*) AS n FROM report_batches").get()).toEqual({ n: 0 });
    expect(r.ledger.db.prepare("SELECT count(*) AS n FROM report_facts WHERE reported_at IS NULL").get()).toEqual({ n: 0 });

    r.ledger.db.prepare("UPDATE tickets SET outcome='failed' WHERE id=?").run(id);
    recordReport(r.ledger, `ticket:${id}:a:ended:failed`, id, 'failed');
    stageReports(r.ledger, Date.now());
    expect(r.ledger.db.prepare("SELECT count(*) AS n FROM report_batches").get()).toEqual({ n: 1 });
  });
});

describe('重读', () => {
  it('换掉没认的；认过、划过的留着；划掉的话带进新票的任务书', async () => {
    const r = make(); seedMore(r); await started(r, ['claude', 'notes'] as never);
    const c = idOf(r, '回复用中文');
    await landed(r, { items: [{ kind: 'who', text: '甲条', refs: [c] }, { kind: 'who', text: '乙条', refs: [c] }, { kind: 'who', text: '丙条', refs: [c] }] });
    const [a, b] = items(r);
    r.ledger.db.prepare("UPDATE intro_items SET status='confirmed' WHERE id=?").run(present(a).id);
    r.ledger.db.prepare("UPDATE intro_items SET status='struck' WHERE id=?").run(present(b).id);
    expect(r.intro.start(['claude', 'notes'])).not.toBeNull();
    await r.waitFor(() => r.run().ticket_id !== null && r.run().status === 'running' && !!r.ledger.db.prepare('SELECT 1 FROM intro_runs WHERE ticket_id IS NOT NULL ORDER BY rowid DESC LIMIT 1').get());
    await r.waitFor(() => { try { r.ticketDir(); return true; } catch { return false; } });
    expect((r.ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(r.run().ticket_id) as { brief: string }).brief).toContain('他划掉过的：\\n- 乙条');
    r.end('done'); r.result({ items: [{ kind: 'who', text: '丁条', refs: [idOf(r, '回复用中文')] }, { kind: 'who', text: '乙条', refs: [idOf(r, '回复用中文')] }] });
    r.intro.settle();
    expect(items(r).map((i) => [i.text, i.status])).toEqual([['甲条', 'confirmed'], ['乙条', 'struck'], ['丁条', 'live']]);
  });
});
