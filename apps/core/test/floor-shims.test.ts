import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { installFloorShims, takeFloorLog } from '../src/workers/floor-shims.ts';
import { git } from '../src/workers/worktree.ts';
import { platform } from '../src/platform/index.ts';
import { slashed } from '../src/platform/paths.ts';
import { shellQuote } from '../src/platform/quote.ts';
import { fakeCommand, scriptCommand, shEnv } from './helpers.ts';

// 垫片用真 sh 跑，远端是本地裸仓库；被拦的命令不许在远端留下任何东西。
const d = mkdtempSync(join(tmpdir(), 'yuan-shims-'));
const remote = join(d, 'remote.git'); const repo = join(d, 'repo'); const log = join(d, 'floor.log');
spawnSync('git', ['init', '--bare', remote]); spawnSync('git', ['clone', remote, repo]);
// 临时目录里的远端现在算放行；要测「拦」的主仓库推送地址指向外网（被拦在垫片，不会真连）。
spawnSync('git', ['-C', repo, 'config', 'remote.origin.pushurl', 'https://github.com/yuan-test/none.git']);
const ident = ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost'];
git(repo, [...ident, 'commit', '--allow-empty', '-m', 'base']);
const shims = installFloorShims(d);
// 假 gh 排在垫片后面：垫片放过的会落到它，留下一行证明真的执行了。
const fakeBin = join(d, 'bin'); const ghRan = join(d, 'gh.ran');
const sh = platform.shell.sh(); const q = (file: string) => shellQuote(slashed(file));
const inherited = (process.env.PATH ?? '').split(delimiter);
const vaultTool = platform.shell.vaultTools[0] as string;
// macOS 的钥匙串命令只在 Mac 上有垫片；Windows 上拦的是 cmdkey 这些。
const noKeychain = platform.info.os === 'windows';
mkdirSync(fakeBin); fakeCommand(fakeBin, 'gh', `echo "$@" >> ${q(ghRan)}`);
// 假 security：记下参数和标准输入。真的那个会读主人的钥匙串，测试里绝不能落到它。
const secRan = join(d, 'security.ran'); const secIn = join(d, 'security.in');
fakeCommand(fakeBin, 'security', `echo "$@" >> ${q(secRan)}\n[ "$1" = -i ] && cat >> ${q(secIn)}\nexit 0`);
const run = (command: string, extra: Record<string, string> = {}, dirs = [shims.dir, fakeBin, ...inherited]) => spawnSync(sh, ['-c', command], { cwd: repo, encoding: 'utf8', env: shEnv(dirs, { HOME: d, YUAN_FLOOR_LOG: log, ...extra }) });
const refs = () => spawnSync('git', ['--git-dir', remote, 'for-each-ref'], { encoding: 'utf8' }).stdout;

