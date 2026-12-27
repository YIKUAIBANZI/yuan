import type { AssistantMessage } from '@yuan/shared';
import type { WatchdogConfig } from '../../config.ts';
import type { Ledger } from '../../ledger/db.ts';
import { readArchive } from '../../memory/archive.ts';
import { HOURS, OWNER_QUIET_MS, WATCH_GAP_MS } from '../../pulse/pulse.ts';
import { FOLLOW_DAY_MAX, FOLLOW_HOURS } from '../../pulse/follow.ts';
import { DAY_MAX, pulseDoOf, stamp } from '../../pulse/store.ts';
import { OPTIONS } from '../../settings/notify.ts';
import { BACKUP_KEEP } from '../../ops/backup.ts';
import { getSetting } from '../../settings/store.ts';
import { liveBots } from '../../bots/store.ts';
import { oneLine } from '../../suggest/generate.ts';
import { dataBlock } from '../data.ts';
import type { ToolEnv, ToolFactory } from '../types.ts';

const DESCRIPTION = '主人问某条消息是哪来的（定时、提醒，还是你自己发的），或者问你自带哪些后台的事、哪些是他建的时用，只读。recent 是最近你没等他开口就说的那些话各是哪来的；builtin 是你自带、不用他建的那些后台的事。他自己建的定时用 schedule 的 list 看。照返回的说，不猜。';
const RECENT = 12;
const SAID = 60;
const HOUR = 3600_000;
const result = (details: unknown) => ({ content: [{ type: 'text' as const, text: dataBlock('tool_result', JSON.stringify(details)) }], details });

type Inbound = { id: string; source: string; schedule_name: string | null; ticket_id: string | null; conv: string | null };

export const originTools = (deps: { ledger: Ledger; watchdog: WatchdogConfig }): ToolFactory => (env) => env.bot ? [] : [{
  name: 'list_origins', label: '查来历', description: DESCRIPTION,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  execute: async () => result({ recent: recent(deps.ledger, env), builtin: builtin(deps, env) }),
}];

/** 主线上这一轮里没有主人的话、元却开了口的那几句，新的在前。 */
function recent(ledger: Ledger, env: ToolEnv) {
  const tz = env.config.timezone;
  const row = ledger.db.prepare('SELECT id,source,schedule_name,ticket_id,conv FROM inbound WHERE id=?');
  const out: { at: string; origin: string; said: string }[] = [];
  for (const e of readArchive(env.dataDir, env.config.agent.device_id).reverse()) {
    if (out.length === RECENT) break;
    if (e.type !== 'assistant_message' || e.conv !== undefined || e.reaction_to !== undefined || e.side) continue;
    const rows = (e as AssistantMessage).inbound_ids.map((id) => row.get(id) as Inbound | undefined).filter((r): r is Inbound => !!r);
    // 被打断后补发的回话也标 proactive，所以按这一轮有没有主人的话来判，不看那个标。
    if (!rows.length || rows.some((r) => r.conv !== null || r.source === 'chat' || r.source === 'side')) continue;
    out.push({ at: stamp(e.recorded_at, tz), origin: originOf(ledger, rows, tz), said: [...oneLine(e.text)].slice(0, SAID).join('') });
  }
  return out;
}

function originOf(ledger: Ledger, rows: Inbound[], tz: string): string {
  const { db } = ledger;
  for (const r of rows) {
    const pulse = db.prepare('SELECT kind,title,src_event_id FROM pulse_runs WHERE inbound_id=?').get(r.id) as { kind: 'do' | 'watch'; title: string | null; src_event_id: string | null } | undefined;
    if (pulse?.kind === 'watch') return '看到的：你说过要看的消息，隔几小时查一次';
    if (pulse?.kind === 'do') {
      const said = pulse.src_event_id ? db.prepare('SELECT created_at FROM inbound WHERE id=?').get(pulse.src_event_id) as { created_at: string } | undefined : undefined;
      return `自己先做的「${pulse.title}」${said ? `：你 ${stamp(said.created_at, tz)} 说过要做` : ''}`;
    }
    const run = db.prepare('SELECT s.key,s.name,s.deleted_at,s.id FROM schedule_runs r LEFT JOIN schedules s ON s.id=r.schedule_id WHERE r.inbound_id=?').get(r.id) as { key: string | null; name: string | null; deleted_at: string | null; id: string | null } | undefined;
    if (run) {
      if (!run.id || run.deleted_at) return `定时「${r.schedule_name}」`;
      return run.key ? `出厂定时「${run.name}」` : `你建的定时「${run.name}」`;
    }
    if (r.source === 'schedule' && r.schedule_name === '提醒') return '到点提醒：近期的事里带了提醒时刻的';
    // 忘掉那句话时 pulse_runs 那行跟着删了，来话还留着这个名字。
    if (r.source === 'schedule' && r.schedule_name === '先做') return '自己先做的一件事';
    if (r.source === 'report' || r.source === 'worker' || r.source === 'plan') {
      const tickets = db.prepare(`SELECT DISTINCT t.id,t.title FROM report_batches b, json_each(b.fact_ids) f JOIN report_facts x ON x.id=f.value JOIN tickets t ON t.id=x.ticket_id WHERE b.inbound_id=?
        UNION SELECT t.id,t.title FROM tickets t WHERE t.id=?`).all(r.id, r.ticket_id) as { id: string; title: string }[];
      const titles = tickets.map((t) => `「${t.title}」`).join('');
      if (r.id.startsWith('notify:')) return `巡检对任务${titles}的提醒`;
      const done = pulseDoOf(ledger, tickets.map((t) => t.id))[0];
      if (done) return `你 ${stamp(done.saidAt, tz)} 说过要做，元先做的那件${titles}的结果`;
      if (titles) return `任务${titles}的结果`;
    }
  }
  return `core 起的（${[...new Set(rows.map((r) => r.source))].join('、')}）`;
}

