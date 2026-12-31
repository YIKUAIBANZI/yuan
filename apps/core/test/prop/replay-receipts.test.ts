import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { bashTool } from '../../src/agent/hands/bash.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import { callOps, replayHistory, replayTools, retireReceipts } from '../../src/agent/replay-tools.ts';
import { NotRun, type YuanTool } from '../../src/agent/types.ts';
import { Ledger } from '../../src/ledger/db.ts';
import type { BrainTurn, BrainTurnInput } from '../../src/agent/brain/types.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { shEnv } from '../helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { forAll } from './kit.ts';

const tool = (name: string, run: () => void): YuanTool => ({ name, label: name, description: name, parameters: { type: 'object', properties: {} },
  execute: async () => { run(); return { content: [{ type: 'text' as const, text: '好' }], details: { ok: true } }; } });
async function withLedger<T>(fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-replay-')); const ledger = new Ledger(dir);
  try { return await fn(ledger); } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
}

it('主人新来一句话后同样的工具调用真的再执行一次', async () => {
  let runs = 0;
  const f = yuanFixture({ toolFactories: [() => [tool('probe_run', () => { runs++; })]] });
  const call = { text: '', toolCalls: [{ name: 'probe_run', arguments: {}, id: 'c1' }] };
  f.fake.plan.push(call, { status: 401 });
  f.say('跑一下测试'); await f.yuan.settled();
  expect({ runs, turn: f.turns()[0]?.status }).toEqual({ runs: 1, turn: 'failed' });
  f.fake.plan.push(call, { text: '跑完了' });
  f.say('改好了，再跑一次'); await f.yuan.settled();
  expect(f.turns().map((t) => t.status)).toEqual(['replied']);
  expect(runs).toBe(2);
});

it('执行前就被拒绝的调用之后还能再做，做成以后换人接手或重启不再做', async () => {
  await withLedger(async (ledger) => {
    let effects = 0; let allowed = false;
    const make = () => replayTools(ledger.db, 'turn-x', [tool('guarded', () => { if (!allowed) throw new NotRun('主人没说过这句'); effects++; })], () => ({}))[0] as YuanTool;
    await expect(make().execute('1', {})).rejects.toThrow('没说过');
    allowed = true;
    const again = make();
    await again.execute('2', {});
    expect(effects).toBe(1);
    for (let i = 0; i < 2; i++) await make().execute('3', {});
    expect(effects).toBe(1);
    // 接手的人仍看得到拒过一次、为什么。
    expect(replayHistory(ledger.db, 'turn-x')).toContain('没有执行：主人没说过这句');
  });
});

it('同一次 attempt 里先拒后成，再重开也只做过一次；同样的两次并着调、先叫的被拒，也不多做', async () => {
  await withLedger(async (ledger) => {
    let effects = 0; const allow: (() => void)[] = []; let calls = 0;
    const make = () => replayTools(ledger.db, 'turn-x', [{ ...tool('guarded', () => {}), execute: async () => {
      if (++calls === 1) { await new Promise<void>((r) => { allow.push(r); }); throw new NotRun('没批'); }
      effects++; return { content: [], details: { ok: true } };
    } }], () => ({}))[0] as YuanTool;
    const t = make();
    const first = t.execute('1', {}); await t.execute('2', {});
    allow[0]?.(); await expect(first).rejects.toThrow('没批');
    const next = make(); await next.execute('3', {}); await next.execute('4', {});
    expect(effects).toBe(1);
  });
  await withLedger(async (ledger) => {
    let effects = 0; let allowed = false;
    const make = () => replayTools(ledger.db, 'turn-x', [tool('guarded', () => { if (!allowed) throw new NotRun('没说过'); effects++; })], () => ({}))[0] as YuanTool;
    const t = make();
    await expect(t.execute('1', {})).rejects.toThrow('没说过');
    allowed = true; await t.execute('2', {});
    await make().execute('3', {});
    expect(effects).toBe(1);
  });
});

it('说不准做没做成的报错（普通错误）照旧不自动重做', async () => {
  await withLedger(async (ledger) => {
    let runs = 0;
    const make = () => replayTools(ledger.db, 'turn-x', [tool('send', () => { runs++; throw new Error('连接断了'); })], () => ({}))[0] as YuanTool;
    await expect(make().execute('1', {})).rejects.toThrow('断了');
    expect(JSON.stringify(await make().execute('2', {}))).toContain('可能已生效');
    expect(runs).toBe(1);
  });
});

