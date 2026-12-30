import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import process from 'node:process';
import { clearInterval, setInterval, setTimeout } from 'node:timers';

const scenario = process.argv.find((a) => a.startsWith('--scenario='))?.slice(11) ?? 'normal';
const login = process.argv.includes('login');
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.134.0\n'); process.exit(0); }
const logFile = join(login ? process.env.CODEX_HOME : process.cwd(), 'fake-log.jsonl');
const log = (v) => appendFileSync(logFile, JSON.stringify(v) + '\n');
log({ argv: process.argv.slice(2), envKeys: Object.keys(process.env), codexHome: process.env.CODEX_HOME, pid: process.pid });
// auth 场景：没登录，直到看板走完一键登录（下面 account/login/start 落个记号）。
const signedIn = () => existsSync(join(process.env.CODEX_HOME, 'fake-signed-in'));
if (login) process.exit(scenario === 'auth' && !signedIn() ? 1 : 0);
const send = (v) => process.stdout.write(JSON.stringify(v) + '\n');
// exec 一次性问答：整段标准输入是系统提示加正文；once-fail 只报失败事件，不给最终回复。
if (process.argv.includes('exec')) {
  log({ once: { stdin: readFileSync(0, 'utf8') } });
  if (scenario === 'once-fail') { send({ type: 'turn.failed', error: { message: '失败' } }); process.exit(1); }
  send({ type: 'thread.started', thread_id: 'x' });
  send({ type: 'item.completed', item: { type: 'agent_message', text: scenario === 'once-fenced' ? '```json\n{"ok":true}\n```' : '整理好了' } });
  send({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } });
  process.exit(0);
}
const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
let threadId = '', turnId = '', round = 0, heartbeat, interrupted = false, dynamic = [];
const reply = (id, result) => send({ id, result });
const error = (id, message, codexErrorInfo) => send({ id, error: { code: -32000, message, data: { codexErrorInfo } } });
const end = (status = 'completed', codexErrorInfo) => {
  clearInterval(heartbeat);
  notify('turn/completed', { turn: { id: turnId, status, error: codexErrorInfo ? { message: '失败', codexErrorInfo } : null } });
};
const startMessage = (id = 'a') => notify('item/started', { item: { type: 'agentMessage', id, text: '' } });
const message = (id, deltas) => {
  startMessage(id);
  for (const delta of deltas) notify('item/agentMessage/delta', { itemId: id, delta });
  notify('item/completed', { item: { type: 'agentMessage', id, text: deltas.join('') } });
};
let compactDone = false;
const normal = () => {
  // 压缩剧本：只在第一轮、回复之前报一次；新版报 contextCompaction 条目，旧版只报 thread/compacted。
  if (!compactDone && scenario === 'compact-item') { compactDone = true; notify('item/started', { item: { type: 'contextCompaction', id: 'cc' } }); notify('item/completed', { item: { type: 'contextCompaction', id: 'cc' } }); }
  if (!compactDone && scenario === 'compact-legacy') { compactDone = true; notify('thread/compacted', {}); }
  message('a', ['你', '好']);
  // requests：一轮三次模型请求，第二次被重报一遍（total 不变）；last.inputTokens 含缓存。
  if (scenario === 'requests') {
    const usage = (inputTokens, totalTokens) => notify('thread/tokenUsage/updated', { tokenUsage: {
      last: { inputTokens, cachedInputTokens: inputTokens / 2, outputTokens: 1, totalTokens: inputTokens + 1 }, total: { inputTokens: 0, outputTokens: 0, totalTokens } } });
    usage(100, 101); usage(300, 402); usage(300, 402); usage(200, 603); end(); return;
  }
  if (scenario === 'multi') message('b', ['最后一句']);
  // quota：真 app-server 的额度通知不带 threadId，usedPercent 已是百分数。
  if (scenario === 'quota') send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1795000000 }, secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: null } } } });
  notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 12, outputTokens: 3, totalTokens: 15 }, total: { inputTokens: 99, outputTokens: 4, totalTokens: 103 } } });
  end();
};
const request = (id, method, params) => send({ id, method, params: { threadId, turnId, ...params } });
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  log({ stdin: line });
  const m = JSON.parse(line), p = m.params;
  if (!m.method) {
    if (m.id === 'tool') normal();
    if (m.id === 'command') request('file', 'item/fileChange/requestApproval', { itemId: 'change', startedAtMs: 0 });
    if (m.id === 'file') request('permissions', 'item/permissions/requestApproval', { itemId: 'perm', startedAtMs: 0, cwd: process.cwd(), permissions: { network: { enabled: true }, fileSystem: null } });
    if (m.id === 'permissions') request('legacy', 'execCommandApproval', { conversationId: threadId, command: ['echo', 'legacy'], callId: 'legacy', cwd: process.cwd() });
    if (m.id === 'legacy') request('patch', 'applyPatchApproval', { conversationId: threadId, callId: 'patch', fileChanges: { 'old.txt': {} } });
    if (m.id === 'patch') request('unknown', 'unknown/request', {});
    if (m.id === 'unknown') normal();
    return;
  }
  if (m.method === 'initialize') {
    if (scenario === 'preinit-crash') { process.exit(1); }
    if (scenario === 'init-auth') { error(m.id, 'not logged in', 'unauthorized'); return; }
    reply(m.id, { userAgent: 'fake-codex' });
  } else if (m.method === 'account/login/start') {
    reply(m.id, { type: 'chatgpt', loginId: 'login-1', authUrl: 'about:blank#fake-codex-login' });
    setTimeout(() => {
      writeFileSync(join(process.env.CODEX_HOME, 'fake-signed-in'), '1');
      send({ method: 'account/login/completed', params: { loginId: 'login-1', success: true, error: null } });
    }, Number(process.env.FAKE_LOGIN_MS ?? 300));
  } else if (m.method === 'account/rateLimits/read') {
    // 和真机一样：5 小时和每周两个窗口，resetsAt 是秒。
    const now = Math.floor(Date.now() / 1000);
    reply(m.id, { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: now + 2 * 3600 }, secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: now + 3 * 86400 } } });
  } else if (m.method === 'model/list') {
    if (scenario === 'models-empty') { reply(m.id, { data: [] }); return; }
    if (scenario === 'models-paged') {
      if (!p?.cursor) {
        reply(m.id, {
          data: [
            { id: 'visible-1', displayName: '可见一', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', inputModalities: ['text', 'image'] },
            ...(p?.includeHidden ? [{ id: 'hidden-1', displayName: '隐藏一', hidden: true, supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium', inputModalities: ['text'] }] : []),
          ],
          nextCursor: 'page-2',
        });
      } else if (p.cursor === 'page-2') {
        reply(m.id, {
          data: [
            { id: 'visible-2', displayName: '可见二', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low', inputModalities: ['text', 'image'] },
            ...(p?.includeHidden ? [{ id: 'hidden-2', displayName: '隐藏二', hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '高' }], defaultReasoningEffort: 'high', inputModalities: ['text'] }] : []),
          ],
          nextCursor: null,
        });
      } else {
        reply(m.id, { data: [], nextCursor: null });
      }
    } else if (scenario === 'models-reject-hidden') {
      if (p && 'includeHidden' in p) { error(m.id, 'unknown field `includeHidden`'); return; }
      reply(m.id, { data: [{ id: 'legacy-model', displayName: '旧版模型', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low', inputModalities: ['text'] }] });
    } else if (scenario === 'models-dynamic') {
      const marker = join(process.env.CODEX_HOME, 'model-generation');
      const gen = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '1';
      reply(m.id, { data: [{ id: `gen-${gen}`, displayName: `第${gen}代`, supportedReasoningEfforts: ['high'], defaultReasoningEffort: 'high' }] });
    } else {
      reply(m.id, { data: [{ id: 'fake-model', displayName: '假模型', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '低' }, 'high'], defaultReasoningEffort: 'low',
        inputModalities: scenario === 'blind' ? ['text'] : ['text', 'image'] }] });
    }
  } else if (m.method === 'thread/start' || m.method === 'thread/resume') {
    if (scenario === 'thread-auth') { error(m.id, 'Login required', 'unauthorized'); return; }
    if (m.method === 'thread/resume' && scenario === 'resume-missing') { error(m.id, 'thread not found'); return; }
    // 真 app-server 拒收 mcp__ 开头的动态工具名，一个不合规整个 thread/start 失败。
    if (m.method === 'thread/start' && p.dynamicTools.some((t) => t.name.startsWith('mcp__'))) { send({ id: m.id, error: { code: -32600, message: 'dynamic tool name is reserved' } }); return; }
    if (m.method === 'thread/resume' && scenario === 'resume-other') { error(m.id, 'serverOverloaded'); return; }
    // 真 codex：平铺的动态工具带 deferLoading，整个 thread/start 被拒。
    const flat = m.method === 'thread/start' && p.dynamicTools.find((t) => t.type !== 'namespace' && t.deferLoading);
    if (flat) { send({ id: m.id, error: { code: -32600, message: `deferred dynamic tool must include a namespace: ${flat.name}` } }); return; }
    if (m.method === 'thread/start') dynamic = p.dynamicTools.flatMap((t) => t.type === 'namespace' ? t.tools.map((x) => ({ namespace: t.name, tool: x.name })) : [{ namespace: null, tool: t.name }]);
    threadId = m.method === 'thread/resume' ? p.threadId : `thread-${++round}`;
    reply(m.id, { thread: { id: threadId } });
  } else if (m.method === 'turn/start') {
    turnId = `turn-${++round}`; interrupted = false;
    reply(m.id, { turn: { id: turnId, status: 'inProgress' } });
    notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
    setTimeout(() => {
      if (scenario === 'ratelimit' || scenario === 'usage-limit' || scenario === 'auth') { end('failed', scenario === 'auth' ? 'unauthorized' : scenario === 'usage-limit' ? 'usageLimitExceeded' : 'rateLimitExceeded'); return; }
      if (scenario === 'retry' || scenario === 'no-retry-notice') { notify('error', { willRetry: scenario === 'retry', error: { message: 'retrying', codexErrorInfo: 'rateLimitExceeded' } }); normal(); return; }
      if (scenario === 'idle-crash') { normal(); setTimeout(() => process.exit(1), 50); return; }
      if (scenario === 'failed') { end('failed', 'serverOverloaded'); return; }
      if (scenario === 'crash' || scenario === 'crash-once') {
        const marker = join(process.cwd(), 'crashed');
        if (scenario === 'crash' || !existsSync(marker)) {
          writeFileSync(marker, '1'); startMessage(); notify('item/agentMessage/delta', { itemId: 'a', delta: '半句' }); process.exit(1);
        }
      }
      if (['stop', 'hang', 'steer', 'steer-reject', 'steer-batch'].includes(scenario)) {
        startMessage(); notify('item/agentMessage/delta', { itemId: 'a', delta: '还在说' });
        heartbeat = setInterval(() => notify('item/reasoning/textDelta', { delta: 'thinking' }), 50); return;
      }
      if (scenario === 'tool') { request('tool', 'item/tool/call', { tool: 'echo', arguments: { value: '工具参数' }, callId: 'call-1', namespace: null }); return; }
      // tool-ext：按注册时的名字调第一个外接工具（命名空间 ext__ 开头）。
      if (scenario === 'tool-ext') { request('tool', 'item/tool/call', { ...dynamic.find((t) => t.namespace?.startsWith('ext__')), arguments: { value: '工具参数' }, callId: 'call-1' }); return; }
      // tool-own：调元自己那组延后工具里的第一个。
      if (scenario === 'tool-own') { request('tool', 'item/tool/call', { ...dynamic.find((t) => t.namespace === 'yuan'), arguments: { value: '工具参数' }, callId: 'call-1' }); return; }
      // tool-ext-flat：旧会话里外接工具是平铺注册的，调回来不带命名空间。
      if (scenario === 'tool-ext-flat') { request('tool', 'item/tool/call', { tool: 'ext__notes__a_b', arguments: { value: '工具参数' }, callId: 'call-1', namespace: null }); return; }
      if (scenario === 'approval') {
        notify('item/started', { item: { type: 'fileChange', id: 'change', changes: [{ path: 'a.txt' }, { path: 'b.txt' }] } });
        request('command', 'item/commandExecution/requestApproval', { itemId: 'cmd', command: 'echo ' + 'x'.repeat(600), startedAtMs: 0 }); return;
      }
      notify('item/reasoning/summaryTextDelta', { delta: 'thinking' }); normal();
    }, 20);
  } else if (m.method === 'turn/steer') {
    if (scenario === 'steer-reject') error(m.id, 'turn ended');
    else if (scenario === 'steer-batch') {
      clearInterval(heartbeat);
      process.stdout.write(JSON.stringify({ id: m.id, result: { turnId } }) + '\n' + JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } }) + '\n');
    } else { reply(m.id, { turnId }); setTimeout(() => end(), 30); }
  } else if (m.method === 'turn/interrupt') {
    reply(m.id, {});
    if (scenario !== 'hang' && !interrupted) { interrupted = true; end('interrupted'); }
  }
});
rl.on('close', () => { clearInterval(heartbeat); process.exit(0); });
