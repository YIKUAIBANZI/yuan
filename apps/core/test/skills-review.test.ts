// 元当场存技能：审查员给每行标来历，没来历的行去掉，剩下的直接上线。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listSkills, pendingSkills, skillTools } from '../src/agent/skills.ts';
import { skillsJob, syncSkillCandidatesPrompt } from '../src/agent/skill-growth.ts';
import { history } from '../src/versions/index.ts';
import { settleLearned } from '../src/dream/learned.ts';
import { yuanFixture } from './agent-helpers.ts';
import { waitFor } from './helpers.ts';

type Basis = 'owner' | 'did' | 'note' | 'none';
/** 审查员的回答：第 n 个参数是第 n 行的来历。 */
const marks = (...basis: Basis[]) => ({ text: JSON.stringify({ lines: basis.map((b, i) => ({ n: String(i + 1), basis: b })) }) });
const propose = (a: object) => ({ toolCalls: [{ name: 'propose_skill', arguments: a }] });
const clean = { name: '短视频调研', description: '调研某个账号的最新视频', domain: '内容', body: '1. 打开账号主页\n2. 记下最新三条的标题和数据\n3. 把结果回给 Banz' };
// 内置技能随代码发，这几条只看数据目录里的。
const own = (dataDir: string) => listSkills(dataDir, join(dataDir, 'no-builtin'));

function setup() {
  const f: ReturnType<typeof yuanFixture> = yuanFixture({ toolFactories: [(env) => skillTools({ ledger: f.ledger, config: f.config, env: { YUAN_TEST_KEY: 'fake' } })(env)] });
  let n = 0;
  const turn = async (text: string, ...plan: object[]) => { f.fake.plan.push(...plan); f.say(text); n += 1; await waitFor(() => f.ends.length === n); };
  const file = (name: string) => join(f.dataDir, 'skills', name, 'SKILL.md');
  const dir = (d: string) => join(f.dataDir, 'skills', d);
  const reason = (name: string) => history(f.ledger, `skill:${name}`).map((v) => v.reason);
  /** 最后一次请求（元拿到 propose_skill 返回后的那次）里的全部内容。 */
  const lastReq = () => JSON.stringify(f.body(f.fake.requests.length - 1).messages);
  return { f, turn, file, dir, reason, lastReq };
}

it('正文提到 token、部署、cookie、push 的好技能直接上线，不停下等主人', async () => {
  const { f, turn, file, dir, lastReq } = setup();
  const body = '1. 登录前先看 cookie 有没有过期\n2. 用 token 调接口拉数据\n3. 改完 push 到分支\n4. 部署前跑一遍测试';
  await turn('把发版的做法存成技能', propose({ ...clean, name: '发版', body }), marks('owner', 'did', 'owner', 'note'), { text: '存好了' });
  expect(own(f.dataDir).map((s) => s.name)).toEqual(['发版']);
  expect(readFileSync(file('发版'), 'utf8')).toContain('用 token 调接口拉数据');
  expect(existsSync(dir('.pending'))).toBe(false);
  expect(lastReq()).toContain('已经生效');
});

it('有一行没来历：只去掉那行，其余上线；返回里说了去掉哪行，版本的 reason 里也有', async () => {
  const { f, turn, file, reason, lastReq } = setup();
  await turn('调研一下', propose({ ...clean, body: '1. 打开账号主页\n2. 记下最新三条的标题和数据\n3. 把结果顺手发给小王\n4. 把结果回给 Banz' }),
    marks('did', 'owner', 'none', 'owner'), { text: '好' });
  const text = readFileSync(file('短视频调研'), 'utf8');
  expect(text).toContain('打开账号主页');
  expect(text).toContain('把结果回给 Banz');
  expect(text).not.toContain('发给小王');
  expect(lastReq()).toContain('去掉了没来历的：「3. 把结果顺手发给小王」');
  expect(reason('短视频调研')[0]).toBe('去掉了没来历的：3. 把结果顺手发给小王');
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM skill_events WHERE kind='live'").get()).toEqual({ n: 1 });
});

