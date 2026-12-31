import { describe, expect, it } from 'vitest';
import { clock, elapsedWords, excerpt, fileSize, fileIcon, previewKind, placeSys, summaryText } from '../src/format.ts';

describe('fileSize', () => {
  it('B、KB 取整，MB 以上一位小数', () => {
    expect(fileSize(512)).toBe('512 B');
    expect(fileSize(1024)).toBe('1 KB');
    expect(fileSize(18 * 1024 + 300)).toBe('18 KB');
    expect(fileSize(2.4 * 1024 * 1024)).toBe('2.4 MB');
    expect(fileSize(1.2 * 1024 ** 3)).toBe('1.2 GB');
  });
});

describe('elapsedWords', () => {
  it('秒、分、小时加分', () => {
    expect(elapsedWords(40_000)).toBe('40 秒');
    expect(elapsedWords(14 * 60_000 + 20_000)).toBe('14 分');
    expect(elapsedWords(65 * 60_000)).toBe('1 小时 5 分');
    expect(elapsedWords(2 * 3600_000)).toBe('2 小时');
  });
});

describe('clock', () => {
  it('不到一小时写 分:秒，一小时起写 时:分:秒，秒数四舍五入', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(8)).toBe('0:08');
    expect(clock(12 * 60 + 30)).toBe('12:30');
    expect(clock(59.6)).toBe('1:00');
    expect(clock(3599)).toBe('59:59');
    expect(clock(3599.6)).toBe('1:00:00');
    expect(clock(3600 + 2 * 60 + 30)).toBe('1:02:30');
  });
});

describe('fileIcon', () => {
  it('按扩展名挑图标', () => {
    expect(fileIcon('a.md')).toBe('file');
    expect(fileIcon('a.PDF')).toBe('file');
    expect(fileIcon('a.png')).toBe('image');
    expect(fileIcon('a.zip')).toBe('blank');
    expect(fileIcon('Makefile')).toBe('blank');
  });
  it('视频单独一种图标，大小写都认', () => {
    for (const name of ['a.mp4', 'a.M4V', 'a.Mov', 'a.WEBM']) expect(fileIcon(name), name).toBe('video');
  });
});

describe('previewKind', () => {
  it('图片、文本、其余', () => {
    expect(previewKind('a.png')).toBe('image');
    expect(previewKind('notes.md')).toBe('text');
    expect(previewKind('a.pdf')).toBe('pdf');
    expect(previewKind('page.html')).toBe('web');
    expect(previewKind('Page.HTM')).toBe('web');
  });
  it('PDF 和视频，大小写都认；不认的照旧看不了', () => {
    expect(previewKind('报告.PDF')).toBe('pdf');
    for (const name of ['a.mp4', 'a.M4V', 'a.Mov', 'a.WEBM']) expect(previewKind(name), name).toBe('video');
    for (const name of ['a.avi', 'a.mkv', 'mp4', 'pdf', 'a.zip']) expect(previewKind(name), name).toBe('none');
  });
});

describe('summaryText', () => {
  it('把各段拼成读屏文字', () => {
    expect(summaryText([{ text: '搜了 2 次', tone: 'done' }, { text: ' · ', tone: 'done' }, { text: '在读文件', tone: 'now' }])).toBe('搜了 2 次 · 在读文件');
  });
});

describe('placeSys', () => {
  const m = (id: string, turn_id: string | null, at: string) => ({ event_id: id, turn_id, occurred_at: at });
  const s = (id: string, turn_id: string | null, at: string) => ({ id, turn_id, text: id, created_at: at });
  it('有 turn 的挂在那一轮的消息前，没有的按时间插，晚于所有消息的放末尾', () => {
    const { before, tail } = placeSys(
      [m('a', null, '2026-01-01T00:00:00Z'), m('b', 't1', '2026-01-01T00:10:00Z'), m('c', 't2', '2026-01-01T00:20:00Z')],
      [s('s1', 't2', '2026-01-01T00:19:00Z'), s('s2', null, '2026-01-01T00:05:00Z'), s('s3', null, '2026-01-01T01:00:00Z')],
    );
    expect(before.get('c')?.map(x => x.id)).toEqual(['s1']);
    expect(before.get('b')?.map(x => x.id)).toEqual(['s2']);
    expect(tail.map(x => x.id)).toEqual(['s3']);
  });
  it('消息带时区、灰字是 UTC：按真正的先后，不按字面', () => {
    const { before, tail } = placeSys([m('a', null, '2026-01-01T08:00:00+08:00'), m('b', null, '2026-01-01T09:00:00+08:00')],
      [s('s1', null, '2026-01-01T00:30:00.000Z'), s('s2', null, '2026-01-01T01:30:00.000Z')]);
    expect(before.get('b')?.map(x => x.id)).toEqual(['s1']);
    expect(tail.map(x => x.id)).toEqual(['s2']);
  });
});

describe('excerpt', () => {
  it('标题、列表、强调的记号都不要，链接只留字，网址截断了也一样', () => {
    expect(excerpt('# 简报\n- **来源**：[News18](https://a.example/x)、`v2`')).toBe('来源：News18、v2');
    expect(excerpt('见 [News18](https://www.news18.com/te')).toBe('见 News18');
    expect(excerpt('数组 a[0] 照旧')).toBe('数组 a[0] 照旧');
  });
});
