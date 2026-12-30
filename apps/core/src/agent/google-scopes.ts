// Google 四家 MCP 的每个工具要哪项权限（有其一就行）。工具不带凭据也全列得出来，令牌里没给的权限要到调用才报错：
// 照这张表先把用不了的摘掉，元才不会以为自己能发信。抄自各工具参考页（12-28），表里没有的工具照常给。
const full = (names: string) => names.split(' ').map((n) => (n === 'mail' ? 'https://mail.google.com/' : `https://www.googleapis.com/auth/${n}`));
const table = (rows: Record<string, string>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(rows).flatMap(([tools, scopes]) => tools.split(' ').map((t) => [t, full(scopes)])));

// send.self 只能发给自己，不算能发信。
export const GMAIL_NEEDS = table({
  'send_message reply': 'mail gmail.modify gmail.compose gmail.send',
  forward: 'mail gmail.modify',
  create_draft: 'mail gmail.modify gmail.compose gmail.drafts gmail.drafts.create',
  update_draft: 'mail gmail.modify gmail.compose gmail.drafts',
  'list_drafts get_draft': 'mail gmail.modify gmail.compose gmail.readonly gmail.drafts gmail.drafts.readonly',
  'search_threads get_thread get_message': 'mail gmail.modify gmail.readonly gmail.messages gmail.messages.readonly',
  'label_thread unlabel_thread label_message unlabel_message update_message_labels': 'mail gmail.modify gmail.messages gmail.messages.modify',
  'trash_thread untrash_thread trash_message untrash_message': 'mail gmail.modify gmail.messages gmail.messages.delete',
  'apply_sensitive_thread_label apply_sensitive_message_label mark_thread_spam unmark_thread_spam mark_message_spam unmark_message_spam': 'mail gmail.modify gmail.messages',
  list_labels: 'mail gmail.modify gmail.readonly gmail.metadata gmail.labels gmail.labels.readonly',
  create_label: 'mail gmail.modify gmail.labels gmail.labels.create',
  update_label: 'mail gmail.modify gmail.labels',
  create_filter: 'gmail.settings.basic gmail.settings.filters',
  list_filters: 'mail gmail.modify gmail.readonly gmail.settings.basic gmail.settings.filters gmail.settings.filters.readonly',
});
export const CALENDAR_NEEDS = table({
  'list_events get_event search_events': 'calendar calendar.readonly calendar.events calendar.events.readonly',
  list_calendars: 'calendar calendar.readonly calendar.calendarlist calendar.calendarlist.readonly',
  suggest_time: 'calendar calendar.readonly calendar.events calendar.events.freebusy calendar.freebusy',
  'create_event update_event delete_event respond_to_event': 'calendar calendar.events',
});
export const DRIVE_NEEDS = table({
  'get_shared_drive_metadata list_shared_drives': 'drive drive.readonly',
  'download_file_content read_file_content get_file_metadata get_file_permissions list_file_revisions list_recent_files search_files': 'drive drive.readonly drive.file',
  'add_comment_reply copy_file create_file request_access resolve_comment_thread share_file trash_file update_file upload_file_revision': 'drive drive.file',
});
export const DOCS_NEEDS = table({
  read_doc: 'documents documents.readonly drive drive.readonly drive.file',
  update_doc: 'documents drive drive.file',
});
