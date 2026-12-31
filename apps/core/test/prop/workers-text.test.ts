// 工人进出的文字和环境：命令拆引号、被拒清单、交付物、任务书、环境变量。
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { tokenizeBash } from '../../src/workers/permission-policy.ts';
import { buildCodexEnv, normalizeCodexPermission, unwrapShellScript, type CodexInstall } from '../../src/workers/codex.ts';
import { deniedForNudge } from '../../src/workers/completion.ts';
import { selectDeliverables } from '../../src/workers/deliverables.ts';
import { pathWithoutXcrunShim } from '../../src/platform/mac/shell.ts';
import { buildWorkerEnv } from '../../src/workers/env.ts';
import { renderBrief, type BriefPack } from '../../src/workers/brief.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

const PIECES = ['git', ' ', ' ', 'grep', '-n', "'", '"', '^', '$', '(', ')', ';', '|', '&', '`', '\\', '.', '中', '\n'] as const;
// 一个脚本按 shell 规则引起来的任意写法：逐字挑单引号或双引号段，相邻同类并成一段。
function quoteAny(d: Draw, script: string): string {
  const runs: { q: string; s: string }[] = [];
  for (const c of script) {
    const q = c === "'" ? '"' : /[$`\\"!]/.test(c) ? "'" : d.pick(["'", '"']);
    const last = runs.at(-1);
    if (last?.q === q) last.s += c; else runs.push({ q, s: c });
  }
  return runs.map((r) => `${r.q}${r.s}${r.q}`).join('');
}
const tokens = (s: string): string[] | 'refused' => { try { return tokenizeBash(s); } catch { return 'refused'; } };

it('整段带引号的脚本拆一层后逐字等于原脚本，本该拒的照旧拒', async () => {
  const seen = { unwrapped: 0, refused: 0 }; const samples: [string, string][] = [];
  await forAll((d) => { const script = `${d.pick(['git', 'cat', 'echo'])} ${d.text(PIECES, 10)}`; return { script, quoted: quoteAny(d, script) }; }, ({ script, quoted }) => {
    expect(unwrapShellScript(quoted)).toBe(script);
    const request = normalizeCodexPermission({ toolCall: { kind: 'execute', rawInput: { command: quoted } } }, process.cwd()) as { toolCall: { rawInput: { command: string } } };
    expect(tokens(request.toolCall.rawInput.command)).toEqual(tokens(script));
    seen.unwrapped++; if (tokens(script) === 'refused') seen.refused++;
    if (samples.length < 40) samples.push([script, quoted]);
  }, { runs: 400 });
  // 引法本身由真 sh 担保：它读回来的就是原脚本。
  const out = execFileSync(platform.shell.sh(), ['-c', samples.map(([, q]) => `printf '%s\\0' ${q}`).join('\n')], { encoding: 'utf8' });
  expect(out.split('\0').slice(0, -1)).toEqual(samples.map(([s]) => s));
  expect(seen.refused).toBeGreaterThan(100);
  expect(seen.unwrapped - seen.refused).toBeGreaterThan(50);
});

it('没整段引起来的命令原样交给权限策略', async () => {
  await forAll((d) => `${d.pick(['git', 'cat'])} ${d.text(PIECES, 10)}`, (command) => { expect(unwrapShellScript(command)).toBe(command); });
});

it('被拒清单是最近至多 20 条，每条带工具、至多 500 字的动作和理由，坏记录不抛', async () => {
  const seen = { long: 0, bad: 0, over: 0 };
  const row = (d: Draw) => {
    const kind = d.pick(['command', 'file', 'external', 'bad', 'empty'] as const);
    const size = d.pick([1, 20, 499, 500, 501, 3000]); const n = d.int(0, 999999);
    const target = `${n}:`.padEnd(size, 'x').slice(0, size); const reason = d.pick(['路径越界', '策略拒', '']);
    if (kind === 'bad') return { detail: d.pick(['{', '', 'null', 'x"']), want: { tool: '未知', reason: '未知' }, target: null };
    if (kind === 'empty') return { detail: JSON.stringify({ reason }), want: { tool: '未知', reason }, target: null };
    if (kind === 'external') return { detail: JSON.stringify({ tool: 'notes.send', text: target, reason }), want: { tool: 'notes.send', reason }, target };
    const rawInput = kind === 'command' ? { command: target } : { file_path: target };
    return { detail: JSON.stringify({ request: { toolCall: { name: kind === 'command' ? 'Bash' : 'Write', rawInput } }, reason }), want: { tool: kind === 'command' ? 'Bash' : 'Write', reason }, target };
  };
  await forAll((d) => d.list(row, 0, 30), (rows) => {
    const got = deniedForNudge(rows);
    const kept = rows.slice(Math.max(0, rows.length - 20));
    expect(got).toHaveLength(kept.length);
    got.forEach((g, i) => {
      const k = kept[i] as (typeof kept)[number];
      expect({ tool: g.tool, reason: g.reason }).toEqual(k.want);
      if (k.target === null) { expect(g.action).toBe('无法解析被拒请求'); seen.bad++; }
      else { expect(g.action).toBe(k.target.slice(0, 500)); if (k.target.length > 500) seen.long++; }
    });
    if (rows.length > 20) seen.over++;
  }, { runs: 100 });
  expect(Math.min(seen.long, seen.bad, seen.over)).toBeGreaterThan(10);
});

const DIRS = ['', '', 'docs/', 'reports/', '交付物/', 'src/', 'assets/', '素材/', 'tmp/', 'a/SRC/', 'node_modules/x/', 'other/', 'cache/'];
const NAMES = ['报告.md', 'r.pdf', 'note.txt', 'x.ts', 'x.PY', 'x.css', 'run.log', 'x.LOG', 'README.md', 'Claude.md', 'agents.md', 'LICENSE', 'pic.png', 'data.csv'];
const SUPPORT_DIRS = new Set(['src', 'source', 'sources', 'repo', 'repos', 'vendor', 'node_modules', 'assets', 'materials', '素材', '源码', 'tmp', 'temp', 'intermediate', 'cache']);
const banned = (rel: string) => {
  const parts = rel.split('/'); const name = (parts.pop() as string).toLowerCase();
  return parts.some((p) => SUPPORT_DIRS.has(p.toLowerCase())) || /\.(ts|tsx|js|jsx|py|css|sh|go|rs|java|swift|c|h|cpp|sql|log)$/.test(name) || /^(readme|changelog|license|contributing|agents|claude)(\.|$)/.test(name);
};

it('交付物只从本单产物里挑，支撑目录、代码、仓库说明和日志永远不带', async () => {
  const seen = { unmarked: 0, marked: 0, outside: 0, dropped: 0 };
  const rel = (d: Draw) => `${d.pick(DIRS)}${d.pick(NAMES)}`;
  const gen = (d: Draw) => {
    const rels = [...new Set(d.list(rel, 0, 10))];
    const marked = d.bool() ? undefined : d.list(() => d.bool() && rels.length ? d.pick(rels) : d.pick(['../out.md', '/etc/passwd', 'ghost.md']), 0, 6);
    return { rels, marked };
  };
  await forAll(gen, ({ rels, marked }) => {
    const files = rels.map((r) => ({ path: `/task/${r}`, name: r.split('/').at(-1) as string }));
    const got = selectDeliverables(files, marked, '/task');
    expect(got.every((f) => files.includes(f))).toBe(true);
    const picked = got.map((f) => f.path.slice('/task/'.length));
    expect(picked.filter(banned)).toEqual([]);
    if (marked) { expect(picked).toEqual(rels.filter((r) => marked.includes(r) && !banned(r))); seen.marked += picked.length; }
    else {
      expect(picked.filter((r) => !/\.(md|pdf|txt)$/.test(r))).toEqual([]);
      for (const r of rels) if (/^(docs\/|reports\/|交付物\/)?(报告\.md|r\.pdf|note\.txt)$/.test(r)) expect(picked).toContain(r);
      seen.unmarked += picked.length;
    }
    if (marked?.some((m) => !rels.includes(m))) seen.outside++;
    seen.dropped += rels.filter(banned).length;
  });
  expect(Math.min(seen.unmarked, seen.marked, seen.outside, seen.dropped)).toBeGreaterThan(30);
});

it('不管父进程环境和模型怎么配，工人环境里后台任务都是关着的', () => {
  const axes = product([undefined, '0', '', 'false', '1'], [undefined, 'm'], [false, true], [{}, { CLAUDE_CODE_ENABLE_TASKS: '1', ANTHROPIC_MODEL: 'x' }]);
  const n = everyOne(axes, ([flag, model, direct, extra]) => {
    const env = buildWorkerEnv({ PATH: '/usr/bin', HOME: '/h', ...extra, ...(flag !== undefined && { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: flag }) }, '/bin/claude', model, direct);
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');
  });
  expect(n).toBe(40);
});

// xcrun 垫片只有 Mac 有。
it.skipIf(process.platform === 'win32')('换掉 git 垫片只在第一个 /usr/bin 前插一段，别的段和顺序不动，再做一遍不变', async () => {
  const seen = { inserted: 0, same: 0 };
  const SEG = ['/usr/bin', '/usr/bin', '/bin', '/opt/homebrew/bin', '/dev/usr/bin', '/usr/bin/x', '', '/a'];
  await forAll((d) => ({ path: d.list(() => d.pick(SEG), 0, 6).join(':'), dev: d.pick(['/dev', '/dev', '/other', null]), has: d.pick([true, true, false]) }), ({ path, dev, has }) => {
    const exists = (file: string) => has && file === `${dev}/usr/bin/git`;
    const out = pathWithoutXcrunShim(path, dev, exists);
    expect(pathWithoutXcrunShim(out, dev, exists)).toBe(out);
    const before = path.split(':'); const bin = `${dev}/usr/bin`;
    if (!dev || !has || !before.includes('/usr/bin') || before.includes(bin)) { expect(out).toBe(path); seen.same++; return; }
    const at = before.indexOf('/usr/bin');
    expect(out.split(':')).toEqual([...before.slice(0, at), bin, ...before.slice(at)]);
    seen.inserted++;
  });
  expect(Math.min(seen.inserted, seen.same)).toBeGreaterThan(50);
});

const pack = (d: Draw): BriefPack | null => d.bool() ? null : { owner: d.list(() => '原话 /elsewhere', 0, 2), context: '', preferences: '', taste: '', repoNotes: '', sops: [], ...(d.bool() && { handoff: '交接 /tmp/old' }), ...(d.bool() && { switched: '换人 /tmp/prev' }) };

it('任务书第一行写本单自己的目录和分支', async () => {
  const seen = { branch: 0, plain: 0, inputs: 0, continued: 0 };
  const gen = (d: Draw) => {
    const cwd = `/w/${d.pick(['a', '带 空格', 'tickets/t1', '项目'])}`; const branch = d.bool() ? null : `yuan/${d.pick(['t1', '中文-2'])}`;
    const inputs = d.list(() => ({ ticket_id: 'tkt', title: '前一单', ...d.pick([{ repo: '/r', branch: 'yuan/old' }, { dir: '/w/old', files: ['/w/old/x.md'] }, { dir: cwd, files: [`${cwd}/y.md`] }]) }), 0, 3);
    const mandate = { ...(d.bool() && { inputs }), ...(d.bool() && { continue_from: { title: '上一单', ...(d.bool() && { branch: 'yuan/old' }), ...(d.bool() && { reason: '没做完' }) } }), ...(d.bool() && { completion: ['tests_prove'] }), ...(d.bool() && { project_dir: cwd, project_joined: true }) };
    return { goal: d.pick(['做事', '多行\n/w/old 目标']), mandate, acceptance: null, pack: pack(d), cwd, branch };
  };
  await forAll(gen, (o) => {
    const first = renderBrief({ ...o, mandate: JSON.stringify(o.mandate) }).split('\n')[0] as string;
    expect(first).toContain(`工作目录是 ${o.cwd}`);
    if (o.branch) { expect(first).toContain(`本单分支 ${o.branch}`); seen.branch++; } else seen.plain++;
    if (o.mandate.inputs?.length) seen.inputs++; if (o.mandate.continue_from) seen.continued++;
  });
  expect(Math.min(seen.branch, seen.plain, seen.inputs, seen.continued)).toBeGreaterThan(50);
});

it('Codex 进程启动配置里的 model 就是配置值，没配置就没有这个键', () => {
  const install: CodexInstall = { entry: '/e', acpDir: '/a', binary: '/b', vendorDir: '/v', acpVersion: '1', cliVersion: '1' };
  const n = everyOne(product([undefined, null, '', 'gpt-x'], [false, true], [undefined, null, 'low'], [false, true]), ([model, open, effort, direct]) => {
    const config = JSON.parse(buildCodexEnv({ PATH: '/usr/bin' }, install, '/c', { CODEX_CONFIG: '{"model":"stale"}' }, open, model, effort, direct).CODEX_CONFIG as string) as { model?: string };
    expect('model' in config).toBe(!!model);
    if (model) expect(config.model).toBe(model);
  });
  expect(n).toBe(48);
});
