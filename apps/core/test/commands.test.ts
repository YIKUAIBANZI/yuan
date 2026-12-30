import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectTrigger,
  fuzzyScore,
  parseCommandInput,
  type CommandsResponse,
  type MessageEntity,
} from '@yuan/shared';
import type { BrainModel, BrainProvider, BrainTurnInput } from '../src/agent/brain/types.ts';
import { zeroUsage } from '../src/agent/brain/types.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { insertBot } from '../src/bots/store.ts';
import { createGateway } from '../src/channels/gateway.ts';
import type { ChannelManager } from '../src/channels/manager.ts';
import { dispatchMessage, type CommandDispatchDeps } from '../src/commands/dispatch.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { Ledger } from '../src/ledger/db.ts';
import { readArchive } from '../src/memory/archive.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { getSetting } from '../src/settings/store.ts';
import { providerWorkers } from '../src/workers/registry.ts';
import { boardClient, connectProviders, testConfig, testLive, testWorkers } from './helpers.ts';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'yuan-cmd-')); dirs.push(d); return d; };

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeBrain(o: {
  id: string;
  models: BrainModel[];
  acpCommands?: { name: string; description: string; hint?: string }[];
  onTurn?: (input: BrainTurnInput) => Promise<string> | string;
}): BrainProvider & { turns: BrainTurnInput[]; steers: string[]; take: () => void } {
  const turns: BrainTurnInput[] = [];
  const steers: string[] = [];
  const queued: (() => void)[] = [];
  return {
    id: o.id,
    turns,
    steers,
    /** 排着的插话进模型。 */
    take: () => { for (const run of queued.splice(0)) run(); },
    detect: async () => ({ ok: true }),
    health: async () => ({ ok: true }),
    listModels: async () => o.models,
    availableCommands: () => o.acpCommands ?? [],
    close: async () => {},
    startTurn(input) {
      turns.push(input);
      const done = (async () => {
        const reply = await (o.onTurn?.(input) ?? '收到');
        input.onEvent({ type: 'message_start', role: 'assistant' });
        input.onEvent({ type: 'text', delta: reply });
        input.onEvent({ type: 'message_end' });
        return {
          status: 'finished' as const,
          text: reply,
          lastText: reply,
          stopReason: 'end_turn',
          usage: zeroUsage(),
          errorStatus: null,
          retry: false,
        };
      })();
      return {
        steer: (id, text) => { steers.push(text); queued.push(() => input.onEvent({ type: 'message_end', steerId: id })); },
        abort: () => {},
        done,
      };
    },
  };
}

