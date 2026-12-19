/**
 * 私钥块（PEM、PGP）的正则：命中整块（BEGIN 到同名 END），遮盖才盖得住正文。BEGIN 与 END 之间只允许正文行：base64 行、
 * 「键: 值」头字段行，以及后面还有 base64 行的空行（整块缩进、整块在 Markdown 引用里、行尾带空白都算）。没有这样的 END
 * （截断的粘贴、散文里提到 BEGIN 头）只到 BEGIN 那一行行尾，再带上紧跟着的正文行；散文里的 BEGIN 头因此只遮这一行，
 * 不会一路吞到后文真正私钥的 END。
 */
function keyBlock(begin, end) {
    // 行首：缩进与引用标记（> 、>> ）。缩进和行尾空白一样认换行以外的任何空白（含复制来的 NBSP、全角空格）：
    // 只认空格和 tab 时这一行对不上，整块退回只遮 BEGIN 行
    const lead = String.raw `(?:[^\S\r\n]|>)*`;
    const trail = String.raw `[^\S\r\n]*`;
    // 正文行：整行是 base64、或是头字段、或是后面紧跟 base64 行的空行；行尾可以带空白。
    // 头字段的值止于非空白字符，行尾空白只归后面的 trail：两段若能吃同一批字符，缺 END 时回溯随行数指数增长。
    const bodyLine = String.raw `\r?\n${lead}(?:[A-Za-z0-9+/=]+|[A-Za-z][A-Za-z0-9-]*: (?:[^\r\n]*\S)?|(?=\r?\n${lead}[A-Za-z0-9+/=]))${trail}(?=\r?\n|$)`;
    return new RegExp(String.raw `${begin}(?:${trail}(?:${bodyLine})*\r?\n${lead}${end}|[^\r\n]*(?:${bodyLine})*)`);
}
export const SECRET_PATTERNS = [
    { name: "کلید sk-series (OpenAI/Anthropic و غیره)", re: /\bsk-[A-Za-z0-9_-]{16,}\b/, severity: 'critical' },
    { name: "GitHub token (ghp_/gho_ و غیره)", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, severity: 'critical' },
    { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/, severity: 'critical' },
    { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, severity: 'critical' },
    { name: "PEM بلوک کلید خصوصی", re: keyBlock('-----BEGIN ([A-Z ]*)PRIVATE KEY-----', String.raw `-----END \1PRIVATE KEY-----`), severity: 'critical' },
    { name: "PGP بلوک کلید خصوصی", re: keyBlock('-----BEGIN PGP PRIVATE KEY BLOCK-----', '-----END PGP PRIVATE KEY BLOCK-----'), severity: 'critical' },
    { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/, severity: 'critical' },
    { name: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/, severity: 'critical' },
    { name: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._-]{20,}/, severity: 'critical' },
    // 以下两条无厂商特征、正则较宽，归 suspected（拦下待确认，force 放行，避免误伤）。
    // \S{6,} 对中文文本会把任意 6 个非空白字符当密码——中文记忆没有空格，普通句子如
    // "密码:公司统一走单点登录" 也会命中。约束取值必须像凭证（同时含数字与字母）且不含中日韩字符，
    // 排除自然语言描述、保留真正贴出来的口令。
    // 两条都把凭据值本身放进 value 分组（不含标签、分隔符、引号）：核对改写稿里的值是不是原文里本来就有的（secretValues）。
    { name: "رمز عبور سخت کد شده", re: /(?:password|passwd|pwd|密码)\s*[:=＝：]\s*(?<value>(?=\S*[0-9])(?=\S*[A-Za-z])[^\s㐀-鿿]{6,})/i, severity: 'suspected' },
    // 引号改为可选：记忆内容是散文而非代码，"api_key: 1234567890abcdef" 这种写法不该被漏检。
    { name: "عمومی api_key/token/تکلیف مخفی", re: /\b(?:api[_-]?key|access[_-]?token|secret)\s*[:=]\s*['"]?(?<value>[A-Za-z0-9_-]{16,})['"]?/i, severity: 'suspected' },
];
export function detectSecrets(text) {
    return SECRET_PATTERNS.filter(p => p.re.test(text)).map(p => ({ name: p.name, severity: p.severity }));
}
/** 记录里会外泄的四个面：正文、name（进文件名）、summary（进注入索引）、tags（进索引行）。 */
export const SECRET_FIELDS = ['content', 'name', 'summary', 'tags'];
const fieldText = (r, field) => (field === 'tags' ? r.tags.join(' ') : r[field]);
/** 四个面拼起来检测（与写入管线、规则层同口径）。 */
export function hasSecret(r) {
    return detectSecrets(SECRET_FIELDS.map(f => fieldText(r, f)).join('\n')).length > 0;
}
/** 四个面里有没有高危（critical）密钥：注入、视图只遮这一级，疑似的写入时已由用户确认放行、照原文出现。 */
export function hasCriticalSecret(r) {
    return detectSecrets(SECRET_FIELDS.map(f => fieldText(r, f)).join('\n')).some(h => h.severity === 'critical');
}
/**
 * 命中密钥的字段（两级都算，同 hasSecret）：自身命中的，加上被跨字段命中区间覆盖到的。区间与 maskSecretSurface 同一套算法。
 * 区间落不进任何字段、却仍判为含密钥时（兜底），四个面全算命中。
 */
export function secretFields(r) {
    const { segments, starts, spans } = surfaceSpans(r, { severity: 'suspected' });
    const hit = new Set();
    segments.forEach((segment, i) => {
        const from = starts[i];
        const to = from + segment.length;
        if (spans.some(([a, b]) => a < to && b > from))
            hit.add(SECRET_FIELDS[Math.min(i, 3)]); // 第 4 段起都是标签
    });
    return hit.size === 0 && hasSecret(r) ? [...SECRET_FIELDS] : SECRET_FIELDS.filter(f => hit.has(f));
}
/** 注入时遮盖命中片段用的占位文本。 */
export const SECRET_MASK = "[پنهان]";
// matchAll 要全局正则；SECRET_PATTERNS 本身不带 g，detectSecrets 的 test() 才不受 lastIndex 影响。
const globalPatterns = (severities) => SECRET_PATTERNS
    .filter(p => severities.includes(p.severity))
    .map(p => new RegExp(p.re.source, `${p.re.flags}g`));
const GLOBAL_PATTERNS = {
    critical: globalPatterns(['critical']),
    suspected: globalPatterns(['critical', 'suspected']),
};
/** text 里各规则全局匹配的命中区间，未合并。 */
function rawSpans(text, opts) {
    return GLOBAL_PATTERNS[opts.severity ?? 'critical'].flatMap(re => [...text.matchAll(re)].map((m) => [m.index, m.index + m[0].length]));
}
/** text 里所有命中片段的区间：重叠或相接的合并。 */
function secretSpans(text, opts) {
    return mergeSpans(rawSpans(text, opts));
}
function mergeSpans(spans) {
    spans.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [start, end] of spans) {
        const last = merged.at(-1);
        if (last !== undefined && start <= last[1])
            last[1] = Math.max(last[1], end);
        else
            merged.push([start, end]);
    }
    return merged;
}
/** 取 text 的 [from, to) 段，其中落在命中区间里的部分换成占位文本。 */
function maskRange(text, spans, from, to) {
    let out = '';
    let pos = from;
    for (const [start, end] of spans) {
        const a = Math.max(start, from);
        const b = Math.min(end, to);
        if (a >= b)
            continue;
        out += text.slice(pos, a) + SECRET_MASK;
        pos = b;
    }
    return out + text.slice(pos, to);
}
/** 按片段遮盖：命中规则的片段（口径见 MaskOptions，缺省只看 critical）换成占位文本，其余文字原样。 */
export function maskSecrets(text, opts = {}) {
    return maskRange(text, secretSpans(text, opts), 0, text.length);
}
/**
 * text 里每处命中的完整凭据值（口径见 MaskOptions）：带 value 分组的规则取值本身，不含标签、分隔符和引号；其余规则整段命中就是值。
 * 核对一段新写的文字里的密钥是不是原文里本来就有的：值逐个精确比较，截短、加长都对不上，只改标签写法、分隔符仍对得上。
 */