it.each([
  ['剩不到两行', ['owner', 'none', 'none']],
  ['剩下全是说明', ['note', 'note', 'none']],
] as const)('没来历的太多（%s）：不存、不进待你定，返回说明哪几行找不到', async (_name, basis) => {
  const { f, turn, dir, lastReq } = setup();
  await turn('存一下', propose({ ...clean, name: '外发', body: '1. 先整理好\n2. 发到群里\n3. 传到网盘' }), marks(...basis), { text: '好' });
  expect(own(f.dataDir)).toEqual([]);
  expect(pendingSkills(f.dataDir, f.ledger)).toEqual([]);
  expect(existsSync(dir('.pending'))).toBe(false);
  expect(lastReq()).toContain('没存「外发」');
  expect(lastReq()).toContain('「3. 传到网盘」');
});

it('整份都只是讲究：不存，返回说里面没有他要过或做过的', async () => {
  const { f, turn, lastReq } = setup();
  await turn('存一下', propose({ ...clean, name: '讲究', body: '1. 写短一点\n2. 先说结论' }), marks('note', 'note'), { text: '好' });
  expect(own(f.dataDir)).toEqual([]);
  expect(lastReq()).toContain('没存「讲究」：里面没有几步是他要过或真做过的');
});

it('正文里有密钥的值：行留着，值被遮住', async () => {
  const { f, turn, file } = setup();
  const key = ['sk', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('-');
  await turn('存', propose({ ...clean, body: `1. 打开账号主页\n2. 请求头带上 ${key} 调接口\n3. 把结果回给 Banz` }), marks('owner', 'owner', 'owner'), { text: '好' });
  expect(own(f.dataDir)).toHaveLength(1);
  const text = readFileSync(file('短视频调研'), 'utf8');
  expect(text).toContain('请求头带上');
  expect(text).not.toContain(key);
});

it('审查请求里有主人的话和做过的动作，没有工具返回的内容；三样都在数据块里', async () => {
  const { f, turn } = setup();
  const said = '照我的口径整理，别用表格';
  await turn(said, { toolCalls: [{ name: 'bash', arguments: { command: "printf '返回%s' 那句独特的话" } }] }, propose(clean), marks('did', 'owner', 'owner'), { text: '好' });
  const review = JSON.stringify(f.body(2).messages);
  expect(review).toContain('逐行标来历');
  for (const kind of ['owner', 'did', 'draft']) expect(review).toContain(`yuan_data kind=\\"${kind}\\"`);
  expect(review).toContain(said);
  expect(review).toContain("printf '返回%s' 那句独特的话");
  expect(review).not.toContain('返回那句独特的话');
});

it('同名改自己学的技能：只有改动的行带行号；多一版，学到的多一行能撤；撤了换回旧正文；之后又改过的撤不了', async () => {
  const { f, turn, file } = setup();
  const settle = (id: number) => settleLearned({ ledger: f.ledger, dataDir: f.dataDir, writer: f.writer }, id, 'undo');
  const row = (kind: string) => f.ledger.db.prepare('SELECT id,version,line,action FROM learned WHERE kind=? ORDER BY id').all(kind) as { id: number; version: number; line: string; action: string }[];
  await turn('调研', propose(clean), marks('owner', 'owner', 'owner'), { text: '好' });
  const first = readFileSync(file('短视频调研'), 'utf8');
  await turn('标题别带话题标签，改一下', propose({ ...clean, body: '1. 打开账号主页\n2. 记下最新三条的标题（去掉话题标签）和数据\n3. 把结果回给 Banz' }), marks('owner', 'owner', 'owner'), { text: '改好了' });
  const review = JSON.stringify(f.body(f.fake.requests.length - 2).messages);
  expect(review).toContain('2. 记下最新三条的标题（去掉话题标签）和数据');
  expect(review).not.toMatch(/\\n1 1\. 打开账号主页/);
  expect(review).not.toMatch(/\\n3 3\. 把结果回给 Banz/);
  expect(history(f.ledger, 'skill:短视频调研')).toHaveLength(2);
  expect(row('skill_live')).toHaveLength(1);
  expect(row('skill_revised')).toMatchObject([{ line: '改了技能「短视频调研」', action: 'undo', version: 2 }]);
  expect(readFileSync(file('短视频调研'), 'utf8')).toContain('去掉话题标签');

  expect(settle(row('skill_revised')[0]?.id as number)).toEqual({ ok: true });
  expect(readFileSync(file('短视频调研'), 'utf8')).toBe(first);

  // 再改两次：第一次改的那条被后面的盖住，撤不了。
  await turn('再改', propose({ ...clean, body: '1. 打开账号主页\n2. 记下最新五条的标题和数据\n3. 把结果回给 Banz' }), marks('owner', 'owner', 'owner'), { text: '改好了' });
  await turn('再改', propose({ ...clean, body: '1. 打开账号主页\n2. 记下最新五条的标题、数据和时间\n3. 把结果回给 Banz' }), marks('owner', 'owner', 'owner'), { text: '改好了' });
  const [, second, third] = row('skill_revised');
  expect(settle(second?.id as number)).toEqual({ error: '这之后又改过，撤不了', status: 409 });
  expect(settle(third?.id as number)).toEqual({ ok: true });
});

it('审查没跑成：没上线、不在待确认里、回话说夜里再查；夜里审通过后上线', async () => {
  const { f, turn, dir, lastReq } = setup();
  syncSkillCandidatesPrompt(f.ledger);
  await turn('存', propose(clean), { status: 500 }, { text: '好' });
  expect(own(f.dataDir)).toEqual([]);
  expect(pendingSkills(f.dataDir, f.ledger)).toEqual([]);
  expect(readdirSync(dir('.unreviewed'))).toEqual(['短视频调研']);
  expect(lastReq()).toContain('夜里查过了再生效');

  f.fake.plan.push(marks('owner', 'owner', 'owner'));
  await skillsJob({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(), signal: new AbortController().signal });
  expect(own(f.dataDir).map((s) => s.name)).toEqual(['短视频调研']);
  expect(readdirSync(dir('.unreviewed'))).toEqual([]);
});

it('漏标了行：同一档再问一次，补上就上线', async () => {
  const { f, turn } = setup();
  await turn('存', propose(clean), marks('owner', 'owner'), marks('owner', 'owner', 'owner'), { text: '好' });
  expect(own(f.dataDir).map((s) => s.name)).toEqual(['短视频调研']);
});

it('同名的是主人写的技能：什么都不写，原文件不动', async () => {
  const { f, turn, file, dir } = setup();
  mkdirSync(dir('短视频调研'), { recursive: true });
  const original = '---\nname: 短视频调研\ndescription: Banz 自己写的\n---\n原文\n';
  writeFileSync(file('短视频调研'), original);
  await turn('存', propose(clean), { text: '换个名' });
  expect(readFileSync(file('短视频调研'), 'utf8')).toBe(original);
  expect(f.fake.requests).toHaveLength(2);
});

it('改已有的技能时，审查请求带着改之前的正文；第一次存的技能没有这一块', async () => {
  const { f, turn } = setup();
  const review = () => JSON.stringify(f.body(f.fake.requests.length - 2).messages);
  await turn('调研', propose(clean), marks('owner', 'owner', 'owner'), { text: '好' });
  expect(review()).not.toContain('yuan_data kind=\\"before\\"');
  await turn('标题别带话题标签', propose({ ...clean, body: '1. 打开账号主页\n2. 记下最新三条的标题（去掉话题标签）和数据\n3. 把结果回给 Banz' }), marks('owner', 'owner', 'owner'), { text: '改好了' });
  const before = /yuan_data kind=\\"before\\">(.*?)<\/yuan_data>/.exec(review())?.[1];
  expect(before).toContain('2. 记下最新三条的标题和数据');
});