/** 元自带的后台：出厂定时照账本，其余照代码里的节奏写死；纯内部维护并成一句。 */
function builtin(deps: { ledger: Ledger; watchdog: WatchdogConfig }, env: ToolEnv): string[] {
  const { report, memory } = env.config;
  const w = deps.watchdog;
  const on = (b: boolean) => b ? '开着' : '关着';
  // 出厂定时的 cron 都是每天某时某分，主人改不了。
  const factory = (deps.ledger.db.prepare('SELECT name,cron,enabled FROM schedules WHERE key IS NOT NULL AND deleted_at IS NULL ORDER BY created_at,rowid').all() as { name: string; cron: string; enabled: number }[])
    .map((s) => { const [m = '', h = ''] = s.cron.split(' '); return `出厂定时「${s.name}」：每天 ${h.padStart(2, '0')}:${m.padStart(2, '0')} 起一轮，有要说的才发给你。现在${on(!!s.enabled)}。`; });
  const mode = OPTIONS.find((o) => o.id === report.default_mode)?.label;
  const bots = liveBots(deps.ledger.db);
  const off = bots.filter((b) => !b.pulse).map((b) => `「${b.name}」`).join('');
  return [
    ...factory,
    `每小时一拍（${HOURS[0]} 点到零点，你近 ${OWNER_QUIET_MS / HOUR} 小时说过话才跑）：你说了要做的先做起来，${HOURS[1]} 点以后做的结果第二天早上说；你说过要看的消息白天隔 ${WATCH_GAP_MS / HOUR} 小时查一次；一天最多 ${DAY_MAX} 条。现在${on(getSetting(deps.ledger, 'pulse') !== false)}。`,
    ...bots.length ? [`专岗回头看：在岗的专岗每天 ${FOLLOW_HOURS[0]} 点到 ${FOLLOW_HOURS[1]} 点之间各自看一眼你近几天找它做的事完没完、接着推什么，有话才说，只在它自己的对话里说，不发手机，不动手；合计一天最多 ${FOLLOW_DAY_MAX} 次。${off ? `关着的：${off}。` : '现在都开着。'}`] : [],
    '到点提醒：近期的事里带提醒时刻的，到点说一句。',
    `任务汇报：派出去的任务有进展就发消息给你，现在是「${mode}」${report.default_mode === 'phase' ? `，进展最快 ${report.digest_every_min} 分钟合一条` : ''}；卡住、要你批、失败了，不管哪种都会说。`,
    `巡检：一直盯着在跑的任务，${w.no_events_min} 分钟没动静先断开重连（最多 2 次），还不行、或者跑满 ${w.timeout_min} 分钟、等你批权限超过 ${w.permission_wait_min} 分钟，就发消息提醒你；同一操作连做 ${w.repeat_tool_calls} 次、同一测试连挂 ${w.test_failures} 次或超了用量上限，先叫它停再告诉你。`,
    '推荐：你静下来 10 分钟后想一批「接下来可以做」，只放任务面板，不发消息。',
    '补记：每次回完话在后台补记近期的事，不发消息。',
    `消化：你空下来 ${memory.consolidate_idle_min} 分钟后整理记忆（一天最多 ${memory.consolidate_daily_max} 次），再各一天一次总结你的口味、照你的纠正改技能（你自己写的要你批），补存白天没存成的技能，顺手给派过的任务记下仓库经验；结果放进「学到的」，晨报会带，不单独发消息。`,
    `每天的内部维护：空下来时备份账本和记忆（留最近 ${BACKUP_KEEP} 份），清掉过期的调用记录，汇总昨天的用量；聊长了把早先的对话收成摘要。都不发消息。`,
  ];
}
