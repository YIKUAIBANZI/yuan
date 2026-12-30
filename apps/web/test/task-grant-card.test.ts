import { expect, it, vi } from 'vitest';
import type { InboxItem, TaskGrantDetail } from '@yuan/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InboxCard } from '../src/task-thread.tsx';

const item = (detail: Partial<TaskGrantDetail>): InboxItem => ({ id: 'i', kind: 'approval', ref_id: 'apr-1', body: {}, status: 'open', created_at: '', approvable: true, context: { task_title: '改启动页', worker: 'codex', worktree: null, branch: null },
  approval: { id: 'apr-1', ticket_id: 'tkt-1', action: 'task_grant', status: 'pending', decided_at: null, detail: { action: 'task_grant', assignment_id: 'asg-1', scope: 'ticket', why: '照着原型改', ...detail } } }) as InboxItem;
const html = (i: InboxItem) => renderToStaticMarkup(createElement(InboxCard, { item: i, read: vi.fn(), changed: vi.fn() }));
const rows = (out: string) => [...out.matchAll(/<dt>(.*?)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map((m) => [m[1], m[2]]);

it('读文件的申请卡：任务、要做什么、哪个文件、有效期、理由，批准和拒绝都在；不露内部名字', () => {
  const out = html(item({ grant: { can: 'read', path: '/Users/b/yuan-data/workspace/splash.html' }, targets: ['~/yuan-data/workspace/splash.html'], text: '' }));
  expect(rows(out)).toEqual([['任务', '改启动页'], ['要做什么', '只读一个文件'], ['目标', '~/yuan-data/workspace/splash.html'], ['有效期', '本单全程'], ['理由', '照着原型改']]);
  expect([...out.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1])).toEqual(['拒绝', '批准']);
  expect(out).not.toMatch(/task_grant|"can"|asg-1/);
});

it('浏览器的申请卡：网站和要上传的文件各占一行，一次性的写明只一次', () => {
  const out = html(item({ scope: 'once', grant: { can: 'tool', tool: 'browser', site: 'kaggle.com', files: ['/x/a.csv'] }, targets: ['kaggle.com', '/x/a.csv'], text: '' }));
  expect(rows(out).slice(1, 4)).toEqual([['要做什么', '用浏览器打开一个网站，上传指定文件'], ['目标', 'kaggle.com\n/x/a.csv'], ['有效期', '仅本单一次']]);
});

it('借登录的申请卡：要做什么、借谁的、理由，拒绝和批准两个钮', () => {
  const out = html(item({ grant: { can: 'login', app: 'claude' }, targets: ['Claude Code'], text: '' }));
  expect(rows(out).slice(1, 4)).toEqual([['要做什么', '在命令里用你的登录'], ['目标', 'Claude Code'], ['有效期', '本单全程']]);
  expect([...out.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1])).toEqual(['拒绝', '批准']);
});
