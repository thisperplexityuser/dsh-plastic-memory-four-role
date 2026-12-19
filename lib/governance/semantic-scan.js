import { SEVERITY_BY_TYPE } from "./schema.js";
import { maskDiagnostic, maskSecretSurface, maskSecrets } from "../secrets.js";
import { estimateTokens } from "../snapshot.js";
/** 一次调用的实际用量：有 totalTokens 用它，否则输入、缓存读写、输出相加。数不合法时返回 undefined，不算。 */
export function reportedTokens(usage) {
    const isCount = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    const parts = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
    if (!parts.every(isCount))
        return undefined;
    if (usage.totalTokens !== undefined)
        return isCount(usage.totalTokens) ? usage.totalTokens : undefined;
    return parts.reduce((a, b) => a + b, 0);
}
/** 取消判定：signal 已 abort，或捕获到的错误本身就是 AbortError。取消不降级、直接向上抛。 */
export function isAbort(err, signal) {
    return signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');
}
/** 一次调用里记忆列表的 token 预算（snapshot.estimateTokens 估算）。整库塞进一条消息会撑爆上下文窗口，超了就分批。 */
export const SEMANTIC_BATCH_TOKEN_BUDGET = 30_000;
const SEMANTIC_TYPES = new Set(['conflict', 'redundancy', 'misplaced', 'unclear']);
const SYSTEM_PROMPT = `شما یک بررسی کننده حاکمیت حافظه هستید. چهار نوع تشخیص مشکل معنایی را در فهرست حافظه داده شده انجام دهید: 

- conflict تضاد: دو خاطره با یکدیگر تضاد دارند (به صورت افقی، memoryIds دو را پر می‌کند)، یا یک حافظه با خط پایه پیکربندی مرجع تضاد دارد (عمودی، memoryIds منبع را پر کنید، یکی را نشان می‌دهد + baselineRef). ترتیب تعیین: ابتدا بررسی کنید که scope واقعاً همپوشانی دارد یا خیر ← سپس به سرنخ زمانی نگاه کنید ← تضاد عمودی را با خط مبنا مقایسه کنید. 
- redundancy افزونگی: معیارهای رفتار - یکی از آنها را حذف کنید، و رفتار مدل بدون تغییر باقی می‌ماند. حافظه و تکثیر خط پایه نیز به حساب می آیند (افزایش عمودی). به تمایز بین قوانین و Why توجه کنید: حافظه توضیح "چرا" ارزش مستقلی دارد و تمایل دارد بدون گزارش حفظ شود. 
- misplaced جایابی نادرست: حافظه به جای scope (حافظه خاص پروژه global است، یا اولویت جهانی در پروژه قفل شده است). 
- unclear مبهم: مکالمه جدید نمی‌تواند بر اساس آن عمل کند، وقتی که زمینه اضافی وجود ندارد. یا فقط یک نتیجه وجود دارد و مشخص نیست که در چه شرایطی تصمیم گرفته شده است، بنابراین نمی توان قضاوت کرد که به کجا می رود. کوتاه بودن به خودی خود مشکلی نیست. می توانم ببینم که افرادی با حافظه کوتاه که می توانند دستورالعمل ها را بدون توجه به جایی که هستند دنبال کنند، پاداشی دریافت نمی کنند. 

summary، suggestedAction برای کاربران است: هنگام ذکر حافظه آن را name بنویسید، id فقط با memoryIds نوشته می‌شود. 

فقط سوالاتی را گزارش کنید که از آنها مطمئن هستید و اگر مطمئن نیستید گزارش ندهید. فقط خروجی JSON، هیچ متن دیگری لازم نیست، قالب: 
{"findings":[{@PH25@@:"conflict","memoryIds":["mem_x","mem_y"]،"summary":"توضیحات یک جمله@@@" action","baselineRef":"فقط درگیری های عمودی را پر کنید، مانند AGENTS.md: یک قانون خاص "}]}
 مشکلی در خروجی ندارد {"findings":[]}`;
