// 快捷键和话筒按浏览器所在的电脑分两套：WINDOWS 在模块加载时就定了，换系统要重新载入。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineInfo } from '@yuan/shared';

const mac: MachineInfo = { os: 'mac', computer: '这台 Mac', files: '访达', vault: '钥匙串', can: { sandbox: true, computer: true, transcribe: true } };
const windows: MachineInfo = { os: 'windows', computer: '这台电脑', files: '文件资源管理器', vault: '密钥库', can: { sandbox: false, computer: false, transcribe: false } };

async function on(platform: 'MacIntel' | 'Win32') {
  vi.stubGlobal('navigator', { platform });
  vi.resetModules();
  return { ...await import('../src/keys.ts'), ...await import('../src/speech.ts') };
}
afterEach(() => { vi.unstubAllGlobals(); });

type Mod = 'meta' | 'ctrl' | 'alt' | 'shift';
const press = (key: string, code: string, ...mods: Mod[]) => ({ key, code, metaKey: mods.includes('meta'), ctrlKey: mods.includes('ctrl'), altKey: mods.includes('alt'), shiftKey: mods.includes('shift') });
/** 这一下认成哪个命令；哪个都不是就是 undefined。conv 后面要跟数字。 */
const named = (keys: Record<string, string>, pressed: string) => Object.entries(keys).find(([name, face]) => name === 'conv'
  ? /^[1-9]$/.test(pressed.slice(face.length)) && pressed.startsWith(face) : face === pressed)?.[0];

describe('Mac 的快捷键', () => {
  it.each([
    ['search', press('k', 'KeyK', 'meta')],
    ['search', press('k', 'KeyK', 'ctrl')],
    ['side', press('n', 'KeyN', 'meta')],
    ['newConversation', press('N', 'KeyN', 'meta', 'shift')],
    ['sidebar', press('s', 'KeyS', 'meta', 'ctrl')],
    ['workspace', press('\\', 'Backslash', 'meta')],
    ['settings', press(',', 'Comma', 'meta')],
    ['conv', press('3', 'Digit3', 'meta')],
  ])('认得出 %s（%o）', async (name, event) => {
    const { KEYS, pressed } = await on('MacIntel');
    expect(named(KEYS, pressed(event))).toBe(name);
  });
  it('单按 ⌘S 哪个都不是', async () => {
    const { KEYS, pressed } = await on('MacIntel');
    expect(named(KEYS, pressed(press('s', 'KeyS', 'meta')))).toBeUndefined();
  });
  it('随记存下认 ⌘，不认 Ctrl', async () => {
    const { saveKey } = await on('MacIntel');
    expect([saveKey({ metaKey: true, ctrlKey: false }), saveKey({ metaKey: false, ctrlKey: true })]).toEqual([true, false]);
  });
});

describe('Windows 的快捷键', () => {
  it.each([
    ['search', press('k', 'KeyK', 'ctrl')],
    ['side', press('n', 'KeyN', 'alt')],
    ['newConversation', press('O', 'KeyO', 'ctrl', 'shift')],
    ['settings', press(',', 'Comma', 'ctrl')],
    ['workspace', press('\\', 'Backslash', 'ctrl')],
    ['sidebar', press('|', 'Backslash', 'ctrl', 'shift')],
    ['conv', press('3', 'Digit3', 'alt')],
  ])('认得出 %s（%o）', async (name, event) => {
    const { KEYS, pressed } = await on('Win32');
    expect(named(KEYS, pressed(event))).toBe(name);
  });
  it.each([
    ['Ctrl+N', press('n', 'KeyN', 'ctrl')],
    ['Ctrl+Shift+N', press('N', 'KeyN', 'ctrl', 'shift')],
    ['Ctrl+W', press('w', 'KeyW', 'ctrl')],
    ['Ctrl+3', press('3', 'Digit3', 'ctrl')],
    ['Win+K', press('k', 'KeyK', 'meta')],
    ['AltGr+N', press('n', 'KeyN', 'ctrl', 'alt')],
    ['Alt+小键盘 3', press('3', 'Numpad3', 'alt')],
  ])('%s 哪个都不是', async (_name, event) => {
    const { KEYS, pressed } = await on('Win32');
    expect(named(KEYS, pressed(event))).toBeUndefined();
  });
  it('随记存下认 Ctrl，不认 Win 键', async () => {
    const { saveKey } = await on('Win32');
    expect([saveKey({ metaKey: false, ctrlKey: true }), saveKey({ metaKey: true, ctrlKey: false })]).toEqual([true, false]);
  });
});

describe('画不画话筒', () => {
  const bridge = { webkit: { messageHandlers: { yuanSpeech: { postMessage: async () => {} } } } };
  it.each([
    ['Win32', mac, {}, false],
    ['Win32', windows, {}, false],
    ['MacIntel', windows, {}, false],
    ['MacIntel', mac, {}, true],
    ['MacIntel', windows, bridge, true],
  ] as const)('浏览器 %s、core %o、window %o → %s', async (platform, machine, window, shown) => {
    const { micShown } = await on(platform);
    vi.stubGlobal('window', window);
    expect(micShown(machine)).toBe(shown);
  });
});
