import { maskSecretSurface } from "../secrets.js";
import { crossWorkspaceNote, gateRecords, isVisible } from "./workspace-gate.js";
/**
 * memory_snapshot（快照恢复流程的工具面）：create 手动快照 / list 清单 /
 * show 对比 / restore 选择性恢复。restore 冲突保护：快照后被修改过的记录默认跳过。
 */
export async function executeSnapshotTool(rawArgs, context, deps) {
    const args = rawArgs;
    const now = deps.now?.() ?? Date.now();
    await deps.snapshots.sweep(now); // 任何动作都先清一遍超窗旧快照（list 入口也发生）
    if (args.action === 'create') {
        // 去重（与 memory_forget 的约定一致）：调用者传入重复 id 不应重复计入快照
        const uniqueIds = args.memoryIds ? [...new Set(args.memoryIds)] : undefined;
        // 预读范围：给了 id 则逐条两级定位（含非 active，当前 workspace 优先，再剔除已删）并过跨 workspace 门；
        // 否则只读可见集合（global + 当前 workspace）的 active，与注入、检索同口径，allowCrossWorkspace 不放宽这一路
        const gated = uniqueIds
            ? gateRecords((await Promise.all(uniqueIds.map(id => deps.store.get(id, { workspacePath: context.workspacePath }))))
                .filter((r) => r !== undefined && r.status !== 'deleted'), context, args.allowCrossWorkspace)
            : { allowed: await deps.store.query({ scope: { kind: 'visible', workspacePath: context.workspacePath }, status: ['active'] }), rejected: [], otherWorkspaces: [] };
        const { allowed: records, rejected, otherWorkspaces } = gated;
        const snap = await deps.snapshots.capture({
            operation: 'manual',
            description: args.description ?? `عکس فوری دستی (${records.length}نوار)`,
            records,
        }, now);
        // 未找到或已删除的 id 不能悄悄丢掉——否则用户以为安全网覆盖了全部请求的记忆，
        // 实际只存了一部分
        const handledIds = new Set([...records.map(r => r.id), ...rejected.map(r => r.id)]);
        const missing = (uniqueIds ?? []).filter(id => !handledIds.has(id));
        const missingNote = missing.length > 0 ? `؛ یافت نشد یا حذف شد:${missing.join('、')}` : '';
        return {
            kind: 'created', snapshotId: snap.id, count: records.length, missing, rejected, otherWorkspaces,
            message: `عکس فوری ایجاد شد${snap.id}（${records.length}حافظه)، ظرف 14 روز قابل بازیابی است${missingNote}。${crossWorkspaceNote(rejected, otherWorkspaces)}`,
        };
    }
    if (args.action === 'list') {
        // 跨 workspace 门：只列含可见记录（global + 当前 workspace）的快照，条数按可见记录算；全是其他项目记录的快照
        // 连描述也不露。按快照里记录自己的位置判定，不逐条读现状；带参数时照旧全列
        const snapshots = (await deps.snapshots.list())
            .map(s => ({
            id: s.id, createdAt: s.createdAt, operation: s.operation, description: s.description,
            count: args.allowCrossWorkspace === true ? s.memoryIds.length : s.data.filter(r => isVisible(r, context)).length,
        }))
            .filter(s => args.allowCrossWorkspace === true || s.count > 0);
        return {
            kind: 'listed', snapshots,
            message: snapshots.length === 0
                ? "در حال حاضر هیچ عکس فوری وجود ندارد (پنجره نگهداری 14 روز)."
                : `مشترک${snapshots.length}عکس های فوری: 
${snapshots.map(s => `- ${s.id} [${s.operation}] ${s.description}（${s.count}نوار)`).join('\n')}`,
        };
    }
    const snap = await deps.snapshots.get(args.snapshotId);
    if (!snap) {
        return { kind: 'error', message: `عکس فوری وجود ندارد:${args.snapshotId}(ممکن است پنجره نگهداری 14 روزه منقضی شده باشد)` };
    }
    // show / restore 的预读范围：快照内每个记录的现状，按该记录自己的 workspace 定位（含非 active）——restore 的 put 按同一
    // 提示定位，冲突判断看的就是将被覆盖的那份文件；按会话 workspace 定位会在同 id 多副本时比错对象。
    const current = new Map();
    for (const { id, workspacePath } of snap.data) {
        const r = await deps.store.get(id, { workspacePath });
        if (r)
            current.set(id, r);
    }
    // 跨 workspace 门：快照里的记录与它的现状任一方落在其他项目，就按那个项目判定（restore 写回快照里的位置）
    const targets = args.action === 'restore' && args.memoryIds ? snap.data.filter(r => args.memoryIds.includes(r.id)) : snap.data;
    const { allowed, rejected, otherWorkspaces } = gateRecords(targets.map(r => {
        const present = current.get(r.id);
        return present !== undefined && !isVisible(present, context) ? present : r;
    }), context, args.allowCrossWorkspace);
    const allowedIds = new Set(allowed.map(r => r.id));
    const wsNote = crossWorkspaceNote(rejected, otherWorkspaces);
    if (args.action === 'show') {
        // 结果会进模型上下文：快照内与现状两份都按注入的口径遮明确密钥（手工编辑或恢复的归档副本可能带着）
        const entries = deps.snapshots.diff(snap, current).filter(e => allowedIds.has(e.id)).map(e => ({
            ...e, snapshotted: maskSecretSurface(e.snapshotted), current: e.current && maskSecretSurface(e.current),
        }));
        const lines = entries.map(e => {
            const state = e.snapshotted.redacted ? "کلید به صورت فیزیکی حذف شده است (عکس فوری یک کپی حساسیت زدایی است و قابل بازیابی نیست)"
                : e.current === undefined ? "در حال حاضر وجود ندارد (حذف شده)"
                    : e.current.status === 'deleted' ? "در حال حاضر نرم حذف شده است"
                        : e.changedAfterSnapshot ? "تغییر از عکس فوری ⚠️" : "سازگار یا بدون تغییر نسبت به عکس فوری";
            return `- ${e.id}：${state}| محتوای عکس فوری:${e.snapshotted.summary}`;
        });
        return { kind: 'shown', entries, rejected, otherWorkspaces, message: `عکس فوری${snap.id}（${snap.description}）：\n${lines.join('\n')}${wsNote}` };
    }
    // restore
    const { restored, skipped, redacted } = await deps.snapshots.restore(snap, [...allowedIds], deps.store, {
        target: 'hint',
        overwrite: args.overwriteChanged ?? false,
        now: () => deps.now?.() ?? Date.now(),
    });
    const changedCount = skipped.length - redacted.length;
    const skippedNote = changedCount > 0
        ? `；${changedCount}نوار حذف شد زیرا بعد از عکس فوری اصلاح شد (لطفاً overwriteChanged را وارد کنید: درست برای تأیید بازنویسی)`
        : '';
    const redactedNote = redacted.length > 0
        ? `；${redacted.length}ورودی حذف شد زیرا کلید حاوی به طور فیزیکی حذف شد (${redacted.join('、')}، فقط کپی حساسیت زدایی شده در عکس فوری باقی می ماند که قابل بازیابی نیست.`
        : '';
    return {
        kind: 'restored', restored, skipped, redacted, rejected, otherWorkspaces,
        message: `بازسازی شد${restored.length}حافظه (${restored.join('、')}）${skippedNote}${redactedNote}。${wsNote}`,
    };
}
