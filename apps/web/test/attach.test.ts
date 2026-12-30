import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ClipboardEvent } from 'react';
import { MAX_ATTACH_BYTES, MAX_ATTACH_FILES, MAX_ATTACH_TOTAL_BYTES } from '@yuan/shared';
import { FileChips, attachLimit, droppedItems, pastedFiles, readable } from '../src/attach.tsx';
import { SentFiles } from '../src/msg-files.tsx';
import { FileCards } from '../src/file-card.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';

const fake = (size: number, name = 'a.txt') => ({ name, size }) as File;
const many = (n: number, size = 1) => Array.from({ length: n }, (_, i) => fake(size, `f${i}.txt`));

describe('挂文件的上限', () => {
  it('没超：null', () => {
    expect(attachLimit(many(MAX_ATTACH_FILES))).toBeNull();
    expect(attachLimit([fake(MAX_ATTACH_BYTES)])).toBeNull();
    expect(attachLimit([])).toBeNull();
  });
  it('个数超了有话', () => expect(attachLimit(many(MAX_ATTACH_FILES + 1))).toContain('最多'));
  it('单个超了有话', () => expect(attachLimit([fake(MAX_ATTACH_BYTES + 1)])).toContain('单个'));
  it('合计超了有话', () => {
    const each = MAX_ATTACH_BYTES;
    const files = many(Math.ceil(MAX_ATTACH_TOTAL_BYTES / each) + 1, each).slice(0, MAX_ATTACH_FILES);
    expect(files.reduce((s, f) => s + f.size, 0)).toBeGreaterThan(MAX_ATTACH_TOTAL_BYTES);
    expect(attachLimit(files)).toContain('50.0 MB');
  });
});

describe('粘贴里的文件', () => {
  const paste = (types: string[], files: File[]) => ({ clipboardData: { types, files } }) as unknown as ClipboardEvent;
  const png = fake(10, 'image.png');
  it('有文件就返回文件', () => expect(pastedFiles(paste(['Files'], [png]))).toEqual([png]));
  it('只有文字：没有文件', () => expect(pastedFiles(paste(['text/plain'], []))).toEqual([]));
  it('带 text/rtf 的截图不算文件', () => expect(pastedFiles(paste(['text/plain', 'text/rtf', 'Files'], [png]))).toEqual([]));
});

describe('带文件的发送', () => {
  const file = fake(3, 'a.txt');
  it('进 outbox，快照里有了对应消息就清掉', () => {
    let s = chatReducer(initialState, { type: 'sendStart', localId: 'l1', text: '', files: [file] });
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox[0]?.files).toEqual([file]);
    s = chatReducer(s, { type: 'sendOk', localId: 'l1', eventId: 'e1' });
    expect(s.outbox[0]?.state).toBe('recorded');
    s = chatReducer(s, { type: 'snapshot', snapshot: { messages: [{ event_id: 'e1', actor: 'banz', text: '', device_seq: 1 }], notes: {}, pending: [], status: 'idle' } });
    expect(s.outbox).toEqual([]);
  });
});

describe('发出去的文件', () => {
  it('一张图一个 txt：一个缩略图和一个文件卡', () => {
    const html = renderToStaticMarkup(createElement(SentFiles, {
      files: [{ id: 'f1', name: 'p.png', size: 10 }, { id: 'f2', name: 'n.txt', size: 5 }] as never,
      read: (() => Promise.reject(new Error('不该在渲染时调'))) as never, openId: null, onOpen: () => {},
    }));
    expect(html.match(/class="msg-thumb"/g)).toHaveLength(1);
    expect(html).toContain('/api/files/f1/raw');
    expect(html.match(/class="file-card"/g)).toHaveLength(1);
    expect(html).toContain('n.txt');
  });
});

describe('元发来的文件', () => {
  const render = (files: { id: string; name: string; size: number }[], openId: string | null = null) => renderToStaticMarkup(createElement(FileCards, {
    files, read: (() => Promise.reject(new Error('不该在渲染时调'))) as never, openId, onOpen: () => {},
  }));
  it('图片直接画在对话里，别的照旧是文件卡', () => {
    const html = render([{ id: 'q1', name: 'douyin-login-qr.png', size: 2048 }, { id: 'r1', name: '报告.md', size: 9 }]);
    expect(html.match(/class="msg-thumb"/g)).toHaveLength(1);
    expect(html).toContain('src="/api/files/q1/raw"');
    expect(html).toContain('aria-label="douyin-login-qr.png"');
    expect(html.match(/class="file-card"/g)).toHaveLength(1);
    expect(html).toContain('报告.md');
    expect(html).not.toContain('/api/files/r1/raw');
  });
  it('扩展名大小写都认，svg、jpeg、webp、gif 都算图', () => {
    const html = render(['A.PNG', 'b.jpeg', 'c.webp', 'd.gif', 'e.svg'].map((name, i) => ({ id: `i${i}`, name, size: 1 })));
    expect(html.match(/class="msg-thumb"/g)).toHaveLength(5);
    expect(html).toContain('data-many="true"');
    expect(html).not.toContain('class="file-card"');
  });
  it('右栏开着的那张有标记', () => {
    expect(render([{ id: 'q1', name: 'qr.png', size: 1 }], 'q1')).toContain('data-open="true"');
  });
  it('没有文件什么都不画', () => expect(render([])).toBe(''));
});

