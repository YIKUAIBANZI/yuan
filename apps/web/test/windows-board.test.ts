// 元跑在 Windows 上时看板上看得见的差别：路径、系统里东西的叫法、没有的本事不画。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MachineInfo } from '@yuan/shared';
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { Composer } from '../src/composer.tsx';
import { FileCard } from '../src/file-card.tsx';
import { MAC, MachineContext } from '../src/machine.ts';
import { lastPart } from '../src/paths.ts';
import { AccessSection, accessItems } from '../src/settings/access.tsx';
import { desktopItems } from '../src/settings/desktop.tsx';
import { findSettings } from '../src/settings/sheet.tsx';
import { taskText } from '../src/task-thread.tsx';
import { Welcome } from '../src/welcome.tsx';
import { mount, nodes, text } from './intro-harness.ts';

const WINDOWS: MachineInfo = { os: 'windows', computer: '这台电脑', files: '文件资源管理器', vault: '密钥库', can: { sandbox: false, computer: false, transcribe: false } };
// 假的 useContext 读的是 context 的 _currentValue，不认 Provider。
const context = MachineContext as unknown as { _currentValue: MachineInfo };
const runOn = (machine: MachineInfo) => { context._currentValue = machine; };
afterEach(() => { runOn(MAC); vi.unstubAllGlobals(); });
const reading = (bodies: Record<string, unknown>) => vi.fn(async (path: string) => new Response(JSON.stringify(bodies[path] ?? {}), { status: path in bodies ? 200 : 404 }));

it.each([
  ['/a/b/', 'b'],
  ['C:\\Users\\x\\代码\\', '代码'],
  ['C:\\Users/x\\yuan/src', 'src'],
  ['/', '/'],
  ['代码', '代码'],
])('路径 %s 的最后一段是 %s', (path, last) => { expect(lastPart(path)).toBe(last); });

describe('工作区路径换成「任务工作区」', () => {
  it('Windows 的反斜杠路径', () => {
    expect(taskText('改了 C:\\Users\\x\\yuan-data\\worktrees\\tkt-abc123\\src\\a.ts', '修登录')).toBe('改了 任务工作区\\src\\a.ts');
  });
  it('Mac 的路径照旧', () => {
    expect(taskText('改了 /Users/x/yuan-data/worktrees/tkt-abc123/src/a.ts', '修登录')).toBe('改了 任务工作区/src/a.ts');
  });
});

describe('文件卡上在系统里打开的钮', () => {
  const card = createElement(FileCard, { file: { id: 'x', name: 'x', size: 1 }, onOpen: () => {}, onReveal: () => {} });
  it('默认叫访达', () => { expect(renderToStaticMarkup(card)).toContain('aria-label="在访达中显示"'); });
  it('Windows 上叫文件资源管理器', () => {
    const html = renderToStaticMarkup(createElement(MachineContext, { value: WINDOWS }, card));
    expect(html).toContain('aria-label="在文件资源管理器中显示"');
    expect(html).not.toContain('访达');
  });
});

describe('设置里没有的本事不列', () => {
  it('权限：Windows 上没有沙盒，别的次序不变', () => {
    expect(Object.keys(accessItems(MAC))).toEqual(['preset', 'custom', 'tmp-delete', 'sandbox', 'rules']);
    expect(Object.keys(accessItems(WINDOWS))).toEqual(['preset', 'custom', 'tmp-delete', 'rules']);
  });
  it('浏览器与电脑：Windows 上没有电脑操控，别的次序不变', () => {
    expect(Object.keys(desktopItems(MAC))).toEqual(['browser', 'profile', 'chrome', 'sites', 'computer']);
    expect(Object.keys(desktopItems(WINDOWS))).toEqual(['browser', 'profile', 'chrome', 'sites']);
  });
  it('Windows 上搜「电脑」不出「浏览器与电脑」和「电脑操控」', () => {
    vi.stubGlobal('window', {});
    const found = (machine: MachineInfo) => findSettings(['desktop'], { channels: [], machine }, t => t.includes('电脑')).map(h => h.text);
    expect(found(MAC)).toEqual(['浏览器与电脑', '电脑操控']);
    expect(found(WINDOWS)).toEqual([]);
  });
});

