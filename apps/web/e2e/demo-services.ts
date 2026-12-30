// 走查用的假服务：登录页、工具名和说明照真的那几家写，都在本机，点「连接」不会真去外面注册。
import type { CatalogEntry } from '../../core/src/agent/mcp-catalog.ts';
import { CATALOG } from '../../core/src/agent/mcp-catalog.ts';
import { startFakeBearerMcp } from '../../core/test/fakes/fake-bearer-mcp.ts';
import { startFakeOauthMcp, type FakeTool } from '../../core/test/fakes/fake-oauth-mcp.ts';

const NOTION: FakeTool[] = [
  ['notion-search', 'Search', 'Search across your Notion workspace and connected sources such as Slack, Google Drive and Jira.', true],
  ['notion-fetch', 'Fetch', 'Retrieve the contents of a page, database or data source by its URL or ID.', true],
  ['notion-get-comments', 'Get comments', 'List the comments and discussions on a page.', true],
  ['notion-get-users', 'Get users', 'List the people in the workspace.', true],
  ['notion-create-pages', 'Create pages', 'Create one or more pages with the given properties and content.'],
  ['notion-update-page', 'Update page', 'Change the properties or the content of a page.'],
  ['notion-move-pages', 'Move pages', 'Move pages or databases to a new parent.'],
  ['notion-create-comment', 'Create comment', 'Add a comment to a page or reply to a discussion.'],
];
const FEISHU: FakeTool[] = [
  ['search-doc', '搜索云文档', '按关键词搜索有权限的文档和知识库', true],
  ['fetch-doc', '读取云文档', '读取一篇文档的正文', true],
  ['create-doc', '新建云文档', '用 Markdown 建一篇文档'],
  ['update-doc', '更新云文档', '追加、插入或替换文档里的内容'],
  ['send_message', '发送消息', '以你的身份给联系人或群发消息'],
];
const GMAIL: FakeTool[] = [
  ['search_threads', 'Search threads', 'Search the mailbox with Gmail query syntax.', true],
  ['get_thread', 'Get thread', 'Read every message in a thread.', true],
  ['list_labels', 'List labels', 'List the labels in the mailbox.', true],
  ['create_draft', 'Create draft', 'Write a new email and keep it as a draft.'],
  ['label_thread', 'Label thread', 'Add labels to a thread.'],
  ['trash_thread', 'Move thread to trash', 'Move a thread to the trash.'],
  ['send_message', 'Send message', 'Send an email from the connected account.'],
  ['reply', 'Reply', 'Reply to a message in its thread.'],
];
const CALENDAR: FakeTool[] = [
  ['list_events', 'List events', 'List the events on a calendar.', true],
  ['suggest_time', 'Suggest time', 'Find times when everyone is free.', true],
  ['create_event', 'Create event', 'Create an event and invite people.'],
  ['update_event', 'Update event', 'Change an event.'],
  ['delete_event', 'Delete event', 'Delete an event.'],
];
const DRIVE: FakeTool[] = [
  ['search_files', 'Search files', 'Search files by name or content.', true],
  ['read_file_content', 'Read file', 'Read the text of a file.', true],
  ['create_file', 'Create file', 'Create a file in Drive.'],
  ['share_file', 'Share file', 'Share a file with other people.'],
];
const DOCS: FakeTool[] = [
  ['read_doc', 'Read document', 'Read a Google Docs document.', true],
  ['update_doc', 'Update document', 'Edit a Google Docs document.'],
];

export const DEMO_KEY = 'demo-key';
export async function demoServices() {
  const oauth = await startFakeOauthMcp({ notion: NOTION, feishu: FEISHU, gmail: GMAIL, 'google-calendar': CALENDAR, 'google-drive': DRIVE, 'google-docs': DOCS });
  const bearer = await startFakeBearerMcp(DEMO_KEY);
  const catalog = CATALOG.map((e): CatalogEntry => 'fields' in e
    ? { ...e, spec: v => ({ url: bearer.url, headers: { Authorization: `Bearer ${Object.values(v).at(-1) ?? ''}` } }) }
    : { ...e, url: e.client ? oauth.ownUrl(e.id) : oauth.url(e.id) });
  return { oauth, bearer, catalog };
}
