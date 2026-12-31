import { expect, it } from 'vitest';
import { yuanCommand } from '../src/command.ts';
import { CORE_ENTRY } from '../src/platform/entry.ts';
import { platform } from '../src/platform/index.ts';

it.skipIf(platform.info.os === 'windows')('默认数据目录不写 --data-dir；家目录下写成 ~；带空格整条加引号', () => {
  const home = '/Users/someone';
  expect(yuanCommand('/Users/someone/yuan-data', 'open', home)).toBe(`node ${CORE_ENTRY} open`);
  expect(yuanCommand('/Users/someone/yuan-test', 'open', home)).toBe(`node ${CORE_ENTRY} --data-dir ~/yuan-test open`);
  expect(yuanCommand('/srv/yuan', 'doctor', home)).toBe(`node ${CORE_ENTRY} --data-dir /srv/yuan doctor`);
  expect(yuanCommand("/Users/someone/my yuan's", 'start', home)).toBe(`node ${CORE_ENTRY} --data-dir '/Users/someone/my yuan'\\''s' start`);
});
