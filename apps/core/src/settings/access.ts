// 设置 →「元能碰哪里」：一个文件夹一张卡，阶梯「看 → 改 → 推」。
// 卡片不另存，是从三处现有配置读出来的：hands.read（看）、hands.write（改）、workers.push（推）。
// 沙盒关着时元读写哪里都不拦，「看」「改」都没有约束力：只剩仓库的「推」（工人做完自动推）。新加的仓库记在 hands.read，没点亮「推」也留在页面上。
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep, basename } from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AccessCard, AccessLevel, AccessResponse } from '@yuan/shared';
import { realish } from '../agent/hands/paths.ts';
import { change, type SettingsDeps } from './http.ts';
import type { SettingValues } from './store.ts';

const STEP_LABEL: Record<AccessLevel, string> = { read: '只读', write: '可修改', push: '可推送' };
const BUILTIN = ['Desktop', 'Documents', 'Downloads'];
const ONLY_REPOS = '沙盒关着，这里只列仓库';
const STEPS: Record<'on' | 'off', Record<AccessCard['kind'], AccessLevel[]>> = {
  on: { repo: ['read', 'write', 'push'], repos: ['read', 'write'], folder: ['read', 'write'] },
  off: { repo: ['push'], repos: [], folder: [] },
};

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

function places(deps: SettingsDeps) {
  const home = realish(deps.env.HOME ?? homedir());
  const dataDir = realish(deps.dataDir);
  const workspace = join(dataDir, 'workspace');
  // 配置里可能写成 ~/x 或相对工作区的路径（resolveHands 就这么认），统一成绝对的真实路径再比。
  const norm = (p: string) => {
    const abs = resolve(workspace, p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);
    return existsSync(abs) ? realpathSync(abs) : abs;
  };
  return { home, dataDir, workspace, norm, builtin: BUILTIN.map((d) => join(home, d)).filter((d) => existsSync(d)).map((d) => realpathSync(d)) };
}
type Places = ReturnType<typeof places>;

function kindOf(path: string): AccessCard['kind'] {
  if (existsSync(join(path, '.git'))) return 'repo';
  // 桌面、文稿这些受 macOS 隐私权限管着，core 没被授权时列不了目录：当普通文件夹。
  let entries; try { entries = readdirSync(path, { withFileTypes: true }); } catch { return 'folder'; }
  return entries.some((e) => e.isDirectory() && existsSync(join(path, e.name, '.git'))) ? 'repos' : 'folder';
}

type Values = { read: string[]; write: string[]; push: SettingValues['workers.push'] };
const current = (deps: SettingsDeps): Values => ({
  read: [...deps.live.config.hands.read], write: [...deps.live.config.hands.write], push: { ...deps.live.workers.push },
});

// 上一层文件夹已经是「改」的，里面的自然也能改：卡上照实亮到「改」，要降得去降上一层那张。只在沙盒开着时有意义。
function parentOf(deps: SettingsDeps, path: string): string | undefined {
  const at = places(deps); const v = current(deps);
  return v.write.map((p) => at.norm(p)).find((p) => p !== path && inside(p, path));
}

/** 全部的卡，含沙盒关着时阶梯为空、页面上不列的那些。 */
function cards(deps: SettingsDeps): AccessCard[] {
  const at = places(deps); const v = current(deps); const { sandbox } = deps.live.workers;
  const has = (list: string[], path: string) => list.some((p) => at.norm(p) === path);
  const pushKey = (path: string) => Object.keys(v.push).find((k) => at.norm(k) === path);
  const card = (path: string, flags: { builtin?: true; locked?: true }): AccessCard => {
    const missing = !existsSync(path);
    const kind = missing ? 'folder' : kindOf(path);
    const key = pushKey(path);
    const level: AccessLevel = flags.locked ? 'write'
      : kind === 'repo' && key && v.push[key]?.preapprove ? 'push'
      : !sandbox ? 'read'
      : parentOf(deps, path) !== undefined || has(v.write, path) ? 'write' : 'read';
    const ids = STEPS[sandbox ? 'on' : 'off'][kind];
    const rel = relative(at.home, path);
    const label = path === at.home ? '~' : inside(at.home, path) ? `~/${rel}` : path;
    return { path, label, kind, level, steps: ids.map((id) => ({ id, label: STEP_LABEL[id] })), ...flags, ...(missing && { missing: true as const }) };
  };
  const fixed = [...at.builtin.map((p) => card(p, { builtin: true })), card(at.workspace, { locked: true })];
  const seen = new Set(fixed.map((c) => c.path));
  const rest = [...new Set([...v.read, ...v.write, ...Object.keys(v.push)].map(at.norm))].filter((p) => !seen.has(p));
  return [...fixed, ...rest.map((p) => card(p, {}))];
}
const view = (deps: SettingsDeps): AccessResponse => ({ sandbox: deps.live.workers.sandbox, cards: cards(deps).filter((c) => c.steps.length > 0) });