/** 每一轮开头先调一次 probe，再照剧本走。 */
class Probing extends ScriptedBrain {
  override startTurn(input: BrainTurnInput): BrainTurn {
    return { steer() {}, abort() {}, done: (async () => { await (input.tools.find((t) => t.name === 'probe') as YuanTool).execute('x', {}); return super.startTurn(input).done; })() };
  }
}

it('大脑一直没通时：后台重试、崩溃重开都不重做，主人每多说一句才多做一次', async () => {
  let runs = 0;
  const toolFactories = [() => [tool('probe', () => { runs++; })]];
  const claude = new Probing('claude', () => '好'); claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, toolFactories, ackJudge: null }); f.yuan.chain.setChain(['claude']);
  const first = f.say('跑一下'); await f.yuan.settled(); expect(runs).toBe(1);
  f.yuan.retryWaiting(); await f.yuan.chain.tick(); await f.yuan.settled(); expect(runs).toBe(1);
  f.say('再跑一次'); await f.yuan.settled(); expect(runs).toBe(2);
  f.yuan.retryWaiting(); await f.yuan.chain.tick(); await f.yuan.settled(); expect(runs).toBe(2);
  await f.yuan.close();
  // 崩在跑到一半（大脑还没通），再崩一次并通了：都没有新话。
  for (const waiting of [true, false]) {
    const disk = new Ledger(f.dataDir);
    disk.db.prepare("UPDATE turns SET status='running' WHERE id=?").run(`turn-${first.event_id}`);
    if (!waiting) { disk.db.prepare('DELETE FROM brain_waits').run(); claude.mode = 'ok'; }
    const y = f.open({ ledger: disk, brains: { claude }, toolFactories });
    await y.recoverInterrupted(); y.kick(); await y.settled();
    expect(runs).toBe(2);
    expect(disk.pending()).toHaveLength(waiting ? 2 : 0);
    await y.close(); disk.close();
  }
});

it('工具拿到的第几次幂等号总和回执的第几次对得上；主人说了新话以后真的再做，号也不撞旧的', async () => {
  let compared = 0; let handovers = 0; let again = 0; let asked = 0; let held = 0; let midway = 0;
  // post 可能往外发；lost 发出去了没拿到结果。mid：这一次跑到第几个调用前主人插了话。
  await forAll((d) => d.list(() => ({ said: d.bool(), mid: d.int(0, 11), calls: d.list(() => ({ name: d.pick(['dispatch', 'judge', 'post', 'lost']), arg: d.int(0, 1) }), 0, 6) }), 1, 4), async (attempts) => {
    await withLedger(async (ledger) => {
      if (attempts.length > 1) handovers++;
      const used = new Set<string>();
      const ran = new Set<string>();
      // 主人上次开口以来做过的调用；开口以后清空。
      let heard = new Set<string>();
      for (const [n, { said, mid, calls }] of attempts.entries()) {
        let spoke = n > 0 && said;
        // 前面几次做过的才有旧回执可拦；这一次里自己做过的，插话后再调照常做。
        const prior = new Set(ran);
        if (spoke) { retireReceipts(ledger.db, 'turn-x'); heard = new Set(); }
        const opOf = callOps('turn-x', ledger.db);
        const minted: string[] = [];
        const tools = replayTools(ledger.db, 'turn-x', ['dispatch', 'judge', 'post', 'lost'].map((name): YuanTool => ({ ...tool(name, () => undefined),
          ...(name === 'post' && { repeatable: () => false }),
          execute: async (_id, args) => { minted.push(opOf('p', name, args)); return { content: [], details: name === 'lost' ? { unknown: true } : { ok: true } }; } })), () => ({}));
        const inThis = new Set<string>(); const shown = new Set<string>();
        for (const [i, c] of calls.entries()) {
          if (i === mid) { retireReceipts(ledger.db, 'turn-x'); heard = new Set(); spoke = true; midway++; }
          const had = ledger.db.prepare('SELECT COUNT(*) AS n FROM brain_tool_calls').get() as { n: number };
          const before = minted.length;
          await (tools.find((t) => t.name === c.name) as YuanTool).execute('id', { n: c.arg });
          const key = `${c.name}:${c.arg}`;
          const first = !inThis.has(key); inThis.add(key);
          if (!heard.has(key)) {
            if (c.name === 'lost' && prior.has(key)) { expect(minted.length, key).toBe(before); held++; }
            // 往外发的：先把那次的结果给元看，原样再调一次才做。
            else if (c.name === 'post' && prior.has(key) && !shown.has(key)) { expect(minted.length, key).toBe(before); shown.add(key); asked++; }
            // 别的：主人开口后第一次做这个调用必须真做，不能拿旧回执顶。
            else { expect(minted.length, key).toBe(before + 1); heard.add(key); if (spoke && first) again++; }
          }
          if (minted.length > before) ran.add(key);
          if (minted.length === before) continue;
          const row = ledger.db.prepare('SELECT call_key,ordinal FROM brain_tool_calls ORDER BY rowid LIMIT 1 OFFSET ?').get(had.n) as { call_key: string; ordinal: number };
          expect(minted.at(-1)).toBe(`p:turn-x:${row.call_key}:${row.ordinal}`);
          expect(used.has(minted.at(-1) as string)).toBe(false);
          used.add(minted.at(-1) as string);
          compared++;
        }
      }
    });
  }, { runs: 120 });
  expect(compared).toBeGreaterThan(40);
  expect(handovers).toBeGreaterThan(8);
  expect(again).toBeGreaterThan(10);
  for (const n of [asked, held, midway]) expect(n).toBeGreaterThan(10);
}, 180_000);

