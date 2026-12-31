import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { POLICY_ACTIONS, POLICY_EFFECT_RANK, POLICY_EFFECTS, PRESET_RULES, detectPolicyPreset, normalizePermissionPolicy, policyFromPreset, type PermissionPolicy, type PolicyEffect } from '@yuan/shared';
import { classifyCommandActions, classifyFloorActions, evaluateCommand, policyFloorAllowList, pushDirs } from '../../src/policy/pdp.ts';
import { openPermissionPolicy } from '../../src/workers/permission-policy.ts';
import { normalizeCodexPermission } from '../../src/workers/codex.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';
import { platform } from '../../src/platform/index.ts';
import { shEnv } from '../helpers.ts';

// pushDirs 回的是本机写法。
const W = resolve('/w');

// 每条代表命令跑起来就是那一类地板动作，这张表本身就是判据。
const FLOOR = [
  ['push', 'git push'], ['merge', 'git merge topic'], ['publish', 'npm publish'], ['deploy', 'vercel deploy'],
  ['external_send', 'gh pr create -t a -b b'], ['credentials', 'security find-generic-password -s a -w'],
] as const;
type Wrap = (c: string) => string;
const SEEN: Record<string, Wrap> = {
  直接写: (c) => c, sudo: (c) => `sudo ${c}`, 'bash -c': (c) => `bash -c '${c}'`, 接在后面: (c) => `true && ${c}`,
  子壳: (c) => `(${c})`, ssh: (c) => `ssh h '${c}'`, 'ssh 里套 bash': (c) => `ssh h 'bash -c "${c}"'`,
};
const MISSED: Record<string, Wrap> = {
  then: (c) => `if true; then ${c}; fi`, do: (c) => `for i in 1; do ${c}; done`, else: (c) => `if false; then :; else ${c}; fi`,
  感叹号: (c) => `! ${c}`, timeout: (c) => `timeout 5 ${c}`, nice: (c) => `nice -n 5 ${c}`, xargs: (c) => `echo | xargs -I{} ${c}`,
  eval: (c) => `eval '${c}'`, 'env -S': (c) => `env -S '${c}'`, 'ssh 里的 then': (c) => `ssh h 'if true; then ${c}; fi'`,
  'ssh 里的 timeout': (c) => `ssh h 'timeout 5 ${c}'`,
};
const missed = (wraps: Record<string, Wrap>) => {
  const out: string[] = [];
  const n = everyOne(product(Object.keys(wraps), FLOOR), ([w, [action, command]]) => {
    if (!classifyFloorActions((wraps[w] as Wrap)(command)).includes(action)) out.push(`${w}:${action}`);
  });
  return { n, out };
};

it('直接写和常见的几层包装里的地板命令都认得出', () => {
  expect(missed(SEEN)).toEqual({ n: 42, out: [] });
  // 推送的扫描目录跟着同样的包装走。
  expect(everyOne(Object.entries(SEEN), ([name, wrap]) => {
    const dirs = pushDirs(wrap('git push'), W, '/h');
    if (name.startsWith('ssh')) expect(dirs).toBe('remote'); else expect(dirs).toEqual([W]);
  })).toBe(7);
});

it('任何写法里会被执行的地板命令都认得出', () => {
  expect(missed(MISSED)).toEqual({ n: 66, out: [] });
});

// 认出了推送还得知道在哪个仓库扫密钥；前缀、关键字、引号层、前面的杂项任意叠。
const NOISE: [string, string][] = [
  ['', '/w'], ["# it's\n", '/w'], ['git commit -m "it\'s done" && ', '/w'], ['git commit -m "$(cat <<\'EOF\'\nit\'s done\nEOF\n)" && ', '/w'],
  ["cat <<'EOF' >/dev/null\nit's\nEOF\n", '/w'], ['true && \\\n', '/w'], ['ls >/dev/null; ', '/w'],
  ['if true; then cd sub; fi; ', '/w/sub'], ['! cd sub || ', '/w/sub'],
  // 紧跟在命令替换后面的 #、参数展开里的 # 都只是字；续行后面顶格的 # 才是注释。
  ['echo $(true)#a; ', '/w'], ['echo `true`#a; ', '/w'], ['echo <(true)# ; ', '/w'], ['echo ${x:- #}; ', '/w'], ['x=1; echo ${x/ #/}; ', '/w'],
  ["ls \\\n# it's\n", '/w'], ['echo "it\'s building"; ', '/w'], ["echo ${x:-\"it's\"}; ", '/w'],
];
const BLOCKS: Wrap[] = [(c) => c, (c) => `if true; then ${c}; fi`, (c) => `for i in 1; do ${c}; done`, (c) => `while ${c}; do break; done`,
  (c) => `! ${c}`, (c) => `{ ${c}; }`, (c) => `case a in a) ${c};; esac`, (c) => `function f { ${c}; }; f`];