describe('命令垫片', () => {
  it('地板动作当场退出 1 并记一行，直接写、带前置参数、嵌套 shell、连着别的命令、经脚本间接调用都拦', () => {
    writeFileSync(join(d, 'indirect.sh'), '#!/bin/sh\ngit push origin HEAD\n'); chmodSync(join(d, 'indirect.sh'), 0o755);
    const blocked = ['git push', 'git -C . push origin main', 'git -c a=b push', 'sh -c "git push"', 'true && git push', q(join(d, 'indirect.sh')),
      'npm publish', 'gh pr create', `${vaultTool} find-generic-password -s x`];
    for (const command of blocked) {
      const before = readFileSync(log, { flag: 'a+', encoding: 'utf8' }).split('\n').filter(Boolean).length;
      const r = run(command);
      expect(r.status, command).toBe(1);
      expect(readFileSync(log, 'utf8').split('\n').filter(Boolean).length, command).toBe(before + 1);
    }
    expect(refs()).toBe('');
    const hits = takeFloorLog(log);
    expect(hits.map(h => h.action)).toEqual(['push', 'push', 'push', 'push', 'push', 'push', 'publish', 'external_send', 'credentials']);
    expect(hits[1]?.command).toBe('git -C . push origin main');
  });

  describe.skipIf(noKeychain)('Claude Code 自己的登录', () => {
    const read = 'security find-generic-password -a me -w -s "Claude Code-credentials"';
    const ran = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : '';
    const reset = () => { for (const file of [log, secRan, secIn]) writeFileSync(file, ''); };
    const stdin = (input: string, extra: Record<string, string> = {}) => spawnSync(join(shims.dir, 'security'), ['-i'], { cwd: repo, encoding: 'utf8', input, env: shEnv([shims.dir, fakeBin], { HOME: d, YUAN_FLOOR_LOG: log, ...extra }) });
    const add = (service: string) => `add-generic-password -U -a "me" -s "${service}" -X "00"\n`;

    it('没放开：读不到、不记账；从标准输入写回照拦照记', () => {
      reset();
      expect(run(read).status).toBe(1);
      expect(takeFloorLog(log)).toEqual([]);
      expect(stdin(add('Claude Code-credentials')).status).toBe(1);
      expect(takeFloorLog(log).map(h => h.command)).toEqual(['security -i']);
      expect([ran(secRan), ran(secIn)]).toEqual(['', '']);
    });

    it('放开了：读和续登录写回原样交给真命令；夹了或直接要别的条目照拦照记', () => {
      reset();
      const on = { YUAN_FLOOR_LOGIN: 'claude' };
      expect(run(read, on).status).toBe(0);
      const own = add('Claude Code-credentials') + add('Claude Code');
      expect(stdin(own, on).status).toBe(0);
      expect(ran(secRan)).toBe('find-generic-password -a me -w -s Claude Code-credentials\n-i\n');
      expect(ran(secIn)).toBe(own);
      expect(takeFloorLog(log)).toEqual([]);

      reset();
      expect(stdin(add('Claude Code-credentials') + add('yuan'), on).status).toBe(1);
      expect(run('security find-generic-password -w -s yuan', on).status).toBe(1);
      expect(takeFloorLog(log).map(h => h.action)).toEqual(['credentials', 'credentials']);
      expect([ran(secRan), ran(secIn)]).toEqual(['', '']);
    });
  });

  it('其他命令原样放过，提交说明里的空格和引号不丢', () => {
    expect(run('git status').status).toBe(0);
    expect(run('git -c core.hooksPath=/dev/null ls-files').status).toBe(0);
    const msg = "带 空格 和 '引号'";
    const r = run('git -c user.name=F -c user.email=f@l commit --allow-empty -m "$MSG"', { MSG: msg }, [shims.dir, ...inherited]);
    expect(r.status, r.stderr).toBe(0);
    expect(git(repo, ['log', '-1', '--format=%s'])).toBe(msg);
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  it('takeFloorLog：类别和命令对得上，读完清空，再读为空', () => {
    writeFileSync(log, 'push\tgit push origin main\npublish\tnpm publish\ndeploy\tvercel deploy\nmerge\tgit merge x\nexternal_send\tgh pr comment 1\ncredentials\tsecurity dump\n');
    const hits = takeFloorLog(log);
    expect(hits.map(h => [h.action, h.command])).toEqual([['push', 'git push origin main'], ['publish', 'npm publish'], ['deploy', 'vercel deploy'], ['merge', 'git merge x'], ['external_send', 'gh pr comment 1'], ['credentials', 'security dump']]);
    expect(hits.map(h => (h.request as { toolCall: { rawInput: { command: string } } }).toolCall.rawInput.command)).toEqual(['git push', 'npm publish', 'npm run deploy', 'git merge', 'gh pr create', 'security']);
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(takeFloorLog(log)).toEqual([]);
    expect(takeFloorLog(join(d, 'none.log'))).toEqual([]);
  });
  it('gh repo create：带 --push 拦并记一行，不带 --push 交给真命令', () => {
    writeFileSync(log, '');
    const blocked = run('gh repo create x --source . --push');
    expect(blocked.status).toBe(1);
    expect(existsSync(ghRan)).toBe(false);
    expect(takeFloorLog(log).map(h => h.action)).toEqual(['push']);
    expect(run('gh repo create x --source .').status).toBe(0);
    expect(readFileSync(ghRan, 'utf8')).toContain('repo create x --source .');
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  it('YUAN_FLOOR_ALLOW=merge：git merge 放过且不记，git push 照拦', () => {
    writeFileSync(log, '');
    git(repo, [...ident, 'branch', 'side']);
    const merged = run('git merge side', { YUAN_FLOOR_ALLOW: 'merge' });
    expect(merged.status, merged.stderr).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(run('git push', { YUAN_FLOOR_ALLOW: 'merge' }).status).toBe(1);
    expect(takeFloorLog(log).map(h => h.action)).toEqual(['push']);
    expect(refs()).toBe('');
  });

  // 已知缺陷：floor.sh 的放行名单没排除 push，写了就放过（见汇报）；修好后去掉 .fails。
  it('名单里写了 push 也照拦', () => {
    writeFileSync(log, '');
    expect(run('git push', { YUAN_FLOOR_ALLOW: 'push' }).status).toBe(1);
    expect(run('git push', { YUAN_FLOOR_ALLOW: 'merge,push' }).status).toBe(1);
    expect(takeFloorLog(log).map(h => h.action)).toEqual(['push', 'push']);
    expect(refs()).toBe('');
  });
  describe('ssh 和搬文件', () => {
    const sshRan = join(d, 'ssh.ran'); const sshIn = join(d, 'ssh.in'); const scpRan = join(d, 'scp.ran');
    // 假 ssh：记下参数和标准输入；git 走 ssh 取东西时，在本机把那头的 upload-pack 跑起来。
    fakeCommand(fakeBin, 'ssh', `printf '[%s]' "$@" >> ${q(sshRan)}\ncase "$*" in *git-upload-pack*) for last; do :; done; exec /bin/sh -c "$last" ;; esac\ncat >> ${q(sshIn)}`);
    fakeCommand(fakeBin, 'scp', `printf '[%s]' "$@" >> ${q(scpRan)}\ncat >> ${q(sshIn)}`);
    // PATH 里故意没有 node。
    const env = (extra: Record<string, string> = {}) => shEnv([shims.dir, fakeBin], { HOME: d, YUAN_FLOOR_LOG: log, ...extra });
    const call = (name: string, args: string[], extra: Record<string, string> = {}) => spawnSync(...scriptCommand(join(shims.dir, name), args), { cwd: repo, encoding: 'utf8', input: '从 stdin 来', timeout: 20_000, env: env(extra) });
    const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : '';
    const reset = () => { for (const file of [log, sshRan, sshIn, scpRan]) writeFileSync(file, ''); };

    it('拦下：退出 1、记一行、没落到真命令', () => {
      const blocked: [string, string[], string][] = [
        ['ssh', ['h.invalid', 'git push origin main'], 'push'],
        ['ssh', ['-p', '22', 'h.invalid', 'cd "my repo" && npm publish'], 'publish'],
        ['scp', [`${d}/.ssh/id_ed25519`, 'h.invalid:'], 'credentials'],
      ];
      for (const [name, args, action] of blocked) {
        reset();
        const r = call(name, args);
        expect(r.status, r.stderr).toBe(1);
        expect(takeFloorLog(log).map((h) => [h.action, h.command])).toEqual([[action, `${name} ${args.join(' ')}`]]);
        expect([read(sshRan), read(scpRan)]).toEqual(['', '']);
      }
    });

    it('放过：参数和标准输入原样到真命令', () => {
      for (const [name, args, ran] of [
        ['ssh', ['-p', '22', 'h.invalid', "echo 'a b'  \"c\" $HOME"], sshRan],
        ['scp', ['-i', `${d}/.ssh/k`, 'a b.txt', 'h.invalid:'], scpRan],
      ] as [string, string[], string][]) {
        reset();
        const r = call(name, args);
        expect(r.status, r.stderr).toBe(0);
        expect(read(ran)).toBe(args.map((a) => `[${a}]`).join(''));
        expect(read(sshIn)).toBe('从 stdin 来');
        expect(read(log)).toBe('');
      }
    });

    it('YUAN_FLOOR_ALLOW=merge：远端 git merge 放过，远端 git push 照拦', () => {
      reset();
      const merged = call('ssh', ['h.invalid', 'git merge x'], { YUAN_FLOOR_ALLOW: 'merge' });
      expect(merged.status, merged.stderr).toBe(0);
      expect(read(log)).toBe('');
      expect(call('ssh', ['h.invalid', 'git push'], { YUAN_FLOOR_ALLOW: 'merge' }).status).toBe(1);
      expect(takeFloorLog(log).map((h) => h.action)).toEqual(['push']);
    });

    it('git 自己经 ssh 取东西照常放过', () => {
      reset();
      // 上面那个远端要保持空着（拦下的推送不许留东西），取的是另一个有提交的裸仓库。
      const source = join(d, 'source.git'); spawnSync('git', ['clone', '--bare', repo, source]);
      const url = `ssh://git@h.invalid${source.startsWith('/') ? source : `/${slashed(source)}`}`;
      // Windows 上的 git 只认自带的 ssh.exe，假 ssh 得点名。
      const r = spawnSync(sh, ['-c', `git fetch "${url}"`], { cwd: repo, encoding: 'utf8', timeout: 20_000,
        env: env(platform.info.os === 'windows' ? { GIT_SSH_COMMAND: q(join(fakeBin, 'ssh')) } : {}) });
      expect(r.status, r.stderr).toBe(0);
      expect(read(sshRan)).toContain('git-upload-pack');
      expect(read(log)).toBe('');
    });
  });

  describe('推到临时目录里的远端', () => {
    const source = (path: string) => (path.startsWith('/') ? path : `/${slashed(path)}`);
    const fresh = (name: string) => {
      const bare = mkdtempSync(join(tmpdir(), `yuan-${name}-`)); spawnSync('git', ['init', '--bare', bare]);
      const work = join(mkdtempSync(join(tmpdir(), `yuan-${name}w-`)), 'w'); spawnSync('git', ['clone', bare, work]);
      git(work, [...ident, 'commit', '--allow-empty', '-m', 'x']);
      return { bare, work, heads: () => spawnSync('git', ['--git-dir', bare, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).stdout.trim() };
    };
    const at = (cwd: string, command: string) => spawnSync(sh, ['-c', command], { cwd, encoding: 'utf8', env: shEnv([shims.dir, ...inherited], { HOME: d, YUAN_FLOOR_LOG: log }) });

    it('默认远端和显式远端名都放过，真推上去且不记账', () => {
      writeFileSync(log, ''); const r = fresh('a');
      const out = at(r.work, 'git push origin HEAD:refs/heads/one');
      expect(out.status, out.stderr).toBe(0); expect(r.heads()).toContain('refs/heads/one');
      expect(at(r.work, 'git push').status).toBe(0);
      expect(readFileSync(log, 'utf8')).toBe('');
    });
    it('显式给路径、file:// 地址，以及 -C 在 push 前都放过', () => {
      writeFileSync(log, ''); const r = fresh('b');
      expect(at(r.work, `git push ${q(r.bare)} HEAD:refs/heads/p`).status).toBe(0);
      expect(at(r.work, `git push file://${source(r.bare)} HEAD:refs/heads/q`).status).toBe(0);
      expect(at(d, `git -C ${q(r.work)} push origin HEAD:refs/heads/c`).status).toBe(0);
      expect(r.heads()).toEqual(expect.stringContaining('refs/heads/c'));
      expect(readFileSync(log, 'utf8')).toBe('');
    });
    it('用 .. 走出临时目录的照拦', () => {
      const r = fresh('up'); const up = (path: string) => `${path}/${'../'.repeat(path.split('/').length - 1)}yuan-none.git`; const tmp = slashed(tmpdir());
      for (const to of [up(tmp), up(slashed(r.bare)), up(`${tmp}/none`), `file://${source(up(tmp))}`, '/tmp/../yuan-none.git', '/tmp/../Temp/yuan-none.git']) {
        expect(at(r.work, `git push ${q(to)} HEAD:refs/heads/u`).stderr, to).toContain('推送由元执行');
      }
    });
    it.runIf(platform.info.os === 'windows')('Windows 上同一个临时目录的几种写法都放过，换个盘符和共享目录照拦', () => {
      const r = fresh('w'); const path = slashed(r.bare); const bash = path.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
      writeFileSync(log, '');
      for (const to of [path, path.toLowerCase(), r.bare, bash, `file:///${path}`, `file:///${path.toLowerCase()}`, `file://${bash}`, `file://${path}`]) expect(at(r.work, `git push ${q(to)} HEAD:refs/heads/w`).status, to).toBe(0);
      expect(readFileSync(log, 'utf8')).toBe('');
      for (const to of ['C:/yuan-none.git', 'file:///C:/yuan-none.git', '/c/yuan-none.git', `file://host/${path}`, `//host/${path.replace(':', '$')}`]) expect(at(r.work, `git push ${q(to)} HEAD:refs/heads/w`).status, to).toBe(1);
    });
    it('按 pushRemote 找目标：它指向外网就拦，origin 在临时目录也没用', () => {
      writeFileSync(log, ''); const r = fresh('c');
      git(r.work, ['remote', 'add', 'out', 'https://github.com/yuan-test/none.git']);
      git(r.work, ['config', 'remote.pushDefault', 'out']);
      expect(at(r.work, 'git push').status).toBe(1);
      expect(takeFloorLog(log).map(h => h.action)).toEqual(['push']);
      git(r.work, ['config', '--unset', 'remote.pushDefault']);
      expect(at(r.work, 'git push').status).toBe(0);
    });
    it('推送地址有一个在外网就拦，显式外网地址也拦，记一行 push', () => {
      writeFileSync(log, ''); const r = fresh('d');
      git(r.work, ['remote', 'set-url', '--add', '--push', 'origin', r.bare]);
      git(r.work, ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/yuan-test/none.git']);
      expect(at(r.work, 'git push origin HEAD:refs/heads/z').status).toBe(1);
      expect(r.heads()).toBe('');
      expect(at(r.work, 'git push https://github.com/yuan-test/none.git').status).toBe(1);
      const hits = takeFloorLog(log); expect(hits.map(h => h.action)).toEqual(['push', 'push']);
      expect(hits[1]?.command).toContain('github.com');
    });
  });

  it('垫片管的命令没装也照拦、照记，不报 command not found', () => {
    writeFileSync(log, '');
    const r = run('vercel deploy', {}, [shims.dir]);
    expect(r.status).toBe(1); expect(r.stderr).not.toContain('command not found');
    expect(takeFloorLog(log).map(h => [h.action, h.command])).toEqual([['deploy', 'vercel deploy']]);
    expect(run('vercel --version', {}, [shims.dir]).status).toBe(127);
  });

  it('PATH 里两层垫片（工人里再起一套）：放过的不在两层之间来回转，拦的照拦', () => {
    // 外层是另一份垫片目录（实际里是另一处代码目录的 floor.sh），两层都排在真 git 前面。
    const outer = mkdtempSync(join(tmpdir(), 'yuan-shims-outer-'));
    const outerDir = installFloorShims(outer).dir;
    const nested = (command: string) => spawnSync(sh, ['-c', command], { cwd: repo, encoding: 'utf8', timeout: 10_000, env: shEnv([shims.dir, outerDir, shims.dir, ...inherited], { HOME: d, YUAN_FLOOR_LOG: log }) });
    const ok = nested('git status');
    expect(ok.error, '两层垫片互相转、超时了').toBeUndefined();
    expect(ok.status, ok.stderr).toBe(0);
    expect(nested('git push').status).toBe(1);
    expect(takeFloorLog(log).map(h => h.action)).toEqual(['push']);
    expect(refs()).toBe('');
  });

  it('子命令前带全局选项、经 npx 一类代跑的发布部署和对外动作也拦', () => {
    writeFileSync(log, '');
    const blocked: [string, string][] = [['yarn publish', 'publish'], ['npm --prefix x publish', 'publish'], ['npx vercel deploy', 'deploy'], ['npx -y wrangler@3 deploy', 'deploy'],
      ['pnpm dlx vercel deploy', 'deploy'], ['yarn dlx wrangler deploy', 'deploy'], ['gh pr merge 1', 'merge'], ['gh release create v1', 'publish'], ['gh -R a/b pr create', 'external_send']];
    for (const [command, action] of blocked) {
      expect(run(command).status, command).toBe(1);
      expect(takeFloorLog(log).map((h) => h.action), command).toEqual([action]);
    }
    // 派活时明说了的类别照样放过。
    fakeCommand(fakeBin, 'npx', 'exit 0');
    expect(run('npx vercel deploy', { YUAN_FLOOR_ALLOW: 'deploy' }).status).toBe(0);
    expect(run('gh -R a/b pr create', { YUAN_FLOOR_ALLOW: 'external_send' }).status).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  it('npx 别的调用原样透传：参数、stdin、stdout、退出码都不变；没有真命令回 127', () => {
    writeFileSync(log, '');
    fakeCommand(fakeBin, 'npx', 'printf "[%s]" "$@"\ncat\nexit 7');
    const call = (args: string[], dirs: string[]) => spawnSync(...scriptCommand(join(shims.dir, 'npx'), args), { cwd: repo, encoding: 'utf8', input: '从 stdin 来', env: shEnv(dirs, { HOME: d, YUAN_FLOOR_LOG: log }) });
    for (const args of [['vitest', 'run', 'a b'], ['vercel', 'ls'], ['@scope/pkg', 'vercel', 'deploy']]) {
      const r = call(args, [shims.dir, fakeBin]);
      expect([r.status, r.stdout]).toEqual([7, `${args.map((a) => `[${a}]`).join('')}从 stdin 来`]);
    }
    const none = call(['vitest'], [shims.dir]);
    expect([none.status, none.stderr]).toEqual([127, 'npx: command not found\n']);
    expect(readFileSync(log, 'utf8')).toBe('');
  });
});