export function buildSemanticPrompt(records, baseline) {
    // 判断冲突用不到密钥原值，明确密钥不发给模型（与注入同口径）。指令文件整份原样给：长度由读取时的上限管，超了另有截断说明
    const baselineSection = baseline
        ? `## خط پایه پیکربندی معتبر (AGENTS.md/CLAUDE.md) 
${baseline.map(m => maskSecrets(m)).join('\n\n')}`
        : "## خط پایه پیکربندی معتبر \n (بدون خط پایه پیکربندی معتبر، رد شدن از تشخیص تضاد عمودی)";
    return {
        system: SYSTEM_PROMPT,
        user: `${baselineSection}

## لیست حافظه (مجموع${records.length}مقاله)
${records.map(semanticMemoryLine).join('\n')}`,
    };
}
/** 记忆列表里的一条（明确密钥已遮）。分批按它估算 token，与发给模型的文字同一口径。 */
export function semanticMemoryLine(record) {
    const r = maskSecretSurface(record);
    return `- id=${r.id} type=${r.type} scope=${r.scope}${r.workspacePath ? `(${r.workspacePath})` : ''}\n  name: ${r.name}\n  content: ${r.content}\n  summary: ${r.summary}`;
}
/**
 * 按 token 预算把记忆分批：没有记忆时不分批（不调用模型）；装得下就一批（原顺序）。装不下时按类型分组，
 * 同类型尽量同批——冲突、重复多发生在同类型之间；一组超预算再连续切开，单条超预算的自成一批。
 * 各段依次放进第一个还装得下的批，都装不下就开新批。每条恰好进一批。
 * 分批时组按类型名、组内按 createdAt 再 id 排：改一条记忆（更新时间变了）不会挪动别的记忆所在的批，
 * 成对问题不会因为批的边界漂移在两次体检之间时有时无。
 */
export function planSemanticBatches(records, budget = SEMANTIC_BATCH_TOKEN_BUDGET) {
    if (records.length === 0)
        return [];
    const costs = new Map(records.map(r => [r, estimateTokens(semanticMemoryLine(r))]));
    const costOf = (rs) => rs.reduce((n, r) => n + costs.get(r), 0);
    if (costOf(records) <= budget)
        return [records];
    const stable = [...records].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const groups = new Map();
    for (const r of stable) {
        const group = groups.get(r.type);
        if (group)
            group.push(r);
        else
            groups.set(r.type, [r]);
    }
    const pieces = [];
    for (const group of groups.values()) {
        if (costOf(group) <= budget) {
            pieces.push(group);
            continue;
        }
        let piece = [];
        let used = 0;
        for (const r of group) {
            if (piece.length > 0 && used + costs.get(r) > budget) {
                pieces.push(piece);
                piece = [];
                used = 0;
            }
            piece.push(r);
            used += costs.get(r);
        }
        pieces.push(piece);
    }
    const batches = [];
    for (const piece of pieces) {
        const cost = costOf(piece);
        const batch = batches.find(b => b.used + cost <= budget);
        if (batch) {
            batch.records.push(...piece);
            batch.used += cost;
        }
        else {
            batches.push({ records: [...piece], used: cost });
        }
    }
    return batches.map(b => b.records);
}
/** 模型写的说明可能引用记忆里的密钥，会进待决账本、体检缓存与工具输出：两级都遮。 */
const maskText = (text) => maskSecrets(text, { severity: 'suspected' });
/**
 * 给用户看的文字里模型仍写了记忆 id 的，换成「名称」（连同两侧各一个空格，引号已经隔开）：一次替换，长 id 先匹配（id 互为前缀时不错换）。
 * 体检说明和「整理所选」的计划共用；名称由调用方先遮好密钥。
 */
