import { describe, expect, it } from 'vitest';
import type { McpServerView } from '@yuan/shared';
import { accountOf, calledAll, calledOf, together } from '../src/accounts.ts';

const server = (name: string, label: string, account?: string): McpServerView => ({ name, label, via: 'x', state: 'on', tools: [], ...(account && { account }) });

describe('同一家几个账号怎么叫', () => {
  it('知道邮箱就叫邮箱；一句话里提到它带上邮箱', () => {
    const all = [server('gmail', 'Gmail', 'a@x.com'), server('gmail-2', 'Gmail', 'b@x.com')];
    expect(all.map((s) => accountOf(s, all))).toEqual(['a@x.com', 'b@x.com']);
    expect(all.map((s) => calledOf(s, all))).toEqual(['Gmail（a@x.com）', 'Gmail（b@x.com）']);
  });
  it('不知道邮箱的两个账号叫「账号 1」「账号 2」', () => {
    const all = [server('gmail', 'Gmail'), server('gmail-2', 'Gmail')];
    expect(all.map((s) => accountOf(s, all))).toEqual(['账号 1', '账号 2']);
    expect(calledOf(all[1] as McpServerView, all)).toBe('Gmail（账号 2）');
  });
  it('只有一个又不知道邮箱：没有叫法，只说服务名；知道邮箱的那一行照写', () => {
    const alone = [server('gmail', 'Gmail'), server('notion', 'Notion')];
    expect(accountOf(alone[0] as McpServerView, alone)).toBeUndefined();
    expect(calledOf(alone[0] as McpServerView, alone)).toBe('Gmail');
    const known = [server('gmail', 'Gmail', 'a@x.com')];
    expect(accountOf(known[0] as McpServerView, known)).toBe('a@x.com');
    expect(calledOf(known[0] as McpServerView, known)).toBe('Gmail');
  });
  it('一家的账号全选只说服务名，只选其中一个才说是哪个', () => {
    const all = [server('gmail', 'Gmail', 'a@x.com'), server('notion', 'Notion'), server('gmail-2', 'Gmail', 'b@x.com')];
    const [a, notion, b] = all as [McpServerView, McpServerView, McpServerView];
    expect(calledAll([a, notion, b], all)).toBe('Gmail、Notion');
    expect(calledAll([notion, b], all)).toBe('Notion、Gmail（b@x.com）');
    expect(calledAll([], all)).toBe('');
  });
  it('同一家挨着排，别的先后不动', () => {
    const all = [server('gmail', 'Gmail'), server('notion', 'Notion'), server('gmail-2', 'Gmail'), server('linear', 'Linear')];
    expect(together(all).map((s) => s.name)).toEqual(['gmail', 'gmail-2', 'notion', 'linear']);
  });
});