it('跑到一半主人插话：回执照样落下，之后的调用操作号不撞', async () => {
  await withLedger(async (ledger) => {
    const ops: string[] = []; let go = () => {};
    const make = (wait = false) => { const op = callOps('t', ledger.db); return replayTools(ledger.db, 't', [{ ...tool('probe', () => {}),
      execute: async (_id: string, args: unknown) => { ops.push(op('p', 'probe', args)); if (wait) await new Promise<void>((r) => { go = r; }); return { content: [], details: {} }; } }], () => ({}))[0] as YuanTool; };
    const slow = make(true).execute('1', {}); retireReceipts(ledger.db, 't'); go(); await slow;
    expect(ledger.db.prepare('SELECT COUNT(*) FROM brain_tool_calls WHERE result IS NULL').pluck().get()).toBe(0);
    await make().execute('2', {});
    expect(new Set(ops).size).toBe(2);
  });
});

/** 这一轮开头调一次指定的工具，记下元看到的话；要挂住时等放行。 */
class Using extends ScriptedBrain {
  call = { name: 'probe', args: {} as object }; times = 1; got: string[] = []; wait = false; go = () => {};
  override startTurn(input: BrainTurnInput): BrainTurn {
    let stop = () => {};
    const gate = this.wait ? new Promise<boolean>((r) => { this.go = () => r(true); stop = () => r(false); }) : Promise.resolve(true);
    return { steer: (id: string) => { input.onEvent({ type: 'message_end', steerId: id }); }, abort: () => stop(), done: (async () => {
      const t = input.tools.find((x) => x.name === this.call.name) as YuanTool;
      for (let i = 0; i < this.times; i++) this.got.push(await t.execute('x', this.call.args).then((r) => r.content.map((c) => (c as { text?: string }).text).join('|'), (e: Error) => `抛：${e.message}`));
      if (!await gate) return { status: 'aborted' as const, text: '', lastText: '', stopReason: 'aborted', usage: zeroUsage(), errorStatus: null, retry: false };
      return super.startTurn(input).done; })() };
  }
}

it('同一轮里跑过一次，主人插话说再跑一次，换大脑接手后真的再跑', async () => {
  let n = 0;
  const claude = new Using('claude', () => '好'); claude.mode = 'rate_limit'; claude.wait = true;
  const codex = new Using('codex', () => '好');
  const f = yuanFixture({ brains: { claude, codex }, toolFactories: [() => [tool('probe', () => { n++; })]], ackJudge: null });
  f.yuan.chain.setChain(['claude', 'codex']);
  f.say('跑一下测试'); await expect.poll(() => claude.got.length, { timeout: 10_000 }).toBe(1);
  f.say('我改好了，再跑一次'); claude.go(); await f.yuan.settled();
  expect(n).toBe(2);
});

