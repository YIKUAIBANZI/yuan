import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FileCards } from '../src/file-card.tsx';
import { SentFiles } from '../src/msg-files.tsx';

// 对话和右栏里的图：框贴着图、不裁、几张一排等高。真像素在 e2e/images.spec.ts 里量；这里钉住排出这个样子的那几条样式。
const chat = readFileSync(new URL('../src/styles/chat.css', import.meta.url), 'utf8');
const tokens = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');

/** 顶层某个选择器那一条规则里的声明，按属性名取。 */
const rule = (selector: string): Record<string, string> => {
  const at = chat.indexOf(`\n${selector} {`);
  expect(at, `找不到 ${selector}`).toBeGreaterThanOrEqual(0);
  const body = chat.slice(chat.indexOf('{', at) + 1, chat.indexOf('}', at));
  return Object.fromEntries(body.split(';').map(d => d.trim()).filter(Boolean).map(d => [d.slice(0, d.indexOf(':')).trim(), d.slice(d.indexOf(':') + 1).trim()]));
};

const read = () => Promise.resolve(new Response('{}'));
const image = (id: string) => ({ id, name: `${id}.png`, size: 1 });

it('你发的图和工人交的图是同一套：一排 .msg-thumbs，每张一个能点开的框，里面就是那张图', () => {
  const mine = renderToStaticMarkup(createElement(SentFiles, { files: [{ ...image('a'), inbound_id: 'i', path: '/x/a.png', created_at: '' }], read, openId: null, onOpen: () => {} }));
  const worker = renderToStaticMarkup(createElement(FileCards, { files: [image('a')], read, openId: null, onOpen: () => {} }));
  const thumb = /<div class="msg-thumbs"><button type="button" class="msg-thumb" aria-label="a.png"[^>]*><img src="\/api\/files\/a\/raw"[^>]*\/><\/button><\/div>/;
  expect(mine).toMatch(thumb);
  expect(worker).toMatch(thumb);
  // 几张时同一处挂 data-many，等高那条规则才认得出。
  expect(renderToStaticMarkup(createElement(FileCards, { files: [image('a'), image('b')], read, openId: null, onOpen: () => {} }))).toContain('<div class="msg-thumbs" data-many="true">');
});

it('单张：上限卡在框上，框由图撑出来，不会按原图宽撑满一行留一片灰', () => {
  // 只给图卡 240 时，框按原图宽撑到整行，图缩在左边。
  expect(rule('.msg-thumb')['max-width']).toBe('min(var(--thumb), 100%)');
  expect(rule('.msg-thumb')['flex']).toBe('none');
  const img = rule('.msg-thumb img');
  expect(img['max-width']).toBe('100%');
  expect(img['max-height']).toBe('var(--thumb)');
  expect(img['object-fit']).toBeUndefined();
});

it('一排几张：顶对齐不拉伸（矮的不补灰），一样高、宽按比例，不裁', () => {
  expect(rule('.msg-thumbs')['align-items']).toBe('flex-start');
  const img = rule('.msg-thumbs[data-many] .msg-thumb img');
  expect(img['height']).toBe('var(--thumb-row)');
  expect(img['max-height']).toBe('none');
  expect(img['object-fit']).toBe('contain');
  expect(img['width']).toBeUndefined();
  expect(rule('.msg-thumbs[data-many] .msg-thumb')['max-width']).toBe('100%');
  expect(tokens).toMatch(/--thumb-row:\s*\d+px;/);
  // 哪一处的图都不裁成方块。
  expect(chat).not.toMatch(/msg-thumb[^{}]*\{[^}]*object-fit:\s*cover/);
});

it('汇报挂的那张：整页长截图认成长图（只露上面一截），手机一屏和横图不算', () => {
  const long = (width: number, height: number) => renderToStaticMarkup(createElement(FileCards, { files: [{ ...image('a'), width, height }], read, openId: null, onOpen: () => {} })).includes('data-long');
  expect(long(1280, 4000)).toBe(true);
  expect(long(390, 844)).toBe(false);
  expect(long(1280, 800)).toBe(false);
  expect(rule('.msg-cover [data-long] > img')).toMatchObject({ 'object-fit': 'cover', 'object-position': 'top' });
});