describe('设置 → 权限', () => {
  async function open(machine: MachineInfo) {
    runOn(machine);
    const read = reading({
      '/api/settings/policy': { policy: { preset: 'x', allow_tmp_delete: false }, presets: [], effects: [], actions: [] },
      '/api/settings/access': { sandbox: true, cards: [] },
      '/api/settings/rules': { floor: [], rules: [], hint: '' },
    });
    const page = mount(AccessSection as never, { ctx: { read, stamp: 0 } } as never);
    await page.settle();
    const shown = text(page.tree);
    const titles = nodes(page.tree).filter(e => typeof e.type === 'string' && /^h\d$/.test(e.type)).map(e => text(e));
    const sandbox = nodes(page.tree).some(e => e.props.id === 'access-sandbox');
    page.unmount();
    return { shown, titles, sandbox };
  }
  it('Mac 上有沙盒开关和「文件夹」那组', async () => {
    const { shown, titles, sandbox } = await open(MAC);
    expect(shown).toContain('只能访问指定文件夹');
    expect(titles).toContain('文件夹');
    expect(sandbox).toBe(true);
  });
  it('Windows 上接口回 sandbox: true 也不画，自动推送那组还在', async () => {
    const { shown, titles, sandbox } = await open(WINDOWS);
    expect(shown).not.toContain('只能访问指定文件夹');
    expect(titles).not.toContain('文件夹');
    expect(sandbox).toBe(false);
    expect(titles).toContain('任务完成后自动推送');
  });
});

describe('第一次用停在划线那一步', () => {
  async function open(machine: MachineInfo, paid: boolean) {
    runOn(machine);
    const next = vi.fn();
    const read = reading({ '/api/settings/access': { sandbox: true, cards: [] }, '/api/settings/usage': { limits: { month: { usd: 10 } } } });
    const card = mount(Welcome as never, {
      at: { step: 'limits', month_caps: [10, null], jobs: [], next, end: () => {} },
      brain: { data: { brains: paid ? [{ id: 'p', kind: 'api' }] : [{ id: 'claude', kind: 'cli' }] } },
      read, drafted: false, onSend: () => {},
    } as never);
    await card.settle();
    const shown = text(card.tree);
    const drawn = nodes(card.tree).length;
    const sandbox = nodes(card.tree).some(e => e.props.id === 'welcome-sandbox');
    card.unmount();
    return { next, shown, drawn, sandbox };
  }
  it('Windows 且没有按量付费的模型：自动走下一步，什么都不画', async () => {
    const { next, drawn } = await open(WINDOWS, false);
    expect(next).toHaveBeenCalledTimes(1);
    expect(drawn).toBe(0);
  });
  it('Windows 有按量付费的：只问每月费用上限', async () => {
    const { next, shown, sandbox } = await open(WINDOWS, true);
    expect(next).not.toHaveBeenCalled();
    expect(shown).toContain('每月费用上限');
    expect(shown).not.toContain('沙盒');
    expect(sandbox).toBe(false);
  });
  it('Mac 照旧画沙盒那行', async () => {
    const { next, shown, sandbox } = await open(MAC, false);
    expect(next).not.toHaveBeenCalled();
    expect(shown).toContain('在沙盒中执行任务');
    expect(sandbox).toBe(true);
  });
});

describe('输入框用不了语音输入时', () => {
  const noop = () => {};
  const render = (draft: string, mic: boolean) => renderToStaticMarkup(createElement(Composer, {
    away: false, below: false, live: true, onLatest: noop, reply: null, onClearReply: noop, steerTitle: null, onClearSteer: noop, above: null, waiting: false, onSubmit: noop, dropOver: false,
    files: [], folders: [], onRemoveFile: noop, onRemoveFolder: noop, onFiles: noop, textareaRef: { current: null }, label: '消息', placeholder: '', draft, onDraft: noop, onKeyDown: noop, onPaste: noop,
    locating: false, working: false, onStop: noop, mic, onMic: noop, capsule: null, error: '',
  }));
  it('空框和打了字都没有话筒，打了字仍能发送', () => {
    expect(render('', true)).toContain('aria-label="语音输入"');
    expect(render('', false)).not.toContain('语音输入');
    const typed = render('你好', false);
    expect(typed).not.toContain('语音输入');
    expect(typed).toContain('aria-label="发送"');
  });
});
