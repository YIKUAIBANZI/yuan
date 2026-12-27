import type { Segment } from './navigation-fixture.ts';

export type Variant = 'paged' | 'centered' | 'timeline';
export function dotWindow(variant: Variant, active: number, size: number, count: number) {
  const start = variant === 'paged'
    ? Math.floor(active / size) * size
    : Math.max(0, Math.min(count - size, active - Math.floor(size / 2)));
  return { start, end: Math.min(count, start + size) };
}

export function keyTarget(key: string, active: number, count: number) {
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowUp' || key === 'ArrowLeft') return Math.max(0, active - 1);
  if (key === 'ArrowDown' || key === 'ArrowRight') return Math.min(count - 1, active + 1);
  return null;
}

export function loadStart(loadedStart: number, target: number, batch: number) {
  return target >= loadedStart ? loadedStart : Math.floor(target / batch) * batch;
}

export function timeRatio(at: number, first: number, last: number) {
  return first === last ? 0 : (at - first) / (last - first);
}

export function dayGroups(segments: Segment[]) {
  const groups: { day: string; segments: Segment[] }[] = [];
  for (const segment of segments) {
    const last = groups.at(-1);
    if (last?.day === segment.day) last.segments.push(segment);
    else groups.push({ day: segment.day, segments: [segment] });
  }
  return groups;
}
