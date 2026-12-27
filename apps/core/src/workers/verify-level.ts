import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { z } from 'zod';
import { git } from './worktree.ts';

// 核实按改动分级（TECH B11）：规则表在仓库根的 verify-levels.yaml，这里只管怎么用它。
export type Level = 0 | 1 | 2 | 3 | 4;
export const LEVEL_NAMES = ['只交文档', '小改动', '中改动', '界面改动', '高风险'] as const;
export const LEVELS_FILE = 'verify-levels.yaml';
const level = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const configSchema = z.strictObject({
  small_files: z.number().int().positive(),
  small_lines: z.number().int().positive(),
  modules: z.array(z.string().min(1)).default([]),
  commands: z.strictObject({ typecheck: z.string().min(1).optional(), lint: z.string().min(1).optional(), affected: z.string().min(1).optional() }).default({}),
  rules: z.array(z.strictObject({ level, why: z.string().min(1), paths: z.array(z.string().min(1)).min(1), e2e: z.array(z.string().min(1)).optional() })),
  // 按改动行的内容判：凭据这类风险散在各处，路径表兜不住。pattern 是不分大小写的正则，只看代码文件（不看测试和文档）增删的行。
  content: z.array(z.strictObject({ level, why: z.string().min(1), pattern: z.string().min(1).refine((p) => { try { new RegExp(p, 'i'); return true; } catch { return false; } }, '正则写错了') })).default([]),
});
export type LevelConfig = z.infer<typeof configSchema>;
export type FileLevel = { path: string; level: Level; why: string | null };
export type Floor = { level: Level; why: string };
/** 判级结果，写进核实证据：级别、一句「判 Lx，因为…」、各条理由，以及这一级要多跑的东西。 */
export type VerifyLevel = { level: Level; summary: string; reasons: string[]; source: 'repo' | 'builtin'; full: boolean; e2e: string[]; review: boolean; affected?: string; typecheck?: string; lint?: string; sources: string[]; files: FileLevel[] };
/** text：这个文件增删的行（不含上下文），按内容判级用。 */
type Change = { path: string; added: number; deleted: number; text?: string };

// 仓库没有规则表就没开分级：只认出只交文档（L0），其余照原标准（工人的测试证明改动）算 L1，不补跑全量。
const BUILTIN: LevelConfig = { small_files: Number.MAX_SAFE_INTEGER, small_lines: Number.MAX_SAFE_INTEGER, modules: [], commands: {}, content: [], rules: [
  { level: 0, why: '文档', paths: ['docs/**', '**/docs/**', '*.md', '**/*.md', '**/*.mdx', '**/*.markdown'] },
  { level: 1, why: `仓库没有分级规则表 ${LEVELS_FILE}，按原标准核实`, paths: ['**'] },
] };
const UNCOVERED: Level = 2;

export function globRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*' && glob[i + 1] === '*') { const slash = glob[i + 2] === '/'; out += slash ? '(?:.*/)?' : '.*'; i += slash ? 2 : 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

export function parseLevelConfig(text: string): LevelConfig { return configSchema.parse(load(text)); }

// 读基线上的规则表：工人在本单里改它，本单还按改之前的判。读不出或格式不对不能当没有，会把级别判轻，让它抛。
export function loadLevelConfig(cwd: string, baseline: string): LevelConfig | null {
  const listed = git(cwd, ['ls-tree', '--name-only', baseline, '--', LEVELS_FILE]);
  return listed ? parseLevelConfig(git(cwd, ['show', `${baseline}:${LEVELS_FILE}`], Number.MAX_SAFE_INTEGER, false)) : null;
}

const TEST = /(^|\/)(__tests__|tests?|specs?)(\/|$)|(^|\/)(test_[^/]+|[^/]+[._-](test|spec)\.[^/]+|[^/]+_test\.[^/]+)$/i;
const list = (paths: string[], n = 3): string => paths.length <= n ? paths.join('、') : `${paths.slice(0, n).join('、')} 等 ${paths.length} 个`;
function commonDir(paths: string[]): string {
  const parts = paths.map((p) => p.split('/').slice(0, -1));
  const first = parts[0] ?? [];
  let n = 0; while (n < first.length && parts.every((p) => p[n] === first[n])) n++;
  return first.slice(0, n).join('/');
}

