import { afterAll, expect, it } from 'vitest';
import { claudeQuota, parseWorkerQuota, usageQuota, type ClaudeRateLimit } from '../../src/workers/quota.ts';
import { forAll, product, everyOne, type Draw } from './kit.ts';

const TZ = process.env.TZ;
afterAll(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });

const window = (d: Draw) => ({ utilization: d.int(0, 100) / 100, ...(d.bool() && { resetsAt: d.int(1_700_000_000, 1_900_000_000) }) });
const NAMES = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_overage_included', 'other'] as const;

it('限额事件里顶上和各窗口带读数的每个窗口恰好出一条', async () => {
  const seen = { top: 0, unified: 0, both: 0 };
  await forAll((d): ClaudeRateLimit => ({
    status: 'allowed',
    ...(d.bool() && { rateLimitType: d.pick(NAMES) }),
    ...(d.bool() && window(d)),
    ...(d.bool() && { unifiedWindows: Object.fromEntries(d.list(() => [d.pick(NAMES), window(d)] as const, 0, 4)) }),
  }), (info) => {
    const top = info.utilization !== undefined && info.rateLimitType !== undefined ? info.rateLimitType : undefined;
    const unified = Object.keys(info.unifiedWindows ?? {});
    const want = [...new Set([...unified, ...(top ? [top] : [])])].sort();
    const got = claudeQuota(info);
    expect(got.map((r) => r.window).sort()).toEqual(want);
    for (const r of got) {
      const from = info.unifiedWindows?.[r.window] ?? { utilization: info.utilization as number, resetsAt: info.resetsAt };
      expect(r.usedPct).toBeCloseTo(from.utilization * 100);
      expect(r.resetsAt).toBe(from.resetsAt === undefined ? null : new Date(from.resetsAt * 1000).toISOString());
    }
    if (top) seen.top++;
    if (unified.length) seen.unified++;
    if (top && unified.length) seen.both++;
  });
  expect(Math.min(seen.top, seen.unified, seen.both)).toBeGreaterThan(20);
});

it('任一窗口、任一重置写法、带不带尾注的额度原话都算额度用完，引述它的正文不算', () => {
  const windows = ['weekly', '5-hour'];
  const resets = [null, 'Nov 10 at 3am', '3pm (Asia/Shanghai)', '5:10am (Asia/Shanghai)', 'Nov 11th, 2026 3:48 PM', 'Monday'];
  const tails = [null, 'out of usage credits', '/upgrade to increase your limit'];
  let n = 0;
  n += everyOne(product(windows, resets, tails, ['', '\n', '  ']), ([w, reset, tail, pad]) => {
    const raw = `You've hit your ${w} limit${reset ? ` · resets ${reset}` : ''}${tail ? ` · ${tail}` : ''}`;
    const quota = parseWorkerQuota(pad + raw + pad);
    expect(quota?.raw).toBe(raw);
    // 没有重置时间时，尾注和重置段无从区分，只看认没认出来。
    if (reset) expect(quota?.reset_text).toBe(reset);
    for (const quoted of [`原话是 ${raw}`, `> ${raw}`, `\`\`\`\n${raw}\n\`\`\``, `${raw}\n我接着做完了。`, `"${raw}"`, `日志里写着：\n${raw}`])
      expect(parseWorkerQuota(quoted), quoted).toBeNull();
  });
  expect(n).toBe(2 * 6 * 3 * 3);
});

