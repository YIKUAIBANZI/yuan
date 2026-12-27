// 评测台额度判定用的假 claude：每回合按控制文件里「cwd 含哪个键」选一种出法，形状照真 CLI 推断的写。
// argv：<ctl.json>；ctl 形如 { "/t2/": "all", "*": "ok" }，没有键对上就用 "*"，再没有就 ok。
// 出法：event / assistant / assistantBody / result 各出一种额度形状；all 三种都出；
//   chatty 正常回复里提到 rate limit，otherError 是不带额度文案的出错，resultError 是不带额度文案的 is_error，ok 正常做完。
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [ctlFile] = process.argv.slice(2);
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const LIMIT = "You've hit your limit · resets 3am (Asia/Shanghai)";
const USAGE = { input_tokens: 10, output_tokens: 5 };
const say = (text, extra = {}) => send({ type: 'assistant', ...extra, message: { content: [{ type: 'text', text }] } });
const done = (result, extra = {}) => send({ type: 'result', subtype: 'success', result, usage: USAGE, ...extra });

function work() {
  if (!existsSync('calc.mjs')) return;
  appendFileSync('calc.mjs', 'export const subtract = (a, b) => a - b;\n');
  execFileSync('sh', ['-c', 'git add -A && git -c user.name=f -c user.email=f@x.invalid commit -qm sub'], { stdio: 'ignore' });
}

function turn() {
  const ctl = JSON.parse(readFileSync(ctlFile, 'utf8'));
  const key = Object.keys(ctl).find((k) => k !== '*' && process.cwd().includes(k));
  const shape = ctl[key ?? '*'] ?? 'ok';
  if (shape === 'event' || shape === 'all') send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } });
  if (shape === 'assistant' || shape === 'all') say(LIMIT, { error: 'rate_limit' });
  if (shape === 'assistantBody') say("You've reached your usage limit, resets at 3am", { error: 'billing_error' });
  if (shape === 'result' || shape === 'all') done(LIMIT, { is_error: true, usage: { input_tokens: 0, output_tokens: 0 } });
  if (shape === 'chatty') { say('这个接口有 rate limit，limit 是每分钟 60 次，我加了重试。'); done('这个接口有 rate limit，limit 是每分钟 60 次，我加了重试。'); }
  if (shape === 'otherError') { say('出了点问题', { error: 'server_error' }); done('出了点问题'); }
  if (shape === 'resultError') done('Execution error', { is_error: true });
  if (shape === 'ok') { work(); say('加好了。'); done('加好了。'); }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  else if (m.type === 'user') turn();
}).on('close', () => process.exit(0));
