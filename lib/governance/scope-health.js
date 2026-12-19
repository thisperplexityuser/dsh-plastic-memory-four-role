import { pairKey } from "./decisions.js";
import { FINDING_TYPES } from "./schema.js";
import { runRuleScan, buildMalformedFindings } from "./rule-scan.js";
import { computeHealth } from "./scoring.js";
import { adviceFingerprint, applyIgnores } from "./advice-ignores.js";
import { lastCheckupAt } from "./checkup-records.js";
import { checkupKey } from "../gui/contract.js";
import { scopeCacheKey } from "../scope.js";
/** 健康档位的用户面标签（scan 体检行与 health message 共用一份，枚举值仍是 green/amber/red）。 */
export const TIER_LABEL = { green: "green", amber: "yellow", red: "red" };
const DAY = 86_400_000;
/** 全局的语义缓存键。 */
export const GLOBAL_CACHE_KEY = scopeCacheKey({ kind: 'global' });
/** 库里实际存在活跃记忆的 workspace 清单，按路径排序。体检的枚举来源。records 可含非 active，这里只数 active。 */
export function listWorkspaces(records) {
    const paths = new Set();
    for (const r of records) {
        if (r.status === 'active' && r.scope === 'workspace' && r.workspacePath !== undefined)
            paths.add(r.workspacePath);
    }
    return [...paths].sort();
}
/**
 * 校验 scope/scopes 里的 workspace 标识：只接受已知 workspace 的绝对路径（或当前会话的
 * workspace）。合法返回 null，否则返回给模型看的报错文本。模型容易把记忆存储目录名
 * （如 proj-alpha-8641b727）当 scope 传——不校验就会静默扫成空集还给满分。
 * knownWorkspaces：体检清单（顶层有记忆文件的 workspace 目录）。
 */
export function validateScopePaths(knownWorkspaces, currentWs, requested) {
    const known = new Set(knownWorkspaces);
    if (currentWs !== undefined)
        known.add(currentWs);
    const invalid = requested.filter(s => !known.has(s));
    if (invalid.length === 0)
        return null;
    const knownList = [...known].sort().map(p => `- ${p}`).join('\n');
    return `Unrecognized workspace:${invalid.join('、')}。`
        + `scope/scopes only accepts workspace absolute paths (memory directory names are not legal values; the current project does not need to be passed by default). 
`
        + (known.size > 0 ? `Known workspace: 
${knownList}` : "There are currently no workspace layer memories in the memory store.");
}
/**
 * 按作用域健康评分的公共装配：health（单个作用域/体检表）与 scan（体检行）共用，
 * 保证两个工具对同一作用域永远算出同一个分数。
 *
 * 归属规则：
 * - 语义 findings（噪音与 conflict 同一谓词）计"全员存活且任一方属于本作用域"的条目：
 *   纯 global 的发现不算进 ws 分数（否则同一条 global 问题会在 N 个 workspace 重复扣分）；
 *   跨作用域的条目（如提升到 global 后 ws 残留旧条构成的冗余、global vs ws 冲突）归 ws——
 *   它污染的是该 ws 的会话，而全局语义扫描的输入是 global-only、看不到 ws 侧，
 *   若 ws 也不计就两边都失明；
 * - conflict 还须仍在待决账本里（pairKey 匹配，不看 baselineRef 措辞）——用户裁决 keep-both/dismiss 后双方记忆都在、
 *   缓存过滤不掉，不对账会出现"刚裁决完分数纹丝不动"的自相矛盾；
 * - 其余语义 findings 涉及的记忆在那次体检之后改过（updatedAt 晚于缓存时间，或指纹与体检时记下的不同）就不计。
 * 最后剔除用户忽略的建议（指纹仍对得上的），评分公式不动；新鲜度不可忽略。
 */
