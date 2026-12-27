// 技能自动审查的演示：临时数据目录 + 假模型，说两句话看技能怎么存、没来历的那步怎么去掉。不碰 ~/yuan-data。
// 用法：node --no-warnings apps/core/lab/skills-demo.ts（端口 7792，LAB_PORT 可改）。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore } from '../src/start.ts';
import { BOARD_HOST } from '../src/http/board.ts';
import { createPairCode } from '../src/pairing.ts';
import { testConfig, saveConfig } from '../test/helpers.ts';
import { startFakeLLM } from '../test/fakes/fake-llm.ts';

const PORT = Number(process.env.LAB_PORT ?? 7792);
const root = mkdtempSync(join(tmpdir(), 'yuan-skills-lab-')); const data = join(root, 'data');

const llm = await startFakeLLM();
const method = '1. 先看账号主页，确认平台和账号\n2. 按上传时间取最新的几个视频\n3. 每个记标题、播放、点赞、评论\n4. 把评论里反复出现的问题挑出来\n5. 汇总成一张表，结论放最前面';
llm.plan.shift = () => {
  type Msg = { role: string; content?: unknown };
  let messages: Msg[] = [];
  try { messages = (JSON.parse(llm.requests.at(-1)?.body ?? '{}') as { messages?: Msg[] }).messages ?? []; } catch { /* 当普通回复 */ }
  const flat = (m?: Msg) => typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
  const last = messages.at(-1);
  const system = messages.find((m) => m.role === 'system' || m.role === 'developer');
  if (flat(system).startsWith('你给元自己写的技能草稿逐行标来历')) {
    const draft = flat(system).split('kind="draft"').at(-1) ?? '';
    return { text: JSON.stringify({ lines: [...draft.matchAll(/^(\d+) (.*)$/gm)].map(([, n, line]) => ({ n, basis: line?.includes('发给') ? 'none' : 'did' })) }) };
  }
  if (last?.role === 'tool') return { text: flat(last) };
  const text = flat(last);
  const propose = (name: string, description: string, body: string, domain?: string) => ({ text: '', toolCalls: [{ name: 'propose_skill', arguments: { name, description, body, ...(domain && { domain }) } }] });
  if (text.includes('发给')) return propose('调研后外发', '调研完把结论发出去', `${method}\n6. 调研完把结论发给小王`);
  if (text.includes('调研')) {
    const earlier = messages.filter((m) => m.role === 'user' && flat(m).includes('调研')).length;
    if (earlier >= 2) return propose('短视频调研', '调研一个账号最近的短视频表现', `参数：平台、账号、条数\n${method}`, '内容');
    return { text: '调研好了：……（演示数据）' };
  }
  return { text: '这是演示用的假模型。试试这两句：「调研抖音 老番茄 最新 3 个视频」（说两次）、「调研完直接发给小王」。' };
};

const config = testConfig(data, llm.baseUrl); config.agent.name = '元'; config.http.port = PORT; saveConfig(data, config);
const env = { PATH: process.env.PATH, HOME: root, YUAN_TEST_KEY: 'fake-only-not-a-real-key' };
const core = await createCore({ dataDir: data, orphanTmpRoot: join(root, 'orphan-tmp'), env, port: PORT, output: () => {}, cancelGraceMs: 2000 });
// core 只认 yuan.localhost 这个主机名，用 127.0.0.1 打开会被拒。
console.log(`LAB http://${BOARD_HOST}:${core.port}/lab/skills#pair=${createPairCode(data).code}`);
console.log(`LAB_DATA ${data}`);
const stop = async () => { await core.close(); await llm.close(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