const GROUPS = ['Gemini Models', 'Claude and GPT models', 'Pro'] as const;
const WINDOWS = [['Weekly Limit', 10080], ['Five Hour Limit', 300], ['5-Hour Limit', 300], ['Daily Limit', 1440]] as const;
type Line = { label: string; mins: number; pct: number; word: 'remaining' | 'used'; at: number | null; off: boolean };
const groups = (d: Draw) => GROUPS.slice(0, d.int(1, 3)).map((name) => ({ name, lines: d.list((): Line => {
  const [label, mins] = d.pick(WINDOWS);
  // 整分钟，避开凌晨的换时区那一小时。
  return { label, mins, pct: d.int(0, 100), word: d.pick(['remaining', 'used']), off: d.int(0, 4) === 0,
    at: d.bool() ? Date.UTC(2027, d.int(0, 11), d.int(1, 28), d.int(6, 20), d.int(0, 59)) : null };
}, 1, 3) }));
const expected = (gs: ReturnType<typeof groups>) => gs.flatMap((g) => g.lines.filter((l) => !l.off).map((l) => ({
  window: `${g.name}/${l.mins}`, windowMins: l.mins, usedPct: l.word === 'used' ? l.pct : 100 - l.pct,
  resetsAt: l.at === null ? null : new Date(l.at).toISOString(),
})));
const two = (n: number) => String(n).padStart(2, '0');

// 各版本的 /usage 写法。时刻怎么写由本机时区决定，写法按实测的两版。
const utc = (at: number) => { const d = new Date(at); return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`; };
const local = (at: number, zone: string) => { const d = new Date(at); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} ${zone}`; };
const report = (gs: ReturnType<typeof groups>, line: (l: Line) => string) => `### Quota\n${gs.map((g) => `- **${g.name}**\n${g.lines.map((l) => `  - ${l.label}${l.word === 'remaining' ? ' Remaining' : ''}: ${l.off ? 'disabled' : line(l)}`).join('\n')}`).join('\n')}\n`;
const v152 = (l: Line) => `${l.pct}% ${l.word}${l.at === null ? '' : ` (resets ${utc(l.at)})`}`;
const v162 = (zone: (at: number) => string) => (l: Line) => `${l.pct}%${l.word === 'used' ? ' used' : ''}${l.at === null ? '' : ` (resets ${local(l.at, zone(l.at))})`}`;

it('两版 /usage 写法里任意分组和百分比都按原样读出', async () => {
  process.env.TZ = 'Asia/Shanghai';
  const seen = { rows: 0, off: 0 };
  await forAll((d) => ({ gs: groups(d), old: d.bool() }), ({ gs, old }) => {
    const text = report(gs, old ? v152 : v162(() => 'CST'));
    expect(usageQuota(text), text).toEqual(expected(gs));
    seen.rows += expected(gs).length; seen.off += gs.flatMap((g) => g.lines).filter((l) => l.off).length;
  });
  expect(seen.rows).toBeGreaterThan(500);
  expect(seen.off).toBeGreaterThan(100);
});

// 本机时区的缩写：[冬令, 夏令]。
const ZONES: Record<string, [string, string]> = {
  'Asia/Shanghai': ['CST', 'CST'], 'America/Chicago': ['CST', 'CDT'], 'America/Los_Angeles': ['PST', 'PDT'], 'America/New_York': ['EST', 'EDT'],
  'Europe/London': ['GMT', 'BST'], 'Europe/Berlin': ['CET', 'CEST'], 'Asia/Tokyo': ['JST', 'JST'], 'Asia/Kolkata': ['IST', 'IST'], 'Australia/Sydney': ['AEDT', 'AEST'], UTC: ['UTC', 'UTC'],
};

it('写着本机时区缩写或 UTC 的重置时间读成同一个时刻，换哪个时区都一样', async () => {
  const seen: Record<string, number> = {};
  await forAll((d) => ({ tz: d.pick(Object.keys(ZONES)), gs: groups(d), old: d.bool() }), ({ tz, gs, old }) => {
    process.env.TZ = tz;
    const offsets = [new Date(2027, 0, 15).getTimezoneOffset(), new Date(2027, 6, 15).getTimezoneOffset()];
    const zone = (at: number) => { const name = ZONES[tz] as [string, string]; const o = new Date(at).getTimezoneOffset(); return o === offsets[0] ? name[0] : name[1]; };
    const text = report(gs, old ? v152 : v162(zone));
    expect(usageQuota(text), `${tz}\n${text}`).toEqual(expected(gs));
    if (!old) seen[tz] = (seen[tz] ?? 0) + expected(gs).filter((r) => r.resetsAt).length;
  });
  expect(Object.keys(seen)).toHaveLength(Object.keys(ZONES).length);
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
});
