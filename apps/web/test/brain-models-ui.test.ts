import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BrainView } from '@yuan/shared';
import { ModelsPage } from '../src/brain.tsx';
import type { Brain } from '../src/brain.tsx';
import { BrainPage } from '../src/brain-page.tsx';
import { ProviderModels } from '../src/provider-models.tsx';

function stubBrain(over: Partial<Brain> = {}): Brain {
  return {
    data: null,
    error: null,
    loading: false,
    loadError: null,
    clearError: vi.fn(),
    refresh: vi.fn(),
    refreshClaude: vi.fn(),
    pick: vi.fn(),
    brainPick: vi.fn(),
    clearBrainPick: vi.fn(),
    setChain: vi.fn(),
    decide: vi.fn(),
    login: vi.fn(),
    detect: vi.fn(),
    connect: vi.fn(),
    connectAll: vi.fn(),
    disconnect: vi.fn(),
    link: vi.fn(),
    saveModel: vi.fn(),
    removeModel: vi.fn(),
    saveIntent: vi.fn(),
    removeIntent: vi.fn(),
    consolidate: vi.fn(),
    notice: vi.fn(),
    label: vi.fn(),
    enable: vi.fn(),
    rename: vi.fn(),
    modelPrefs: vi.fn(),
    addAgent: vi.fn(),
    editAgent: vi.fn(),
    registry: vi.fn(),
    addRegistry: vi.fn(),
    ...over,
  };
}

it('ModelsPage：数据未就绪时显示加载态而不是白屏，失败时给出原因与重试按钮', () => {
  const loadingHtml = renderToStaticMarkup(createElement(ModelsPage, { brain: stubBrain({ loading: true }), onModel: () => {} }));
  expect(loadingHtml).toContain('正在读取模型…');
  expect(loadingHtml).toContain('role="status"');

  const failedHtml = renderToStaticMarkup(createElement(ModelsPage, { brain: stubBrain({ loadError: '连接超时' }), onModel: () => {} }));
  expect(failedHtml).toContain('读取模型列表失败：连接超时');
  expect(failedHtml).toContain('重试');
  expect(failedHtml).toContain('role="alert"');
});

it('ProviderModels：默认折叠上游标记为 hidden 且关闭的型号，不丢失数量与入口', () => {
  const view: BrainView = {
    id: 'codex',
    kind: 'cli',
    label: 'Codex',
    account: { plan: 'ChatGPT' },
    pick: { model: 'gpt-6.1-sol', effort: 'high' },
    models: [
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'gpt-legacy', label: 'GPT-Legacy', efforts: ['low'], defaultEffort: 'low', hidden: true, off: true },
    ],
  };
  const html = renderToStaticMarkup(createElement(ProviderModels, { brain: stubBrain(), view, note: '目录按当前 ChatGPT 订阅权限下发' }));
  expect(html).toContain('GPT-6.1-Sol');
  expect(html).not.toContain('GPT-Legacy');
  expect(html).toContain('显示隐藏型号（1）');
  expect(html).toContain('目录按当前 ChatGPT 订阅权限下发');
});

it('BrainPage：Codex 带 ChatGPT 订阅时展示订阅权限说明', () => {
  const view: BrainView = {
    id: 'codex',
    kind: 'cli',
    label: 'Codex',
    version: '0.165.0',
    account: { plan: 'ChatGPT' },
    pick: { model: 'gpt-6.1-sol', effort: 'high' },
    models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'high'], defaultEffort: 'high' }],
  };
  const html = renderToStaticMarkup(createElement(BrainPage, { brain: stubBrain(), view, onBack: () => {} }));
  expect(html).toContain('0.165.0');
  expect(html).toContain('目录按当前 ChatGPT 订阅权限下发');
});

it('Claude 没列出型号也能刷新，Codex 按来源提示更新范围', () => {
  const page = (view: BrainView) => renderToStaticMarkup(createElement(BrainPage, { brain: stubBrain(), view, onBack: () => {} }));
  expect(page({ id: 'claude', label: 'Claude', kind: 'cli', models: [] })).toContain('刷新模型列表');
  const codex = { command: '/fake/codex', bundled: '1.2.3', local: '2.3.4', verify: 'verify' };
  const base = { id: 'codex', label: 'Codex', kind: 'cli' as const, models: [] };
  const html = page({ ...base, version: '1.2.3', codex: { ...codex, source: 'bundled' } });
  for (const s of ['元内置版本', '本机安装版本', '1.2.3', '2.3.4', '需要升级内置 Codex', '不支持热切换']) expect(html).toContain(s);
  expect(page({ ...base, codex: { ...codex, source: 'local', bundled: null } })).not.toContain('需要升级内置 Codex');
});