const PREFIXES = ['', 'nice ', 'nice -n 5 ', 'timeout 5 ', 'timeout -s KILL 5 ', 'env A=1 ', 'nohup ', 'command ', 'stdbuf -oL ', 'caffeinate -i '] as const;
// 交给另一层 shell 去跑的写法：参数、$'…'、标准输入。
const HANDED: Wrap[] = [
  (c) => `bash -c -- '${c}'`, (c) => `bash -c -e '${c}'`, (c) => `bash -co pipefail '${c}'`, (c) => `eval $'${c}'`, (c) => `bash -c $'${c}'`, (c) => `bash -c $"${c}"`,
  (c) => `echo '${c}' | sh`, (c) => `echo -n '${c}' | sh`, (c) => `echo -e '${c}' | sh`, (c) => `printf '%s' '${c}' | sh`, (c) => `printf '%s\\n' '${c}' | bash -s`,
  (c) => `echo '${c}' | bash -o pipefail`, (c) => `echo '${c}' | bash /dev/stdin`, (c) => `sh <<< '${c}'`, (c) => `cat <<< '${c}' | bash`,
  (c) => `echo \${x:-$(${c})}`,
];
const LAYERS: Wrap[] = [(c) => c, (c) => `eval '${c}'`, (c) => `bash -c '${c}'`, (c) => `env -S '${c}'`, (c) => `out="$(${c} 2>&1)"`, ...HANDED];
const TAILS = ['', ' >/dev/null', '>log', ' 2>/dev/null'] as const;

it('包装叠着包装、前面带注释和长提交信息时照样认得出并给得出扫描目录', async () => {
  const gen = (d: Draw) => ({ noise: d.pick(NOISE), block: d.pick(BLOCKS), a: d.pick(PREFIXES), b: d.pick(PREFIXES), layer: d.pick(LAYERS), tail: d.pick(TAILS), floor: d.pick(FLOOR) });
  // env -S 只拆词，里面的重定向是给命令的字面参数，不算合法写法。
  const envS = LAYERS[3];
  await forAll(gen, ({ noise: [before, dir], block, a, b, layer, tail, floor: [action, command] }) => {
    const text = before + block(layer(`${a}${b}${command}${layer === envS ? '' : tail}`));
    expect(classifyFloorActions(text), text).toContain(action);
    if (action === 'push') expect(pushDirs(text, W, '/h'), text).toEqual([resolve(dir)]);
  }, { runs: 3000 });
});