describe('shared command grammar & fuzzy matching', () => {
  const catalog: CommandsResponse = {
    commands: [
      { name: 'pulse', label: '主动开关', description: '开关主动模式', kind: 'action', options: [{ value: 'on' }, { value: 'off' }] },
      { name: 'potato', label: 'potato', description: '土豆姐技能', kind: 'skill' },
      { name: 'usage', label: 'usage', description: '用量查询', kind: 'acp', source: 'antigravity' },
    ],
    participants: [
      { id: '编辑部', label: '编辑部', kind: 'bot', description: '写文章', models: [] },
      {
        id: 'antigravity',
        label: 'Antigravity',
        kind: 'worker',
        description: 'Antigravity',
        models: [
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] },
          { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', efforts: ['low', 'high'] },
        ],
      },
    ],
  };

  it('模糊匹配支持缩写与相邻换位容错（neno → gemini-4-neon）', () => {
    expect(fuzzyScore('ag', 'antigravity')).not.toBeNull();
    const exactScore = fuzzyScore('neon', 'gemini-4-neon') ?? -1;
    const typoScore = fuzzyScore('neno', 'gemini-4-neon') ?? -1;
    expect(typoScore).toBeGreaterThan(0);
    expect(exactScore).toBeGreaterThan(typoScore);
    expect(fuzzyScore('xyz', 'gemini-4-neon')).toBeNull();
  });

  it('Trigger Character 正确识别槽位，且不误伤路径与邮箱', () => {
    expect(detectTrigger('/pul', 4, catalog)).toEqual({ kind: 'command', start: 0, end: 4, query: 'pul' });
    expect(detectTrigger('/pulse o', 8, catalog)).toEqual({ kind: 'command_arg', start: 7, end: 8, command: 'pulse', query: 'o' });
    expect(detectTrigger('/Users/me', 9, catalog)).toBeNull();
    expect(detectTrigger('hello a@b.com', 13, catalog)).toBeNull();
    expect(detectTrigger('@anti', 5, catalog)).toEqual({ kind: 'participant', start: 0, end: 5, query: 'anti' });
    expect(detectTrigger('@antigravity ', 13, catalog)).toEqual({ kind: 'model', start: 13, end: 13, target: 'antigravity', query: '' });
    expect(detectTrigger('@antigravity neno', 17, catalog)).toEqual({ kind: 'model', start: 13, end: 17, target: 'antigravity', query: 'neno' });
    expect(detectTrigger('@antigravity gemini-4-neon h', 28, catalog)).toEqual({ kind: 'effort', start: 27, end: 28, target: 'antigravity', model: 'gemini-4-neon', query: 'h' });
    // 中文正文直接开始时退出模型槽位，不打扰输入
    expect(detectTrigger('@antigravity 帮我修一下', 18, catalog)).toBeNull();
  });

  it('中文句中触发、跳过代码并准确抽取多个实体', () => {
    for (const text of ['阿斯顿@实打实的', '你派@', '（@antigravity']) expect(detectTrigger(text, text.length, catalog)?.kind).toBe('participant');
    for (const text of ['foo@bar.com', '`@antigravity', '```\n@antigravity']) expect(detectTrigger(text, text.length, catalog)).toBeNull();
    const text = '让 @antigravity gemini-4-neon high 改代码，再让 @编辑部写公告';
    const entities = parseCommandInput(text, catalog).directives.map(d => d.entity);
    expect(entities).toHaveLength(2);
    expect(entities.map(e => text.slice(e.offset, e.offset + e.length))).toEqual(['@antigravity gemini-4-neon high', '@编辑部']);
    expect(entities[0]).toMatchObject({ model: 'gemini-4-neon', effort: 'high' });
    expect(parseCommandInput('代码 `@编辑部` 和 ```\n@编辑部\n```', catalog).directives).toHaveLength(0);
  });

  it('空白参与者名称和技能名称不会匹配任意标记', () => {
    const empty: CommandsResponse = {
      commands: [{ name: ' ', label: '', description: '', kind: 'skill' }],
      participants: [{ id: 'worker', label: '', kind: 'bot', description: '', models: [] }, { id: 'other', label: '  ', kind: 'bot', description: '', models: [] }],
    };
    expect(parseCommandInput('你派@不存在 和 / ', empty).directives).toEqual([]);
  });

  it('词法解析同时支持默认模型、显式模型/档位、拼写错误保留校验与 /skill 组合', () => {
    const def = parseCommandInput('@antigravity 帮我修 bug', catalog);
    expect(def.directives).toHaveLength(1);
    const d0 = def.directives[0];
    expect(d0).toMatchObject({ kind: 'mention', target: 'antigravity', targetKind: 'worker' });
    expect(d0 && 'model' in d0).toBe(false);
    expect(def.body).toBe('帮我修 bug');

    const typo = parseCommandInput('@antigravity neno high 修一下登录', catalog);
    expect(typo.directives[0]).toMatchObject({ kind: 'mention', target: 'antigravity', model: 'neno', effort: 'high' });
    expect(typo.body).toBe('修一下登录');

    const combo = parseCommandInput('/potato @antigravity gemini-4-neon high 写周报', catalog);
    expect(combo.directives).toHaveLength(2);
    expect(combo.directives[0]).toMatchObject({ kind: 'skill', name: 'potato' });
    expect(combo.directives[1]).toMatchObject({ kind: 'mention', target: 'antigravity', model: 'gemini-4-neon', effort: 'high' });
    expect(combo.body).toBe('写周报');

    const pathMsg = parseCommandInput('/Users/me/foo.ts 看这个文件', catalog);
    expect(pathMsg.directives).toHaveLength(0);
    expect(pathMsg.body).toBe('/Users/me/foo.ts 看这个文件');
  });
});

