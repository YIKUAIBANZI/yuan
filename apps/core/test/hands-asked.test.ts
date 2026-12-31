import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bashSandbox, bashTool } from '../src/agent/hands/bash.ts';
import { NotRun } from '../src/agent/types.ts';
import { call, handsEnv } from './hands-fixture.ts';
import { hasCommand, fakeCommand } from './helpers.ts';
import { slashed } from '../src/platform/paths.ts';
import { platform } from '../src/platform/index.ts';

// 元的 bash 工具：往外推要主人这次明说（asked），推之前再扫一遍要推的提交。远端全是本地裸仓库。
const TOKEN = ['ghp', 'Zq8Xw3Lm9Pk2Rt7Vb4Nc6Hy1Jd5Fg0Sa8Qe2Uo'].join('_');
const OWNER = '把 demo 推到 GitHub 上';

function rig() {
  const { env, dataDir } = handsEnv({ sandbox: false });
  env.ownerAsked = (asked) => OWNER.replace(/\s/g, '').includes(asked.replace(/[\s“”]/g, ''));
  const tools = [bashTool(env)];
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-asked-')));
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString();
  const repo = (name: string, file?: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    git(dir, 'init', '-q');
    if (file) writeFileSync(join(dir, 'a.txt'), file);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'x');
    return dir;
  };
  const bare = () => { const dir = join(root, `${Math.random().toString(36).slice(2)}.git`); execFileSync('git', ['init', '-q', '--bare', dir]); return dir; };
  const refs = (dir: string) => execFileSync('git', ['-C', dir, 'for-each-ref']).toString();
  const run = (args: { command: string; asked?: string }) => call(tools, 'bash', args).then((out) => out, (e: unknown) => `ERR ${e instanceof Error ? e.message : e}`);
  return { env, dataDir, repo, bare, refs, run };
}

describe('元的 bash：推送要主人明说', () => {
  it('没填 asked：拦下，提示先问；远端没动', async () => {
    const r = rig();
    const dir = r.repo('p1');
    const remote = r.bare();
    const out = await r.run({ command: `cd ${dir} && git push ${remote} HEAD` });
    expect(out).toContain('ERR 这条命令要往外推');
    expect(r.refs(remote)).toBe('');
  });

  it('没点头被拦下算「什么都没做」：主人补了原话，换大脑或重启后还能做', async () => {
    const r = rig();
    const dir = r.repo('p0');
    await expect(call([bashTool(r.env)], 'bash', { command: `cd ${dir} && git push ${r.bare()} HEAD` })).rejects.toBeInstanceOf(NotRun);
  });

  it('asked 是编的、主人没这么说：拦下并让他照原话抄', async () => {
    const r = rig();
    const dir = r.repo('p2');
    const remote = r.bare();
    const out = await r.run({ command: `cd ${dir} && git push ${remote} HEAD`, asked: '帮我发布到生产环境' });
    expect(out).toContain('找不到');
    expect(r.refs(remote)).toBe('');
  });

  it.skipIf(!hasCommand('gitleaks'))('asked 是主人的原话（带引号空格也行）：推上去', async () => {
    const r = rig();
    const dir = r.repo('p3', 'hello');
    const remote = r.bare();
    const out = await r.run({ command: `cd ${dir} && git push ${remote} HEAD`, asked: '“推到 GitHub 上”' });
    expect(out).not.toContain('ERR');
    expect(r.refs(remote)).toContain('refs/heads/');
  });

  it.skipIf(!hasCommand('gitleaks'))('提交里带密钥：扫到，没推，说明扫到了什么', async () => {
    const r = rig();
    const dir = r.repo('p4', `token = ${TOKEN}\n`);
    const remote = r.bare();
    const out = await r.run({ command: `cd ${dir} && git push ${remote} HEAD`, asked: '推到 GitHub' });
    expect(out).toContain('扫到疑似密钥，没推');
    expect(r.refs(remote)).toBe('');
  });

  it.skipIf(!hasCommand('gitleaks'))('git -C 指的仓库才是被扫的那个，当前目录干净也没用', async () => {
    const r = rig();
    const dirty = r.repo('dirty', TOKEN);
    const remote = r.bare();
    const out = await r.run({ command: `git -C ${dirty} push ${remote} HEAD`, asked: '推到 GitHub' });
    expect(out).toContain('扫到疑似密钥，没推');
    expect(r.refs(remote)).toBe('');
  });

  it.skipIf(!hasCommand('gitleaks'))('一条命令推两个仓库，有一个带密钥就整条不跑', async () => {
    const r = rig();
    const clean = r.repo('clean', 'ok');
    const dirty = r.repo('dirty2', TOKEN);
    const remoteA = r.bare();
    const remoteB = r.bare();
    const out = await r.run({ command: `git -C ${clean} push ${remoteA} HEAD && git -C ${dirty} push ${remoteB} HEAD`, asked: '推到 GitHub' });
    expect(out).toContain('扫到疑似密钥，没推');
    expect(r.refs(remoteA)).toBe('');
    expect(r.refs(remoteB)).toBe('');
  });

  it('认不出在哪个仓库推（cd 到变量）：不推，让他先 cd 再单独跑', async () => {
    const r = rig();
    const dir = r.repo('p5', 'ok');
    const remote = r.bare();
    const out = await r.run({ command: `D=${dir}; cd $D && git push ${remote} HEAD`, asked: '推到 GitHub' });
    expect(out).toContain('没认出这条命令在哪个仓库推');
    expect(r.refs(remote)).toBe('');
  });

  it('推的目录不是 git 仓库：不推', async () => {
    const r = rig();
    const plain = join(realpathSync(mkdtempSync(join(tmpdir(), 'yuan-plain-'))));
    const out = await r.run({ command: `cd ${plain} && git push /nowhere HEAD`, asked: '推到 GitHub' });
    expect(out).toContain('不是 git 仓库，没推');
  });

  it('碰凭据的命令：就算主人明说也不跑', async () => {
    const r = rig();
    const out = await r.run({ command: 'security list-keychains', asked: '推到 GitHub' });
    expect(out).toContain('凭据只有主人自己处理');
  });

  it('不碰地板的命令不要 asked', async () => {
    const r = rig();
    expect(await r.run({ command: 'echo hi' })).toContain('hi');
  });
});

