// 设计走查用的两件做完的任务：过程、交代、文档卡和网页报告都有内容。一件按现在的版式交代，一件是旧的四段小标题、中间补过一句话。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ledger } from '../../core/src/ledger/db.ts';
import { TEMPLATES_DIR } from '../../core/src/agent/hands/paths.ts';
import { Tickets } from '../../core/src/ledger/tickets.ts';
import { git } from '../../core/src/workers/worktree.ts';

type Tool = [title: string, kind: string, input: Record<string, unknown>, output?: string | { path: string; oldText: string; newText: string }, status?: 'failed'];
type Beat = string | Tool;

const REPORT = `听写引擎选 B：错字少一半，每月多花 30 元

十段真实录音各跑了三遍。B 在嘈杂环境里领先最多，安静时三家差不多。

| 引擎 | 错字率 | 出字延迟 | 每月花费 |
| --- | --- | --- | --- |
| A | 8.4% | 0.6 秒 | 0 元 |
| **B** | **4.1%** | 0.9 秒 | 30 元 |
| C | 6.7% | 2.3 秒 | 12 元 |

- [x] 三家用同一批录音，错字由脚本对着原稿数，不是人眼看
- [x] 断网时 B 会报错，不会悄悄丢字
- [ ] 没试方言，手头没有录音

> [!IMPORTANT]
> 换成 B 要你自己去开通账号，开通后把额度上限设成每月 50 元。

> [!NOTE]
> 另外发现：A 的免费额度明年 3 月到期，不换也得重新谈。

YUAN_DELIVERABLES: ["听写引擎对比.html", "测试记录.md"]`;

const NOTES = `# B 的错字率只有 A 的一半

十段录音、三家引擎、各跑三遍。嘈杂环境拉开差距，安静环境分不出高下。

> [!IMPORTANT]
> 开通 B 要你本人实名，我代办不了。

| 场景 | A | B | C |
| --- | --- | --- | --- |
| 安静房间 | 3.2% | 2.9% | 3.1% |
| 咖啡馆 | 11.0% | 4.6% | 8.2% |
| 地铁里 | 14.8% | 5.9% | 10.4% |

## 嘈杂环境是分水岭

A 把背景人声也写了进去，一段两分钟的录音多出 41 个字。B 会跳过，代价是出字慢 0.3 秒。

\`\`\`bash
# 每段跑三遍取中位数
for f in samples/*.wav; do
  ./score --engine b --runs 3 "$f"
done
\`\`\`

## 核对过的

- [x] 错字由脚本对着原稿数
- [ ] 没试方言
`;

const BODY = `<main>
  <header>
    <p class="meta">听写引擎对比 · 演示数据</p>
    <h1>听写换成 B：错字少一半，每月多花 30 元</h1>
    <p class="lead">十段真实录音各跑三遍。安静时三家差不多，一到咖啡馆和地铁，只有 B 的字还能直接用。</p>
  </header>
  <section class="figures">
    <div><b>4.1<small>%</small></b><span>B 的错字率，A 是 8.4%</span></div>
    <div><b>0.9<small>秒</small></b><span>说完到出字，比 A 慢 0.3 秒</span></div>
    <div><b>30<small>元</small></b><span>按你上月的用量算</span></div>
  </section>
  <aside class="callout" data-kind="act"><b>要你定</b>开通 B 要你本人实名。建议开通后把上限设成每月 50 元。</aside>
  <h2>嘈杂环境里差距才拉开</h2>
  <p>A 会把旁边人说的话也写进来，一段两分钟的地铁录音多出 41 个字。B 会跳过背景人声，这是它慢 0.3 秒换来的。</p>
  <div class="scroll"><table>
    <thead><tr><th>错字率</th><th class="n">A</th><th class="n pick">B</th><th class="n">C</th></tr></thead>
    <tbody>
      <tr><th>安静房间</th><td class="n">3.2%</td><td class="n pick">2.9%</td><td class="n">3.1%</td></tr>
      <tr><th>咖啡馆</th><td class="n">11.0%</td><td class="n pick">4.6%</td><td class="n">8.2%</td></tr>
      <tr><th>地铁里</th><td class="n">14.8%</td><td class="n pick">5.9%</td><td class="n">10.4%</td></tr>
    </tbody>
  </table></div>
  <h2>出字最快的是 A，C 慢得能感觉到</h2>
  <ul class="bars">
    <li><span>A</span><i style="--v:26"></i><b>0.6 秒</b></li>
    <li class="pick"><span>B</span><i style="--v:39"></i><b>0.9 秒</b></li>
    <li><span>C</span><i style="--v:100"></i><b>2.3 秒</b></li>
  </ul>
  <h2>换过去分三步</h2>
  <ol class="steps">
    <li><b>录音和打分脚本备好了</b><p>以后换引擎可以原样再跑一遍。</p></li>
    <li data-state="todo"><b>你开通 B 的账号</b><p>实名，设每月上限。</p></li>
    <li data-state="todo"><b>元切过去，旧的留一周</b><p>不顺手一句话就能切回来。</p></li>
  </ol>
  <aside class="callout"><b>你该知道</b>A 的免费额度明年 3 月到期，不换也得重新谈。</aside>
  <h2>核对过的</h2>
  <ul class="checks">
    <li>三家用同一批录音，错字由脚本对着原稿数</li>
    <li>断网时 B 会报错，不会悄悄丢字</li>
    <li data-open>没试方言，手头没有录音</li>
  </ul>
</main>`;

