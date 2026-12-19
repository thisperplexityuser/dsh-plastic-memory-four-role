import { ledgerLabel, scopeKey, scopeOfMemory } from "../scope.js";
import { hasSecret } from "../secrets.js";
import { editFingerprint } from "../governance/snapshots.js";
/** 据定位结果做不可逆决定（脱敏）的地方用：没找到在写锁内确认，见 LocateOptions。 */
const RECHECKED = { isMissRechecked: true };
/** 工具参数：五个治理工具共用同一份说明。 */
export const ALLOW_CROSS_WORKSPACE_PARAM = {
    type: 'boolean',
    description: "پیش‌فرض نادرست است، فقط پروژه فعلی و حافظه جهانی قابل اجرا هستند. فقط در صورتی صحیح است که کاربر به صراحت «پاکسازی جهانی» را در ابتدای مدیریت انتخاب کند."
        + "حافظه مورد استفاده برای اجرای پروژه های دیگر؛ زمانی که کاربر فقط سازماندهی این پروژه را انتخاب کند، هرگز منتقل نخواهد شد.",
};
export function isVisible(record, context) {
    return record.scope === 'global' || (context.workspacePath !== undefined && record.workspacePath === context.workspacePath);
}
/** 同 id 在几个作用域里各有一份时，target 指明哪一份（GUI 按页面上那一份操作）。 */
export function isCopyOf(record, target) {
    return target.kind === 'global' ? record.scope === 'global' : record.scope === 'workspace' && record.workspacePath === target.workspacePath;
}
/**
 * 按副本定位（含非 active）：只读目标作用域，别的作用域里同 id 的副本再新也不取；目标作用域没有这个 id 时当作没找到。
 * 写回时调用方给同一个作用域（store 删除类方法的 at），改的就是读到的这一份。
 */
export async function locateCopy(store, id, target, opts) {
    const record = await store.get(id, target, opts);
    return record !== undefined && isCopyOf(record, target) ? record : undefined;
}
/**
 * records 里此刻在各自作用域里已经不在了（任何状态都没有，即被彻底删除）的那些副本。每个作用域整读一次（含归档），
 * 不逐条定位：按 id 定位要扫整个作用域，一份快照几百条时成了平方级；缺 workspacePath 的按 id 两级定位。
 * 换了作用域的（提升、移到项目）不算：别的作用域里有内容一样的这一条，就是它搬过去了。含密钥的不认这条豁免（见 isMovedElsewhere）。
 * 接线层把它交给 SnapshotStore，拍完快照落盘后复核（见 SnapshotStore.capture）。
 */
export const goneCopies = (store) => async (records) => {
    // 作用域标签 → 盘上读得出的 id，和这个作用域里有没有读不出的文件或目录（项目标记读不出时目录整个不在清单里，看不出来，是残留）
    const present = new Map();
    const gone = new Set();
    for (const r of records) {
        const scope = scopeOfMemory(r);
        if (scope === undefined) {
            if ((await store.get(r.id, {}, RECHECKED)) === undefined)
                gone.add(r);
            continue;
        }
        const label = workspaceLabel(r);
        let read = present.get(label);
        if (read === undefined) {
            const raw = await store.readRaw(scope, { includeArchive: true });
            read = { ids: new Set(raw.records.map(l => l.record.id)), isPartial: raw.quarantined.length > 0 || raw.directoryNotes.some(n => n.code === 'dir-unreadable') };
            present.set(label, read);
        }
        if (read.ids.has(r.id))
            continue;
        // 按范围读是锁外的、先列目录后读文件，正赶上别的写入挪这个文件（改名、归档）时两处都可能落空；脱敏不可逆，按 id 再定位一次，没找到在锁内确认
        if ((await store.get(r.id, scope, RECHECKED)) !== undefined)
            continue;
        // 拍快照之后被别的写入搬到了别的作用域：记录还在用，快照里的原文也没多留什么。含密钥的一律当被删：内容相同证明不了是搬家，
        // 别层可能是另一份独立副本、这一份刚被只删这一层的硬删清掉，豁免了就留下能恢复出来的明文；错脱敏的代价只是这份快照恢复不了它
        if (!hasSecret(r) && await isMovedElsewhere(store, r, scope))
            continue;
        // 有读不出的文件时，读不出的可能就是它：只有含密钥的（高危或疑似）照样判不在（错脱敏也比留明文强），其余的说不准，不判
        if (!read.isPartial || hasSecret(r))
            gone.add(r);
    }
    return gone;
};
/** 除 own 外的某个作用域里有这个 id，且内容与 r 相同（换作用域搬过去的那一条，也可能是另一份独立副本，所以只给不含密钥的用）。 */
async function isMovedElsewhere(store, r, own) {
    for (const scope of await store.copiesOf(r.id)) {
        if (scopeKey(scope) === scopeKey(own))
            continue;
        const copy = await store.get(r.id, scope);
        if (copy !== undefined && editFingerprint(copy) === editFingerprint(r))
            return true;
    }
    return false;
}
/**
 * 只动 target 那一份时，快照里哪些同 id 记录算它的历史：target 作用域的，加上别的作用域里、那个作用域此刻已定位不到这个 id（含归档）的——
 * 那是这条记忆换作用域（提升、移到项目）之前留下的。别的作用域还有这个 id 的，是那一份自己的历史，不算。
 * 先按作用域算好保留集合，返回的谓词是同步的（快照表在条件写的回调里用）。
 */
