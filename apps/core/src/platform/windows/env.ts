import { realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirsOf, gitDir, shell } from './shell.ts';

/** 元里处处按 PATH、HOME、TMPDIR 取；Windows 上叫 Path、USERPROFILE、TEMP。 */
export function prepareEnv(env: NodeJS.ProcessEnv): void {
  const path = env.PATH ?? env.Path ?? '';
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') Reflect.deleteProperty(env, key);
  env.PATH = path;
  // 白名单按固定大小写取，系统给的大小写各台不一样（SystemRoot、SYSTEMROOT）。
  for (const name of shell.envKeys) {
    const key = Object.keys(env).find((k) => k !== name && k.toLowerCase() === name.toLowerCase());
    if (key) { const value = env[key]; Reflect.deleteProperty(env, key); env[name] = value; }
  }
  // 用户名长时系统给的是 8.3 短名（LONGNA~1），git 回的是长名，两边对不上。
  env.TEMP = env.TMP = realpathSync.native(env.TEMP ?? tmpdir());
  env.HOME ??= homedir();
  env.TMPDIR ??= env.TEMP;
  env.LANG ??= 'C.UTF-8';
  env.USER ??= env.USERNAME ?? userInfo().username;
  const git = gitDir();
  if (!git) return;
  env.SHELL ??= shell.bash();
  env.CLAUDE_CODE_GIT_BASH_PATH ??= shell.bash();
  env.YUAN_BASH = shell.bash(); // 命令垫片的 .cmd 用它找 bash。
  // 接在最后：git 和 sed 这些找得到，又不抢系统自己的 find、sort、ssh。
  const dirs = dirsOf(path); const has = new Set(dirs.map((dir) => dir.toLowerCase()));
  env.PATH = [...dirs, ...[join(git, 'cmd'), join(git, 'usr', 'bin')].filter((dir) => !has.has(dir.toLowerCase()))].join(delimiter);
}