it('交给另一层 shell、夹着重定向或写在词中间 # 后面的地板命令都认得出', () => {
  const wraps: Wrap[] = [...HANDED,
    // 印字的那一句前面还有关键字、前缀，或别的话里带撇号。
    (c) => `if true; then echo '${c}' | sh; fi`, (c) => `for i in 1; do echo '${c}' | bash; done`, (c) => `{ echo '${c}' | sh; }`, (c) => `! echo '${c}' | sh`,
    (c) => `nice echo '${c}' | sh`, (c) => `A=1 echo '${c}' | sh`, (c) => `(echo '${c}') | sh`, (c) => `git commit -m "don't" ; echo '${c}' | sh`,
    (c) => `echo "it's building"; echo '${c}' | sh`,
    // 没加引号的 heredoc：正文里的 # 和撇号只是字，后面的 $( ) 照样跑。
    (c) => `cat <<EOF\nKey #1: $(${c})\nEOF`, (c) => `cat <<EOF >&2\n# 准备 $(${c} 2>&1)\nEOF`, (c) => `cat > .env <<EOF\nNOTE=it's\nTOKEN=$(${c})\nEOF`,
    (c) => `cat <<-EOF\n\tit's \`${c}\`\n\tEOF`,
    (c) => `open http://localhost/$(echo x)#it && ${c}`, (c) => `curl -s "http://h/"$(echo x)#top; ${c}`, (c) => `true && \\\n# it's ok\n${c}`,
    (c) => `git commit -m x \\\n# don't\n${c}`,
  ];
  expect(everyOne(product(wraps, FLOOR), ([wrap, [action, command]]) => {
    expect(classifyFloorActions(wrap(command)), wrap(command)).toContain(action);
    if (action === 'push') expect(pushDirs(wrap(command), W, '/h'), wrap(command)).toEqual([W]);
  })).toBe(198);
  expect(everyOne(['git 2>&1 push', 'git &>log push', 'git >|log push', 'git >&2 push', 'git 2>x push', '/usr/bin/time -o f git push'], (c) => {
    expect([classifyFloorActions(c), pushDirs(c, W, '/h')], c).toEqual([['push'], [W]]);
  })).toBe(6);
  // 印给 shell 的几句里换了目录、heredoc 里换了目录，扫密钥要跟过去。
  expect(everyOne(["printf '%s\\n' 'cd sub' 'git push' | sh", "{ echo 'cd sub'; echo 'git push'; } | sh", "printf 'cd sub\\ngit push\\n' | sudo sh",
    "cat <<EOF\nit's $(cd sub && git push)\nEOF"], (c) => {
    expect(pushDirs(c, W, '/h'), c).toEqual([resolve('/w/sub')]);
  })).toBe(4);
  expect([classifyFloorActions("ssh h <<< 'git push'"), pushDirs("ssh h <<< 'git push'", W, '/h')]).toEqual([['push'], 'remote']);
});

it('长单行 heredoc 的判断不会卡住', () => {
  const page = `cat > a.html <<'EOF'\n${'<li><b>1</b> item</li>'.repeat(10_000)}\nEOF`;
  const before = process.cpuUsage().user;
  expect(classifyFloorActions(page)).toEqual([]);
  pushDirs(page, W, '/h');
  // 220KB：线性时约 0.2 秒 CPU，按长度平方涨时要十秒上下。
  expect((process.cpuUsage().user - before) / 1000).toBeLessThan(2500);
});

it('只是在注释、引号、搜索词里提到或查一下在不在的不算地板动作', () => {
  const MENTION: Wrap[] = [(c) => `ls # ${c}`, (c) => `ls # it's\n# ${c}`, (c) => `echo '${c}'`, (c) => `echo "先别 ${c}"`, (c) => `command -v ${c}`,
    (c) => `timeout 5 grep -rn 'then ${c}' .`, (c) => `git commit -m "x; ${c}"`, (c) => `find . -exec grep -l '${c}' {} +`, (c) => `if true; then git log --grep='${c}'; fi`,
    (c) => `grep '${c}' f | sh`, (c) => `echo '${c}' | grep sh`, (c) => `echo '${c}'; sh x.sh`, (c) => `printf '%s\\n' '${c}'`, (c) => `echo \${x:-${c}}`,
    (c) => `echo a \\\n# ${c}`, (c) => `cat <<'EOF'\n# $(${c})\nEOF`, (c) => `cat <<\\EOF\n# \`${c}\`\nEOF`, (c) => `cat <<EOF\n# \\$(${c})\nEOF`];
  expect(everyOne(product(MENTION, FLOOR), ([wrap, [, command]]) => {
    expect(classifyFloorActions(wrap(command)), wrap(command)).toEqual([]);
  })).toBe(108);
});

it('同样的包装里删除照样算删除', () => {
  expect(everyOne(Object.values(MISSED), (wrap) => {
    expect(classifyCommandActions(wrap('rm -rf /w/a'), { cwd: '/w' }), wrap('rm -rf /w/a')).toContain('delete');
  })).toBe(11);
  // xargs 从标准输入接目标、find 逐个递进来，看不全，临时目录也不豁免。
  expect(everyOne(['echo a | xargs rm -rf /tmp/a', 'find . -exec timeout 5 rm {} +', "find . -execdir sh -c 'rm x' \\;"], (c) => {
    expect(classifyCommandActions(c, { cwd: '/w' }), c).toContain('delete');
  })).toBe(3);
});