export function idsToNames(records) {
    if (records.length === 0)
        return text => text;
    const names = new Map(records.map(r => [r.id, r.name]));
    const pattern = new RegExp(` ?(${[...names.keys()].sort((a, b) => b.length - a.length).map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}) ?`, 'g');
    return text => text.replace(pattern, (_, id) => `「${names.get(id)}」`);
}
/** 解析 LLM 输出。整体解析失败返回 null（触发重试）；单条非法只跳过该条。 */
export function parseSemanticFindings(raw, knownIds) {
    const stripped = raw.replace(/```(?:json)?/g, '').trim();
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start < 0 || end <= start)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(stripped.slice(start, end + 1));
    }
    catch {
        return null;
    }
    const findings = parsed.findings;
    if (!Array.isArray(findings))
        return null;
    const out = [];
    for (const item of findings) {
        if (item === null || typeof item !== 'object')
            continue;
        const f = item;
        const type = f.type;
        if (!SEMANTIC_TYPES.has(type))
            continue;
        // 去重后再数基数：模型可能把同一 id 写两遍，["mem_c","mem_c"] 当作横向冲突的两方会让
        // keep-left 删掉保留方（右侧 id 就是左侧 id）。
        const memoryIds = [...new Set((Array.isArray(f.memoryIds) ? f.memoryIds : [])
                .filter((id) => typeof id === 'string' && knownIds.has(id)))];
        if (memoryIds.length === 0)
            continue;
        // 空字符串 baselineRef 不算"有基线"：下游 dedupKey 用真值判断、pairKey 与 executeConfirm 用
        // !== undefined 判断，两者对空字符串的态度不一致，必须在这里收口成"要么是非空字符串要么不存在"。
        const baselineRef = typeof f.baselineRef === 'string' && f.baselineRef.length > 0 ? maskText(f.baselineRef) : undefined;
        if (type === 'conflict') {
            // 冲突的基数必须在产出侧收口——消费方 memory_confirm 的横向分支只认
            // memoryIds[0]/[1]，多出或缺少都会导致"用户以为裁决了、实际什么都没发生"。
            const horizontal = memoryIds.length === 2 && baselineRef === undefined;
            const vertical = memoryIds.length === 1 && baselineRef !== undefined;
            if (!horizontal && !vertical)
                continue;
        }
        out.push({
            type: type,
            layer: 'semantic',
            severity: SEVERITY_BY_TYPE[type],
            memoryIds,
            summary: typeof f.summary === 'string' ? maskText(f.summary) : '',
            suggestedAction: typeof f.suggestedAction === 'string' ? maskText(f.suggestedAction) : '',
            ...(baselineRef !== undefined ? { baselineRef } : {}),
        });
    }
    return out;
}
/** 抛出的错误自带的错误码（宿主适配层挂在 code 上的字符串），没有为 undefined。 */
function errorCode(err) {
    const code = typeof err === 'object' && err !== null ? err.code : undefined;
    return typeof code === 'string' && code.length > 0 ? code : undefined;
}
/** 模型调用抛错换成没做成的原因（脱敏口径见 SemanticFailure）：处理建议的生成共用。 */
export function modelError(err) {
    const hostCode = errorCode(err);
    if (hostCode === 'AUTH')
        return { kind: 'model-error', hostCode };
    return { kind: 'model-error', ...(hostCode !== undefined ? { hostCode } : {}), message: maskDiagnostic(err instanceof Error ? err.message : String(err)) };
}
/**
 * 语义层扫描：按 token 预算分批（planSemanticBatches），每批一次调用，解析失败带提示重试一次。
 * 单条就能判的问题每条都覆盖；成对的（冲突、重复）只在同一批里检出。任一批两次都失败，整层按失败返回
 * （failed:true、不交出别批的结果，也不再发后面的批，failure 是这一批最后一次尝试没做成的原因）。各批结果合并去重。
 * batches 是批数，不分批时为 1；没有记忆时为 0，不调用模型，按没有发现的成功扫描返回。
 */
export async function runSemanticScan(records, baseline, llm, signal, onUsage) {
    const batches = planSemanticBatches(records);
    const findings = [];
    const seen = new Set();
    for (const batch of batches) {
        const found = await scanBatch(batch, baseline, llm, signal, onUsage);
        if (!Array.isArray(found))
            return { findings: [], failed: true, batches: batches.length, failure: found };
        for (const f of found) {
            const key = `${f.type}|${[...f.memoryIds].sort().join('+')}|${f.baselineRef ?? ''}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            findings.push(f);
        }
    }
    return { findings, failed: false, batches: batches.length };
}
/** 一批的调用：解析失败带提示重试一次，两次都不行返回重试那次没做成的原因。 */
async function scanBatch(records, baseline, llm, signal, onUsage) {
    const knownIds = new Set(records.map(r => r.id));
    const prompt = buildSemanticPrompt(records, baseline);
    const named = idsToNames(records.map(r => maskSecretSurface(r, { severity: 'suspected' })));
    const withNames = (findings) => findings.map(f => ({ ...f, summary: named(f.summary), suggestedAction: named(f.suggestedAction) }));
    // LLM 调用本身可能抛（限流/超时/上下文超限/网络），必须与"输出无法解析"同等降级——
    // 否则 layers=full 时已经算好的规则层结果会被一起丢掉。
    let firstRaw = null;
    try {
        firstRaw = await llm.complete(prompt, signal, onUsage);
    }
    catch (err) {
        // 用户取消不降级也不重试：立即向上抛，让工具结果标记为 isError（宿主 exec.signal 契约）。
        if (isAbort(err, signal))
            throw err;
        // 普通错误落到下面的重试
    }
    const first = firstRaw === null ? null : parseSemanticFindings(firstRaw, knownIds);
    if (first !== null)
        return withNames(first);
    // 同上：重试调用本身也可能抛，与"重试输出仍无法解析"同等降级为失败。
    let retryRaw;
    try {
        retryRaw = await llm.complete({ system: prompt.system, user: `${prompt.user}

 آخرین خروجی قابل تجزیه نیست، لطفاً فقط JSON را خروجی کنید.` }, signal, onUsage);
    }
    catch (err) {
        // 同首次：取消直接抛，不吞成失败
        if (isAbort(err, signal))
            throw err;
        // 两次都失败：原因带上错误码交给调用方
        return modelError(err);
    }
    const retried = parseSemanticFindings(retryRaw, knownIds);
    return retried !== null ? withNames(retried) : { kind: 'unparseable' };
}
