import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { present } from './helpers.ts';
import * as claude from '../src/intro/sources/claude.ts';
import * as codex from '../src/intro/sources/codex.ts';
import * as rules from '../src/intro/sources/rules.ts';
import * as notes from '../src/intro/sources/notes.ts';

let root: string; let home: string; let dataDir: string;
const dirs: string[] = [];
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'yt-intro-src-')); dirs.push(root); home = join(root, 'home'); dataDir = join(root, 'yuan-data'); mkdirSync(home); mkdirSync(dataDir); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const since = () => new Date(Date.now() - 90 * 86_400_000);
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const jsonl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
const encode = (p: string) => p.replace(/[^A-Za-z0-9]/g, '-');
function cc(project: string, name: string, rows: unknown[], mtimeDaysAgo = 0): string {
  const dir = join(home, '.claude', 'projects', encode(project)); mkdirSync(dir, { recursive: true });
  const f = join(dir, `${name}.jsonl`); writeFileSync(f, jsonl(rows));
  if (mtimeDaysAgo) { const t = new Date(Date.now() - mtimeDaysAgo * 86_400_000); utimesSync(f, t, t); }
  return f;
}
const user = (text: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', timestamp: ago(1), cwd: '/work/app', message: { role: 'user', content: text }, ...extra });
const assistant = (blocks: unknown[], id = 'm1', extra: Record<string, unknown> = {}) => ({ type: 'assistant', timestamp: ago(1), message: { id, role: 'assistant', content: blocks }, ...extra });

describe('Claude Code 会话', () => {
  it('只收主人打的字，挡掉工具结果、meta、旁支、压缩摘要、标签开头和过期的', async () => {
    cc('/work/app', 's1', [
      user('我喜欢结论先行'),
      user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]),
      user('meta 的话', { isMeta: true }),
      user('旁支的话', { isSidechain: true }),
      user('压缩摘要', { isCompactSummary: true }),
      user('<command-name>/clear</command-name>'),
      user('工具带回的', { toolUseResult: { a: 1 } }),
      user('九十天前', { timestamp: ago(100) }),
      user([{ type: 'text', text: '数组形式的话' }]),
    ]);
    const { materials } = await claude.read(home, since(), dataDir);
    expect(materials.map((m) => m.text)).toEqual(['我喜欢结论先行', '数组形式的话']);
    expect(materials.every((m) => m.owner && m.source === 'claude' && m.where === '/work/app')).toBe(true);
  });

  it('不进 subagents/ 子目录，不读 sdk 入口的会话，不读数据目录下的会话，超过 90 天没动的文件不读', async () => {
    const f = cc('/work/app', 'main', [user('主会话的话')]);
    mkdirSync(join(f, '..', 'subagents'));
    writeFileSync(join(f, '..', 'subagents', 'agent-1.jsonl'), jsonl([user('子代理的话')]));
    cc('/work/sdk', 'sdk', [user('sdk 的话', { entrypoint: 'sdk-cli' })]);
    cc(join(dataDir, 'workspace/tasks/x'), 'own', [user('数据目录里的话', { cwd: join(dataDir, 'workspace/tasks/x') })]);
    cc('/work/inline', 'inline', [user('混进去的数据目录会话', { cwd: join(dataDir, 'w') })]);
    cc('/work/old', 'old', [user('老会话的话')], 100);
    const { materials, files } = await claude.read(home, since(), dataDir);
    expect(materials.map((m) => m.text)).toEqual(['主会话的话']);
    expect(files).toBe(3);
  });

  it('上文取 AI 最后一段文字的结尾，最多 600 字；思考和工具调用不算；同一个 message.id 的几段拼起来', async () => {
    const long = `${'前'.repeat(700)}最后这句是提议`;
    cc('/work/app', 's', [
      assistant([{ type: 'text', text: '更早的话' }], 'a0'),
      assistant([{ type: 'text', text: long.slice(0, 500) }], 'a1'),
      assistant([{ type: 'text', text: long.slice(500) }], 'a1'),
      assistant([{ type: 'thinking', thinking: '内心戏' }, { type: 'tool_use', name: 'Bash', input: {} }], 'a2'),
      user('好，就这么办'),
    ]);
    const { materials } = await claude.read(home, since(), dataDir);
    const before = present(present(materials[0]).before);
    expect(before.startsWith('……')).toBe(true);
    expect([...before.slice(2)]).toHaveLength(600);
    expect(before.endsWith('最后这句是提议')).toBe(true);
    expect(before).not.toContain('内心戏');
    expect(before).not.toContain('更早的话');
  });

  it('会话标题进 title，自定义标题压过 AI 标题', async () => {
    cc('/work/app', 'a', [{ type: 'ai-title', aiTitle: 'AI 起的名' }, user('一句话')]);
    cc('/work/app2', 'b', [{ type: 'ai-title', aiTitle: 'AI 起的名' }, { type: 'custom-title', customTitle: '我起的名' }, user('另一句')]);
    const { materials } = await claude.read(home, since(), dataDir);
    expect(Object.fromEntries(materials.map((m) => [m.text, m.title]))).toEqual({ 一句话: 'AI 起的名', 另一句: '我起的名' });
  });

  it('长粘贴截到 1200 字并写明另有多少字；密钥脱敏', async () => {
    cc('/work/app', 's', [user('长'.repeat(1500)), user('我的 key 是 sk-abcdefghijklmnop1234567890 记住')]);
    const { materials } = await claude.read(home, since(), dataDir);
    expect(present(materials[0]).text).toBe(`${'长'.repeat(1200)}……（另有 300 字）`);
    expect(present(materials[1]).text).not.toContain('sk-abcdefghijklmnop1234567890');
    expect(present(materials[1]).text).toContain('已脱敏');
  });
});

