import { choiceEchoes, commandOf } from '@yuan/shared';
import { z } from 'zod';
import { recordChoices, type WorkerChoice } from '../../ledger/worker-choices.ts';
import { brief } from '../question.ts';
import type { RunnerState } from './state.ts';

const MARK = 'YUAN_CHOICE:';
// 方括号去掉：说给主人时选项写成 [[改法]]。
const field = (max: number) => z.string().transform(s => brief(s.replace(/[[\]]/g, ''), max));
const schema = z.object({ did: field(100).pipe(z.string().min(1)), why: field(100).transform(s => s.replace(/^因为/, '')).default(''), instead: field(24).default('') });
// 字是一小块一小块到的：等工人动手、想下一步或这一轮结束，这段话才算说完。
const OVER = new Set(['tool_call', 'thought', 'plan']);

/**
 * 听一轮工人先做了哪些选择，当场转告主人，工人不停。
 * 规矩里叫它用 echo 说：Claude Code 会把动手前说的话改写成一段思考，标记行就没了（2.1.357 实测）。写在话里的也认。
 */
export function listenChoices(run: RunnerState, assignmentId: string): { hear: (kind: string, payload: unknown) => void; end: () => void } {
  let said = '';
  const commands = new Map<string, string>();
  const flush = (going: boolean) => {
    const lines = said.split('\n').map(l => l.trim()).filter(l => l.startsWith(MARK)).map(l => l.slice(MARK.length)); said = '';
    tell(lines, going);
  };
  const tell = (lines: string[], going: boolean) => {
    if (!lines.length || run.closing) return;
    const a = run.tickets.assignment(assignmentId); const ticket = run.tickets.get(a.ticket_id);
    if (!ticket || ticket.status === 'ended' || a.status === 'stop_requested') return;
    const choices: WorkerChoice[] = [];
    for (const line of lines) {
      try { choices.push(schema.parse(JSON.parse(line))); }
      catch (error) { run.note('worker_choice_invalid', error, { assignment_id: assignmentId }); }
    }
    if (choices.length && recordChoices(run.options.ledger, ticket, choices, going)) queueMicrotask(() => run.options.wakeRouter());
  };
  // 几处常分几条命令说，前后差一两秒：攒着，等他动手做别的再一起转告。
  let told: string[] = [];
  const tellAll = (going: boolean) => { const lines = told; told = []; tell(lines, going); };
  return {
    hear: (kind, payload) => {
      if (kind === 'message_chunk') said += (payload as { content?: { text?: string } }).content?.text ?? '';
      else if (OVER.has(kind)) flush(true);
      if (kind !== 'tool_call' && kind !== 'tool_result') return;
      const { toolCallId = '', status, rawInput } = payload as { toolCallId?: string; status?: string; rawInput?: { command?: unknown } };
      if (rawInput && Object.keys(rawInput).length) {
        const command = commandOf(rawInput.command) ?? '';
        if (choiceEchoes(command).length) commands.set(toolCallId, command);
        else tellAll(true);
      }
      if (status === 'completed') { told.push(...choiceEchoes(commands.get(toolCallId) ?? '')); commands.delete(toolCallId); }
    },
    end: () => { flush(false); tellAll(false); },
  };
}
