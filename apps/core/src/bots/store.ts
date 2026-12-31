// bot 表的读写。一个 bot 一条 kind='bot' 的对话，对话行上的 bot_id 指回它。
import type Database from 'better-sqlite3';
import { spareLook } from '@yuan/shared';
import type { BotBrain, Look, ProposalState } from '@yuan/shared';
import { newId } from '../ledger/ids.ts';
import { insertConv } from '../conversations/store.ts';

/** bot 连同它那条对话的 id；skills 已解开成数组，brain 三列合成一个，没挑是 null。 */
export type Bot = { id: string; name: string; role: string; skills: string[]; mcp: string[]; worker: string | null; status: 'proposed' | 'live' | 'retired'; conv: string; brain: BotBrain | null; look: Look | null; /** 每天回头看一眼的开关。 */ pulse: boolean; /** 定下来的资料文件夹；null 是默认的，见 folder.ts。 */ folder: string | null };
type Row = Omit<Bot, 'skills' | 'mcp' | 'brain' | 'look' | 'pulse'> & { skills: string; mcp: string; look: string | null; pulse: number; brain: string | null; brain_model: string | null; brain_effort: string | null };

const COLUMNS = 'b.id, b.name, b.role, b.skills, b.mcp, b.worker, b.status, b.look, b.pulse, b.folder, b.brain, b.model AS brain_model, b.effort AS brain_effort, c.id AS conv';
const SELECT = `SELECT ${COLUMNS} FROM bots b JOIN conversations c ON c.bot_id = b.id AND c.kind = 'bot'`;
const toBot = ({ brain, brain_model, brain_effort, ...r }: Row): Bot =>
  ({ ...r, skills: JSON.parse(r.skills) as string[], mcp: JSON.parse(r.mcp) as string[], look: r.look === null ? null : JSON.parse(r.look) as Look, pulse: r.pulse === 1, brain: brain === null ? null : { brain, model: brain_model, effort: brain_effort } });
const parse = (r: Row | undefined): Bot | undefined => r && toBot(r);

export function liveBots(db: Database.Database): Bot[] {
  return (db.prepare(`${SELECT} WHERE b.status = 'live' ORDER BY b.created_at, b.rowid`).all() as Row[]).map(toBot);
}
/** 这一轮装哪几台外部服务（自带的浏览器、电脑操控不走这里，都装）：bot 只带自己认领的；一台都没认领的 bot 和元，带没人认领的。 */
export function mcpFor(db: Database.Database, bot?: Bot): (server: string) => boolean {
  if (bot?.mcp.length) return (server) => bot.mcp.includes(server);
  const taken = new Set(liveBots(db).flatMap((b) => b.mcp));
  return (server) => !taken.has(server);
}
/** 不论在不在岗。 */
export function getBot(db: Database.Database, id: string): Bot | undefined {
  return parse(db.prepare(`${SELECT} WHERE b.id = ?`).get(id) as Row | undefined);
}
/** 这条对话是哪个 bot 的：bot 自己那条，或挂在它下面的旁聊。 */
export function botOfConv(db: Database.Database, conv: string): Bot | undefined {
  return parse(db.prepare(`${SELECT} JOIN conversations x ON c.id = CASE WHEN x.kind = 'bot' THEN x.id ELSE x.parent_id END WHERE x.id = ?`).get(conv) as Row | undefined);
}
/** 名字不分大小写：聊天里 @ 它就是这么认的。以前建下的只差大小写的两个，先认一字不差的。 */
export function named<T extends { name: string }>(bots: T[], name: string): T | undefined {
  return bots.find((b) => b.name === name) ?? bots.find((b) => b.name.toLowerCase() === name.toLowerCase());
}
/** 在岗的 bot 里有没有叫这个名字的（except 是改名的那个自己）。 */
export function nameTaken(db: Database.Database, name: string, except?: string): boolean {
  return named(liveBots(db).filter((b) => b.id !== except), name) !== undefined;
}
/** 在岗还没有头像的，按到岗先后各发一个在岗的都没在用的。发了就记下：改名、别的 bot 退役都不会让它变脸。 */
export function dealLooks(db: Database.Database): void {
  const used = liveBots(db).flatMap((b) => b.look ?? []);
  for (const bot of liveBots(db).filter((b) => b.look === null)) {
    const look = spareLook(bot.name, used);
    updateBot(db, bot.id, { look }); used.push(look);
  }
}
/** bot 和它那条对话一起建，在左栏上区排最后。 */
export function insertBot(db: Database.Database, o: { name: string; role: string; skills: string[]; at: string }): Bot {
  const id = newId('bot');
  db.transaction(() => {
    db.prepare("INSERT INTO bots (id,name,role,skills,status,created_at,settled_at) VALUES (?,?,?,?,'live',?,?)").run(id, o.name, o.role, JSON.stringify(o.skills), o.at, o.at);
    insertConv(db, { kind: 'bot', parent: null, bot: id, at: o.at });
    dealLooks(db);
  })();
  return getBot(db, id) as Bot;
}

// 元提议的：reason 非空的行。提议中的还没有对话行，点了创建才建，所以不能走上面 JOIN 的那几个查询。
export type Proposal = { id: string; name: string; role: string; skills: string[]; status: Bot['status']; conv: string | null; archived: boolean };
const PROPOSAL = "SELECT b.id, b.name, b.role, b.skills, b.status, c.id AS conv, c.archived_at FROM bots b LEFT JOIN conversations c ON c.bot_id = b.id AND c.kind = 'bot' WHERE b.reason IS NOT NULL";
type ProposalRow = Omit<Proposal, 'skills' | 'archived'> & { skills: string; archived_at: string | null };
const parseProposal = ({ archived_at, ...r }: ProposalRow): Proposal => ({ ...r, skills: JSON.parse(r.skills) as string[], archived: archived_at !== null });

