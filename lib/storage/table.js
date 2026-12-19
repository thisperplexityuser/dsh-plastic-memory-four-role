import { dirname } from 'node:path';
import { scopeOfMemory } from "../scope.js";
/** 位置即作用域（同 readRaw）：.archive/ 里 status 仍写着 active 的按 deleted 看。 */
export function byPosition(found) {
    return found.record.status === 'active' && dirname(found.filePath) !== found.dir ? { ...found.record, status: 'deleted' } : found.record;
}
export function isScopeTarget(target) {
    return target.kind !== undefined;
}
/**
 * 同 id 多文件的取舍：updatedAt 新者 → 会话的当前项目目录 → global → 其他项目 → 文件路径字典序。
 * 只在内存取舍，不动磁盘。返回每个 id 一份，保持首次出现的顺序。
 */
export function resolveDuplicates(candidates, session) {
    const rank = (r) => r.scope === 'workspace' && session?.workspacePath !== undefined && r.workspacePath === session.workspacePath ? 0
        : r.scope === 'global' ? 1 : 2;
    const better = (a, b) => a.record.updatedAt !== b.record.updatedAt ? a.record.updatedAt > b.record.updatedAt
        : rank(a.record) !== rank(b.record) ? rank(a.record) < rank(b.record)
            : a.filePath < b.filePath;
    const byId = new Map();
    for (const c of candidates) {
        const cur = byId.get(c.record.id);
        if (cur === undefined || better(c, cur))
            byId.set(c.record.id, c);
    }
    return [...byId.values()];
}
/**
 * 读路径的同 id 取舍：先在 active 副本里按 resolveDuplicates 取一份，没有 active 副本的 id 才从其余副本里取。
 * 已删、已取代的副本（比如同 id 在 global 与项目各一份、删了其中一份）不遮住别处仍在用的那份。返回顺序同 resolveDuplicates。
 */
export function resolveLiveFirst(candidates, session) {
    const live = resolveDuplicates(candidates.filter(c => c.record.status === 'active'), session);
    const liveIds = new Set(live.map(c => c.record.id));
    const chosen = new Map([...live, ...resolveDuplicates(candidates.filter(c => !liveIds.has(c.record.id)), session)].map(c => [c.record.id, c]));
    return [...new Set(candidates.map(c => c.record.id))].map(id => chosen.get(id));
}
/**
 * 按 id 定位的同 id 取舍（copies 是同一个 id 的全部候选）：规则同 resolveLiveFirst，先在在用副本里取一份，没有才从其余副本里取。
 * 位置即作用域：.archive/ 里 status 仍写着 active 的不算在用。
 */
export function pickLiveFirst(copies, session) {
    const live = copies.filter(c => c.record.status === 'active' && dirname(c.filePath) === c.dir);
    return resolveDuplicates(live.length > 0 ? live : copies, session)[0];
}
/** copiesOf 的共用收尾：同一个 id 的各份记录（作用域按位置）→ 去重后的作用域，全局在前、项目按路径排序。 */
export function scopesOf(copies) {
    let hasGlobal = false;
    const workspaces = new Set();
    for (const copy of copies) {
        const scope = scopeOfMemory(copy);
        if (scope?.kind === 'global')
            hasGlobal = true;
        else if (scope !== undefined)
            workspaces.add(scope.workspacePath);
    }
    return [...(hasGlobal ? [{ kind: 'global' }] : []), ...[...workspaces].sort().map(workspacePath => ({ kind: 'workspace', workspacePath }))];
}