/** 派工带来的下限：派工指定的级别、点名了全量测试。只能往上抬，工人碰不到。 */
export function levelFloors(mandate: string): Floor[] {
  const m = JSON.parse(mandate) as { verify_level?: unknown; completion?: unknown };
  const out: Floor[] = [];
  if (typeof m.verify_level === 'number' && level.safeParse(m.verify_level).success) out.push({ level: m.verify_level as Level, why: `派工指定 L${m.verify_level}` });
  if (Array.isArray(m.completion) && m.completion.includes('tests_pass')) out.push({ level: 2, why: '派工点名了全量测试' });
  return out;
}

export function classify(changes: Change[], config: LevelConfig | null, floors: Floor[] = [], merges = 0): VerifyLevel {
  const cfg = config ?? BUILTIN;
  const rules = cfg.rules.map((r) => ({ ...r, re: r.paths.map(globRegExp) }));
  const e2e = new Set<string>(); const sources: string[] = [];
  const files: FileLevel[] = changes.map(({ path }) => {
    const rule = rules.find((r) => r.re.some((re) => re.test(path)));
    if (rule?.level === 3) for (const spec of rule.e2e ?? []) e2e.add(spec);
    return rule ? { path, level: rule.level, why: rule.why } : { path, level: UNCOVERED, why: null };
  });
  // 小改动的上限只数代码：测试和文档写得再多也不是风险。
  const code = changes.filter((c, i) => !TEST.test(c.path) && (files[i]?.level ?? 0) > 0);
  for (const c of code) if (!/\.(json|ya?ml|html|css|sql|sh)$/.test(c.path)) sources.push(c.path);
  const lines = code.reduce((n, c) => n + c.added + c.deleted, 0);
  const modules = [...new Set(code.flatMap((c) => cfg.modules.filter((m) => c.path === m || c.path.startsWith(`${m}/`))))];
  // 每条理由带上它要的级别；最后取最高的那级，判级那句话只说决定级别的那几条。
  const items: { level: Level; text: string }[] = floors.map((f) => ({ level: f.level, text: f.why }));
  if (merges) items.push({ level: 2, text: `叠了别的单（${merges} 个合并提交），整合一律跑全量` });
  if (code.length > cfg.small_files || lines > cfg.small_lines) items.push({ level: 2, text: `改了 ${code.length} 个代码文件、${lines} 行，超过小改动上限（${cfg.small_files} 个、${cfg.small_lines} 行）` });
  if (modules.length > 1) items.push({ level: 2, text: `跨模块：${modules.join('、')}` });
  const content = cfg.content.map((c) => ({ ...c, re: new RegExp(c.pattern, 'i') }));
  for (const c of code) for (const rule of content) { const hit = c.text && rule.re.exec(c.text); if (hit) { items.push({ level: rule.level, text: `${rule.why}：${c.path} 的改动行提到「${hit[0]}」` }); break; } }
  const uncovered = files.filter((f) => f.why === null).map((f) => f.path);
  if (uncovered.length) items.push({ level: UNCOVERED, text: `${list(uncovered)} 没有规则覆盖，按高一级 L${UNCOVERED}` });
  const groups = new Map<string, { level: Level; paths: string[] }>();
  for (const f of files) if (f.why !== null) { const key = `${f.level}\0${f.why}`; const g = groups.get(key) ?? { level: f.level, paths: [] }; g.paths.push(f.path); groups.set(key, g); }
  for (const [key, g] of groups) if (g.level >= 2) items.push({ level: g.level, text: `${key.split('\0')[1] ?? ''}：${list(g.paths)}` });
  const top = Math.max(files.length ? 0 : 1, ...files.map((f) => f.level), ...items.map((i) => i.level)) as Level;
  // 界面改动跑哪些 e2e：命中的界面规则列的冒烟 spec，加上工人改了的 spec；派工指定 L3 而没碰界面时用所有界面规则的冒烟。
  const ui = files.some((f) => f.level === 3) || top === 3;
  for (const f of files) if (f.level === 3 && /\.spec\.[cm]?[jt]s$/.test(f.path)) e2e.add(f.path);
  if (ui && !e2e.size) for (const r of cfg.rules) if (r.level === 3) for (const spec of r.e2e ?? []) e2e.add(spec);
  const decisive = items.filter((i) => i.level === top).map((i) => i.text);
  const codePaths = new Set(code.map((c) => c.path));
  const at = (lv: Level, only?: Set<string>): string => [...groups.entries()].filter(([, g]) => g.level === lv).flatMap(([key, g]) => { const paths = only ? g.paths.filter((p) => only.has(p)) : g.paths; return paths.length ? [`${key.split('\0')[1] ?? ''}：${list(paths)}`] : []; }).join('；');
  const others = files.length - code.length;
  const because = decisive.length ? decisive.join('；')
    : top === 0 ? `只改了文档：${list(files.map((f) => f.path))}`
    : top === 1 && !code.length ? `只改了测试：${list(files.map((f) => f.path))}`
    : top === 1 ? `只改了 ${commonDir(code.map((c) => c.path)) || '仓库根'} 下 ${code.length} 个代码文件（${lines} 行）${others ? `，另有 ${others} 个测试或文档` : ''}；${at(1, codePaths)}`
    : at(top);
  // 级别之间不是一条线：界面改动也碰了核心路径时，全量和 e2e 都跑。
  const full = top > 0 && (items.some((i) => i.level === 2 || i.level === 4) || files.some((f) => f.level === 2 || f.level === 4));
  return { level: top, summary: `判 L${top}（${LEVEL_NAMES[top]}），因为${because}`, reasons: items.map((i) => `L${i.level} ${i.text}`), source: config ? 'repo' : 'builtin', full, e2e: ui && top > 0 ? [...e2e] : [], review: top === 4,
    ...(top > 0 && cfg.commands.affected && { affected: cfg.commands.affected }), ...(top > 0 && cfg.commands.typecheck && { typecheck: cfg.commands.typecheck }), ...(top > 0 && cfg.commands.lint && { lint: cfg.commands.lint }), sources, files };
}

