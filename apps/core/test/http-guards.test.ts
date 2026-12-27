// 看板接口的安全边界，逐路由对照：来源检查、会话、确认令牌、请求体。状态码和文案是主人看得见的，改一个字这里就红。
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { MAX_TEXT_LENGTH } from '@yuan/shared';
import { isMemoryPath } from '../src/http/memory.ts';
import { createPairCode } from '../src/pairing.ts';
import { forgetFixture } from './forget-fixture.ts';
import { memoryFixture } from './memory-fixture.ts';

vi.setConfig({ testTimeout: 60_000 });
const HOST = 'yuan.localhost:8765';
const ORIGIN = `http://${HOST}`;
type Send = (url: string, init?: RequestInit) => Response | Promise<Response>;
type Headers = Record<string, string | undefined>;

async function pair(dataDir: string, send: Send): Promise<string> {
  const { code } = createPairCode(dataDir);
  const r = await send(`${ORIGIN}/api/pair`, { method: 'POST', headers: { Host: HOST, Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  return (r.headers.get('set-cookie') ?? '').split(';')[0] as string;
}
/** 一次请求，回 [状态码, 响应体]；不给的请求头默认按看板发的那样。 */
function caller(send: Send, cookie: string) {
  return async (method: string, path: string, body?: unknown, over: Headers = {}): Promise<[number, unknown]> => {
    const write = !['GET', 'HEAD'].includes(method);
    const raw: Headers = { Host: HOST, Cookie: cookie, ...(write && { Origin: ORIGIN, 'Content-Type': 'application/json' }), ...over };
    const headers = Object.fromEntries(Object.entries(raw).filter((h): h is [string, string] => h[1] !== undefined));
    const r = await send(`http://${new URL(ORIGIN).host}${path}`, { method, headers, ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await r.text();
    try { return [r.status, JSON.parse(text)]; } catch { return [r.status, text]; }
  };
}

const HOST_DENIED = 'Host 不允许';
const hostJson = [403, { error: HOST_DENIED }];
const origin = [403, { error: 'Origin 不允许' }];
const contentType = [415, { error: '需要 application/json' }];
const unpaired = [401, { error: '需要看板配对' }];
const badJson = [400, { error: 'JSON 无效' }];
const badMethod = [400, { error: '确认方式无效' }];
// 卡已经失效的审批另带一句原因，这里只认拒绝的状态和代码。
const badNonce = [409, expect.objectContaining({ code: 'nonce_invalid' })];
const err = (status: number, error: string) => [status, { error }];

// kind：board 只要会话；strict 写请求还必须带对 Origin；plan 缺 Origin 当没配对；memory 是记忆那个单独的 app。
const ROUTES: [string, string, 'board' | 'strict' | 'plan' | 'memory'][] = [
  ['GET', '/api/inbox', 'board'], ['GET', '/api/messages', 'board'], ['GET', '/api/tasks', 'board'], ['GET', '/api/unknown', 'board'],
  ['POST', '/api/messages', 'board'], ['POST', '/api/agent/stop', 'board'], ['POST', '/api/tasks/x/report-mode', 'board'],
  ['POST', '/api/tasks/x/steer', 'board'], ['POST', '/api/tasks/x/cancel', 'board'], ['POST', '/api/tasks/x/takeover', 'board'],
  ['POST', '/api/tasks/x/delegations/y/overturn', 'board'], ['POST', '/api/inbox/x/quota', 'board'], ['POST', '/api/inbox/x/answer', 'board'],
  ['POST', '/api/inbox/x/retry', 'board'], ['POST', '/api/inbox/x/resolve', 'board'],
  ['GET', '/api/session', 'strict'], ['GET', '/api/privileged/sessions', 'strict'], ['POST', '/api/privileged/sessions/x/revoke', 'strict'],
  ['POST', '/api/privileged/nonces', 'strict'], ['POST', '/api/privileged/inbox/x/abandon', 'strict'],
  ['POST', '/api/privileged/tasks/x/accepted', 'strict'], ['POST', '/api/privileged/tasks/x/discard-branch', 'strict'],
  ['POST', '/api/privileged/approvals/x/approve', 'strict'], ['POST', '/api/privileged/approvals/x/reject', 'strict'],
  ['POST', '/api/privileged/plans/x/nonce', 'plan'], ['POST', '/api/privileged/plans/x/cancel', 'plan'],
  ['GET', '/api/memory/forget/proposals', 'memory'], ['GET', '/api/memory/items', 'memory'], ['GET', '/api/memory/status', 'memory'],
  ['GET', '/api/memory/file', 'memory'], ['GET', '/api/receipts', 'memory'], ['GET', '/api/context/last', 'memory'],
  ['POST', '/api/memory/edit', 'memory'], ['POST', '/api/privileged/memory/nonces', 'memory'], ['POST', '/api/privileged/memory/forget/x', 'memory'],
];

it.each(ROUTES)('%s %s：Host、Origin、Content-Type、会话', async (method, path, kind) => {
  const f = memoryFixture(true); const cookie = await pair(f.dataDir, f.send); const call = caller(f.send, cookie);
  expect(isMemoryPath(path)).toBe(kind === 'memory');
  const write = method !== 'GET';
  const seen = () => f.ledger.db.prepare('SELECT last_seen FROM board_sessions').pluck().get();
  const unseen = () => f.ledger.db.prepare('UPDATE board_sessions SET last_seen=NULL').run();
  const memory = kind === 'memory';
  expect(await call(method, path, undefined, { Host: 'evil.test' })).toEqual(memory ? hostJson : [403, HOST_DENIED]);
  expect(await call(method, path, undefined, { Host: 'localhost:8765' })).toEqual(memory ? hostJson : [403, HOST_DENIED]);
  for (const bad of [undefined, 'yuan_session_8765=junk']) expect(await call(method, path, undefined, { Cookie: bad })).toEqual(unpaired);
  if (write) {
    for (const bad of [cookie, undefined]) {
      expect(await call(method, path, '{}', { Origin: 'http://evil.test', Cookie: bad })).toEqual(origin);
      expect(await call(method, path, '{}', { 'Content-Type': 'text/plain', Cookie: bad })).toEqual(contentType);
    }
    expect(await call(method, path, '{}', { Origin: undefined, Cookie: undefined })).toEqual(unpaired);
    unseen();
    const noOrigin = await call(method, path, '{}', { Origin: undefined });
    if (kind === 'strict' || kind === 'memory') expect(noOrigin).toEqual(origin);
    else if (kind === 'plan') expect(noOrigin).toEqual(unpaired);
    else { expect([401, 415]).not.toContain(noOrigin[0]); expect(noOrigin).not.toEqual(origin); }
    // 配对过、只是没带 Origin：会话照样记作刚露过面。
    expect(seen()).not.toBeNull();
  } else {
    expect((await call(method, path, undefined, { Origin: 'http://evil.test' }))[0]).not.toBe(403);
  }
  for (const state of ["expires_at='2000-01-01'", "expires_at='2099-01-01',revoked_at='2026-01-01'"]) {
    f.ledger.db.prepare(`UPDATE board_sessions SET ${state}`).run(); unseen();
    expect(await call(method, path, write ? '{}' : undefined)).toEqual(unpaired);
    expect(seen()).toBeNull();
  }
});

it('记忆接口的 OPTIONS 也要会话和 Origin；其他接口的 OPTIONS 只要会话', async () => {
  const f = memoryFixture(); const cookie = await pair(f.dataDir, f.send); const call = caller(f.send, cookie);
  expect(await call('OPTIONS', '/api/memory/edit', undefined, { Origin: undefined })).toEqual(origin);
  expect(await call('OPTIONS', '/api/memory/edit', undefined, { Origin: undefined, Cookie: undefined })).toEqual(unpaired);
  expect(await call('OPTIONS', '/api/memory/edit', undefined, { Origin: 'http://evil.test' })).toEqual(origin);
  expect((await call('OPTIONS', '/api/messages', undefined, { Origin: 'http://evil.test' }))[0]).toBe(404);
  expect(await call('OPTIONS', '/api/messages', undefined, { Cookie: undefined })).toEqual(unpaired);
});

it('配对入口和授权回调的来源检查', async () => {
  const f = memoryFixture(); const call = caller(f.send, '');
  expect((await call('GET', '/api/pair'))[0]).toBe(200);
  expect(await call('POST', '/api/pair', { code: 'x' }, { Host: 'evil.test' })).toEqual([403, HOST_DENIED]);
  expect(await call('POST', '/api/pair', { code: 'x' }, { Origin: 'http://evil.test' })).toEqual(origin);
  expect(await call('POST', '/api/pair', { code: 'x' }, { Origin: undefined })).toEqual(origin);
  expect(await call('POST', '/api/pair', '{', { Origin: undefined })).toEqual(origin);
  expect(await call('POST', '/api/pair', '{}', { 'Content-Type': 'text/plain' })).toEqual(contentType);
  for (const body of ['{', 'null', '[]', '1', '"a"']) expect(await call('POST', '/api/pair', body)).toEqual(badJson);
  const invalid = err(401, '配对码无效或已过期');
  expect(await call('POST', '/api/pair', {})).toEqual(invalid);
  createPairCode(f.dataDir);
  for (const code of [1, null, ['x'], 'wrong', undefined]) expect(await call('POST', '/api/pair', { code })).toEqual(invalid);
  expect((await call('GET', '/oauth/callback', undefined, { Host: 'localhost:8765' }))[0]).not.toBe(403);
  expect(await call('POST', '/oauth/callback', {}, { Host: 'localhost:8765' })).toEqual([403, HOST_DENIED]);
  expect(await call('GET', '/', undefined, { Host: 'localhost:8765' })).toEqual([403, HOST_DENIED]);
});

it('请求体：每一栏不对时的状态码、文案和先后', async () => {
  const f = memoryFixture(true); const cookie = await pair(f.dataDir, f.send); const call = caller(f.send, cookie);
  const post = (path: string, body: unknown) => call('POST', path, body);
  const table = async (path: string, rows: [unknown, unknown][]) => {
    for (const [body, want] of rows) expect([body, await post(path, body)]).toEqual([body, want]);
  };
  const long = 'a'.repeat(MAX_TEXT_LENGTH + 1);
  const data = (name: unknown, value: unknown = 'aGk=') => ({ name, data: value });
  const text = 'hi';
  const entity = (e: object) => ({ text, entities: [{ offset: 0, length: 1, ...e }] });
  const badFile = err(400, '文件无效'); const badEntity = err(400, 'entities 无效'); const badAbout = err(400, 'about 无效');
  const about = { kind: 'task', id: 'a', title: 't' };
  await table('/api/messages', [
    ['{', badJson], ['null', badJson], ['1', badJson], ['"a"', badJson], ['[]', err(400, 'text 不能为空')], ['{}', err(400, 'text 不能为空')],
    [{ text: 1 }, err(400, 'text 无效')], [{ text: null }, err(400, 'text 无效')],
    [{ text, files: null }, badFile], [{ text, files: {} }, badFile], [{ text: '', files: 1, folders: 1 }, badFile],
    [{ text, folders: null }, err(400, '文件夹无效')], [{ text, folders: [1] }, err(400, '文件夹无效')],
    [{ text: '  ', files: [], folders: [], client_id: 1 }, err(400, 'text 不能为空')],
    ...[1, null, '', 'a b', 'x'.repeat(65)].map((client_id): [unknown, unknown] => [{ text: long, client_id }, err(400, 'client_id 无效')]),
    [{ text: long, files: Array(99).fill(1) }, err(413, `text 超过 ${MAX_TEXT_LENGTH} 字`)],
    [{ text, files: Array(99).fill(1) }, err(413, '文件太多')],
    ...[1, null, [], {}, data(1), data('a', 1), data('..'), data('.'), data(''), data('a\0'), data('a', '***='), data('a', 'abc')]
      .map((file): [unknown, unknown] => [{ text, files: [file], thread_id: 1 }, badFile]),
    [{ text, files: [data('a', 'A'.repeat(40_000_000))] }, err(413, '文件太大')],
    [{ text, files: [data('a'), 1] }, badFile],
    ...[1, null, '', 'a b'].map((thread_id): [unknown, unknown] => [{ text, thread_id, conv: 'no' }, err(400, 'thread_id 无效')]),
    ...[1, null, 'no'].map((conv): [unknown, unknown] => [{ text, conv, reply_to: 1 }, err(404, '没有这条对话')]),
    ...[1, null, '', 'a b', 'x'.repeat(201)].map((reply_to): [unknown, unknown] => [{ text, reply_to, about: 1 }, err(400, 'reply_to 无效')]),
    ...[null, 1, 'a', [], {}, { ...about, kind: 'no' }, { ...about, id: 1 }, { ...about, id: 'a b' }, { ...about, id: '' }, { ...about, title: 1 }, { ...about, title: 'x'.repeat(501) }, { ...about, title: '😀'.repeat(251) }, { ...about, id: '😀'.repeat(201) }]
      .map((bad): [unknown, unknown] => [{ text, about: bad, entities: 1 }, badAbout]),
    ...[1, null, {}].map((entities): [unknown, unknown] => [{ text, entities }, badEntity]),
    [{ text, entities: Array(21).fill({ type: 'skill', offset: 0, length: 0, name: 'a' }) }, badEntity],
    ...[null, 1, [], {}].map((e): [unknown, unknown] => [{ text, entities: [e] }, badEntity]),
    ...[{ type: 'no', name: 'a' }, { type: 'command' }, { type: 'command', name: ' ' }, { type: 'command', name: 'x'.repeat(81) },
      { type: 'command', name: ` ${'x'.repeat(80)}` }, { type: 'command', name: 'a', args: null }, { type: 'command', name: 'a', args: 'x'.repeat(2001) },
      { type: 'skill', name: 1 }, { type: 'skill', name: '😀'.repeat(41) }, { type: 'command', name: 'a', args: '😀'.repeat(1001) },
      { type: 'mention', target: '😀'.repeat(41), target_kind: 'bot' }, { type: 'mention', target: 'a', target_kind: 'bot', model: '😀'.repeat(61) }, { type: 'skill', name: 'a', offset: -1 }, { type: 'skill', name: 'a', offset: 0.5 }, { type: 'skill', name: 'a', length: '1' },
      { type: 'mention', target: ' ', target_kind: 'bot' }, { type: 'mention', target: 'a', target_kind: 'x' }, { type: 'mention', target: 'a', target_kind: 'bot', model: ' ' },
      { type: 'mention', target: 'a', target_kind: 'bot', model: null }, { type: 'mention', target: 'a', target_kind: 'bot', effort: 'x'.repeat(41) }]
      .map((e): [unknown, unknown] => [entity(e), badEntity]),
    [{ text: '', folders: ['/no/such/dir'] }, err(400, '那个文件夹不在了')],
  ]);
  // 多余的字段不管；重发同一个 client_id 直接回原来那条，后面的栏不再看。
  const entities = [{ type: 'skill', offset: 0, length: 1, name: ' yuan-direct ', extra: 1 }, { type: 'skill', offset: 1e300, length: 0, name: 'yuan-direct' }];
  const sent = await post('/api/messages', { text, client_id: 'c1', entities, about: { ...about, extra: 1 }, extra: 1, files: [data('dir/a.txt')] });
  expect(sent).toEqual([202, expect.anything()]);
  expect(await post('/api/messages', { text, client_id: 'c1', thread_id: 1 })).toEqual(sent);
  await f.router.settled();
  const listed = (await call('GET', '/api/messages'))[1] as { messages: { entities?: unknown }[] };
  expect(listed.messages[0]?.entities).toEqual([{ type: 'skill', offset: 0, length: 1, name: 'yuan-direct' }, { type: 'skill', offset: 1e300, length: 0, name: 'yuan-direct' }]);

  expect((await post('/api/agent/stop', '{'))[0]).toBe(200);
  for (const body of ['null', '[]', { conv: 1 }]) expect((await post('/api/agent/stop', body))[0]).toBe(200);
  expect(await post('/api/agent/stop', { conv: 'no' })).toEqual(err(404, '没有这条对话'));

  const noTask = err(404, '任务不存在');
  await table('/api/tasks/x/report-mode', [...['{', 'null', '[]', '{}', { report_mode: 'no' }, { report_mode: ['digest'] }].map((b): [unknown, unknown] => [b, err(400, '汇报模式无效')])]);
  const { REPORT_MODES } = await import('@yuan/shared');
  expect(await post('/api/tasks/x/report-mode', { report_mode: REPORT_MODES[0], extra: 1 })).toEqual(noTask);
  for (const path of ['/api/tasks/x/steer', '/api/inbox/x/answer']) {
    await table(path, [...['{', 'null', '[]', '{}', { text: 1 }, { text: ' ' }].map((b): [unknown, unknown] => [b, err(400, 'text 不能为空')]),
      [{ text: long }, err(413, `text 超过 ${MAX_TEXT_LENGTH} 字`)]]);
    const passed = await post(path, { text: ' 好 ' });
    expect([404, 409]).toContain(passed[0]);
  }
  const badQuota = err(400, '额度选择无效'); const noCard = err(409, '额度卡已变化或已处理');
  await table('/api/inbox/x/quota', [...['{', 'null', '[]', '{}', { choice: 'no' }, { choice: 'switch' }, { choice: 'switch', worker: 1 }].map((b): [unknown, unknown] => [b, badQuota]),
    [{ choice: 'wait' }, noCard], [{ choice: 'wait', worker: 1 }, noCard], [{ choice: ['wait'] }, noCard], [{ choice: ['switch'] }, noCard], [{ choice: 'switch', worker: 'w' }, noCard]]);
  const noWorker = err(400, '没有这个工人');
  await table('/api/tasks/x/takeover', ['{', 'null', '[]', '{}', { worker: 1 }, { worker: 'no' }].map((b): [unknown, unknown] => [b, noWorker]));

  const badCard = err(400, '卡片参数无效');
  await table('/api/privileged/nonces', [...['{', 'null', '[]', '1'].map((b): [unknown, unknown] => [b, badJson]),
    ...['{}', { card_kind: 'no', card_id: 'x' }, { card_kind: 'forget', card_id: 'x' }, { card_kind: 'plan_cancel', card_id: 'x' }, { card_kind: 'accepted' }, { card_kind: 'accepted', card_id: 1 }].map((b): [unknown, unknown] => [b, badCard]),
    [{ card_kind: 'accepted', card_id: 'x' }, noTask], [{ card_kind: ['accepted'], card_id: 'x' }, noTask],
    [{ card_kind: 'approval_approve', card_id: 'x' }, err(404, '审批不存在')], [{ card_kind: 'inbox_abandon', card_id: 'x' }, [409, { code: 'card_not_actionable' }]]]);
  for (const path of ['/api/privileged/tasks/x/accepted', '/api/privileged/approvals/x/approve', '/api/privileged/approvals/x/reject', '/api/privileged/inbox/x/abandon', '/api/privileged/tasks/x/discard-branch']) {
    for (const body of ['{', 'null', '[]', '1']) expect(await post(path, body)).toEqual(badJson);
  }
  await table('/api/privileged/tasks/x/accepted', [['{}', badMethod], [{ confirm_method: 'no' }, badMethod], [{ confirm_method: 'session_nonce' }, badNonce], [{ confirm_method: 'session_nonce', nonce: 1 }, badNonce]]);
  await table('/api/privileged/plans/x/cancel', [...['{', 'null', '[]', '1', '{}', { confirm_method: 'no' }].map((b): [unknown, unknown] => [b, badMethod]),
    [{ confirm_method: 'session_nonce' }, badNonce], [{ confirm_method: 'session_nonce', nonce: 1 }, badNonce]]);
  expect(await post('/api/privileged/plans/x/nonce', '{}')).toEqual([409, { code: 'card_not_actionable' }]);
  await table('/api/privileged/memory/forget/x', [['{', badJson], ...['null', '[]', '1', '{}', { confirm_method: 'no' }].map((b): [unknown, unknown] => [b, badMethod]),
    ...[undefined, 1, '', 'zz'].map((nonce): [unknown, unknown] => [{ confirm_method: 'session_nonce', nonce }, badNonce])]);
  await table('/api/privileged/memory/nonces', [['{', badJson], ['null', err(400, '预览参数无效')], [{ proposal_id: 'x', extra: 1 }, err(400, '预览参数无效')], [{ proposal_id: 'x' }, err(404, '预览不存在')]]);
  await table('/api/memory/edit', [['{', badJson], ['{}', err(400, '编辑参数无效')]]);
});

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

it('确认令牌：只认发给本会话、这类卡、这张卡、没用过、内容没变的那一个', async () => {
  const f = memoryFixture(); const cookie = await pair(f.dataDir, f.send); const other = await pair(f.dataDir, f.send);
  const call = caller(f.send, cookie); const post = (path: string, body: unknown, over?: Headers) => call('POST', path, body, over);
  const db = f.ledger.db; const at = '2026-01-01T00:00:00.000Z';
  for (const id of ['t1', 't2']) {
    db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,'任务','目标','ended','done','{}',?,?)").run(id, at, at);
    db.prepare("INSERT INTO sessions (id,worker,node_id,created_at) VALUES (?,'fake','mac',?)").run(`ses-${id}`, at);
    db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,'fake','mac','completed')").run(`asg-${id}`, id, `ses-${id}`);
  }
  for (const id of ['a1', 'a2']) db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status) VALUES (?,'t1','push',?,'pending')").run(id, '{"attempted":false}');
  for (const id of ['p1', 'p2']) db.prepare("INSERT INTO plans (id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES (?,'清单','thr-main','turn','[]','active',1,?,?)").run(id, at, at);
  const issue = async (path: string, body: unknown, over?: Headers) => {
    const [status, out] = await post(path, body, over); expect(status).toBe(200);
    const { nonce, action_digest } = out as { nonce: string; action_digest: string };
    expect(db.prepare('SELECT action_digest FROM card_nonces WHERE nonce_hash=? AND used_at IS NULL').pluck().get(sha(nonce))).toBe(action_digest);
    return nonce;
  };
  const card = (kind: string, id: string, over?: Headers) => issue('/api/privileged/nonces', { card_kind: kind, card_id: id }, over);
  const plan = (id: string) => issue(`/api/privileged/plans/${id}/nonce`, {});
  const use = (path: string, nonce: unknown, confirm = 'session_nonce') => post(path, { nonce, confirm_method: confirm });
  const used = () => db.prepare('SELECT COUNT(*) FROM card_nonces WHERE used_at IS NOT NULL').pluck().get();

  // 拒绝审批
  const reject = '/api/privileged/approvals/a1/reject';
  expect(await use(reject, await card('approval_reject', 'a1'), 'no')).toEqual(badNonce);
  for (const nonce of [undefined, 1, '', 'zz', await card('approval_reject', 'a1', { Cookie: other }), await card('approval_reject', 'a2'), await card('accepted', 't1'), await plan('p1')])
    expect(await use(reject, nonce)).toEqual(badNonce);
  const stale = await card('approval_reject', 'a1');
  db.prepare("UPDATE approvals SET detail='{\"attempted\":false,\"x\":1}' WHERE id='a1'").run();
  expect(await use(reject, stale)).toEqual(badNonce);
  expect(used()).toBe(0);
  const ok = await card('approval_reject', 'a1');
  expect(await use(reject, ok)).toEqual([200, { status: 'denied' }]);
  expect(await use(reject, ok)).toEqual(badNonce);
  expect(used()).toBe(1);

  // 验收
  const accept = '/api/privileged/tasks/t1/accepted';
  const good = await card('accepted', 't1');
  expect(await use(accept, good, 'no')).toEqual(badMethod);
  for (const nonce of ['zz', await card('accepted', 't1', { Cookie: other }), await card('accepted', 't2'), await card('approval_reject', 'a2')])
    expect(await use(accept, nonce)).toEqual(badNonce);
  db.prepare("UPDATE tickets SET title='改过' WHERE id='t1'").run();
  expect(await use(accept, good)).toEqual(badNonce);
  const fresh = await card('accepted', 't1');
  expect((await use(accept, fresh))[0]).toBe(200);
  expect(await use(accept, fresh)).toEqual(badNonce);
  expect(used()).toBe(2);
  expect(db.prepare('SELECT confirm_method FROM card_nonces WHERE nonce_hash=?').pluck().get(sha(fresh))).toBe('session_nonce');

  // 取消清单
  const cancel = '/api/privileged/plans/p1/cancel';
  const first = await plan('p1');
  expect(await use(cancel, first, 'no')).toEqual(badMethod);
  for (const nonce of ['zz', await plan('p2'), await card('accepted', 't2'), await issue('/api/privileged/plans/p1/nonce', {}, { Cookie: other })])
    expect(await use(cancel, nonce)).toEqual(badNonce);
  db.prepare("UPDATE plans SET rev=2 WHERE id='p1'").run();
  expect(await use(cancel, first)).toEqual(badNonce);
  expect(used()).toBe(2);
  const last = await plan('p1');
  expect((await use(cancel, last))[0]).toBe(200);
  expect(await use(cancel, last)).toEqual(badNonce);
});

it('忘记的确认令牌：别人的、别卡的不认也不烧掉；对上了但预览变了，令牌作废', async () => {
  const f = forgetFixture(); const a = await f.propose(); const b = await f.propose(['不匹配'], 'turn-other');
  const cookie = await pair(f.dataDir, f.send); const other = await pair(f.dataDir, f.send); const call = caller(f.send, cookie);
  const [status, out] = await call('POST', '/api/privileged/memory/nonces', { proposal_id: a.proposal.id }); expect(status).toBe(200);
  const { nonce, action_digest } = out as { nonce: string; action_digest: string };
  expect(action_digest).toBe(a.proposal.digest);
  const body = { nonce, confirm_method: 'session_nonce' };
  const path = `/api/privileged/memory/forget/${a.proposal.id}`;
  const row = () => f.ledger.db.prepare('SELECT card_kind,used_at FROM card_nonces WHERE nonce_hash=?').get(sha(nonce)) as { card_kind: string; used_at: string | null };
  expect(await call('POST', path, body, { Cookie: other })).toEqual(badNonce);
  expect(await call('POST', `/api/privileged/memory/forget/${b.proposal.id}`, body)).toEqual(badNonce);
  expect(await call('POST', '/api/privileged/plans/x/cancel', body)).toEqual(badNonce);
  expect(row()).toEqual({ card_kind: 'forget', used_at: null });
  f.ledger.db.prepare("UPDATE card_nonces SET action_digest='stale'").run();
  expect(await call('POST', path, body)).toEqual(badNonce);
  expect(row().used_at).not.toBeNull();
});
