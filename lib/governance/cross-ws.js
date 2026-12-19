import { extractEntities } from "../text.js";
import { maskSecrets, maskSecretSurface } from "../secrets.js";
import { isAbort } from "./semantic-scan.js";
/** 呈现限流：体检报告最多列这些，避免弱信号淹没主报告。 */
export const CROSS_WS_LIMIT = 3;
/**
 * 规则层保底（无 LLM 时用）：跨 workspace 实体重叠聚类。实体抽取对中文散文召回有限、
 * 常见标识符会误报，所以措辞用"疑似"、限流呈现，只当线索不当结论。
 */
export function findEntityDuplicates(byWorkspace, globalRecords) {
    const globalEntities = new Set(globalRecords.flatMap(r => extractEntities(`${r.content}\n${r.summary}`)));
    const entityWs = new Map();
    for (const [ws, records] of byWorkspace) {
        for (const r of records) {
            for (const e of extractEntities(`${r.content}\n${r.summary}`)) {
                if (globalEntities.has(e))
                    continue;
                const set = entityWs.get(e) ?? new Set();
                set.add(ws);
                entityWs.set(e, set);
            }
        }
    }
    return [...entityWs.entries()]
        .filter(([, wsSet]) => wsSet.size >= 2)
        .sort((a, b) => b[1].size - a[1].size)
        .slice(0, CROSS_WS_LIMIT)
        .map(([entity, wsSet]) => {
        // 实体取自原文，可能就是密钥：聚类照原文，进报告前和注入同口径遮掉高危
        const shown = maskSecrets(entity);
        return {
            topic: shown,
            workspaces: [...wsSet].sort(),
            suggestion: `Suspected duplication across projects (entity "${shown}” Appears in${wsSet.size}items), if it is indeed universal, you can extract a global memory`,
        };
    });
}
const SYSTEM_PROMPT = `You are a memory governance reviewer. Given are the memory summary lists of multiple projects (workspace) and the global (global) memory list. 
 Find the theme of "multiple projects documenting the same thing repeatedly, while global is absent" - this is behavioral evidence that the content should be shared globally. 
Judgment criteria: At least two projects talk about the same facts/preferences/processes; global There are no corresponding items in the list; the content is indeed irrelevant to the specific project. 
Only report what you are sure of, not what you are not sure about. Only output JSON, format: 
{"duplicates":[{"topic":"Summarize the topic in one sentence","workspaces":["Path 1","Path 2"],"suggestion":"What kind of global memory should be refined into"}]}
No output found {"duplicates":[]}`;
// 摘要可能被手改进密钥，发给模型前和注入同口径遮掉高危
const summaryLine = (r) => `- ${maskSecretSurface(r).summary}`;
export function buildCrossWsPrompt(byWorkspace, globalRecords) {
    const sections = [];
    for (const [ws, records] of byWorkspace) {
        sections.push(`## project${ws}（${records.length}Article)
${records.map(summaryLine).join('\n')}`);
    }
    sections.push(`## global（${globalRecords.length}Article)
${globalRecords.length > 0 ? globalRecords.map(summaryLine).join('\n') : "(null)"}`);
    return { system: SYSTEM_PROMPT, user: sections.join('\n\n') };
}
export function parseCrossWsResult(raw, knownWs) {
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
    const duplicates = parsed.duplicates;
    if (!Array.isArray(duplicates))
        return null;
    const out = [];
    for (const item of duplicates) {
        if (item === null || typeof item !== 'object')
            continue;
        const d = item;
        const workspaces = (Array.isArray(d.workspaces) ? d.workspaces : [])
            .filter((w) => typeof w === 'string' && knownWs.has(w));
        if (workspaces.length < 2 || typeof d.topic !== 'string' || d.topic.length === 0)
            continue;
        out.push({
            topic: d.topic,
            workspaces: workspaces.sort(),
            suggestion: typeof d.suggestion === 'string' ? d.suggestion : '',
        });
    }
    return out.slice(0, CROSS_WS_LIMIT);
}
/** 语义层主力：一次调用聚合分析。失败（调用抛出或输出无法解析）返回 failed，调用方降级到实体保底。 */
export async function runCrossWsScan(byWorkspace, globalRecords, llm, signal, onUsage) {
    const prompt = buildCrossWsPrompt(byWorkspace, globalRecords);
    let raw = null;
    try {
        raw = await llm.complete(prompt, signal, onUsage);
    }
    catch (err) {
        // 用户取消不降级到实体保底：立即向上抛（宿主 exec.signal 契约）。
        if (isAbort(err, signal))
            throw err;
        // 普通失败降级到调用方的实体保底
    }
    const items = raw === null ? null : parseCrossWsResult(raw, new Set(byWorkspace.keys()));
    if (items === null)
        return { items: [], failed: true };
    return { items, failed: false };
}
