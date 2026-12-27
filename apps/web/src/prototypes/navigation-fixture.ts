// 全部为合成数据；索引与正文分开，初始不生成早期正文。
const topics = ['浏览器登录', '浏览器登录', '周末出游', '工具失败排查', '工作区交接', '对话导航', '照片整理'];
const dates = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-28', '2026-11-29', '2026-12-01', '2026-12-02', '2026-12-04', '2026-12-05', '2026-12-08', '2026-12-10', '2026-12-12'];
export const segments = Array.from({ length: 42 }, (_, index) => {
  const dayIndex = Math.floor(index * dates.length / 42);
  const day = dates[dayIndex] ?? dates[0] ?? '';
  const topic = topics[index % topics.length] ?? '';
  const hour = 9 + (index - Math.ceil(dayIndex * 42 / dates.length)) * 2;
  const at = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00+08:00`);
  return { id: `segment-${index + 1}`, index, topic, day, at, title: `${topic} · 第 ${index + 1} 段` };
}).sort((a, b) => a.at - b.at).map((s, index) => ({ ...s, index }));

export type Segment = typeof segments[number];
export function bodyOf(segment: Segment) {
  return [
    { who: '你', text: `继续聊${segment.topic}。这次先确认范围，再把能复现的步骤留好。` },
    { who: '元', text: `这是一段合成对话（${segment.id}）。先看眼前的结果，再往前核对上下文。同一个话题可以隔几段回来，也可以连续占几段。` },
    { who: '你', text: '把这段结论和下一步留在这里，稍后回来找。' },
    { who: '元', text: `本段结论：${segment.title}已经整理到这里。这里只演示导航，不表示真实任务已经完成。` },
  ];
}

export const questions = [
  { title: '找到最早一段浏览器登录', target: 0 },
  { title: '找到第 8 段（隔段再聊浏览器登录）', target: 7 },
  { title: '找到 11 月 29 日的第一段', target: segments.findIndex(s => s.day === '2026-11-29') },
  { title: '找到 12 月 4 日的第一段', target: segments.findIndex(s => s.day === '2026-12-04') },
  { title: '找到上一段对话', target: 40 },
  { title: '回到最新一段', target: 41 },
];
