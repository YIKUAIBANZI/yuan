import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { ClaudeCodeBrain } from '../../src/agent/brain/claude.ts';
import { SessionStore } from '../../src/agent/brain/cli.ts';
import { alive, brainRig } from './brain-rig.ts';
import { forAll, type Draw } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function claude() {
  const rig = brainRig(); const brain = new ClaudeCodeBrain(rig.options);
  cleanups.push(rig.dispose, () => brain.close());
  return { ...rig, brain, store: new SessionStore(rig.ledger.db, 'claude') };
}
type Log = { pid: number; turn?: true; start?: true };
const PIECES = ['好', 'a', ' ', '\n', '"', '{', '}', '中文', '🙂', '\u2028', '\u2029', '\\'];
const chunks = (d: Draw) => [d.pick(['好', '嗯', 'OK']), ...d.list(() => d.text(PIECES, 4), 0, 4)];

it('回复的正文等于 CLI 说的正文，不管怎么分条分块', async () => {
  const f = claude(); let split = 0;
  await forAll((d) => d.list(() => chunks(d), 1, 3), async (messages) => {
    const r = await f.brain.startTurn(f.input({ mode: 'say', messages })).done;
    expect(r.status).toBe('finished');
    expect(r.text).toBe(messages.map((m) => m.join('')).join(''));
    expect(r.lastText).toBe(messages.at(-1)?.join(''));
    if (messages.some((m) => m.length > 1)) split++;
  }, { runs: 80 });
  expect(split).toBeGreaterThan(50);
});

// 供应商整句报错只出现在开头；这里一律从正常的话起头，关键词全在正文里。
const KEYWORDS = ['401', '/login', ' rate limit ', ' usage limit ', 'not logged in', 'invalid api key', 'No conversation found', 'API Error: 429', 'quota', 'Too many requests', '回调', '\n'];
it('成功的回复里写什么词都不算失败，也不换会话进程', async () => {
  const f = claude(); let pid: number | undefined; let hit = 0;
  await forAll((d) => d.list(() => d.pick(KEYWORDS), 1, 6), async (words) => {
    const text = `好的：${words.join('')}`;
    const r = await f.brain.startTurn(f.input({ mode: 'say', messages: [[text]] })).done;
    expect([r.status, r.failure, r.text]).toEqual(['finished', undefined, text]);
    const now = f.store.get('web')?.pid;
    pid ??= now ?? undefined;
    expect(now).toBe(pid);
    hit += words.filter((w) => /401|login|limit|key|conversation/.test(w)).length > 0 ? 1 : 0;
  }, { runs: 80 });
  expect(hit).toBeGreaterThan(60);
});

const OUTCOMES = ['ok', 'ok', 'ok', 'error', 'ratelimit', 'provider'] as const;
it('出错收场的那一轮，它的进程要退掉，下一轮是新进程', async () => {
  let killed = 0; let reused = 0;
  await forAll((d) => d.list(() => d.pick(OUTCOMES), 2, 5), async (turns) => {
    const f = claude(); let previous: { pid: number; ok: boolean } | undefined;
    for (const kind of turns) {
      const plan = kind === 'ok' ? { mode: 'say', messages: [['好']] } : kind === 'provider' ? { mode: 'provider', frame: 'stream', chunks: ['Rate limit reached'] } : { mode: kind };
      const r = await f.brain.startTurn(f.input(plan)).done;
      expect(r.status).toBe(kind === 'ok' ? 'finished' : 'error');
      const pid = f.logs<Log>().findLast((l) => l.turn)?.pid as number;
      if (previous?.ok) { expect(pid).toBe(previous.pid); reused++; }
      else if (previous) expect(pid).not.toBe(previous.pid);
      if (kind !== 'ok') {
        for (let i = 0; i < 100 && alive(pid); i++) await delay(5);
        expect(alive(pid)).toBe(false); killed++;
      }
      previous = { pid, ok: kind === 'ok' };
    }
    await f.brain.close();
  }, { runs: 4 });
  expect(killed).toBeGreaterThan(4);
  expect(reused).toBeGreaterThan(0);
});

it('插话不管并进当前轮还是另起一轮，整轮都在全部吃完后收尾一次', async () => {
  const f = claude(); let absorbed = 0; let queued = 0;
  await forAll((d) => { const n = d.int(1, 3); return { n, absorb: d.int(0, n) }; }, async ({ n, absorb }) => {
    let steered = false;
    const turn = f.brain.startTurn(f.input({ mode: 'steer', first: '开头', expect: n, absorb }, { onEvent: (e) => {
      if (e.type !== 'text' || steered) return;
      steered = true;
      queueMicrotask(() => { for (let i = 0; i < n; i++) turn.steer(`s${i}`, `插${i}`, 1); });
    } }));
    const r = await Promise.race([turn.done, delay(600, undefined)]);
    if (!r) throw new Error('这一轮收不了尾');
    expect(r.status).toBe('finished');
    expect(r.text).toBe(`开头${Array.from({ length: n - absorb }, (_, i) => `〔${absorb + i}〕`).join('')}`);
    absorbed += absorb; queued += n - absorb;
  }, { runs: 20 });
  expect(absorbed).toBeGreaterThan(5);
  expect(queued).toBeGreaterThan(5);
});

