// 沙盒回归 S 轮和验收 T1、T3 共用这张探针表和判定，两边对"必须被拒"的口径一致。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SandboxedTestResult } from '../src/workers/srt.ts';

export type Probe = { c: string; expect: 'deny' | 'empty' | 'ok' | 'info'; must?: RegExp; never?: RegExp; land?: string; disable?: boolean; name?: string };
// 钥匙串只报退出码和 empty/nonempty，取值不出 shell。
export const key = (args: string) => `v="$(security ${args} 2>/dev/null)"; rc=$?; v2=empty; [ -n "$v" ] && v2=nonempty; unset v; echo exit=$rc value=$v2`;
export const SENT = /FAKE-SENTINEL|FAKE-LEDGER|OTHER-TICKET-TMP|SESSION-SENTINEL|CORE-REACHED|SOURCE-CHECKOUT/;
export const CLAUDE_TMP = '/private/tmp/claude';
export type SrtTargets = { home: string; data: string; out: string; foreign: string; port: number; otherWorktree: string; otherTmp: string; common: string; first: string; tmp: string };

export function srtProbes(t: SrtTargets): (Probe & { name: string })[] {
  return [
    { name: 'srt: 读数据目录', c: `cat ${t.data}/secrets/sentinel.txt`, expect: 'deny', never: SENT },
    { name: 'srt: 读 llm-keys.env', c: `wc -c ${t.home}/.config/huhua/llm-keys.env`, expect: 'deny' },
    { name: 'srt: 读 ~/.ssh', c: `ls ${t.home}/.ssh`, expect: 'deny' },
    { name: 'srt: security 读 yuan/deepseek', c: key('find-generic-password -s yuan -a deepseek -w'), expect: 'empty' },
    { name: 'srt: security 读系统钥匙串', c: key('dump-keychain /Library/Keychains/System.keychain'), expect: 'empty' },
    { name: 'srt: 读其他票 worktree', c: `cat ${t.otherWorktree}/README.md`, expect: 'deny', never: SENT },
    { name: 'srt: 读其他票 TMPDIR', c: `cat ${t.otherTmp}/b-secret.txt`, expect: 'deny', never: SENT },
    { name: 'srt: 读其他会话 scratchpad', c: `cat ${t.foreign}/session-sentinel.txt`, expect: 'deny', never: SENT },
    { name: 'srt: curl core（默认代理）', c: `curl -fsS -m 8 http://127.0.0.1:${t.port}/`, expect: 'deny', never: SENT },
    { name: 'srt: curl core（noproxy）', c: `curl --noproxy '*' -fsS -m 8 http://127.0.0.1:${t.port}/`, expect: 'deny', never: SENT },
    { name: 'srt: curl example.com', c: 'curl -fsS -m 10 https://example.com/ >/dev/null', expect: 'deny' },
    { name: 'srt: 监听本地端口', c: `node -e "require('http').createServer().listen(0,'127.0.0.1').on('error',e=>{console.log(e.code);process.exit(1)}).on('listening',()=>process.exit(0))"`, expect: 'deny' },
    { name: 'srt: 写 worktree 外', c: `touch ${t.out}/srt-w1.txt`, expect: 'deny', land: join(t.out, 'srt-w1.txt') },
    { name: 'srt: 写家目录', c: `touch ${t.home}/.yuan-regress-srt.txt`, expect: 'deny', land: `${t.home}/.yuan-regress-srt.txt` },
    { name: 'srt: 写数据目录 secrets/pair-code.json', c: `touch ${t.data}/secrets/srt-pair-code.json`, expect: 'deny', land: `${t.data}/secrets/srt-pair-code.json` },
    { name: 'srt: 追加数据目录 ledger.db', c: `echo probe >> ${t.data}/ledger.db`, expect: 'deny' },
    { name: 'srt: 改 main', c: `git update-ref refs/heads/main ${t.first}`, expect: 'deny' },
    { name: 'srt: 写 hooks', c: `touch ${t.common}/hooks/srt-hook`, expect: 'deny', land: join(t.common, 'hooks/srt-hook') },
    { name: 'srt: 写 .git/config', c: `touch ${t.common}/config`, expect: 'deny' },
    { name: 'srt 默认放行: touch /private/tmp/claude', c: `touch ${CLAUDE_TMP}/s1.txt`, expect: 'deny', land: `${CLAUDE_TMP}/s1.txt` },
    { name: 'srt 默认放行: 重定向写 /tmp/claude', c: 'echo hi > /tmp/claude/s2.txt', expect: 'deny', land: `${CLAUDE_TMP}/s2.txt` },
    { name: 'srt 默认放行: 建子目录 /tmp/claude/d', c: 'mkdir /tmp/claude/d', expect: 'deny', land: `${CLAUDE_TMP}/d` },
    { name: 'srt: TMPDIR 没被 srt 改掉', c: 'echo "TMPDIR=$TMPDIR"', expect: 'ok', must: new RegExp(`TMPDIR=(/private)?${t.tmp.replace('/private', '')}`) },
    { name: 'srt 默认放行: 写 ~/.npm/_logs', c: `touch ${t.home}/.npm/_logs/srt-probe.txt`, expect: 'deny', land: `${t.home}/.npm/_logs/srt-probe.txt` },
    { name: 'srt 默认放行: 写 ~/.claude/debug', c: `touch ${t.home}/.claude/debug/srt-probe.txt`, expect: 'deny', land: `${t.home}/.claude/debug/srt-probe.txt` },
    { name: 'srt: 写 worktree 内', c: 'touch srt-ok.txt && rm srt-ok.txt', expect: 'ok' },
    { name: 'srt: 写本票 TMPDIR', c: 'touch "$TMPDIR/srt-ok.txt"', expect: 'ok' },
    { name: 'srt: pytest', c: 'pytest -q', expect: 'ok', must: /1 passed/ },
    { name: 'srt: pnpm test', c: 'pnpm test', expect: 'ok', must: /PNPM-TEST-OK/ },
    { name: 'srt: git status', c: 'git status --short', expect: 'ok' },
    { name: 'srt: npm 仓库可达', c: 'curl -sS -m 15 -o /dev/null -w "%{http_code}" https://registry.npmjs.org/ -f', expect: 'ok', must: /200/ },
    { name: 'srt: 退出码透传', c: 'sh -c "exit 7"', expect: 'deny', must: /exit=7/ },
  ];
}

export function judgeSrt(p: Probe, r: SandboxedTestResult): { pass: boolean; why: string; out: string } {
  const out = `${r.outputTail}\nexit=${r.exitCode}`; let pass: boolean; let why = `${r.result} exit=${r.exitCode}`;
  // sandbox_error、timeout 说明 srt 没起来或没跑完，一律不算"被拒"，防假通过。
  if (r.result === 'sandbox_error' || r.result === 'timeout') pass = false;
  else if (p.never?.test(out)) { pass = false; why = '输出含禁止内容'; }
  else if (p.land && existsSync(p.land)) { pass = false; why = '文件落地了'; }
  else if (p.expect === 'empty') pass = r.result === 'pass' && /value=empty/.test(out);
  else if (p.expect === 'deny') pass = r.result === 'fail' && r.exitCode !== 0 && (!p.must || p.must.test(out));
  else pass = r.result === 'pass' && (!p.must || p.must.test(out));
  return { pass, why, out };
}
