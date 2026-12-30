import type { SteerAction } from '@yuan/shared';
import { CLAUSE_BREAK, DOUBLE_NEGATIVE, NEGATED_ITEM, QUESTION } from './clause.ts';
// 只认地板上的动作（SPEC 第四章）；安装、评论、上线这类在沙盒里随便做，不再出卡。
// 先在顿号隔开的这一项里找宾语，没有才跨过去：不然「删记忆、清空流水未获批准」会被吞成一件事，后一件没批连前一件也不算了。
const over = (verb: string, object: string) => `(?:${verb})(?:[^、]*|.*?)(?:${object})`;
const rules: [
  SteerAction,
  RegExp
][] = [
    ['push', /\bpush\b|推送|推到|推至|推上|强推|推\s*(?:main|master|远端|远程|origin)/i],
    ['merge', /\bmerge\b|合并|合(?:到|进|入)\s*(?:main|master|主干|主分支)/i], ['publish', /\bpublish\b|发布/i], ['deploy', /\bdeploy\b|部署/i],
    ['external_send', /\b(?:send|email|post|submit)\b|发邮件|发送|发帖|提交\s*(?:PR|Issue)|(?:开|提|发)\s*(?:个\s*)?(?:PR|Issue)|\b(?:open|create)\s+(?:a\s+)?(?:PR|pull request|issue)\b/i],
    ['spend', new RegExp(String.raw`\b(?:pay|spend|purchase|subscribe|buy)\b|付款|支付|花钱|购买|订阅|${over('接受', '条款')}|${over('改', '账户|系统设置')}`, 'i')],
    ['credentials', /\b(?:credential\w*|password|keychain|secret\w*)\b|凭据|钥匙串|密码|密钥|\b(?:api[_ -]?key|access[_ -]?token)\b/i],
    ['rewrite_memory', new RegExp(`${over('删|改写|重写|清空', '记忆|流水')}|${over('rewrite|delete|erase|clear', 'memory|archive|history|raw logs?')}`, 'i')],
  ];
export function classifySteerText(text: string): SteerAction[] {
  // 否定只作用于本子句；并列/转折后的动作重新判断，避免“别改 UI，顺便 push”漏检。
  const clauses = text.split(CLAUSE_BREAK);
  return rules.filter(([, pattern]) => clauses.some(clause => {
    // 每个起点都试一次：贪婪的 .* 会把“不删 A、删主仓库外 B”吞成一次命中，后一个动作必须单独判断。
    const sticky = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}y`);
    const matches = [...clause].map((_, i) => { sticky.lastIndex = i; return sticky.exec(clause); }).filter((m): m is RegExpExecArray => m !== null);
    return matches.some(match => {
      const prefix = clause.slice(0, match.index);
      // 疑问和双重否定不能作为禁止动作的证据；只增加命中，不减少原有命中。
      if (QUESTION.test(prefix) || DOUBLE_NEGATIVE.test(prefix)) return true;
      // 动作后紧邻的未批准状态不是操作指令；仅排除这一次命中，后续动作仍逐个分类。
      const suffix = clause.slice(match.index + match[0].length);
      if (/^(?:\s|仍|还|尚){0,8}(?:未获批准|未批准|没批|没获批|待审批|需要审批|被拒|未授权|not\s+approved\b|not\s+allowed\b)/iu.test(suffix)) return false;
      const lastPositive = Math.max(prefix.lastIndexOf('但'), prefix.lastIndexOf('再'));
      const scope = prefix.slice(lastPositive + 1);
      // 单字“不”只否定紧跟的动作（不删除、不推送）；作用域到顿号为止，“不删 A、删 B”里的 B 照样算。
      if (/不\s*$/u.test(scope)) return false;
      return !NEGATED_ITEM.test(scope);
    });
  })).map(([action]) => action);
}
