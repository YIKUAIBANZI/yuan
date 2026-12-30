import { expect, it } from 'vitest';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BridgeLog, type Item } from '../src/bridge-log.tsx';

const at = Date.parse('2026-12-24T10:00:00+08:00');
const item = (over: Partial<Item>): Item => ({ message_id: 'm', kind: 'message', state: 'done', text: '在吗', created_at: at, reason: null, criteria: null, verdict: null, summary: null, updates: [], ...over });
const html = (...items: Item[]) => renderToStaticMarkup(createElement(BridgeLog, {
  items, contact: { state: 'verified', transport: 'mail', name: 'Muse', greeting: '邮件和 MCP 已验证' }, target: 'muse', name: '小元', busy: false, decide: () => {}, logRef: createRef<HTMLDivElement>(), pinned: { current: true },
}));

it('发信走到哪照实说；到期没人回和对方说没办成分得开', () => {
  expect(html(item({ state: 'dispatching', phase: 'sent' }))).toContain('邮件已发出，等待回信');
  expect(html(item({ state: 'dispatching', phase: 'unknown' }))).toContain('没有收到发信确认，不会重发');
  expect(html(item({ state: 'failed' }))).toContain('等待回信超时');
  const failed = html(item({ state: 'failed', updates: [{ text: '打不开', status: 'failed', created_at: at }] }));
  expect(failed).toContain('未完成'); expect(failed).not.toContain('到时间没回信');
});
it('隔得近的几句只写一次时间，元填的连接结果不当成对方的话', () => {
  const out = html(item({ updates: [{ text: '在', status: 'done', created_at: at + 60_000 }] }), item({ message_id: 'n', created_at: at + 120_000 }));
  expect(out.match(/class="chat-time"/g)).toHaveLength(1);
  expect(out).not.toContain('邮件和 MCP 已验证'); expect(out).not.toContain('已回复');
});
it('派活署元现在的名字；等确认时验收条件摊开，回了信等验收', () => {
  const task = { kind: 'task', criteria: '附链接', reason: '能联网' };
  const draft = html(item({ ...task, state: 'draft' }));
  expect(draft).toContain('小元派给'); expect(draft.match(/<details[^>]*open/g)).toHaveLength(2); expect(draft).toContain('确认派发');
  const done = html(item({ ...task, updates: [{ text: '好了', status: 'done', created_at: at }] }));
  expect(done).not.toMatch(/<details[^>]*open/); expect(done).toContain('等小元验收');
});
it('事件叫醒的两步各有状态词', () => {
  expect(html(item({ state: 'dispatching', phase: 'woken' }))).toContain('已叫醒，等待取信');
  expect(html(item({ state: 'dispatching', phase: 'read' }))).toContain('已取信，等待回信');
});