describe('core command discovery & deterministic dispatch', () => {
  async function setup(onTurn?: (input: BrainTurnInput) => Promise<string> | string) {
    const dataDir = mk();
    vi.stubEnv('HOME', dataDir);
    const config = testConfig(dataDir, 'http://127.0.0.1:9');
    const ledger = new Ledger(dataDir);
    const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: config.timezone });
    const hub = new StreamHub();
    const agBrain = fakeBrain({
      id: 'antigravity',
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
      acpCommands: [{ name: 'usage', description: '查询额度', hint: '' }],
      ...(onTurn && { onTurn }),
    });
    const workers = testWorkers({
      antigravity: { adapter: 'acp', agent: 'antigravity', executable: 'agy' },
      backup: { adapter: 'acp', agent: 'claude', executable: 'claude' },
    });
    const wakeEffects = vi.fn();
    const taskUpdated = vi.fn();
    const yuan = new Yuan({
      dataDir, config, ledger, writer, env: { HOME: dataDir }, workers,
      brains: { antigravity: agBrain },
      modelKeys: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      emit: (e) => hub.publish(e),
      wakeEffects, taskUpdated,
      voiceModel: null, ackJudge: null,
    });
    connectProviders(ledger.db, ['antigravity']);
    yuan.chain.setChain(['antigravity']);
    // 预热模型目录缓存（不阻塞生产路径，测试里先载入以便校验）
    await yuan.catalogs.load('antigravity');

    // 放一个自定义技能
    mkdirSync(join(dataDir, 'skills', 'potato'), { recursive: true });
    writeFileSync(join(dataDir, 'skills', 'potato', 'SKILL.md'), '---\nname: potato\ndescription: 土豆姐口吻改写\n---\n用简短幽默的口吻回答。\n');

    // 放一个在岗专岗 bot
    insertBot(ledger.db, { name: '文案官', role: '负责润色产品文案。', skills: ['potato'], at: new Date().toISOString() });

    const live = testLive(config);
    const app = createHttpApp({
      dataDir, config, ledger, writer, yuan, hub, port: () => 7788, wakeEffects,
      commands: { live, taskUpdated },
    });
    const client = await boardClient(dataDir, 7788, (url, init) => app.request(url, init));
    cleanups.push(async () => { await yuan.close(); ledger.close(); });
    return { dataDir, config, ledger, writer, hub, yuan, agBrain, workers, live, wakeEffects, taskUpdated, client };
  }

  it('GET /api/commands 返回控制面命令、自定义技能、ACP 命令、bot 和带模型档位的 worker', async () => {
    const { client } = await setup();
    const res = await client('/api/commands');
    expect(res.status).toBe(200);
    const body = await res.json() as CommandsResponse;
    expect(body.commands.some((c) => c.name === 'pulse' && c.kind === 'action')).toBe(true);
    expect(body.commands.some((c) => c.name === 'potato' && c.kind === 'skill')).toBe(true);
    expect(body.commands.some((c) => c.name === 'usage' && c.kind === 'acp')).toBe(true);
    expect(body.participants.some((p) => p.id === '文案官' && p.kind === 'bot')).toBe(true);
    const ag = body.participants.find((p) => p.id === 'antigravity');
    expect(ag?.kind).toBe('worker');
    expect(ag?.models).toEqual([{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }]);
  });

  it('带引用和附件的消息保留正文实体偏移', async () => {
    const { client, yuan } = await setup();
    const text = '> @文案官 之前说过\n请 @文案官 写公告';
    const offset = text.lastIndexOf('@文案官');
    const entity: MessageEntity = { type: 'mention', offset, length: 4, target: '文案官', target_kind: 'bot' };
    const response = await client('/api/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, entities: [entity], files: [{ name: 'note.txt', data: 'eA==' }] }),
    });
    expect(response.status).toBe(202);
    await yuan.settled();
    const history = await (await client('/api/messages')).json() as { messages: { type: string; text: string; entities?: MessageEntity[] }[] };
    const message = history.messages.find(m => m.type === 'user_message');
    expect(message?.text).toBe(text);
    expect(message?.entities).toEqual([entity]);
  });

  it('API 工人用模型名或自定义显示名介绍，结构化 @ 指派仍用内部标识', async () => {
    const { client, ledger, yuan, workers } = await setup(async input => {
      const dispatch = input.tools.find(t => t.name === 'dispatch_task');
      // 故意传错工人，看 @ 点名的内部标识被钉死。
      if (dispatch) await dispatch.execute('api', { title: '总结进展', goal: '总结进展', worker: 'backup' });
      return '收到';
    });
    const base = { api: 'openai-completions', url: 'http://127.0.0.1:9/v1', full_url: false, max_tokens: 4000 } as const;
    const glm = await yuan.models.add({ ...base, model: '~z-ai/glm-latest', label: '' }, 'fake');
    const qwen = await yuan.models.add({ ...base, model: 'qwen4-max', label: '通义 Qwen4 Max' }, 'fake');
    const ids = [glm.id, qwen.id];
    Object.assign(workers.workers, providerWorkers(ids, ids, workers.claude));

    const res = await client('/api/commands');
    expect(res.status).toBe(200);
    const body = await res.json() as CommandsResponse;
    expect(body.participants.filter(p => ids.some(id => id === p.id))).toEqual([
      { id: glm.id, label: glm.id, kind: 'worker', description: `子 agent · ${glm.model}`, default_model: glm.id, models: [{ id: glm.id, label: glm.model, efforts: [] }] },
      { id: qwen.id, label: qwen.id, kind: 'worker', description: `子 agent · ${qwen.label}`, default_model: qwen.id, models: [{ id: qwen.id, label: qwen.label, efforts: [] }] },
    ]);

    const mention = `@${qwen.id} ${qwen.id}`;
    const entities: MessageEntity[] = [{ type: 'mention', offset: 0, length: mention.length, target: qwen.id, target_kind: 'worker', model: qwen.id }];
    const sent = await client('/api/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `${mention} 总结进展`, entities }),
    });
    expect(sent.status).toBe(202);
    await yuan.settled();
    expect(ledger.db.prepare('SELECT worker FROM assignments').get()).toEqual({ worker: qwen.id });
    const ticket = ledger.db.prepare('SELECT mandate FROM tickets').get() as { mandate: string };
    expect(JSON.parse(ticket.mandate)).toMatchObject({ model: qwen.id });
  });

  it('In-chat Command（/pulse off）短路执行并走 answerByCode 回执，不消耗大模型轮次', async () => {
    const { client, ledger, agBrain, dataDir, config } = await setup();
    const res = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/pulse off' }),
    });
    expect(res.status).toBe(202);
    expect(getSetting(ledger, 'pulse')).toBe(false);
    expect(agBrain.turns).toHaveLength(0);
    const events = readArchive(dataDir, config.agent.device_id);
    const reply = events.find((e) => e.type === 'assistant_message');
    expect(reply?.text).toContain('关闭主动模式');
  });

  it('User-Controlled Prompt（/potato）确定性注入 SKILL.md 并写入 skill_events', async () => {
    const { client, agBrain, ledger, yuan } = await setup();
    const entities: MessageEntity[] = [{ type: 'skill', offset: 0, length: 7, name: 'potato' }];
    const res = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/potato 帮我改写这句话', entities }),
    });
    expect(res.status).toBe(202);
    await yuan.settled();
    expect(yuan.failureText).toBeUndefined();
    expect(agBrain.turns).toHaveLength(1);
    const firstTurn = agBrain.turns[0];
    const pendingText = (firstTurn?.pending ?? []).map((m) => m.text).join('\n');
    expect(pendingText).toContain('主人显式调用了技能「potato」');
    expect(pendingText).toContain('用简短幽默的口吻回答。');
    const skillRows = ledger.db.prepare("SELECT name, kind, reasons FROM skill_events WHERE name='potato'").all() as { name: string; kind: string; reasons: string }[];
    expect(skillRows).toHaveLength(1);
    expect(skillRows[0]?.kind).toBe('used');
    expect(JSON.parse(skillRows[0]?.reasons ?? '[]')).toContain('explicit_slash');
  });

  it('@worker 非法模型/档位立刻报错不回退；合法指派保留上下文交由元补全背景，且 dispatch_task 代码级钉死 worker/model/effort/skills', async () => {
    const { client, ledger, agBrain, yuan, wakeEffects } = await setup(async (input) => {
      const dispatch = input.tools.find((t) => t.name === 'dispatch_task');
      if (dispatch && input.pending.some((m) => m.text.includes('你派@ 去修这个'))) {
        // 故意传错 worker 且不传 model/effort/skills，验证工具层代码级强制钉死主人通过 @ 指定的参数。
        await dispatch.execute('call-1', {
          title: '修复 @ 列表自定义模型显示名',
          goal: '结合前文背景，把 @ 列表里 api-xxxx 改成显示模型名',
          worker: 'backup',
        });
      }
      return '已带完整背景派给 antigravity';
    });

    // 非法模型（拼写错误 neno）→ 400 + 纠错建议，不进元、不建票
    const badModel = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '@antigravity neno high 检查日志' }),
    });
    expect(badModel.status).toBe(400);
    const badModelBody = await badModel.json() as { error: string };
    expect(badModelBody.error).toContain('没有模型 neno');
    expect(badModelBody.error).toContain('gemini-4-neon');
    expect(agBrain.turns).toHaveLength(0);
    expect((ledger.db.prepare('SELECT COUNT(*) n FROM tickets').get() as { n: number }).n).toBe(0);

    // 非法档位 → 400，不进元、不建票
    const badEffort = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '@antigravity gemini-4-neon ultra 检查日志' }),
    });
    expect(badEffort.status).toBe(400);
    expect((await badEffort.json() as { error: string }).error).toContain('没有档位 ultra');

    // 先聊一句背景，再发 /potato @antigravity gemini-4-neon high 你派@ 去修这个
    const prior = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '自定义模型 api-b56ac8cd 显示成编号了，应该显示 GLM' }),
    });
    expect(prior.status).toBe(202);
    await yuan.settled();

    const ok = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '/potato @antigravity gemini-4-neon high 你派@ 去修这个' }),
    });
    expect(ok.status).toBe(202);
    await yuan.settled();
    expect(yuan.failureText).toBeUndefined();
    expect(agBrain.turns).toHaveLength(2);
    const secondTurn = agBrain.turns[1];
    // 元看得到前文背景 + 显式 @ 路由指令 + /potato 技能正文
    expect((secondTurn?.history ?? []).map((m) => m.text).join('\n')).toContain('api-b56ac8cd');
    const pendingText = (secondTurn?.pending ?? []).map((m) => m.text).join('\n');
    expect(pendingText).toContain('主人通过 @ 显式点名工人「antigravity」');
    expect(pendingText).toContain('主人显式调用了技能「potato」');

    expect(wakeEffects).toHaveBeenCalled();
    const row = ledger.db.prepare('SELECT title, goal, mandate FROM tickets ORDER BY rowid DESC LIMIT 1').get() as { title: string; goal: string; mandate: string };
    expect(row.goal).toContain('把 @ 列表里 api-xxxx 改成显示模型名');
    const assignment = ledger.db.prepare('SELECT worker FROM assignments ORDER BY rowid DESC LIMIT 1').get() as { worker: string };
    expect(assignment.worker).toBe('antigravity');
    const mandate = JSON.parse(row.mandate) as { model?: string; effort?: string };
    expect(mandate.model).toBe('gemini-4-neon');
    expect(mandate.effort).toBe('high');
  });

  it('@ 工人时点的技能不占那 3 个名额，跟着一起带给工人', async () => {
    const names = ['甲术', '乙术', '丙术'];
    const { client, ledger, yuan, dataDir } = await setup(async (input) => {
      const dispatch = input.tools.find((t) => t.name === 'dispatch_task');
      if (dispatch) await dispatch.execute('pin', { title: '改写', goal: '改写一段话', worker: 'antigravity', skills: names });
      return '派了';
    });
    for (const name of names) {
      mkdirSync(join(dataDir, 'skills', name), { recursive: true });
      writeFileSync(join(dataDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n做法\n`);
    }
    const mention = '/potato @antigravity';
    const entities: MessageEntity[] = [{ type: 'skill', offset: 0, length: 7, name: 'potato' }, { type: 'mention', offset: 8, length: 12, target: 'antigravity', target_kind: 'worker' }];
    const sent = await client('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `${mention} 改写`, entities }) });
    expect(sent.status).toBe(202);
    await yuan.settled();
    const row = ledger.db.prepare('SELECT brief FROM tickets').get() as { brief: string };
    for (const name of [...names, 'potato']) expect(row.brief).toContain(name);
  });

  it('多个点名分别注入路由约束并钉死工人型号与档位', async () => {
    const { client, ledger, agBrain, yuan } = await setup(async input => {
      const dispatch = input.tools.find(t => t.name === 'dispatch_task');
      if (dispatch) await dispatch.execute('multi', { title: '改代码', goal: '修好代码', worker: 'antigravity', model: 'wrong', effort: 'low' });
      return '收到';
    });
    const response = await client('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '让 @antigravity gemini-4-neon high 改代码，再让 @文案官 写公告' }) });
    expect(response.status).toBe(202);
    await yuan.settled();
    const prompt = (agBrain.turns[0]?.pending ?? []).map(m => m.text).join('\n');
    expect(prompt).toContain('点名工人「antigravity」');
    expect(prompt).toContain('点名专岗「文案官」');
    const row = ledger.db.prepare('SELECT mandate FROM tickets ORDER BY rowid DESC LIMIT 1').get() as { mandate: string };
    expect(JSON.parse(row.mandate)).toMatchObject({ model: 'gemini-4-neon', effort: 'high' });
  });

  it('@bot 保留上下文由元补全背景，且 assign_bot 代码级钉死目标专岗', async () => {
    const { client, ledger, agBrain, yuan } = await setup(async (input) => {
      const assign = input.tools.find((t) => t.name === 'assign_bot');
      if (assign && input.pending.some((m) => m.text.includes('把刚才那段润色一下'))) {
        // 故意填错 bot 名字，验证 assign_bot 强制交给主人 @ 指定的「文案官」。
        await assign.execute('call-bot', {
          bot: '随便一个名字',
          title: '润色首页标语',
          goal: '结合上下文润色首页标语',
          deliverable: '3 个备选标语',
          acceptance: ['简短有力'],
        });
      }
      return '已交给文案官';
    });
    const res = await client('/api/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '@文案官 把刚才那段润色一下' }),
    });
    expect(res.status).toBe(202);
    await yuan.settled();
    expect(yuan.failureText).toBeUndefined();
    const firstTurn = agBrain.turns[0];
    expect((firstTurn?.pending ?? []).map((m) => m.text).join('\n')).toContain('主人通过 @ 显式点名专岗「文案官」');
    const ticket = ledger.db.prepare('SELECT bot_id, goal FROM tickets ORDER BY rowid DESC LIMIT 1').get() as { bot_id: string | null; goal: string };
    expect(ticket.bot_id).not.toBeNull();
    expect(ticket.goal).toBe('结合上下文润色首页标语');
    const assign = ledger.db.prepare("SELECT source, body FROM inbound WHERE source='assign'").get() as { source: string; body: string };
    expect(assign.source).toBe('assign');
    expect(assign.body).toContain('结合上下文润色首页标语');
  });

  describe('一轮进行中插话点名', () => {
    type Call = (tool: 'dispatch_task' | 'assign_bot', args: object) => Promise<void>;
    /** 开头说一句，元答到一半时插一句；before 是插话前调的工具，unread 是插话到了、还没进模型时调的，after 是进了之后调的。 */
    async function interject(first: string, then: string, o: { before?: (call: Call) => Promise<void>; unread?: (call: Call) => Promise<void>; after?: (call: Call) => Promise<void> }) {
      let started!: () => void; const running = new Promise<void>((r) => { started = r; });
      let resume!: () => void; const steered = new Promise<void>((r) => { resume = r; });
      let opening = true;
      const r = await setup(async (input) => {
        // 专岗接活那一轮也走这个假大脑，不归它演。
        if (!opening) return '收到';
        opening = false;
        const call: Call = async (name, args) => { await input.tools.find((t) => t.name === name)?.execute('c', args); };
        await o.before?.(call);
        started();
        await steered;
        await o.unread?.(call);
        r.agBrain.take();
        await o.after?.(call);
        return '收到';
      });
      insertBot(r.ledger.db, { name: '校对员', role: '负责校对。', skills: [], at: new Date().toISOString() });
      const say = async (text: string) => expect((await r.client('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })).status).toBe(202);
      await say(first);
      await running;
      await say(then);
      resume();
      await r.yuan.settled();
      const rows = r.ledger.db.prepare('SELECT t.title, t.mandate, a.worker, t.brief, b.name AS bot FROM tickets t LEFT JOIN assignments a ON a.ticket_id=t.id LEFT JOIN bots b ON b.id=t.bot_id ORDER BY t.rowid').all() as { title: string; mandate: string; worker: string | null; brief: string | null; bot: string | null }[];
      const tickets = rows.map(({ title, mandate, worker, brief, bot }) => {
        const { model, effort } = JSON.parse(mandate) as { model?: string; effort?: string };
        return { title, to: bot ?? worker, model, effort, potato: brief?.includes('用简短幽默的口吻回答') };
      });
      return { ...r, tickets, steered: r.agBrain.steers.join('\n') };
    }
    const job = (title: string, rest: object = {}) => ({ title, goal: title, ...rest });
    const errand = (title: string, bot: string) => ({ bot, title, goal: title, deliverable: '公告', acceptance: ['通顺'] });

    it('@工人和 /技能：元看得到指令和技能正文，派工照插话钉死', async () => {
      const r = await interject('看看这个报错', '/potato @antigravity gemini-4-neon high 改这个', { after: async (call) => {
        await call('dispatch_task', job('改报错'));
        await call('dispatch_task', job('改报错第二处', { worker: 'antigravity', effort: 'low' }));
      } });
      expect(r.steered).toContain('主人通过 @ 显式点名工人「antigravity」（型号 gemini-4-neon、档位 high）');
      expect(r.steered).toContain('用简短幽默的口吻回答。');
      expect(r.steered).toContain('改这个');
      const pinned = { to: 'antigravity', model: 'gemini-4-neon', effort: 'high', potato: true };
      expect(r.tickets).toMatchObject([pinned, pinned]);
      expect(r.ledger.db.prepare("SELECT COUNT(*) n FROM skill_events WHERE name='potato' AND reasons LIKE '%explicit_slash%'").get()).toEqual({ n: 1 });
    });

    it('@专岗：元看得到指令，交给插话点的专岗', async () => {
      const r = await interject('看看这个公告', '@文案官 润色一下', { after: (call) => call('assign_bot', errand('润色公告', '文案官')) });
      expect(r.steered).toContain('主人通过 @ 显式点名专岗「文案官」');
      expect(r.tickets).toMatchObject([{ title: '润色公告', to: '文案官' }]);
    });

    it('开头没用 @、只说了派给谁，插话点了 B：前面那件不被抢走', async () => {
      const r = await interject('派给 backup 查资料，再让校对员看一遍', '@antigravity 改代码，@文案官 写公告', {
        after: async (call) => {
          await call('dispatch_task', job('查资料', { worker: 'backup' }));
          await call('assign_bot', errand('看一遍', '校对员'));
          await call('dispatch_task', job('改代码', { worker: 'antigravity' }));
        },
      });
      expect(r.tickets).toMatchObject([{ title: '查资料', to: 'backup' }, { title: '看一遍', to: '校对员' }, { title: '改代码', to: 'antigravity' }]);
    });

    it('开头点了 A、插话点了 B：各归各的，插话带的技能不加到 A 头上', async () => {
      const r = await interject('@antigravity gemini-4-neon high 改代码', '/potato @backup 写测试', {
        after: async (call) => {
          await call('dispatch_task', job('改代码', { worker: 'antigravity', effort: 'low' }));
          await call('dispatch_task', job('写测试', { worker: 'backup' }));
        },
      });
      expect(r.steered).toContain('主人点名了多个目标');
      expect(r.tickets).toMatchObject([{ title: '改代码', to: 'antigravity', model: 'gemini-4-neon', effort: 'high', potato: false }, { title: '写测试', to: 'backup', potato: true }]);
    });

    it('插话还没进模型时，正在派的活仍归开头点的人', async () => {
      const r = await interject('@antigravity 改代码', '@backup 写测试', { unread: (call) => call('dispatch_task', job('改代码', { worker: 'backup' })) });
      expect(r.tickets).toMatchObject([{ title: '改代码', to: 'antigravity' }]);
    });

    it('开头点工人、插话点专岗：工人照样钉死，公告交给专岗', async () => {
      const r = await interject('@antigravity 改代码', '@文案官 写公告', {
        after: async (call) => {
          await call('dispatch_task', job('改代码', { worker: 'backup' }));
          await call('assign_bot', errand('写公告', '文案官'));
        },
      });
      expect(r.tickets).toMatchObject([{ title: '改代码', to: 'antigravity' }, { title: '写公告', to: '文案官' }]);
    });

    it('同一个工人开头 high、插话 low：插话前派的和插话后照开头派的都还是 high', async () => {
      const r = await interject('@antigravity gemini-4-neon high 改代码', '@antigravity gemini-4-neon low 补文档', {
        before: (call) => call('dispatch_task', job('改代码', { worker: 'backup' })),
        after: async (call) => {
          await call('dispatch_task', job('改代码第二处', { worker: 'antigravity', model: 'gemini-4-neon', effort: 'high' }));
          await call('dispatch_task', job('补文档', { worker: 'backup' }));
        },
      });
      expect(r.tickets).toMatchObject([{ to: 'antigravity', effort: 'high' }, { to: 'antigravity', effort: 'high' }, { to: 'antigravity', effort: 'low' }]);
    });
  });

  it('外部渠道（gateway.ts）复用同一套解析与显式报错回执', async () => {
    const { dataDir, config, ledger, writer, hub, yuan, workers, live } = await setup();
    const deps: CommandDispatchDeps = {
      dataDir, config, ledger, writer, yuan, emit: (e) => hub.publish(e),
      workers: () => workers, catalogs: yuan.catalogs, live,
    };
    const manager = {
      binding: () => ({ owner_id: 'owner-1', chat_id: 'chat-1', context_token: null }),
      refresh: () => {},
    } as unknown as ChannelManager;
    const receive = createGateway({
      ledger, writer, yuan, emit: (e) => hub.publish(e), manager, onDecided: () => {},
      dispatch: (input) => dispatchMessage(deps, input),
    });

    await receive({ channel: 'telegram', sender: 'owner-1', senderLabel: 'banz', chatId: 'chat-1', platformMsgId: 'm1', text: '/awake on', files: [] });
    expect(getSetting(ledger, 'mac.keep_awake')).toBe(true);

    await receive({ channel: 'telegram', sender: 'owner-1', senderLabel: 'banz', chatId: 'chat-1', platformMsgId: 'm2', text: '@antigravity neno high 修 bug', files: [] });
    const events = readArchive(dataDir, config.agent.device_id);
    const lastReply = [...events].reverse().find((e) => e.type === 'assistant_message');
    expect(lastReply?.text).toContain('没有模型 neno');
  });
});