export function insertProposal(db: Database.Database, o: { name: string; role: string; skills: string[]; reason: string; domain: string | null; at: string }): string {
  const id = newId('bot');
  db.prepare("INSERT INTO bots (id,name,role,skills,status,reason,domain,created_at) VALUES (?,?,?,?,'proposed',?,?,?)").run(id, o.name, o.role, JSON.stringify(o.skills), o.reason, o.domain, o.at);
  return id;
}
export function getProposal(db: Database.Database, id: string): Proposal | undefined {
  const r = db.prepare(`${PROPOSAL} AND b.id = ?`).get(id) as ProposalRow | undefined;
  return r && parseProposal(r);
}
/** 同名的、主人还没定的那条。 */
export function openProposal(db: Database.Database, name: string): string | undefined {
  return named(db.prepare("SELECT id, name FROM bots WHERE status = 'proposed' AND reason IS NOT NULL").all() as { id: string; name: string }[], name)?.id;
}
/** 提议转正：和 insertBot 一样连同对话一起建，排在左栏上区最后。 */
export function settleProposal(db: Database.Database, id: string, at: string): Bot {
  db.transaction(() => {
    setStatus(db, id, 'live', at);
    insertConv(db, { kind: 'bot', parent: null, bot: id, at });
    dealLooks(db);
  })();
  return getBot(db, id) as Bot;
}
/** 元提过的全部，按提的先后。 */
export function proposalStates(db: Database.Database): ProposalState[] {
  return (db.prepare(`${PROPOSAL} ORDER BY b.created_at, b.rowid`).all() as ProposalRow[]).map(parseProposal).map((p) => ({ id: p.id, name: p.name,
    state: p.status === 'proposed' ? 'open' : p.conv ? 'created' : 'declined', ...(p.conv && !p.archived && { conv: p.conv }) }));
}
/** 主人说过不用的，新的在前。 */
export function declinedProposals(db: Database.Database, limit: number): { name: string; role: string }[] {
  return db.prepare(`${PROPOSAL} AND b.status = 'retired' AND c.id IS NULL ORDER BY b.settled_at DESC, b.rowid DESC LIMIT ?`).all(limit) as { name: string; role: string }[];
}
export function openProposals(db: Database.Database): string[] {
  return (db.prepare(`${PROPOSAL} AND b.status = 'proposed' ORDER BY b.created_at, b.rowid`).all() as ProposalRow[]).map((r) => r.name);
}
/** 这一刻以后到岗说过话、主人还没在它对话里回过的，先到岗的在前。 */
export function unansweredBots(db: Database.Database, since: Date): string[] {
  return (db.prepare(`${SELECT} JOIN turns t ON t.id = 'turn-opener:' || b.id AND t.source = 'opener' AND t.status = 'replied'
    WHERE b.status = 'live' AND t.ended_at >= ? AND NOT EXISTS (SELECT 1 FROM inbound i WHERE i.conv = c.id AND i.source = 'chat') ORDER BY t.ended_at`).all(since.toISOString()) as Row[]).map((r) => r.name);
}
export function updateBot(db: Database.Database, id: string, p: { name?: string; role?: string; skills?: string[]; mcp?: string[]; worker?: string | null; brain?: BotBrain | null; look?: Look | null; pulse?: boolean; folder?: string | null }): void {
  const brain = p.brain === undefined ? {} : { brain: p.brain?.brain ?? null, model: p.brain?.model ?? null, effort: p.brain?.effort ?? null };
  const sets = Object.entries({ name: p.name, role: p.role, skills: p.skills && JSON.stringify(p.skills), mcp: p.mcp && JSON.stringify(p.mcp), worker: p.worker, folder: p.folder, look: p.look && JSON.stringify(p.look), pulse: p.pulse === undefined ? undefined : Number(p.pulse), ...brain }).filter(([, v]) => v !== undefined);
  if (sets.length) db.prepare(`UPDATE bots SET ${sets.map(([k]) => `${k}=?`).join(',')} WHERE id=?`).run(...sets.map(([, v]) => v), id);
}
/** 谁学会的挂给谁：已经带着就不动。 */
export function attachSkill(db: Database.Database, id: string, skill: string): void {
  const bot = getBot(db, id);
  if (bot && !bot.skills.includes(skill)) updateBot(db, id, { skills: [...bot.skills, skill] });
}
export function setStatus(db: Database.Database, id: string, status: Bot['status'], at: string): void {
  db.prepare('UPDATE bots SET status=?, settled_at=? WHERE id=?').run(status, at, id);
}
/** 退役了的、对话还在归档里的，新归档的在前。 */
export function retiredBots(db: Database.Database): (Bot & { archived_at: string })[] {
  return (db.prepare(`SELECT ${COLUMNS}, c.archived_at FROM bots b JOIN conversations c ON c.bot_id = b.id AND c.kind = 'bot'
    WHERE b.status = 'retired' AND c.archived_at IS NOT NULL ORDER BY c.archived_at DESC, c.rowid DESC`).all() as (Row & { archived_at: string })[])
    .map(({ archived_at, ...r }) => ({ ...toBot(r), archived_at }));
}
