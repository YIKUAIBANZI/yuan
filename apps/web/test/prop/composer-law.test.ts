import { expect, it, test } from 'vitest';
import { builtinCommands } from '../../../core/src/commands/registry.ts';
import { messageFields } from '../../../core/src/http/message-body.ts';
import { detectTrigger, parseCommandInput, type CommandsResponse } from '@yuan/shared';
import { applySuggestion, buildSuggestions, composeSubmission } from '../../src/composer-commands.ts';
import { fileSize } from '../../src/format.ts';
import { everyOne, forAll } from '../../../core/test/prop/kit.ts';

const ACTIONS = ['status', 'report', 'help', 'stop', 'undo', 'brain', 'pulse', 'awake'];
const catalog: CommandsResponse = {
  commands: [...ACTIONS.map((name) => ({ name, label: name, description: '', kind: 'action' as const })), { name: 'write', label: 'write', description: '', kind: 'skill' as const }],
  participants: [{ id: 'claude', label: 'Claude', kind: 'worker', description: '', models: [] }],
};

/** 光标在末尾时，补全列表里给出的每个动作，选了再发都要认成那个动作。 */
function picked(draft: string): { offered: number; lost: string[] } {
  const trigger = detectTrigger(draft, draft.length, catalog);
  const items = trigger ? buildSuggestions(trigger, catalog).filter((i) => i.kind === 'action') : [];
  const lost = items.filter((item) => {
    const next = applySuggestion(draft, trigger as NonNullable<typeof trigger>, item).draft;
    return !parseCommandInput(next, catalog).directives.some((d) => d.kind === 'action' && d.name === item.value);
  }).map((i) => i.value);
  return { offered: items.length, lost };
}

it('开头打斜杠补出来的动作发出去就是那个动作', async () => {
  let offered = 0;
  await forAll((d) => d.pick(['', ' ', '  ', '\n', ' \n ']) + '/' + d.text(['s', 't', 'o', 'p', 'h', 'e'], 4), (draft) => {
    const got = picked(draft); offered += got.offered; expect(got.lost).toEqual([]);
  });
  expect(offered).toBeGreaterThan(100);
});

test('补全列出的动作发出去一定被认成动作', async () => {
  await forAll((d) => d.pick(['', '你好\n', 'a\n', '\n']) + d.pick(['', ' ']) + '/' + d.text(['s', 't', 'o', 'p'], 3), (draft) => expect(picked(draft).lost).toEqual([]));
});

const before = ['', ' ', '\n', '你好', 'a ', '/help ', '/HELP\n', '@claude ', '/write ', '\n\n', '`', '```'];
const after = ['', ' 好', '\n更多', '\n/stop'];

it('任何一行打斜杠：列出的动作都认，列出的技能都带得上，只有开头那一个列动作', async () => {
  let actions = 0; let skills = 0;
  await forAll((d) => ({ head: d.text(before, 4), q: d.pick(['', 's', 'w', 'wr', 'st']), tail: d.pick(after) }), ({ head, q, tail }) => {
    const draft = `${head}/${q}${tail}`; const cursor = head.length + 1 + q.length;
    const trigger = detectTrigger(draft, cursor, catalog);
    const items = trigger ? buildSuggestions(trigger, catalog) : [];
    // 整段话以动作命令开头时，后面都是它的参数：技能和指派都不列。
    const led = /^\s*\/help\s/i.test(head);
    if (led) expect(items).toEqual([]);
    for (const item of items.filter((i) => i.kind === 'action' || i.kind === 'skill')) {
      const next = applySuggestion(draft, trigger as NonNullable<typeof trigger>, item).draft;
      if (item.kind === 'action') { actions++; expect(head.trim()).toBe(''); expect(parseCommandInput(next, catalog).directives[0]).toMatchObject({ kind: 'action', name: item.value }); }
      else { skills++; expect(composeSubmission(next, catalog).entities).toContainEqual(expect.objectContaining({ name: item.value })); }
    }
    // 反方向：该列的没被收掉。开头列得出动作；换行或空格后面列得出技能。
    if (!head.includes('`') && !led) {
      if (head.trim() === '' && 'stop'.startsWith(q)) expect(items.map((i) => i.value)).toContain('stop');
      if (/(^|\s)$/.test(head) && 'write'.startsWith(q) && q !== '') expect(items.map((i) => i.value)).toContain('write');
    }
  }, { runs: 1500 });
  expect(actions).toBeGreaterThan(100); expect(skills).toBeGreaterThan(100);
});