describe('Codex 会话', () => {
  const rollout = (name: string, rows: unknown[]) => {
    const dir = join(home, '.codex', 'sessions', '2026', '12', '01'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `rollout-${name}.jsonl`), jsonl(rows));
  };
  const meta = (payload: Record<string, unknown> = {}) => ({ type: 'session_meta', payload: { cwd: '/work/cx', originator: 'codex_cli_rs', source: 'cli', ...payload } });
  const msg = (role: string, type: string, text: string) => ({ type: 'response_item', timestamp: ago(1), payload: { type: 'message', role, content: [{ type, text }] } });

  it('收 user 的 input_text，带上 AI 上文；挡掉标签开头、codex exec、子代理、元的直连对话', async () => {
    rollout('a', [meta(), msg('assistant', 'output_text', '要不要以后都先写测试？'), msg('user', 'input_text', '要，以后都这样'), msg('user', 'input_text', '<environment_context>x</environment_context>'), msg('user', 'input_text', '# AGENTS.md instructions for /x')]);
    rollout('b', [meta({ originator: 'codex_exec' }), msg('user', 'input_text', 'exec 的话')]);
    rollout('c', [meta({ source: { subagent: 'review' } }), msg('user', 'input_text', '子代理的话')]);
    rollout('d', [meta({ originator: 'yuan', source: 'vscode' }), msg('user', 'input_text', '直连对话的话')]);
    const { materials, files } = await codex.read(home, since(), dataDir);
    expect(files).toBe(4);
    expect(materials).toHaveLength(1);
    expect(materials[0]).toMatchObject({ source: 'codex', owner: true, where: '/work/cx', text: '要，以后都这样', before: '要不要以后都先写测试？' });
  });
});

describe('规则文件和笔记', () => {
  it('规则文件、笔记各成材料，笔记 owner 为 false', () => {
    mkdirSync(join(home, '.claude'), { recursive: true }); mkdirSync(join(home, '.codex', 'memories'), { recursive: true });
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), '中文回答，结论先行');
    const mem = join(home, '.claude', 'projects', encode('/work/app'), 'memory'); mkdirSync(mem, { recursive: true });
    writeFileSync(join(mem, 'a.md'), '他在读研');
    writeFileSync(join(home, '.codex', 'memories', 'MEMORY.md'), '他常用 pnpm');
    const r = rules.read(home, []); const n = notes.read(home, dataDir);
    expect(r.materials).toMatchObject([{ source: 'rules', owner: true, text: '中文回答，结论先行' }]);
    expect(n.materials.map((m) => [m.source, m.owner, m.text]).sort()).toEqual([['notes', false, '他在读研'], ['notes', false, '他常用 pnpm']]);
  });

  it('会话所在仓库的 CLAUDE.md 也读', () => {
    const repo = join(root, 'repo'); mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'CLAUDE.md'), '仓库规则');
    expect(rules.read(home, [join(repo, 'sub')]).materials.map((m) => m.text)).toEqual(['仓库规则']);
  });
});

describe('scan', () => {
  it('只数不读：文件打不开也数得出来', () => {
    const f = cc('/work/app', 's', [user('x')]); chmodSync(f, 0o000);
    try {
      const s = claude.scan(home, since(), dataDir);
      expect(s.sessions).toBe(1); expect(s.from).not.toBeNull();
    } finally { chmodSync(f, 0o600); }
  });
  it('什么都没有时回 0 和 null；数据目录的项目不数', () => {
    cc(join(dataDir, 'x'), 'own', [user('x')]);
    expect(claude.scan(home, since(), dataDir)).toMatchObject({ sessions: 0, from: null });
    expect(codex.scan(home, since())).toMatchObject({ sessions: 0, from: null });
  });
});
