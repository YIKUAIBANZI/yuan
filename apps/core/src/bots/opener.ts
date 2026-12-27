// 到岗那一轮的来话：规矩是 core 写的，同事名单包成数据块跟在后面。
import { dataBlock } from '../agent/data.ts';
import { firstSentence } from '../agent/prompt.ts';
import type { Bot } from './store.ts';

/** 到岗那段话的头一句，两版都用它开头；测试的假模型靠它认出这一轮。 */
export const OPENER_HEAD = '你刚到岗。';

const withRole = (mates: boolean) => `${OPENER_HEAD}主人把你建出来了，这条对话还是空的，这一轮由你先开口。他没给过具体的活。
1. 先看已知的：你的岗位说明、关于他的记忆${mates ? '、下面的同事' : ''}。不够就用 recall 搜一两次，再不够就上网查。
2. 开口先说一句你打算先接什么。要落到他手上一件叫得出名字的事（项目、账号、日子），不说「我可以帮你做这做那」。记忆里真没有跟这个岗有关的事，就照岗位说明说，别编。
3. 接着挑一件小的当场试做，成品直接写在回话里：一条选题、一段草稿、一份查好的清单。这一轮只能查，不动文件，不往外发。
4. 缺一样会改变做法的，才在最后问一个问题，末行给两三个现成答案。不缺就不问。
5. 岗位说明里写明了哪天、几点做，现有的定时里又没有的，才用 propose_routine 提一条。没写时间的这一轮不提，别替他定。
不自我介绍，不复述岗位说明，不说「随时叫我」。整段十来行以内，草稿不算。`;

const nameOnly = (name: string) => `${OPENER_HEAD}主人把你建出来了，只给了「${name}」这个名字，岗位说明还空着。这条对话还是空的，这一轮由你先开口。
1. 看关于他的记忆，不够就用 recall 搜一两次，猜主人建你是要做什么。
2. 猜得出来：用一两句说你猜他要你接什么，落到他手上一件叫得出名字的事；当场试做一件小的，成品直接写在回话里；最后问一句猜得对不对，末行给两三个现成答案。
3. 猜不出来：不试做，只问一个问题，要你接手哪些活，末行给两三个现成答案，从他最近在忙的事里挑。
这一轮只能查，不动文件，不往外发。岗位说明等他答了再写。`;

/** mates 是别的在岗的专岗。 */
export function openerText(bot: Pick<Bot, 'name' | 'role'>, mates: Pick<Bot, 'name' | 'role'>[]): string {
  const rules = bot.role.trim() ? withRole(mates.length > 0) : nameOnly(bot.name);
  if (!mates.length) return rules;
  return `${rules}\n${dataBlock('bots', `同事（别的专岗）：\n${mates.map((b) => `- ${b.name}${b.role.trim() && `：${firstSentence(b.role)}`}`).join('\n')}`)}`;
}
