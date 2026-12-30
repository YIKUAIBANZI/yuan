import { readFileSync } from 'node:fs';
import { isVia, MAIN_CONV } from '@yuan/shared';
import { archiveInbound, isSteer } from '../../bots/assign.ts';
import type { Inbound } from '../../ledger/db.ts';
import type { ArchiveEvent } from '@yuan/shared';
import { readArchive } from '../../memory/archive.ts';
import { inboundImages } from '../attachments.ts';
import { retireReceipts } from '../replay-tools.ts';
import { listSkills, recordSkillEvent } from '../skills.ts';
import { contextText } from '../view.ts';
import { mentionsIn, said, skillsIn, type Turn } from './turn.ts';
import type { RunState } from './state.ts';

/** H4：元忙着时来的话插进这一轮；工人数据和定时不插。元给专岗补的话插进正在做那张票的那一轮，不管在哪一道。 */
export function steer(state: RunState, conv?: string): void {
  const { ledger, writer, dataDir, config } = state.options;
  for (const turn of state.turns.values()) {
    if (!turn.ticket || turn.conv !== conv) continue;
    const words = fresh(state, turn).filter((p) => isSteer(p) && p.ticket_id === turn.ticket?.id);
    if (!words.length) continue;
    // 上一轮没看到、放回来的那句已经在流水里了。
    const known = new Set(readArchive(dataDir, config.agent.device_id).map((e) => e.event_id));
    for (const p of words) if (!known.has(p.id)) archiveInbound(ledger, writer, p);
    interject(state, turn, words);
  }
  const turn = state.turns.get(conv ?? MAIN_CONV);
  if (!turn) return;
  const chats = fresh(state, turn).filter((p) => p.source === 'chat');
  const last = chats.at(-1);
  if (!last) return;
  interject(state, turn, chats);
  // 主人插话进 bot 做交来的活那一轮，这一轮还是那件活，收尾照样交回元。
  turn.via = isVia(last.via) ? last.via : 'web'; if (!turn.ticket) turn.source = 'chat';
  ledger.db.prepare('UPDATE turns SET via=?,source=? WHERE id=?').run(turn.via, turn.source, turn.id);
}
/** 还没归哪一轮、也不在这一轮手里的来话。 */
function fresh(state: RunState, turn: Turn): Inbound[] {
  const known = new Set(turn.batch.map((b) => b.id));
  return state.pendingOf(turn.conv).filter((p) => p.turn_id === null && !known.has(p.id));
}
function interject(state: RunState, turn: Turn, words: Inbound[]): void {
  const { ledger, dataDir, config } = state.options;
  const events = readArchive(dataDir, config.agent.device_id);
  retireReceipts(ledger.db, turn.id);
  for (const p of words) {
    ledger.db.prepare('UPDATE inbound SET turn_id=? WHERE id=?').run(turn.id, p.id);
    turn.batch.push({ ...p, turn_id: turn.id });
    const event = events.find((e) => e.event_id === p.id);
    // 大脑没在跑（在等重试）时，下一次 attempt 按批重建上下文就带上了。
    if (!turn.brain || !event) continue;
    turn.brain.steer(p.id, briefed(state, turn, event, events), Date.parse(event.occurred_at), inboundImages(ledger, p.id));
    turn.interject?.(p.id);
  }
}
/** 主人这一轮的一句话送进大脑的样子：/技能 的正文和 @ 的路由指令拼在原话前面，由元补全背景后再派。开头和插话共用。 */
export function briefed(state: RunState, turn: Turn, e: ArchiveEvent, events: ArchiveEvent[]): string {
  const text = contextText(e);
  if (e.type !== 'user_message' || !e.entities?.length) return text;
  const { ledger, dataDir } = state.options;
  const blocks: string[] = [];
  const skillNames = skillsIn(e);
  if (skillNames.length) {
    const allSkills = listSkills(dataDir);
    for (const name of skillNames) {
      const hit = allSkills.find((s) => s.name === name);
      if (!hit) continue;
      if (!turn.injectedSkills.has(hit.name)) {
        turn.injectedSkills.add(hit.name);
        recordSkillEvent(ledger, { name: hit.name, kind: 'used', turnId: turn.id, reasons: ['explicit_slash'] });
      }
      const body = readFileSync(`${hit.path}/SKILL.md`, 'utf8').trimEnd();
      blocks.push(`主人显式调用了技能「${hit.name}」，本轮必须照这份技能执行：\n${body}\n\n技能文件夹：${hit.path}`);
    }
  }
  const mentions = mentionsIn([e]);
  const ids = turn.batch.map((b) => b.id);
  const earlier = mentionsIn(said(events, new Set(ids.slice(0, ids.indexOf(e.event_id)))));
  if (mentions.length && mentions.length + earlier.length > 1) blocks.push(`主人点名了多个目标：按句意分别派给对应工人或专岗，遵守各自指定的型号和档位。${earlier.length ? '前面点名的活照旧，除非这句说了要换。' : ''}`);
  for (const mention of mentions) {
    if (mention.target_kind === 'worker') {
      const spec = [mention.model && `型号 ${mention.model}`, mention.effort && `档位 ${mention.effort}`].filter(Boolean).join('、');
      const params = [`worker="${mention.target}"`, mention.model && `model="${mention.model}"`, mention.effort && `effort="${mention.effort}"`].filter(Boolean).join('、');
      blocks.push(`主人通过 @ 显式点名工人「${mention.target}」${spec ? `（${spec}）` : '（用该工人默认模型）'}来办这件事。你必须结合前文对话、截图/附件和已知仓库路径把任务背景、目标和验收写清楚，再调用 dispatch_task 派发（${params}${skillNames.length ? '；上面点的技能 core 会带给工人，不用填 skills' : ''}），不得私自换这个目标的工人或型号。`);
    } else {
      blocks.push(`主人通过 @ 显式点名专岗「${mention.target}」来办这件事。你必须结合前文对话和附件把任务背景、目标、交付物和验收标准写清楚，再调用 assign_bot 交给 bot="${mention.target}"。`);
    }
  }
  return blocks.length ? `${blocks.join('\n\n')}\n\n---\n${text}` : text;
}