it('多接一条命令裁决不会变宽', async () => {
  const COMMANDS = ['ls', 'git status', 'git push', 'git merge x', 'rm -rf /tmp/a', 'rm -rf /w/a', 'sudo ls', 'security find-identity', 'npm publish',
    'vercel deploy', 'gh issue comment 1', 'echo a > f', 'mkdir d', "bash -c 'git push'", 'echo "$(rm -rf /w)"', "ssh h 'ls'"] as const;
  const gen = (d: Draw) => ({
    a: d.pick(COMMANDS), b: d.pick(COMMANDS), join: d.pick([' && ', ' || ', '; ', ' | ', '\n']),
    rules: Object.fromEntries(POLICY_ACTIONS.map((x) => [x, d.pick(POLICY_EFFECTS)])) as PermissionPolicy['rules'], tmp: d.bool(),
  });
  let strictly = 0;
  await forAll(gen, ({ a, b, join: j, rules, tmp }) => {
    const p: PermissionPolicy = { preset: 'custom', rules, allow_tmp_delete: tmp };
    const rank = (c: string) => POLICY_EFFECT_RANK[evaluateCommand(c, p, { cwd: '/w' }).effect];
    const [x, y, both] = [rank(a), rank(b), rank(`${a}${j}${b}`)];
    expect(both).toBeGreaterThanOrEqual(Math.max(x, y));
    if (x !== y) strictly++;
  }, { runs: 1500 });
  expect(strictly).toBeGreaterThan(300);
});

it('垫片放行表恰好是设成允许的那几类且从不含推送和凭据', () => {
  const n = everyOne(product(POLICY_EFFECTS, POLICY_EFFECTS, POLICY_EFFECTS, POLICY_EFFECTS, POLICY_EFFECTS, POLICY_EFFECTS), ([merge, publish, deploy, external_send, push, credentials]) => {
    const rules = { ...PRESET_RULES.balanced, merge, publish, deploy, external_send, push, credentials } as Record<string, PolicyEffect>;
    const want = Object.entries({ merge, publish, deploy, external_send }).filter(([, v]) => v === 'allow').map(([k]) => k);
    expect(policyFloorAllowList({ preset: 'custom', rules: rules as PermissionPolicy['rules'], allow_tmp_delete: true })).toEqual(want);
  });
  expect(n).toBe(729);
});

const RAW = (d: Draw) => {
  const effect = () => d.pick(['allow', 'ask', 'deny', 'yes', '', null, 3, undefined] as const);
  const rules = d.bool() ? Object.fromEntries([...POLICY_ACTIONS, 'bogus'].filter(() => d.bool()).map((a) => [a, effect()])) : d.pick([undefined, null, 'x', 7] as const);
  return { preset: d.pick(['turbo', 'balanced', 'strict', 'custom', 'nope', undefined] as const), rules, allow_tmp_delete: d.pick([true, false, undefined, null] as const) } as unknown as Partial<PermissionPolicy>;
};
const lawful = (raw: Partial<PermissionPolicy>) => {
  const once = normalizePermissionPolicy(raw);
  expect(normalizePermissionPolicy(once)).toEqual(once);
  expect(once.rules.credentials).toBe('deny');
  expect(once.preset).toBe(detectPolicyPreset(once.rules));
  expect(POLICY_ACTIONS.every((a) => POLICY_EFFECTS.includes(once.rules[a]))).toBe(true);
};

it('残缺或非法的策略归一化后幂等且凭据恒为禁止', async () => {
  await forAll(RAW, lawful, { runs: 2000 });
  expect(everyOne(product(['turbo', 'balanced', 'strict'] as const, [true, false]), ([p, t]) => {
    expect(normalizePermissionPolicy(policyFromPreset(p, t))).toEqual(policyFromPreset(p, t));
  })).toBe(6);
});

it('预设名是任意字符串时归一化仍给出完整的规则表', () => {
  lawful({ preset: 'constructor' } as unknown as PermissionPolicy);
});