// 改完的三个值和现在的比，只把真的变了的键交给 change()。
function save(deps: SettingsDeps, next: Values): void {
  const before = current(deps);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(before.read, next.read)) change(deps, 'hands.read', next.read);
  if (!same(before.write, next.write)) change(deps, 'hands.write', next.write);
  if (!same(before.push, next.push)) change(deps, 'workers.push', next.push);
}

/** 不能交给元的地方；能加回 null。 */
function refuse(at: Places, path: string): string | null {
  if (path === '/') return '不能授权整台电脑';
  if (path === at.home) return '不能授权整个个人文件夹，请选择其中的文件夹';
  if (inside(at.dataDir, path)) return '这是元自己的数据目录';
  if (path === '/Volumes') return '请选择磁盘中的文件夹';
  const top = inside(at.home, path) ? relative(at.home, path).split(sep)[0] ?? '' : '';
  if (top.startsWith('.') || top === 'Library') return '此处存有密钥和登录信息，不能授权';
  return null;
}

/** 收一个路径：存在的目录、不在禁区。回真实路径，或给主人看的那句。 */
function admit(deps: SettingsDeps, raw: string): { path: string } | { error: string } {
  if (!isAbsolute(raw) || !statSync(raw, { throwIfNoEntry: false })?.isDirectory()) return { error: '找不到这个文件夹' };
  const path = realpathSync(raw);
  const why = refuse(places(deps), path);
  return why ? { error: why } : { path };
}

function add(deps: SettingsDeps, c: Context, raw: string) {
  const got = admit(deps, raw);
  if ('error' in got) return c.json({ error: got.error }, 400);
  if (!cards(deps).some((card) => card.path === got.path)) { const v = current(deps); save(deps, { ...v, read: [...v.read, got.path] }); }
  // 存是照存的，沙盒再打开时它就在；这会儿页面上没有它，得说一声。
  if (!cards(deps).find((card) => card.path === got.path)?.steps.length) return c.json({ error: ONLY_REPOS }, 400);
  return c.json(view(deps));
}

async function pickAndAdd(deps: SettingsDeps, c: Context) {
  const path = await deps.mac.folders.pick();
  return path === null ? c.body(null, 204) : add(deps, c, path);
}

/** 这张卡的推送预批撤掉后的 workers.push。 */
function unpushed(deps: SettingsDeps, card: AccessCard): Values['push'] {
  const { norm } = places(deps); const push = { ...current(deps).push };
  const key = Object.keys(push).find((k) => norm(k) === card.path);
  const prior = key ? push[key] : undefined;
  if (key && prior) push[key] = { ...prior, preapprove: false };
  return push;
}

function setLevel(deps: SettingsDeps, card: AccessCard, level: AccessLevel): Values {
  const { norm } = places(deps); const v = current(deps);
  const without = (list: string[]) => list.filter((p) => norm(p) !== card.path);
  const withIt = (list: string[]) => list.some((p) => norm(p) === card.path) ? list : [...list, card.path];
  const key = Object.keys(v.push).find((k) => norm(k) === card.path);
  const prior = key ? v.push[key] : undefined;
  const push = unpushed(deps, card);
  if (level === 'read') {
    return { read: card.builtin ? v.read : withIt(v.read), write: without(v.write), push };
  }
  if (level === 'push') push[key ?? card.path] = { remote: prior?.remote ?? 'origin', preapprove: true };
  return { ...v, write: withIt(v.write), push };
}