describe('元的 bash：ssh 后面的命令', () => {
  // 假 ssh 排在 PATH 最前，只记下参数；主机名也用解析不了的。
  function sshRig() {
    const bin = mkdtempSync(join(tmpdir(), 'yuan-fakessh-'));
    const ran = join(bin, 'ran');
    fakeCommand(bin, 'ssh', `echo "$@" >> '${slashed(ran)}'\necho 远端的输出`);
    const { env } = handsEnv({ sandbox: false, hostEnv: { PATH: [bin, process.env.PATH].join(delimiter) } });
    const asked: string[] = [];
    env.ownerAsked = () => true;
    env.approve = async (a) => { asked.push(a.detail); return { allow: true, reason: '' }; };
    const tools = [bashTool(env)];
    const run = (args: { command: string; asked?: string }) => call(tools, 'bash', args).then((out) => out, (e: unknown) => `ERR ${e instanceof Error ? e.message : e}`);
    return { run, asked, sent: () => existsSync(ran) ? readFileSync(ran, 'utf8') : '' };
  }

  it('在别的电脑上推：主人明说了也不跑，也不去问他', async () => {
    const r = sshRig();
    // 带删除的那条本来要弹确认，用它看有没有白问一次。
    for (const command of ['ssh h.invalid "git push"', 'ssh h.invalid "rm -rf build && git push"']) {
      const out = await r.run({ command, asked: OWNER });
      expect(out, command).toBe(`ERR 这是在别的电脑上推，推之前没法扫密钥，没推。把那边的提交取回${platform.info.computer}，再从这里推。`);
    }
    expect(r.asked).toEqual([]);
    expect(r.sent()).toBe('');
  });

  it('远端只读命令照常执行', async () => {
    const r = sshRig();
    expect(await r.run({ command: 'ssh h.invalid "ls"' })).toContain('远端的输出');
    expect(r.sent()).toBe('h.invalid ls\n');
  });
});

describe('bash 环境：沙盒和放开档', () => {
  it('沙盒档不读家目录的 git 配置；放开档读，并带上 ssh agent', () => {
    const closed = handsEnv({ sandbox: true }).env;
    expect(bashSandbox(closed).env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    const open = handsEnv({ sandbox: false }).env;
    const prev = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = '/tmp/fake-agent.sock';
    try {
      const box = bashSandbox(open);
      expect(box.env.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(box.env.SSH_AUTH_SOCK).toBe('/tmp/fake-agent.sock');
      expect(bashSandbox(closed).env.SSH_AUTH_SOCK).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = prev;
    }
  });
});