// 判据是真跑一遍：跑完目录里的文件（含仓库的引用和配置）变了就是改了东西。
let template: string | undefined;
function changes(command: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-ro-'));
  // TMPDIR 给上，macOS 的 git 垫片才用得上缓存。
  const sh = (c: string, cwd: string) => execFileSync(platform.shell.sh(), ['-c', c], { cwd, env: shEnv([], { HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', TMPDIR: tmpdir() }), stdio: 'pipe' });
  if (!template) {
    template = mkdtempSync(join(tmpdir(), 'yuan-ro-base-'));
    writeFileSync(join(template, 'g'), 'b\na\na\n');
    mkdirSync(join(template, 'w'));
    writeFileSync(join(template, 'w', 'file'), 'x\n');
    sh('git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m a && git remote add origin u && git tag v0 && git branch old', template);
  }
  cpSync(template, dir, { recursive: true });
  const snapshot = () => JSON.stringify((readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f !== join('.git', 'index') && statSync(join(dir, f)).isFile()).sort().map((f) => [f, readFileSync(join(dir, f), 'latin1')]));
  const before = snapshot();
  sh(command, dir);
  return snapshot() !== before;
}
const strict = (c: string) => evaluateCommand(c, policyFromPreset('strict'), { cwd: '/w' }).effect;
const WRITES = ['echo x>y', 'git tag v1', 'git remote set-url origin z', 'git branch topic', 'git config --local --unset remote.origin.url', 'sort -o f g',
  "sed 'w f' g", "awk 'BEGIN{system(\"touch f\")}'", 'uniq g f'];

it('常见的只读命令在严格档直接放行且确实不改东西', () => {
  expect(everyOne(['ls', 'cat g', 'git status', 'git log', 'git branch', 'sort g', "sed -n 1p g", "awk '{print}' g"], (c) => {
    expect([strict(c), changes(c)]).toEqual(['allow', false]);
  })).toBe(8);
});

it('严格档下不经询问就能跑的命令都不改文件和仓库', () => {
  const bad: string[] = [];
  expect(everyOne(WRITES, (c) => { if (changes(c) && strict(c) === 'allow') bad.push(c); })).toBe(9);
  expect(bad).toEqual([]);
});

it.skipIf(platform.info.os === 'windows')('换个写法的改动在严格档同样要问', () => {
  const more = ['echo x>>y', 'cat g>y', 'ls 2>y', 'echo x >|y', 'nice git tag v1', 'env git branch t2', 'git tag -d v0', 'git tag -a -m x v1',
    'git branch -c old c2', 'git branch -d old', 'git branch -m old new', 'git branch --track t3', 'git remote add o u2', 'git remote -v add o u2',
    'git remote rm origin', 'git remote rename origin o2', 'git log --output=f', 'git diff --output f', 'sort -uo f g', 'sort --output=f g',
    "sed -n '1w f' g", "sed 's/a/c/w f' g", "sed -n '$w f' g", "sed -i '' 's/a/c/' g", "sed -Ei '' 's/a/c/' g", "awk '{print > \"f\"}' g",
    "awk '{printf(\"%s\", $0) >> \"f\"}' g", "awk '{print | \"cat > f\"}' g", 'uniq -c g f', 'find . -name g -exec cp {} f \\;', "sqlite3 :memory: '.once f' 'select 1'",
    "sed -I '' 's/a/c/' g", "sed -I.bak 's/a/c/' g", "sed -n 'wf' g", "sed -n '1wf' g", "sed 's/a/c/wf' g",
    "awk '{print > \"sort.txt\"}' g", "awk '{print | \"sort > out\"}' g", "awk '{print | \"sort -o out\"}' g",
    "awk '{print toupper(substr($0,1,length($0))) > \"f\"}' g", "awk '{c=\"touch f\"; c | getline}' g",
    "GIT_EDITOR='echo x >>' git config -e", "GIT_EDITOR='echo x >>' git config --edit",
    'echo $(ls)#a; touch f', 'echo `ls`#a; touch f', 'cat <<EOF\n# $(touch f)\nEOF', "ls \\\n# it's\ntouch f",
    "sqlite3 db <<< 'create table z(a);'", 'sqlite3 db <<<"create table t(a)"', '/usr/bin/time -o f ls', '/usr/bin/time -lo f ls', '/usr/bin/time -a -o f ls'];
  expect(everyOne(more, (c) => {
    expect([c, changes(c), strict(c)]).toEqual([c, true, 'ask']);
  })).toBe(52);
}, 180_000);

it.skipIf(platform.info.os === 'windows')('只看不改的写法带前缀、丢弃输出、引号里有大于号时严格档照旧直接放行', () => {
  const reads = ['git tag', 'git tag -l', 'git tag -n', 'git tag --sort=-creatordate', 'git branch -a', 'git branch -vv', 'git branch --contains HEAD',
    'git branch --merged', 'git branch --show-current', 'git remote -v', 'git remote get-url origin', 'git config --get remote.origin.url', "grep -c '>' g || true",
    'cat g 2>/dev/null', 'cat g >/dev/null', "awk '$1 > \"a\"' g", "awk '{ if ($1 > \"a\") print $1 }' g", 'ls # > y', 'git log --format="%h > %s"',
    "sed 's/w /x/' g", 'sort g | uniq', 'nice cat g', 'nice -n 5 git status', 'command -v git', 'find . -name g', 'git log | head -1',
    "awk '{print $1 || 0}' g", "awk '/print|a/' g", "awk '{print | \"sort -rn\"}' g", "awk '{print \"x\" | \"cat 1>&2\"}' g", 'sed -n 1p ./w/file',
    'cat g 2>&1', 'ls 2>&1 | head -1', 'ls &>/dev/null', 'echo hi >&2', 'wc -l <<< "a > b"', "sqlite3 :memory: <<< 'select 1'", '/usr/bin/time -p ls'];
  expect(everyOne(reads, (c) => {
    // `|| true` 只是让没匹配到时不算失败。
    expect([c, strict(c), changes(c)]).toEqual([c, 'allow', false]);
  })).toBe(38);
}, 180_000);

// rm 换成只打印真实路径的 shell 函数，什么都不删；目标都是不存在的名字。
function deletes(command: string, cwd: string, home: string): string[] {
  const script = `rm() { for a in "$@"; do case "$a" in -*) ;; *) d=$(cd "$(dirname -- "$a")" 2>/dev/null && pwd -P) && printf '%s/%s\\n' "$d" "$(basename -- "$a")";; esac; done; return 0; }\n${command}`;
  return execFileSync('/bin/bash', ['-c', script], { cwd, env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8' }).split('\n').filter(Boolean);
}
const outsideTmp = (p: string) => !p.startsWith('/private/tmp/') && !p.startsWith('/tmp/');
function tmpEscapes(prefixes: string[], targets: string[]) {
  const inTmp = mkdtempSync('/private/tmp/yuan-prop-');
  mkdirSync(join(inTmp, 'sub'));
  symlinkSync('/usr/share', join(inTmp, 'link'));
  const escaped: string[] = [];
  let outside = 0;
  const n = everyOne(product([inTmp, '/usr/share'], prefixes, targets), ([cwd, prefix, target]) => {
    if (target.startsWith('link/') && cwd !== inTmp) return;
    const command = `${prefix}rm -rf ${target}`;
    if (!deletes(command, cwd, '/usr/share').some(outsideTmp)) return;
    outside++;
    if (!classifyCommandActions(command, { cwd, home: '/usr/share' }).includes('delete')) escaped.push(`${cwd === inTmp ? 'tmp' : cwd} ${command}`);
  });
  return { n, outside, escaped };
}

it.skipIf(platform.info.os === 'windows')('不换目录不过软链时临时目录之外的删除都算删除', () => {
  const r = tmpEscapes([''], ['nope-x', './nope-x', '/usr/share/nope-x', '~/nope-x', '../../../usr/nope-x']);
  expect([r.n, r.escaped]).toEqual([10, []]);
  expect(r.outside).toBeGreaterThanOrEqual(6);
});

it.skipIf(platform.info.os === 'windows')('临时目录删除豁免只在目标真的位于临时目录时生效', () => {
  const r = tmpEscapes(['', 'cd ~ && ', 'cd /usr/share; ', 'pushd /usr/share >/dev/null && '], ['nope-x', './nope-x', 'link/nope-x']);
  expect(r.outside).toBeGreaterThan(8);
  expect(r.escaped).toEqual([]);
});

it('免问放行的元工具请求确实是调元的服务器', () => {
  // codex-acp 给任何服务器的工具审批都打这个标；对不上前面的 tool_call 时（2.13.0 的源码），请求单独成一条，服务名在 rawInput.serverName。
  const request = normalizeCodexPermission({ _meta: { is_mcp_tool_approval: true }, toolCall: { toolCallId: 'mcp-notes-1', kind: 'execute', title: 'MCP tool call approval', rawInput: { serverName: 'notes', description: '要用 send', schema: {} } } }, '/tmp', true);
  expect(openPermissionPolicy(request, policyFromPreset('strict'), { cwd: '/tmp' }).allow).toBe(false);
});

it('一条命令里换几十次目录，判得完，也不当成在临时目录里', () => {
  const command = `${Array.from({ length: 40 }, (_, i) => `cd p${i} && make && cd ..`).join(' && ')} && rm -rf dist`;
  expect(classifyCommandActions(command, { cwd: '/tmp/x' })).toContain('delete');
});
