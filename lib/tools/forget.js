import { editFingerprint, redactRecord } from "../governance/snapshots.js";
import { hasSecret, maskSecrets } from "../secrets.js";
import { copyHistory, crossWorkspaceNote, gateRecords, locateCopy, } from "./workspace-gate.js";
import { scopeKey } from "../scope.js";
/**
 * memory_forget（批量）：快照先行 → 逐条软删 → 清理待决账本悬空引用。
 * 含密钥的目标（缺省任一级，口径见 isSecret）走硬删：本次快照里直接存脱敏版，
 * 既有快照先脱敏再物理删除文件——中途失败时文件还在，重跑 forget 即可，不会留下「文件已删、快照仍有明文」；删完再扫一遍快照。
 * 不依赖任何 dsh 框架包，测试直接调它。
 */
export async function executeForget(args, context, deps, options = {}) {
    // 原因是 agent 写的原文，可能引用了密钥：进日志、快照说明之前两级都遮
    const reason = maskSecrets(args.reason, { severity: 'suspected' });
    const { ids } = args;
    const now = deps.now?.() ?? Date.now();
    // 调用者从多个扫描结果汇总 id 列表时可能重复某个 id
    // 去重保证快照、计数、删除日志中都不会出现重复
    const uniqueIds = [...new Set(ids)];
    // 预读范围：按 id 逐条两级定位（含非 active，当前 workspace 优先），已删的计入 missing；
    // 定位到的再过跨 workspace 门，其他项目的记录不带参数时单独列出、不进快照
    const located = [];
    const missing = [];
    for (const id of uniqueIds) {
        const record = options.target === undefined
            ? await deps.store.get(id, { workspacePath: context.workspacePath })
            : await locateCopy(deps.store, id, options.target);
        if (record && record.status !== 'deleted')
            located.push(record);
        else
            missing.push(id);
    }
    const { allowed, rejected, otherWorkspaces } = gateRecords(located, context, args.allowCrossWorkspace);
    const wsNote = crossWorkspaceNote(rejected, otherWorkspaces);
    const isSecret = options.isSecret ?? hasSecret;
    // 只软删：这次读到含密钥的不进快照、不删，交回调用方；删除时锁内再看一次（见下）
    const skippedSecrets = options.isSoftOnly === true ? allowed.filter(isSecret).map(r => r.id) : [];
    const found = options.isSoftOnly === true ? allowed.filter(r => !isSecret(r)) : allowed;
    const softOnlyFields = () => (options.isSoftOnly === true ? { skippedSecrets } : {});
    const secretNote = () => (skippedSecrets.length > 0 ? `${skippedSecrets.length}نوار حاوی کلید (${skippedSecrets.join('、')}) فقط می تواند به طور کامل بدون هیچ تغییری حذف شود.` : '');
    if (found.length === 0) {
        const missingText = missing.length > 0 ? `هیچ حافظه قابل فراموشی یافت نشد (${missing.join('、')}، id ممکن است نادرست یا حذف شده باشد.` : "هیچ خاطره ای فراموش نمی شود.";
        return {
            ok: false, forgotten: [], hardDeleted: [], skipped: [], missing, rejected, otherWorkspaces, snapshotId: null, clearedDecisions: 0, ...softOnlyFields(),
            message: `${missingText}${secretNote()}${wsNote}`,
        };
    }
    // 快照先行：删除前把受影响记录的完整状态存进 snapshots 表
    const secretIds = new Set(found.filter(isSecret).map(r => r.id));
    const snapshot = await deps.snapshots.capture({
        operation: options.operation ?? 'pre-forget',
        description: `فراموش کن${found.length}قبل از حافظه (دلیل:${reason}）`,
        records: found.map(r => (secretIds.has(r.id) ? redactRecord(r) : r)),
    }, now);
    // 指明了副本：快照里只脱敏它的历史（含搬层之前的），别层还在的同 id 副本的历史不动
    const target = options.target;
    const historyOf = async (ids) => (target === undefined
        ? () => true
        : await copyHistory(deps.store, (await deps.snapshots.list()).flatMap(s => s.data), ids, target));
    if (secretIds.size > 0)
        await deps.snapshots.redact(secretIds, await historyOf(secretIds));
    const forgotten = [];
    const hardDeleted = [];
    // 指明了副本：删的时候也只认那个作用域，与定位同口径
    const deleteOpts = { at: options.target };
    const skipped = [];
    const purge = async (record) => {
        if (await deps.store.hardDelete(record, deleteOpts, options.isChanged)) {
            forgotten.push(record.id);
            hardDeleted.push(record.id);
        }
        else
            skipped.push(record.id);
    };
    // 读过之后另一个会话才写进密钥的：锁内按当前内容判出来，不软删
    const lateSecrets = [];
    for (const record of found) {
        if (secretIds.has(record.id)) {
            await purge(record);
            continue;
        }
        // 预读之后被别处改过或搬走的不删：快照里是预读那份，删掉新版本再按快照撤销就丢了那次改动。
        // 改得含了密钥的照旧交给下面的密钥判断（改走硬删、所有快照脱敏，用不着撤销）
        const isChanged = (cur) => options.isChanged?.(cur) === true || (!isSecret(cur) && isChangedSinceRead(cur, record));
        const outcome = await deps.store.softDeleteUnlessSecret(record, { ...deleteOpts, isChanged, isSecret });
        if (outcome === 'deleted')
            forgotten.push(record.id);
        else if (outcome === 'has-secret') {
            if (options.isSoftOnly === true)
                skippedSecrets.push(record.id); // 只软删：照样交回调用方
            else
                lateSecrets.push(record);
        }
        else
            skipped.push(record.id);
    }
    if (lateSecrets.length > 0) {
        // 改走硬删，同样先脱敏所有快照（含本次这份）再物理删除
        const lateIds = new Set(lateSecrets.map(r => r.id));
        await deps.snapshots.redact(lateIds, await historyOf(lateIds));
        for (const record of lateSecrets)
            await purge(record);
    }
    // 删完再扫一遍：别的会话读完记录、在上面脱敏之后才落盘的快照，它落盘后复核时文件还在，两边都没脱敏到（见 SnapshotStore.capture）
    if (hardDeleted.length > 0) {
        const purged = new Set(hardDeleted);
        await deps.snapshots.redact(purged, await historyOf(purged));
    }
    // 账本按 id 记：指明了副本时，别层还有这个 id 就是它的条目，留着（同最近删除里的彻底删除）
    const cleared = target === undefined ? forgotten : await withoutOtherCopies(deps.store, forgotten, target);
    const clearedDecisions = await deps.decisions.removeByMemoryIds(cleared, options.keepDecisionId);
    (deps.log ?? console).info(`[حافظه پلاستیکی] فراموش کنید${forgotten.length}حافظه (${forgotten.join('、')}) که در آن سخت حذف شده است${hardDeleted.length}مقاله، دلیل:${reason}`);
    const missingNote = missing.length > 0 ? `یافت نشد:${missing.join('、')}` : '';
    const skippedNote = skipped.length > 0 ? `${skipped.length}پس از خواندن مقاله، تغییر، انتقال یا حذف شد (${skipped.join('、')})، حذف نشده است، پس از مطالعه مجدد تصمیم گیری خواهد شد.` : '';
    const hardNote = hardDeleted.length > 0
        ? `در${hardDeleted.length}نوار حاوی کلید (${hardDeleted.join('、')})، به صورت فیزیکی حذف شده است، به مدت 14 روز بازیافت نخواهد شد و قابل بازیابی نیست. کپی موجود در عکس فوری حساسیت زدایی شده است. لطفا اعتبارنامه های لو رفته را بچرخانید.`
        : '';
    const restoreNote = hardDeleted.length < forgotten.length ? `عکس برداری خودکار (${snapshot.id}، برای بازیابی ظرف 14 روز در دسترس است memory_snapshot.` : '';
    return {
        ok: true, forgotten, hardDeleted, skipped, missing, rejected, otherWorkspaces, snapshotId: snapshot.id, clearedDecisions, ...softOnlyFields(),
        message: `فراموش شده${forgotten.length}حافظه${missingNote}。${hardNote}${restoreNote}${skippedNote}${secretNote()}${wsNote}`,
    };
}
/** 锁内看到的当前内容与预读的那份内容不同，或换了位置（同 id 的另一层副本、被提升）。 */
function isChangedSinceRead(current, read) {
    return current.scope !== read.scope || current.workspacePath !== read.workspacePath || editFingerprint(current) !== editFingerprint(read);
}
/** 除 target 外哪个作用域都没有（含归档）的 id。 */
async function withoutOtherCopies(store, ids, target) {
    const result = [];
    for (const id of ids) {
        if ((await store.copiesOf(id)).every(scope => scopeKey(scope) === scopeKey(target)))
            result.push(id);
    }
    return result;
}