const addBody = z.strictObject({ path: z.string().min(1) });
const dropBody = z.strictObject({ name: z.string().min(1), children: z.array(z.string()) });
const levelBody = z.strictObject({ path: z.string().min(1), level: z.enum(['read', 'write', 'push']) });
const removeBody = z.strictObject({ path: z.string().min(1) });
const sandboxBody = z.strictObject({ on: z.boolean() });
const body = async <T>(c: Context, schema: z.ZodType<T>) => {
  const input = schema.safeParse(await c.req.json().catch(() => null));
  return input.success ? input.data : null;
};

export function mountAccess(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/access', (c) => c.json(view(deps)));

  app.post('/api/settings/access', async (c) => {
    const input = await body(c, addBody); if (!input) return c.json({ error: '参数无效' }, 400);
    return add(deps, c, input.path);
  });

  app.post('/api/settings/access/pick', (c) => pickAndAdd(deps, c));

  // 浏览器拖进来的只有名字和里面头几十个条目：按名字找同名文件夹，留下里面东西对得上的；认不准就让主人点一下。
  app.post('/api/settings/access/drop', async (c) => {
    const input = await body(c, dropBody); if (!input) return c.json({ error: '参数无效' }, 400);
    const found = (await deps.mac.folders.find(input.name))
      .filter((p) => 'path' in admit(deps, p) && input.children.every((n) => existsSync(join(p, n))));
    const [only] = found;
    return found.length === 1 && only ? add(deps, c, only) : pickAndAdd(deps, c);
  });

  app.put('/api/settings/access/level', async (c) => {
    const input = await body(c, levelBody); if (!input) return c.json({ error: '参数无效' }, 400);
    const card = cards(deps).find((k) => k.path === places(deps).norm(input.path));
    if (!card) return c.json({ error: '没有这个文件夹' }, 404);
    if (card.locked) return c.json({ error: '工作区始终可修改' }, 400);
    const { sandbox } = deps.live.workers;
    // 沙盒关着时仓库卡只有「推」一格；设回 read 就是撤掉推送预批，别的配置不动，沙盒再打开时原样。
    if (!sandbox && card.kind === 'repo' && input.level === 'read') { save(deps, { ...current(deps), push: unpushed(deps, card) }); return c.json(view(deps)); }
    if (!card.steps.some((s) => s.id === input.level)) return c.json({ error: '只有仓库能推送' }, 400);
    const parent = sandbox && input.level === 'read' ? parentOf(deps, card.path) : undefined;
    if (parent) return c.json({ error: `它在「${basename(parent)}」里，那个文件夹是「可修改」` }, 400);
    save(deps, setLevel(deps, card, input.level));
    return c.json(view(deps));
  });

  app.put('/api/settings/access/sandbox', async (c) => {
    const input = await body(c, sandboxBody); if (!input) return c.json({ error: '参数无效' }, 400);
    const was = deps.live.workers.sandbox;
    if (input.on !== was) change(deps, 'workers.sandbox', input.on, 'owner', { before: was });
    return c.json(view(deps));
  });

  app.post('/api/settings/access/remove', async (c) => {
    const input = await body(c, removeBody); if (!input) return c.json({ error: '参数无效' }, 400);
    const at = places(deps); const path = at.norm(input.path);
    const card = cards(deps).find((k) => k.path === path);
    if (card?.builtin) return c.json({ error: '这是元自带的文件夹，不能移除' }, 400);
    if (card?.locked) return c.json({ error: '工作区不能移除' }, 400);
    const v = current(deps); const keep = (list: string[]) => list.filter((p) => at.norm(p) !== path);
    save(deps, { read: keep(v.read), write: keep(v.write), push: Object.fromEntries(Object.entries(v.push).filter(([k]) => at.norm(k) !== path)) });
    return c.json(view(deps));
  });
}