it('动作命令后面打斜杠或 @ 什么都不弹；别的话后面照常弹', () => {
  const kind = (draft: string) => detectTrigger(draft, draft.length, catalog)?.kind;
  expect(everyOne(ACTIONS, (name) => {
    for (const lead of ['', ' \n']) for (const tail of [' /', ' 好 /w', '\n/', ' @', '\n@cl']) expect(kind(`${lead}/${name}${tail}`)).toBeUndefined();
  })).toBe(ACTIONS.length);
  for (const head of ['/write ', '/helper ', '你好 /help ']) {
    expect(kind(`${head}/`)).toBe('command');
    expect(kind(`${head}@`)).toBe('participant');
  }
});

it('命令的参数只在开头那个命令后面补', () => {
  const full = builtinCommands();
  const withArgs = full.filter((c) => c.kind === 'action' && c.options?.length);
  expect(everyOne(withArgs, (c) => {
    const kind = (draft: string) => detectTrigger(draft, draft.length, { commands: full, participants: [] })?.kind;
    for (const lead of ['', ' ', '\n']) expect(kind(`${lead}/${c.name} `)).toBe('command_arg');
    expect(kind(`你好\n/${c.name} `)).toBeUndefined();
  })).toBeGreaterThan(0);
});

const names = builtinCommands().filter((c) => c.kind === 'action').map((c) => c.name);
const real: CommandsResponse = { commands: builtinCommands(), participants: [] };

it('斜杠后面还有斜杠时，补全框不弹命令', () => {
  expect(everyOne(names, (name) => expect(detectTrigger(`/${name}/x`, name.length + 3, real)).toBeNull())).toBe(names.length);
  expect(names.length).toBeGreaterThanOrEqual(8);
});

test.fails('像路径一样带第二个斜杠的话永远不当命令', () => {
  everyOne(names, (name) => expect(parseCommandInput(`/${name}/health 这个接口挂了`, real).directives).toEqual([]));
});

const passes = (draft: string) => {
  const { entities } = composeSubmission(draft, catalog);
  return messageFields.entities.safeParse(entities).success;
};
const piece = ['@claude ', '/write ', '好', ' ', '\n', '😀', '`', '/help '];

it('不超过二十个指派、参数不超过两千字的草稿实体都收', async () => {
  let withEntity = 0;
  await forAll((d) => d.text(piece, 18), (draft) => { if (composeSubmission(draft, catalog).entities.length) withEntity++; expect(passes(draft)).toBe(true); });
  expect(withEntity).toBeGreaterThan(100);
});

test.fails('两万字以内的命令参数再长也不会因为实体被拒', async () => {
  await forAll((d) => d.int(1, 19_000), (n) => expect(passes(`/help ${'好'.repeat(n)}`)).toBe(true), { runs: 40 });
});

test.fails('两万字以内指派写得再多也不会因为实体被拒', async () => {
  await forAll((d) => d.int(1, 100), (n) => expect(passes('@claude '.repeat(n))).toBe(true), { runs: 40 });
});

const UNIT: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
const sizes = [0, 1024, 1024 ** 2, 1024 ** 3].flatMap((edge) => Array.from({ length: 2049 }, (_, i) => edge - 1024 + i)).filter((n) => n >= 0);
const read = (n: number) => { const [num, unit] = fileSize(n).split(' ') as [string, string]; return { num: Number(num), bytes: Number(num) * (UNIT[unit] as number) }; };

it('单位边界附近，文件大小换回字节随实际大小只增不减', () => {
  let last = 0;
  const n = everyOne([...new Set(sizes)].sort((a, b) => a - b), (bytes) => { const got = read(bytes).bytes; expect(got).toBeGreaterThanOrEqual(last); last = got; });
  expect(n).toBeGreaterThan(6000);
});

test.fails('文件大小的数字永远小于一千零二十四', () => {
  everyOne(sizes, (bytes) => expect(read(bytes).num).toBeLessThan(1024));
});