// 基线到 HEAD 每个改动的文件和增删行数；重命名拆成删旧加新，两头都要判。二进制记 0 行。
export function levelChanges(cwd: string, baseline: string): Change[] {
  const out = git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', '--numstat', '-z', `${baseline}..HEAD`, '--'], Number.MAX_SAFE_INTEGER, false);
  return out.split('\0').filter(Boolean).flatMap((row) => { const m = /^(\S+)\t(\S+)\t(.*)$/s.exec(row); return m?.[3] ? [{ path: m[3], added: Number(m[1]) || 0, deleted: Number(m[2]) || 0 }] : []; });
}

// 每个代码文件增删的行，去掉 diff 头和上下文。
export function changedLines(cwd: string, range: string, path: string): string {
  return git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', '-U0', range, '--', path], Number.MAX_SAFE_INTEGER, false)
    .split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l)).join('\n');
}

export function verifyLevel(cwd: string, baseline: string, floors: Floor[]): VerifyLevel {
  const merges = Number(git(cwd, ['rev-list', '--merges', '--count', `${baseline}..HEAD`]));
  const config = loadLevelConfig(cwd, baseline);
  const changes = levelChanges(cwd, baseline).map((c) => config?.content.length && !TEST.test(c.path) ? { ...c, text: changedLines(cwd, `${baseline}..HEAD`, c.path) } : c);
  const lv = classify(changes, config, floors, merges);
  // 删掉的文件既没法交给 vitest related，也没法跑 spec。
  const here = (p: string) => existsSync(join(cwd, p));
  return { ...lv, sources: lv.sources.filter(here), e2e: lv.e2e.filter(here) };
}

/** 核实跑起来才知道的升级（比如受影响测试一个都没有）：级别只升不降，理由和判级那句话跟着改。 */
export function raiseLevel(lv: VerifyLevel, to: Level, why: string): void {
  lv.reasons.push(`L${to} ${why}`);
  if (to === 2 || to === 4) lv.full = true;
  if (to > lv.level) { lv.summary = `判 L${to}（${LEVEL_NAMES[to]}），因为${why}（按规则表原判 L${lv.level}）`; lv.level = to; lv.review = to === 4; }
}
