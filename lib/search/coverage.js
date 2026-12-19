import { CJK } from "./tokenizer.js";
/**
 * 「命中弱」的判断：没有记录同时命中全部查询 token 时，看排第一的那条对上了查询的多少。
 * 查询先按空白切成词，再按文字种类切开：CJK 连续段去掉虚词后剩下的内容段，其他文字的整词。逐词命中条数也按这套分组数。
 * 纯函数，不碰存储与分词器状态。这是给模型的反馈信号，不替它下结论：词面分不出「库里没有答案」和「对的记忆换了说法」，
 * 所以缺了哪些关键词如实列出，由模型结合结果内容判断；「命中弱」只留给首条连一半都没对上的情况。
 */
/**
 * 首条覆盖的查询内容低于这个比例（不到一半）算弱。取更高的值时，首条正确的部分命中大多也会判弱
 * （模型自己写查询时尤其明显），判弱就失去了区分度。依据见 scripts/eval-search.ts「命中弱」一节；改之前先跑它。
 */
export const WEAK_COVERAGE_BELOW = 0.5;
/**
 * 去掉虚词后 2 到这个字数的 CJK 词按关键词看（术语多在四字以内）；更长的按句子看，各内容段只计入覆盖度，
 * 紧跟疑问词的那段除外（见 ASKED_AFTER）。
 */
export const KEYWORD_MAX_CJK_CHARS = 4;
/**
 * 查询里的虚词（疑问词、语气词、助词）：不算查询内容，不计入覆盖度，也把句子切成内容段——跨过虚词的二字碎片
 * （「怎么热生效」的「么热」）不算覆盖。按最长匹配从左到右剥，所以多字的放前面。单字只收几乎不出现在技术实词里的，
 * 「在」「是」偶尔会拆开「现在」这类词，只少算一两个字，不影响判断。
 */
export const FUNCTION_WORDS = [
    "when", "Why", "what to do", "How about it", "Yes or no", "Do you want", "can it", "Is there any",
    "how", "how", "What", "Which", "Which", "where", "where", "how", "should", "need", "whether", "Can", "one time", "generally", "still", "How many", "how long",
    "of", "Got it", "?", "Woolen cloth", "Bar", "ah", "ah", "What?", "exist", "yes",
];
/** 英文虚词（冠词、介词、助动词、疑问词），同中文虚词：不算查询内容，也不计入覆盖度。按小写比较。 */
const ENGLISH_FUNCTION_WORDS = new Set([
    'a', 'an', 'the',
    'about', 'after', 'at', 'before', 'between', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'onto', 'over', 'per', 'to', 'under', 'via', 'with', 'within', 'without',
    'am', 'are', 'be', 'been', 'being', 'can', 'could', 'did', 'do', 'does', 'had', 'has', 'have', 'is', 'may', 'might', 'must', 'shall', 'should', 'was', 'were', 'will', 'would',
    'how', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why',
]);
/**
 * 句子里紧跟着这些疑问词（前面可带「是」）的内容段是问的东西：「数据库连接池的密码是什么」的「密码」、「部署脚本的超时是多少」的「超时」。
 * 首条话题对上却没有它，多半没答到点子上，所以按关键词看。只认紧跟的，句中其余短段（「侧栏里」「算出来」）照旧只计入覆盖度。
 */
const ASKED_AFTER = /^是?(?:什么|多少|多久|哪个|哪些|哪里|哪儿)/;
const SCRIPT_RUN = new RegExp(`[${CJK}]+|[^${CJK}]+`, 'gu');
const IS_CJK = new RegExp(`[${CJK}]`, 'u');
const EDGE_PUNCT = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
/** CJK 段按虚词切成内容段。 */
export function contentSegments(run) {
    const chars = [...run];
    const out = [];
    let current = '';
    for (let i = 0; i < chars.length;) {
        const fw = FUNCTION_WORDS.find(w => chars.slice(i, i + [...w].length).join('') === w);
        if (fw !== undefined) {
            if (current !== '')
                out.push(current);
            current = '';
            i += [...fw].length;
        }
        else {
            current += chars[i];
            i++;
        }
    }
    if (current !== '')
        out.push(current);
    return out;
}
/** 一个词在某条记录里对上了多少：CJK 内容段逐字算（整个落在段内、且命中的查询 token 盖住的字），非 CJK 词按 token 算。 */
function unitCover(unit, tokens, hits) {
    if (!unit.byChar)
        return { covered: unit.tokens.filter(i => hits[i]).length, total: unit.tokens.length };
    const chars = [...unit.label];
    const covered = new Array(chars.length).fill(false);
    tokens.forEach((token, i) => {
        if (!hits[i])
            return;
        const tok = [...token];
        for (let s = 0; s + tok.length <= chars.length; s++) {
            if (tok.every((c, k) => chars[s + k] === c))
                for (let k = 0; k < tok.length; k++)
                    covered[s + k] = true;
        }
    });
    return { covered: covered.filter(Boolean).length, total: chars.length };
}
const isFull = (unit, tokens, hits) => {
    const c = unitCover(unit, tokens, hits);
    return c.covered === c.total;
};
/**
 * 查询切词。tokens 是执行器清洗后的查询 token（去重、剔除噪声），tokenize 是查询与记录共用的分词器。
 * 不产生 token 的词（纯数字、标点）、英文虚词和只有虚词的 CJK 段剔掉。
 */