describe('挂在输入框里还没发的文件', () => {
  it('图片是一块缩略图，别的是带名字和大小的小卡，各有一个移除钮', () => {
    const html = renderToStaticMarkup(createElement(FileChips, {
      files: [{ name: '截图.png', size: 2048 }, { name: '备忘.txt', size: 15 }] as never, folders: [], onRemove: () => {}, onRemoveFolder: () => {},
    }));
    expect(html.match(/data-kind="image"/g)).toHaveLength(1);
    expect(html).toContain('alt="截图.png"');
    expect(html.match(/data-kind="file"/g)).toHaveLength(1);
    expect(html).toContain('备忘.txt');
    expect(html).toContain('15 B');
    expect(html.match(/aria-label="预览/g)).toHaveLength(1);
    expect(html).toContain('aria-label="预览截图.png"');
    expect(html).toContain('aria-label="移除截图.png"');
    expect(html).toContain('aria-label="移除备忘.txt"');
  });
});

describe('挂在输入框里的文件夹', () => {
  const render = (folders: { key: string; name: string; ref?: { path: string; label: string } }[]) => renderToStaticMarkup(createElement(FileChips, { files: [], folders, onRemove: () => {}, onRemoveFolder: () => {} }));
  it('还在认：写「在找」，不写大小', () => {
    const html = render([{ key: 'k1', name: '项目' }]);
    expect(html.match(/data-kind="folder"/g)).toHaveLength(1);
    expect(html).toContain('项目');
    expect(html).toContain('查找中');
    expect(html).toContain('aria-label="移除项目"');
  });
  it('认出来了：写路径的 label', () => {
    const html = render([{ key: 'k1', name: '项目', ref: { path: '/Users/b/code/项目', label: '~/code/项目' } }]);
    expect(html).toContain('~/code/项目');
    expect(html).not.toContain('查找中');
  });
  it('只有文件夹也画出这一排', () => expect(render([{ key: 'k1', name: 'a' }])).toContain('aria-label="要发的文件"'));
});

describe('发出去的文件夹', () => {
  it('卡上有名字和路径 label，没有大小', () => {
    const html = renderToStaticMarkup(createElement(SentFiles, {
      files: [], folders: [{ path: '/Users/b/code/项目', label: '~/code/项目' }],
      read: (() => Promise.reject(new Error('不该调'))) as never, openId: null, onOpen: () => {},
    }));
    expect(html).toContain('data-kind="folder"');
    expect(html).toContain('项目');
    expect(html).toContain('~/code/项目');
    expect(html).not.toMatch(/\d+ ?B\b/);
  });
});

describe('拖进来的东西分文件和文件夹', () => {
  const dirEntry = (name: string, children: string[]) => ({ isDirectory: true, name, createReader: () => ({ readEntries: (ok: (list: { name: string }[]) => void) => ok(children.map(c => ({ name: c }))) }) });
  const item = (entry: unknown, file: File | null) => ({ kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => file });
  const data = (items: unknown[]) => ({ items }) as unknown as DataTransfer;

  it('目录进 folders（名字加条目名），不出现在 files 里', async () => {
    const note = fake(3, '备忘.txt');
    const { files, folders } = droppedItems(data([
      item(dirEntry('项目', ['a.ts', 'b.ts']), fake(0, '项目')),
      item({ isDirectory: false, name: '备忘.txt' }, note),
    ]));
    expect(files).toEqual([note]);
    expect(await folders).toEqual([{ name: '项目', children: ['a.ts', 'b.ts'] }]);
  });
  it('条目名只取头 40 个', async () => {
    const { folders } = droppedItems(data([item(dirEntry('大', Array.from({ length: 60 }, (_, i) => `n${i}`)), fake(0, '大'))]));
    expect((await folders)[0]?.children).toHaveLength(40);
  });
  it('不是文件的条目（拖进来的文字）跳过', async () => {
    const { files, folders } = droppedItems(data([{ kind: 'string', webkitGetAsEntry: () => null, getAsFile: () => null }]));
    expect(files).toEqual([]);
    expect(await folders).toEqual([]);
  });
});

describe('挂之前拦下空的和读不了的', () => {
  const real = (name: string, body: string) => new File([body], name);
  const unreadable = (name: string) => ({ name, size: 5, slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadable')) }) }) as unknown as File;

  it('都好：全挂，没有提示', async () => {
    const a = real('a.txt', 'x');
    expect(await readable([a])).toEqual({ ok: [a], why: null });
  });
  it('空文件不挂并说「是空的」', async () => {
    const a = real('a.txt', 'x');
    expect(await readable([a, real('空.txt', '')])).toEqual({ ok: [a], why: '「空.txt」是空文件，未添加' });
  });
  it('读不了的不挂并说「读不了」', async () => {
    expect(await readable([unreadable('坏.bin')])).toEqual({ ok: [], why: '「坏.bin」无法读取，未添加' });
  });
  it('空的和读不了的一起说', async () => {
    expect((await readable([real('空.txt', ''), unreadable('坏.bin')])).why).toBe('「空.txt」是空文件，「坏.bin」无法读取，未添加');
  });
});
