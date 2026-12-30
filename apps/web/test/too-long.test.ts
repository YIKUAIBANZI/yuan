import { describe, expect, it } from 'vitest';
import { MAX_TEXT_LENGTH, aboutPrefix } from '@yuan/shared';
import { overAbout, overLength, overText } from '../src/too-long.tsx';

describe('超了几个字', () => {
  it('消息按字数算：两万个表情正好，多一个超 1', () => {
    expect(overText('😀'.repeat(MAX_TEXT_LENGTH))).toBe(0);
    expect(overText('😀'.repeat(MAX_TEXT_LENGTH + 1))).toBe(1);
  });

  it('详情页底下说的那句，前面的「关于…：」也算进去', () => {
    const room = MAX_TEXT_LENGTH - aboutPrefix({ kind: 'plan', id: '', title: '发布清单' }).length;
    expect(overAbout('plan', '发布清单', '字'.repeat(room))).toBe(0);
    expect(overAbout('plan', '发布清单', '字'.repeat(room + 1))).toBe(1);
  });

  it('core 按字符串长度数的几处：一个表情算两个', () => {
    expect(overLength('😀'.repeat(1000), 2000)).toBe(0);
    expect(overLength(`${'😀'.repeat(1000)}字`, 2000)).toBe(1);
  });
});