export function groupQueryTerms(query, tokens, tokenize) {
    const index = new Map(tokens.map((t, i) => [t, i]));
    const tokenIds = (text) => [...new Set(tokenize(text).map(t => index.get(t)).filter((i) => i !== undefined))];
    const groups = [];
    for (const word of query.split(/\s+/)) {
        for (const [part] of word.matchAll(SCRIPT_RUN)) {
            if (IS_CJK.test(part)) {
                const segments = contentSegments(part);
                let rest = part;
                for (const label of segments) {
                    rest = rest.slice(rest.indexOf(label) + label.length);
                    const n = [...label].length;
                    const isAsked = ASKED_AFTER.test(rest);
                    groups.push({ units: [{ label, byChar: true, tokens: [] }], keyword: n >= 2 && n <= KEYWORD_MAX_CJK_CHARS && (segments.length === 1 || isAsked) });
                }
                continue;
            }
            const label = part.replace(EDGE_PUNCT, '');
            if (ENGLISH_FUNCTION_WORDS.has(label.toLowerCase()))
                continue;
            const ids = tokenIds(part);
            if (ids.length > 0)
                groups.push({ units: [{ label, byChar: false, tokens: ids }], keyword: true });
        }
    }
    return groups;
}
/** 覆盖度里一个 CJK 字的权重：两个汉字约等于一个英文词，中英混写的查询不因首条用哪种语言写而判定不同。纯中文或纯英文的查询比例不受影响。 */
const CJK_CHAR_WEIGHT = 0.5;
/** 判首条：hits 是这条记录对各查询 token 的命中（下标同 tokens）。 */
export function judgeTopHit(groups, tokens, hits) {
    let covered = 0;
    let total = 0;
    const missingKeywords = [];
    for (const g of groups) {
        const best = g.units.map(u => ({ ...unitCover(u, tokens, hits), weight: u.byChar ? CJK_CHAR_WEIGHT : 1 }))
            .reduce((a, b) => (b.covered * a.total > a.covered * b.total ? b : a));
        covered += best.covered * best.weight;
        total += best.total * best.weight;
        if (g.keyword && !g.units.some(u => isFull(u, tokens, hits)))
            missingKeywords.push(g);
    }
    const coverage = total === 0 ? 0 : covered / total;
    return { coverage, missingKeywords, weak: coverage < WEAK_COVERAGE_BELOW };
}
/** 可列出的词：关键词组，或词长的内容段（2 到 KEYWORD_MAX_CJK_CHARS 字）；单字和更长的短语不列，也不列二字碎片。 */
const wordLike = (g) => {
    const n = [...g.units[0].label].length;
    return g.keyword || (n >= 2 && n <= KEYWORD_MAX_CJK_CHARS);
};
/** 可列出的词，按查询里的顺序、同名去重。 */
const listedGroups = (groups) => {
    const out = [];
    for (const g of groups.filter(wordLike)) {
        const label = g.units.map(u => u.label).join('/');
        if (!out.some(c => c.label === label))
            out.push({ label, group: g });
    }
    return out;
};
/** 整组在这条记录里完整出现：任一写法完整对上。 */
const groupFull = (g, tokens, hits) => g.units.some(u => isFull(u, tokens, hits));
/**
 * 逐词命中条数：每组算一个词，完整出现才算。rows 是范围内各条记录对查询 token 的命中。
 */
export function termHitCounts(groups, tokens, rows) {
    return listedGroups(groups).map(({ label, group }) => ({ label, count: rows.filter(hits => groupFull(group, tokens, hits)).length }));
}
/**
 * 一条记录完整对上的词，给逐条命中标注用。和 termHitCounts 同一套筛词与整组判定，
 * 所以这里列出的词在计数行里一定有、且这条记录计在它的条数里。hits 是这条记录对各查询 token 的命中。
 */
export function matchedTerms(groups, tokens, hits) {
    return listedGroups(groups).filter(({ group }) => groupFull(group, tokens, hits)).map(({ label }) => label);
}