export async function copyHistory(store, records, ids, target) {
    const key = (r) => `${r.id}\0${workspaceLabel(r)}`;
    const kept = new Set();
    const checked = new Set();
    for (const r of records) {
        if (!ids.has(r.id) || isCopyOf(r, target) || checked.has(key(r)))
            continue;
        checked.add(key(r));
        const scope = scopeOfMemory(r);
        // 判成「不在了」就会被一并脱敏，不可逆：没找到在锁内确认（同 goneCopies）
        if (scope !== undefined && (await locateCopy(store, r.id, scope, RECHECKED)) !== undefined)
            kept.add(key(r));
    }
    return r => ids.has(r.id) && !kept.has(key(r));
}
/** 记录所属 workspace 的标签：global 记忆为 'global'（待决账本的 workspaces 字段同口径）。 */
export function workspaceLabel(record) {
    if (record === undefined)
        return "(ناشناخته)";
    const scope = scopeOfMemory(record);
    return scope === undefined ? "(مورد ناشناس)" : ledgerLabel(scope);
}
/** 按门分拣：可见的放行；不可见的带参数放行并标出、不带参数拒绝。保持输入顺序。 */
export function gateRecords(records, context, allowCrossWorkspace) {
    const allowed = [];
    const rejected = [];
    const otherWorkspaces = [];
    for (const r of records) {
        if (isVisible(r, context)) {
            allowed.push(r);
            continue;
        }
        const workspacePath = workspaceLabel(r);
        if (allowCrossWorkspace === true) {
            allowed.push(r);
            otherWorkspaces.push({ id: r.id, workspacePath });
        }
        else {
            rejected.push({ id: r.id, code: 'cross-workspace', workspacePath });
        }
    }
    return { allowed, rejected, otherWorkspaces };
}
const listed = (items) => items.map(i => `${i.id}(متعلق${i.workspacePath}）`).join('、');
/** 消息尾注：拒绝的与跨项目放行的分别列出，带所属 workspace 路径。都没有时为空串。 */
export function crossWorkspaceNote(rejected, otherWorkspaces) {
    const parts = [];
    if (otherWorkspaces.length > 0)
        parts.push(`در${otherWorkspaces.length}مقالات متعلق به سایر موارد است:${listed(otherWorkspaces)}。`);
    if (rejected.length > 0) {
        parts.push(`${rejected.length}اقلام متعلق به پروژه های دیگر هستند و عملیاتی نمی شوند:${listed(rejected)}。`
            + "تنها زمانی که کاربر صریحاً «سازمان جهانی» را انتخاب کند، می‌توان حافظه سایر موارد را با allowCrossWorkspace: درست کار کرد.");
    }
    return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}
/** 待决项双方各自的 workspace（与 memoryIds 一一对应）：账本里记了就用账本的，旧条目按记录现状补出。 */
export function decisionWorkspaces(entry, lookup) {
    return entry.workspaces !== undefined ? [...entry.workspaces] : entry.memoryIds.map(id => workspaceLabel(lookup(id)));
}
/** 待决项列表行的 workspace 尾注，例如「（workspace：/a ↔ global）」。 */
export function decisionWorkspacesNote(workspaces) {
    return workspaces.length > 0 ? `（workspace：${workspaces.join(' ↔ ')}）` : '';
}