const FIRST = `做了什么
Claude 模型菜单支持独立刷新，不打断运行中的会话。未知具体版本的别名显示「Opus（自动）」等。Codex 设置显示实际来源、内置版本、本机版本和升级方式，新增候选 CLI 验证命令。
没做什么
Codex 现有架构无法安全热切换，未做假升级按钮。没有换装、重启、推送、合并或部署。
怎么验的
旧代码上 4 条回归测试失败，改后 198 条相关测试全部通过。用隔离看板实际点击并截图，确认新增型号可选、刷新失败保留旧列表。
要主人知道的
未使用真实账号或线上模型，不能确认新型号是否已向你的账号开放。上线后直接点 Claude 菜单的「刷新模型列表」即可核实。
YUAN_DELIVERABLES: []`;
const SECOND = `做了什么
已消除 acp.ts 的冲突点。feat/v1 新增工具清单变化检测，本单新增模型独立刷新，移开相邻的导入行后两边可以共存。
没做什么
无
怎么验的
冲突修复前补丁检查失败，修复后通过。199 条相关测试、typecheck、lint 全部通过。
要主人知道的
本分支已准备好重新合入，实际合并仍需由有权限的元执行。
YUAN_DELIVERABLES: []`;

export function seedReports(ledger: Ledger, data: string, repo: string): void {
  const { db } = ledger; const tickets = new Tickets(ledger);
  let clock = Date.now() - 5 * 3600_000; let call = 0;
  const at = (sec: number) => { clock += sec * 1000; return new Date(clock).toISOString(); };
  const event = (assignment: string, kind: string, payload: unknown, sec: number) => { db.prepare('INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,?,?,?)').run(assignment, kind, JSON.stringify(payload), at(sec)); };
  const play = (assignment: string, beats: Beat[], final: string) => {
    for (const beat of [...beats, final]) {
      if (typeof beat === 'string') { event(assignment, 'message_chunk', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: beat } }, 21); continue; }
      const [title, kind, rawInput, output, status] = beat; const toolCallId = `design-${++call}`;
      event(assignment, 'tool_call', { sessionUpdate: 'tool_call', toolCallId, title, kind, rawInput, status: 'pending' }, 34);
      event(assignment, 'tool_result', { sessionUpdate: 'tool_call_update', toolCallId, status: status ?? 'completed', content: typeof output === 'string' ? [{ type: 'content', content: { type: 'text', text: output } }] : output ? [{ type: 'diff', ...output }] : [] }, 9);
    }
    event(assignment, 'stop', { status: 'completed', reason: 'end_turn' }, 2);
  };
  const settle = (id: string) => { db.prepare("UPDATE effects SET status='done' WHERE json_extract(payload,'$.ticketId')=?").run(id); tickets.setState(id, 'ended', 'done'); };

  {
    const dir = join(data, 'workspace', '听写引擎对比'); mkdirSync(dir, { recursive: true });
    const page = readFileSync(join(TEMPLATES_DIR, 'report.html'), 'utf8').replace(/<main>[\s\S]*<\/main>/, () => BODY).replace('<title>一句话写出结论</title>', '<title>听写引擎对比</title>');
    const ticket = tickets.dispatch('design:report', { title: '听写引擎对比', goal: '比一比三家听写引擎哪个好用，嘈杂的地方也要能用，给我一个结论', taskDir: dir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
    const a = tickets.latest(ticket.id); if (!a) throw new Error('没有派次');
    db.prepare("INSERT INTO sessions(id,worker,node_id,cwd,created_at) VALUES('ses-design-report','claude-code','mac',?,?)").run(dir, at(0));
    db.prepare("UPDATE assignments SET session_id='ses-design-report',started_at=? WHERE id=?").run(at(0), a.id);
    play(a.id, [
      '先找现成的录音和原稿，没有原稿就没法数错字。',
      ['Find samples/**/*.wav', 'search', { pattern: 'samples/**/*.wav' }, 'samples/01-安静.wav\nsamples/02-咖啡馆.wav\nsamples/03-地铁.wav\n…共 10 段'],
      ['Read 原稿.txt', 'read', { file_path: '原稿.txt' }, '第一段：明天下午三点前把材料交了。\n第二段：……'],
      '查三家的价格和限额，以官网当天写的为准。',
      ['WebFetch 引擎 A 定价', 'fetch', { url: 'https://example.com/a/pricing' }, '免费额度每月 300 分钟，2027 年 3 月 31 日到期。'],
      ['WebFetch 引擎 B 定价', 'fetch', { url: 'https://example.com/b/pricing' }, '每分钟 0.05 元，按秒计费。'],
      '写打分脚本：同一段录音各跑三遍，取中位数。这样偶尔抖一下不会算进去。',
      ['Edit score.py', 'edit', { file_path: 'score.py' }, { path: 'score.py', oldText: 'runs = 1\nresult = score(engine, wav)\nprint(result)\n', newText: 'runs = 3\nresult = median(score(engine, wav) for _ in range(runs))\nprint(result)\n' }],
      ['python3 score.py --engine c samples/03-地铁.wav', 'execute', { command: 'python3 score.py --engine c samples/03-地铁.wav' }, 'TimeoutError: 引擎 C 30 秒没有返回', 'failed'],
      'C 超时了一次，加上重试再跑全部。',
      ['python3 score.py --all --retry 2', 'execute', { command: 'python3 score.py --all --retry 2' }, 'A  8.4%  0.6s\nB  4.1%  0.9s\nC  6.7%  2.3s'],
      '把结果写成一页网页，另附测试记录。',
      ['Write 听写引擎对比.html', 'edit', { file_path: '听写引擎对比.html' }],
      ['Write 测试记录.md', 'edit', { file_path: '测试记录.md' }],
    ], REPORT);
    for (const [name, body] of [['听写引擎对比.html', page], ['测试记录.md', NOTES]] as const) {
      const path = join(dir, name); writeFileSync(path, body);
      db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,?,?)').run(`file-design-${name}`, ticket.id, path, name, Buffer.byteLength(body), at(0));
    }
    db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,processed,created_at) VALUES ('design-report-done','worker','thr-main',?,?,1,?)").run(ticket.id, JSON.stringify({ outcome: 'done', task_dir: dir, deliverables_marked: true, deliverables: [join(dir, '听写引擎对比.html'), join(dir, '测试记录.md')] }), at(0));
    db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(at(1), a.id);
    settle(ticket.id);
  }
  {
    const base = git(repo, ['rev-parse', 'HEAD']).trim(); const dir = join(data, 'worktrees', 'design-models');
    git(repo, ['worktree', 'add', '-b', 'yuan/design-models', dir, base]);
    mkdirSync(join(dir, 'src')); writeFileSync(join(dir, 'src/models.ts'), "export const refresh = () => probe('claude');\n");
    git(dir, ['add', '.']); git(dir, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '-m', 'feat: 型号独立刷新']);
    const goal = '把模型列表刷新与 CLI 升级分开，解决 Claude、Codex 已更新而元里看不到或误标型号的问题。Claude：在实际模型菜单提供单独刷新，向元实际使用的 Claude Code CLI 做独立探测，不重启 core、不碰正在运行的会话；保留合理的缓存失效、并发和失败表现。Codex：设置显示元实际使用的来源与版本，区分内置与本机安装版本；内置版无法提供所需型号时明确指向内置版更新。只交任务分支，不合并、不推送、不部署。';
    const ticket = tickets.dispatch('design:models', { title: '模型列表热刷新与 Codex 版本切换', goal, repo, worker: 'codex', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    const a = tickets.latest(ticket.id); if (!a) throw new Error('没有派次');
    db.prepare("INSERT INTO sessions(id,worker,node_id,cwd,branch,baseline,created_at) VALUES('ses-design-models','codex','mac',?,'yuan/design-models',?,?)").run(dir, base, at(0));
    db.prepare("UPDATE assignments SET session_id='ses-design-models',started_at=? WHERE id=?").run(at(0), a.id);
    play(a.id, [
      '我会先核对元实际怎么找 CLI、缓存模型和启动任务，再用假 CLI 验证刷新与切换。界面在隔离看板里点验，不连接正在运行的元。',
      ["ls scripts; sed -n '368,379p;403,411p' apps/core/src/start.ts", 'execute', { command: ['/bin/zsh', '-lc', "ls scripts; sed -n '368,379p;403,411p' apps/core/src/start.ts"] }, 'build.sh\nhooks.sh\n  brains: base => ({ claude: new ClaudeCodeBrain(base) }),'],
      ['Read start.ts', 'read', { path: 'apps/core/src/start.ts' }], ['Search modelCache', 'search', { query: 'modelCache' }, 'apps/core/src/agent/brain/claude.ts:41'],
      '查到两处会影响结果。Claude 的进程探测已经独立，但成功后会一直复用旧列表，直连对话还另存了一份。',
      ['du -sh node_modules/.pnpm/@openai*', 'execute', { command: 'du -sh node_modules/.pnpm/@openai*' }, '148M'],
      'Claude 刷新现在会把新列表同步给设置、直连对话和派工。测试会让假 Claude 保持输出，再检查刷新前后进程号是否相同。',
      ['Edit models.ts', 'edit', { path: 'src/models.ts' }, { path: 'src/models.ts', oldText: "export const refresh = () => cached('claude');\n", newText: "export const refresh = () => probe('claude');\n" }],
      '四条回归测试在旧代码上都失败了，改后 198 条相关测试通过。',
      ['View Image ego-browser-shot-318490.png', 'read', { path: '/tmp/ego-browser-shot-318490.png' }],
      '点验时看到「已刷新」会一直留在菜单里，我把它改成三秒后消失，并重新构建、点验和看了截图。',
      ['git diff --check && git add apps/core apps/web', 'execute', { command: 'git diff --check && git add apps/core apps/web' }],
    ], FIRST);
    db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(at(1), a.id);
    const said = at(600);
    db.prepare("INSERT INTO steers (id,ticket_id,source,text,status,assignment_id,created_at,adopted_at,op_id) VALUES ('steer-design-1',?,'card','合进来','adopted',?,?,?,'steer:design-1')").run(ticket.id, a.id, said, said);
    const again = `${a.id}-2`;
    db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status,started_at) VALUES (?,?,'ses-design-models','codex','mac','running',?)").run(again, ticket.id, at(5));
    play(again, [
      '我先查提交记录、工作区和 `acp.ts` 两边的差异。原授权仍禁止合并，我会在本单分支上找出能单独提交的冲突修复，不动 `feat/v1`。',
      ['git diff -U1 HEAD...feat/v1 -- apps/core/src/agent/brain/acp.ts | git apply --check', 'execute', { command: 'git diff -U1 HEAD...feat/v1 -- apps/core/src/agent/brain/acp.ts | git apply --check' }, 'error: patch failed: apps/core/src/agent/brain/acp.ts:3', 'failed'],
      '确认冲突只在相邻的导入行。',
      ['Edit acp.ts', 'edit', { path: 'apps/core/src/agent/brain/acp.ts' }, { path: 'apps/core/src/agent/brain/acp.ts', oldText: "import { toolNames } from './tools.ts';\nimport { probe } from './probe.ts';\n", newText: "import { ClaudeModels } from './models.ts';\nimport { toolNames } from './tools.ts';\nimport { probe } from './probe.ts';\n" }],
      ['pnpm vitest run acp models', 'execute', { command: 'pnpm vitest run acp models' }, ' Test Files  12 passed (12)\n      Tests  199 passed (199)'],
    ], SECOND);
    db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(at(1), again);
    settle(ticket.id);
  }
}
