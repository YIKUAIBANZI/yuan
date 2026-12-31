import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { ChangesResponse, ReviewFileKind, ReviewFile } from '@yuan/shared';
import { Tickets } from './tickets.ts';
import { resolveQuestionCards } from './inbox.ts';
import { samePath } from '../platform/paths.ts';
import { git, worktrees } from '../workers/worktree.ts';
export const CHANGE_LIMIT = 200000;
/** 保守的审阅提示分类，不参与权限判断。优先级：依赖清单 > 锁文件 > 测试 > 脚本 > 配置。 */
export function reviewFileKind(path: string): ReviewFileKind | null {
  const name = basename(path);
  if (name === 'package.json') return 'package_manifest';
  if (/^(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock)$/.test(name)) return 'lockfile';
  if (/(^|\/)(__tests__|tests?|e2e)(\/|$)/.test(path) || /[._-](test|spec)\.[^.]+$/.test(name) || /^test_.+\.py$/.test(name)) return 'test';
  if (/(^|\/)(scripts?|tools|bin)(\/|$)/.test(path) || /\.(sh|bash|zsh|fish|py|ps1|cmd|bat)$/.test(name) || /^(Makefile|justfile|Taskfile\.ya?ml)$/.test(name)) return 'script';
  if (/(^|\/)(config|\.github|\.husky|\.claude|\.vscode|\.idea|\.devcontainer)(\/|$)/.test(path) || /(^|[.])config([.]|$)/.test(name) || /^(tsconfig.*\.json|\.env(rc|\..*)?|\.(npmrc|yarnrc.*|pnpmfile.*|pnp\..*|eslintrc.*|prettierrc.*|babelrc.*)|Dockerfile.*|docker-compose.*|compose\.ya?ml)$/.test(name) || /\.(json|jsonc|ya?ml|toml|ini|conf|cfg)$/.test(name)) return 'config';
  return null;
}
function reviewFiles(cwd: string, baseline: string): ReviewFile[] {
  // 不用换行/引号解析 git 路径；不能使用默认 trim（文件名可含首尾空白）。
  const flags = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', '--name-only', '-z'];
  const outputs = [
    git(cwd, ['diff', ...flags, `${baseline}..HEAD`, '--'], Number.MAX_SAFE_INTEGER, false),
    git(cwd, ['diff', ...flags, '--cached', 'HEAD', '--'], Number.MAX_SAFE_INTEGER, false),
    git(cwd, ['diff', ...flags, '--'], Number.MAX_SAFE_INTEGER, false),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], Number.MAX_SAFE_INTEGER, false),
  ];
  return [...new Set(outputs.flatMap(s => s.split('\0').filter(Boolean)))].flatMap(path => {
    const kind = reviewFileKind(path); return kind ? [{ path, kind }] : [];
  });
}
export function changes(t: Tickets, id: string): ChangesResponse {
  if (t.get(id)?.branch_discarded_at) return { available: false, review_files: null, reason: '分支已丢弃，没有改动清单' };
  const a = t.latest(id);
  if (!a)
    return {
      available: false, review_files: null, reason: '任务不存在'
    };
  const s = t.session(a.session_id);
  if (!s.cwd || !existsSync(s.cwd))
    return {
      available: false, review_files: null, reason: 'worktree 已不存在'
    };
  if (!s.baseline)
    return {
      available: false, review_files: null, reason: '没有账本基线，无法读取改动'
    };
  try {
    const review_files = reviewFiles(s.cwd, s.baseline);
    const flags = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
    const log = git(s.cwd, ['log', ...flags, '--no-decorate', '--format=%h %s', `${s.baseline}..HEAD`, '--'], Number.MAX_SAFE_INTEGER);
    const stat = git(s.cwd, ['diff', ...flags, '--stat', s.baseline, '--'], Number.MAX_SAFE_INTEGER);
    const uncommitted = git(s.cwd, ['status', '--porcelain', '--untracked-files=all'], Number.MAX_SAFE_INTEGER);
    // 有界捕获：超过上限时 spawnSync 保留的 stdout 仍是可用前缀，不能把截断当完整 diff。
    const result = spawnSync('git', ['-c', 'core.fsmonitor=false', 'diff', ...flags, '--no-color', s.baseline, '--'], {
      cwd: s.cwd, env: {
        PATH: process.env.PATH, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'
      }, timeout: 10000, maxBuffer: CHANGE_LIMIT + 1
    });
    if ((result.error && !('code' in result.error && result.error.code === 'ENOBUFS')) || (!result.error && result.status !== 0))
      throw new Error('git diff 读取失败');
    const out = result.stdout ?? Buffer.alloc(0);
    const truncated = out.length > CHANGE_LIMIT || !!result.error;
    const diff = new TextDecoder().decode(out.subarray(0, CHANGE_LIMIT), {
      stream: truncated
    });
    return {
      available: true, review_files, log, stat, uncommitted, diff, truncated
    };
  }
  catch {
    return {
      available: false, review_files: null, reason: 'git 改动读取失败'
    };
  }
}
export function discardTarget(t: Tickets, dataDir: string, id: string): {
  repo: string;
  cwd: string;
  branch: string;
  sessionId: string;
} {
  const ticket = t.get(id);
  const a = t.latest(id);
  // 断线后续上的票，断掉的那一轮一直标着状态未知；接替它的那轮收了工，就没有工人还在动这个分支。
  if (!ticket || !a || ticket.status !== 'ended' || a.status === 'unknown' || t.ledger.db.prepare("SELECT 1 FROM assignments WHERE ticket_id=? AND status IN ('queued','starting','running','stop_requested')").get(id))
    throw new Error('任务须已结束且没有活跃 Assignment');
  const s = t.session(a.session_id);
  const repo = (JSON.parse(ticket.mandate) as {
    repo: string;
  }).repo;
  const cwd = resolve(realpathSync(dataDir), 'worktrees', id);
  if (!s.branch?.startsWith('yuan/') || s.cwd !== cwd || !repo || resolve(repo) === cwd)
    throw new Error('账本分支或 worktree 不属于本票');
  if (t.ledger.db.prepare('SELECT 1 FROM sessions s JOIN assignments a ON a.session_id=s.id WHERE a.ticket_id<>? AND (s.branch=? OR s.cwd=?)').get(id, s.branch, cwd))
    throw new Error('分支或 worktree 被其他任务引用');
  // 排着的票只在任务授权里写着要接这条分支、要读它的产物，工人开工定下基线以后才有自己的会话记录。
  const waiting = t.ledger.db.prepare(`SELECT title FROM tickets w WHERE w.status<>'ended'
    AND (json_extract(w.mandate,'$.continue_from.ticket_id')=? OR EXISTS (SELECT 1 FROM json_each(w.mandate,'$.inputs') i WHERE json_extract(i.value,'$.ticket_id')=?))
    AND NOT EXISTS (SELECT 1 FROM assignments x JOIN sessions s ON s.id=x.session_id WHERE x.ticket_id=w.id AND s.baseline IS NOT NULL)`).get(id, id) as { title: string } | undefined;
  if (waiting) throw new Error(`「${waiting.title}」还没开工，要用这条分支`);
  if (existsSync(cwd) && (realpathSync(cwd) !== cwd || git(cwd, ['symbolic-ref', '--quiet', 'HEAD']) !== `refs/heads/${s.branch}` || !samePath(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']), git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']))))
    throw new Error('worktree 身份核验失败');
  const entries = git(repo, ['worktree', 'list', '--porcelain'], Number.MAX_SAFE_INTEGER).split('\n\n');
  if (entries.some(e => e.split('\n').includes(`branch refs/heads/${s.branch}`) && !samePath(/^worktree (.*)$/m.exec(e)?.[1] ?? '', cwd)))
    throw new Error('该分支在其他 worktree 使用');
  return {
    repo, cwd, branch: s.branch, sessionId: s.id
  };
}
export function discardBranch(t: Tickets, dataDir: string, id: string): string {
  if (t.get(id)?.branch_discarded_at) {
    resolveQuestionCards(t.ledger, id);
    return '分支已丢弃';
  }
  const target = discardTarget(t, dataDir, id);
  // git worktree remove 仅触及已核验的本票路径；绝不递归删除任意传入路径。
  const listed = worktrees(target.repo).some(at => samePath(at, target.cwd));
  if (listed)
    git(target.repo, ['worktree', 'remove', '--force', target.cwd]);
  if (git(target.repo, ['branch', '--list', target.branch]))
    git(target.repo, ['branch', '-D', '--', target.branch]);
  t.ledger.db.transaction(() => {
    t.ledger.db.prepare('UPDATE tickets SET branch_discarded_at=? WHERE id=?').run(new Date().toISOString(), id);
    resolveQuestionCards(t.ledger, id);
  })();
  return '分支已丢弃';
}