export function scoreScope(deps, data, scope, now) {
    const records = [...data.byId.values()].filter(r => r.status === 'active' && (scope.kind === 'global'
        ? r.scope === 'global'
        : r.scope === 'workspace' && r.workspacePath === scope.workspacePath));
    const liveIds = new Set(records.map(r => r.id));
    const ruleScan = runRuleScan(records, id => data.byId.get(id), now);
    ruleScan.push(...buildMalformedFindings(data.quarantined.get(scopeCacheKey(scope)) ?? []));
    const cached = data.cache.get(scopeCacheKey(scope));
    const pendingKeys = new Set(data.pending.map(pairKey));
    const alive = (id) => data.byId.get(id)?.status === 'active';
    // 体检之后改过的记忆，缓存里关于它的结论（重复、放错层、表述不清）已不作数，下次体检再说；冲突走账本指纹，不在此列。
    // 手改文件不动 updatedAt，靠体检时记下的指纹认出；旧缓存没有指纹，只看 updatedAt
    const editedSinceScan = (id) => {
        const r = data.byId.get(id);
        if (cached === undefined || r === undefined)
            return false;
        const scannedFingerprint = cached.fingerprints?.[id];
        return r.updatedAt > cached.scannedAt || (scannedFingerprint !== undefined && adviceFingerprint(r) !== scannedFingerprint);
    };
    const semanticScan = (cached?.findings ?? []).filter(f => {
        if (f.memoryIds.length === 0)
            return false;
        if (!f.memoryIds.every(alive) || !f.memoryIds.some(id => liveIds.has(id)))
            return false;
        if (f.type === 'conflict')
            return pendingKeys.has(pairKey(f));
        return !f.memoryIds.some(editedSinceScan);
    });
    const rule = applyIgnores(ruleScan, data.ignores, data.byId);
    const semantic = applyIgnores(semanticScan, data.ignores, data.byId);
    const ruleFindings = rule.kept;
    const semanticFindings = semantic.kept;
    const freshness = records.flatMap(r => {
        const decayDays = deps.registry.get(r.type).decayDays;
        return decayDays === null ? [] : [{ id: r.id, ratio: (now - r.lastConfirmedAt) / (decayDays * DAY) }];
    });
    const freshnessRatios = freshness.map(f => f.ratio);
    const health = computeHealth({
        totalMemories: records.length, ruleFindings, semanticFindings, freshnessRatios,
        scopeKind: scope.kind,
    });
    return {
        scope, records, health,
        lastCheckupAt: lastCheckupAt(data.checkups.get(checkupKey(scope)), cached),
        ruleFindings, semanticFindings,
        ignored: [...rule.ignored, ...semantic.ignored],
        // 与 computeHealth 的 staleCount 同一判据（ratio > 1）
        staleIds: freshness.filter(f => f.ratio > 1).map(f => f.id),
        promoteCandidates: scope.kind === 'workspace' ? records.filter(r => r.globalCandidate).length : 0,
    };
}
/** 语义缓存里记下的记忆指纹：各发现涉及、此刻读得到的记忆，按 id（见 ScanCacheEntry.fingerprints）。 */
export function findingFingerprints(findings, byId) {
    const out = {};
    for (const id of new Set(findings.flatMap(f => f.memoryIds))) {
        const r = byId.get(id);
        if (r !== undefined)
            out[id] = adviceFingerprint(r);
    }
    return out;
}
/**
 * 跨作用域冲突聚合：待决账本里 global 记忆 + workspace 记忆配对的条目，按 global id 分组，
 * 命中 ≥2 个不同 workspace 的说明该全局规则被多数项目反对，优先裁定。
 * memory_scan 体检与 memory_health 体检共用，两个工具对同一账本永远给出同一结果。
 */
export function crossScopeConflicts(byId, pending) {
    const byGlobalId = new Map();
    for (const e of pending) {
        const members = e.memoryIds.map(id => byId.get(id)).filter((r) => r !== undefined);
        const globalSide = members.find(r => r.scope === 'global');
        const wsSide = members.find(r => r.scope === 'workspace' && r.workspacePath !== undefined);
        if (!globalSide || !wsSide)
            continue;
        const entry = byGlobalId.get(globalSide.id) ?? { workspaces: new Set(), decisionIds: [] };
        entry.workspaces.add(wsSide.workspacePath);
        entry.decisionIds.push(e.id);
        byGlobalId.set(globalSide.id, entry);
    }
    return [...byGlobalId.entries()]
        .filter(([, v]) => v.workspaces.size >= 2)
        .map(([globalId, v]) => ({ globalId, workspaces: [...v.workspaces].sort(), decisionIds: v.decisionIds }));
}
/** 体检表"主要问题"列：非零的问题类计数按 FINDING_TYPES 顺序，超期计数殿后，没有记忆的作用域显示破折号。 */
export function issueSummary(result) {
    const parts = FINDING_TYPES
        .map(t => [t, result.health.counts[t]])
        .filter(([, n]) => n > 0)
        .map(([t, n]) => `${t} ${n}`);
    if (result.health.freshness.staleCount > 0)
        parts.push(`Overdue${result.health.freshness.staleCount}`);
    return parts.length > 0 ? parts.join('、') : '—';
}
/** 工具输出里「已忽略」那一行（health、scan 共用）：告诉 agent 这些是用户有意保留的，不要主动去改。 */
export function ignoredNote(count) {
    return count > 0 ? `Ignored${count}(Users can restore it in "Don't remind again" in the "Processing" view of the memory page)` : undefined;
}
/** 体检行里 scan 与 health 共有的字段。scan 另加 issues；health 另加上次体检、promoteCandidates。 */
export function checkupRowBase(result) {
    return {
        layer: result.scope.kind,
        ...(result.scope.kind === 'workspace' ? { workspacePath: result.scope.workspacePath } : {}),
        totalMemories: result.records.length,
        score: Math.round(result.health.score * 100) / 100,
        tier: result.health.tier,
        gate: result.health.gate,
        issueSummary: issueSummary(result),
        ignoredCount: result.ignored.length,
    };
}