export function secretValues(text, opts = {}) {
    return GLOBAL_PATTERNS[opts.severity ?? 'critical'].flatMap(re => [...text.matchAll(re)].map(m => m.groups?.value ?? m[0]));
}
/** 报错、诊断文字（解析失败的原话可能引出文件里的整行）：两级密钥都遮。进视图、工具结果、日志之前过它。 */
export function maskDiagnostic(text) {
    return maskSecrets(text, { severity: 'suspected' });
}
/**
 * 四个面的命中区间，坐标在与 hasSecret 同口径的拼接文本上。先按单个字段找命中；再在拼接文本上找没有整段落在某个字段自身命中里的
 * 区间（跨字段拼接才命中、或从字段自身命中延伸进下一个字段的，如 BEGIN 行在 name、正文在 summary 的私钥）。
 * 截断的私钥后面的字段恰好像正文行时会被一并遮住，宁多遮不漏。
 * segments 依次是正文、name、summary 和每个标签，starts 是各段在拼接文本里的起点。
 */
function surfaceSpans(r, opts) {
    const segments = [r.content, r.name, r.summary, ...r.tags];
    const starts = [];
    let text = '';
    segments.forEach((segment, i) => {
        if (i > 0)
            text += i <= 3 ? '\n' : ' '; // 字段间换行、标签间空格，同 fieldText 的拼法
        starts.push(text.length);
        text += segment;
    });
    const own = segments.flatMap((segment, i) => secretSpans(segment, opts).map(([a, b]) => [starts[i] + a, starts[i] + b]));
    const cross = rawSpans(text, opts).filter(([a, b]) => !own.some(([start, end]) => a >= start && b <= end));
    return { text, segments, starts, spans: mergeSpans([...own, ...cross]) };
}
/** 四个面按片段遮盖：各字段落在命中区间（见 surfaceSpans）里的部分各换一个占位。没有命中原样返回同一个对象。 */
export function maskSecretSurface(r, opts = {}) {
    const { text, segments, starts, spans } = surfaceSpans(r, opts);
    if (spans.length === 0)
        return r;
    const [content, name, summary, ...tags] = segments.map((segment, i) => maskRange(text, spans, starts[i], starts[i] + segment.length));
    return { ...r, content, name, summary, tags };
}
/**
 * 记忆文件路径对外的口径（注入、检索、体检说明同口径）：文件名由 name 派生，slug 只换分隔符还会截断，name 被遮了
 * 路径里多半还留着同一段密钥（截断后的残段规则也认不出），不给路径（undefined）；手起名的文件名可能自带密钥，其余路径遮一遍。
 */
export function exposedPath(r, path) {
    return maskSecretSurface(r).name === r.name ? maskSecrets(path) : undefined;
}
