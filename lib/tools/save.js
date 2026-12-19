import { isPendingDelegated } from "../record-schema.js";
import { maskSecretSurface } from "../secrets.js";
import { runSavePipeline } from "../pipeline.js";
/** 成功保存、改写时附在第一行末：记录是过程动作，界面已展示写入的记忆，回复里不必再报。 */
const QUIET_NOTE = "لازم نیست این ذخیره را در پاسخ بیاوری.";
/**
 * 把管线结果渲染成给模型看的一段文本。纯函数。开头的「已保存记忆 <id>（<类型>，<作用域>）」「已更新记忆 <id>（<名称>）」
 * 是对话卡解析的格式（client/chat/tool-summary.ts），改了要同步那边；更新带名称，是因为只传 edits 的参数里没有名称。
 */
/** 摘要嵌进句子里：去掉摘要自带的句末句号，免得拼出「。。」 */
const summaryClause = (summary) => summary.replace(/[。.]$/u, '');
/** 已更新里的名称：按整条记录判密钥（跨字段的疑似密钥也算），遮掉后折成一行，对话卡按首行解析。 */
const shownName = (record) => maskSecretSurface(record, { severity: 'suspected' }).name.replace(/\s+/g, ' ').trim();
export function renderSaveResult(result) {
    let text;
    switch (result.kind) {
        case 'saved':
            if (isPendingDelegated(result.record)) {
                text = `حافظه ثبت شد ${result.record.id} (${result.record.type}, ${result.record.scope})، به‌صورت در انتظار تأیید: ${summaryClause(result.record.summary)}. در گفتگوی اصلی تزریق نمی‌شود؛ شناسه و خلاصه را در پاسخ به فراخواننده گزارش بده تا دربارهٔ پذیرش، تغییر یا حذف تصمیم بگیرد.`;
                break;
            }
            text = `حافظه ثبت شد ${result.record.id} (${result.record.type}, ${result.record.scope}). از گفتگوی بعد تزریق می‌شود؛ اگر در همین گفتگو فشرده‌سازی انجام شود، بعد از آن فعال می‌شود. ${QUIET_NOTE}`;
            break;
        case 'updated':
            text = isPendingDelegated(result.record)
                ? `حافظه به‌روز شد ${result.record.id} (${shownName(result.record)}). هنوز در انتظار تأیید است: ${summaryClause(result.record.summary)}. در گفتگوی اصلی تزریق نمی‌شود؛ شناسه و خلاصه را در پاسخ به فراخواننده گزارش بده تا دربارهٔ پذیرش، تغییر یا حذف تصمیم بگیرد.`
                : `حافظه به‌روز شد ${result.record.id} (${shownName(result.record)}). ${QUIET_NOTE}`;
            break;
        case 'duplicate-suspected': {
            const listed = `ممکن است حافظه‌ای دربارهٔ این موضوع وجود داشته باشد:\n${result.existing.map(e => `- ${e.id}: ${e.summary}`).join('\n')}`;
            text = result.isFromSubagent
                ? `${listed}\nذخیره نشد. این‌ها حافظه‌های در انتظار تأیید نیستند و عامل زیرمجموعه نمی‌تواند تغییرشان دهد؛ اگر نظرت فرق دارد در پاسخ به فراخواننده با ذکر این شناسه‌ها بگو تا تصمیم بگیرد.`
                : `${listed}\nذخیره نشد. اگر باید حافظهٔ قبلی را عوض کنی، با کنش به‌روزرسانی و شناسهٔ همان حافظه دوباره بفرست؛ اگر مطمئنی اطلاعات تازه است، force=true بگذار و دوباره بفرست.`;
            break;
        }
        case 'rejected':
            text = `ذخیره نشد: ${result.reason}`;
            break;
    }
    if ((result.kind === 'saved' || result.kind === 'updated') && result.warnings) {
        const warnings = result.warnings.map(w => `⚠️ ${w.text}`).join('\n');
        text = `${text}\n${warnings}`;
    }
    return text;
}

/**
 * memory_save 工具的真正执行逻辑：解析上下文、归一化候选、跑写入管线。
 * 不依赖任何 dsh 框架包，测试直接调它。
 */
export async function executeSave(args, exec, deps) {
    const context = await deps.host.saveContextOf(exec);
    const result = await runSavePipeline(args, {
        store: deps.store,
        registry: deps.registry,
        // 无条件传真实 workspace 上下文：pipeline 要靠它判断 global 是否降级为候选（scope=global 时
        // 也需要知道当前有没有 workspace 作用域）。global 记忆最终不带 workspacePath 由 pipeline 组装时归 undefined。
        workspacePath: context.workspacePath,
        session: context.session,
        snapshots: deps.snapshots,
        decisions: deps.decisions,
        callId: String(exec.callId ?? ''),
        // 委派信息只从上下文来：args 里同名字段不进候选、也不传到这里
        delegation: context.delegation,
        maxSubagentSaves: deps.maxSubagentSaves?.(),
    });
    if (result.kind === 'saved')
        deps.onSaved?.(context.session.id, result.record.id);
    return result;
}
