// 一句话里哪一小句在否定、在问。补话分类和「主人说过就算点头」共用这一份，两边只是拿不准时偏的方向相反。

export const CLAUSE_BREAK = /[，,。；;！!？?\n]|\b(?:but|then)\b|但是|不过|顺便|然后|并且/iu;

/** 能不能、要不要、有没有、可以不可以……「A 不 A」都是在问。 */
export const QUESTION = /(\p{Script=Han}{1,2})[不没]\1|是否|能否|可否/u;

export const DOUBLE_NEGATIVE = /不能不|不得不|要不然?\s*$/u;

// 「别忘了推」「不用等我」是催着做；「特别」「别的」里的「别」不是不许。
const NO = String.raw`(?:(?<![特分级类区个])别(?!的|人|处)|不要|不用|无需|禁止|不允许|不准|不许|不能|不必|勿|甭|没(?:让|叫|同意|批准|答应))(?!\s*再?(?:忘|等我|问我))|(?:do\s+not|don['’]t|never|no\s+need\s+to)(?!\s*(?:forget|wait))`;
/** 否定管到结尾，中间没被顿号隔开。 */
export const NEGATED_ITEM = new RegExp(`(?:${NO})[^、]*$`, 'iu');

// 拿话当授权时偏严：「不想」「不同意」也是否定，「为什么」「…吗」也是在问；误伤了只是再问他一句。
const REFUSAL = new RegExp(`${NO}|不(?!错|管|论|仅|但|过|多|用|必)`, 'iu');
export const refusalAt = (clause: string): RegExpExecArray | null => REFUSAL.exec(clause.replace(/不能不|不得不|要不(?!要)/gu, ''));
export const asks = (clause: string): boolean => QUESTION.test(clause) || /为什么|为啥|怎么|什么时候|何时|(?:吗|么|呢)$/u.test(clause);