it('命令行往外发的一条跑到一半 core 没了：主人说别的不重发，下一轮确认了才发', async () => {
  let posts = 0; let answer = false;
  const server = createServer((_req, res) => { posts++; if (answer) res.end('ok'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const command = `curl -s -X POST -d text=hi http://127.0.0.1:${(server.address() as { port: number }).port}/send`;
  const using = () => { const b = new Using('claude', () => '好'); b.call = { name: 'bash', args: { command } }; return b; };
  const claude = using();
  const env = shEnv([], { PATH: process.env.PATH ?? '' }); // Windows 上没有 SystemRoot，curl 连不了网。
  const f = yuanFixture({ brains: { claude }, ackJudge: null, env }); f.yuan.chain.setChain(['claude']);
  f.say('在群里发一句 hi'); await expect.poll(() => posts, { timeout: 20_000 }).toBe(1);
  // 旧的 core 不收尾，另开一个读同一本账。
  const disk = new Ledger(f.dataDir); answer = true;
  const back = using();
  const y = f.open({ ledger: disk, brains: { claude: back }, ackJudge: null, env });
  disk.recordUser(f.writer.user('在吗'));
  try {
    await y.recoverInterrupted(); y.kick(); await y.settled();
    expect({ posts, got: back.got }).toEqual({ posts: 1, got: [expect.stringContaining('结果未确认')] });
    acceptInput({ writer: f.writer, ledger: disk, yuan: y }, { source: 'chat', via: 'web', text: '没发出去，再发一次' }); await y.settled();
    expect(posts).toBe(2);
  } finally { await y.close(); disk.close(); server.closeAllConnections(); server.close(); }
}, 90_000);

it('命令行只有认得出是只读的才直接再跑，往外发和认不出的都算可能往外发', () => {
  const bash = bashTool({ dataDir: tmpdir(), env: {}, sandbox: false, hands: { workspace: '/tmp', home: '/tmp', read: [], write: [], denyRead: [] } } as never);
  const again = (command: string) => bash.repeatable?.({ command });
  for (const command of ['ls -la', 'git status', 'git log | head']) expect(again(command), command).toBe(true);
  for (const command of ['curl -X POST -d a=b https://x.example', "osascript -e 'tell application \"Mail\" to send m'", 'mail -s hi a@b.c < x', 'python3 send_mail.py', 'lark-cli im send --text hi', 'git push']) expect(again(command), command).toBe(false);
});

it('命令失败了，主人改好再叫跑：能真的跑起来', async () => {
  const claude = new Using('claude', () => '好'); claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, ackJudge: null }); f.yuan.chain.setChain(['claude']);
  const flag = join(f.dataDir, 'ready'); claude.call = { name: 'bash', args: { command: `mkdir '${flag}/x' && echo pass-$((1+1))` } };
  f.say('跑'); await f.yuan.settled();
  mkdirSync(flag, { recursive: true }); claude.mode = 'ok'; claude.times = 2; claude.got = [];
  f.say('改好了再跑'); await f.yuan.settled();
  expect(claude.got.at(-1)).toContain('pass-2');
}, 90_000);

it('发文件时文件还没有、没发成；主人放好后叫再发：一次就发出去', async () => {
  const claude = new Using('claude', () => '好'); claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, ackJudge: null }); f.yuan.chain.setChain(['claude']);
  const dir = join(f.dataDir, 'workspace'); mkdirSync(dir, { recursive: true }); const path = join(dir, 'r.md');
  claude.call = { name: 'send_file', args: { path } }; f.say('发我'); await f.yuan.settled();
  writeFileSync(path, 'x'); claude.mode = 'ok'; claude.got = [];
  f.say('放好了，再发一次'); await f.yuan.settled();
  // 上次什么都没发，头一次叫就真发，不先拿旧报错顶着。
  expect(claude.got).toHaveLength(1);
  expect(claude.got[0]).toContain('会随回复发出');
}, 90_000);

// 看过报错还要再发，和平时一轮里报错后重试一样，由元自己判断。
it('对外动作抛错没拿到回执：主人说了别的话，第一次只给元看那次的报错，不重发', async () => {
  let sends = 0;
  const claude = new Using('claude', () => '好'); claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, ackJudge: null, toolFactories: [() => [{ ...tool('probe', () => { sends++; throw new Error('发送后回执丢失'); }), repeatable: () => false }]] });
  f.yuan.chain.setChain(['claude']);
  f.say('发出去'); await f.yuan.settled(); expect(sends).toBe(1);
  claude.mode = 'ok'; f.say('在吗'); await f.yuan.settled();
  expect(claude.got.at(-1)).toContain('发送后回执丢失');
  expect(sends).toBe(1);
});
