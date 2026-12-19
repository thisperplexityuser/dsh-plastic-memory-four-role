import { isPendingDelegated } from "../record-schema.js";
import { maskSecretSurface } from "../secrets.js";
import { runSavePipeline } from "../pipeline.js";
/** 成功保存、改写时附在第一行末：记录是过程动作，界面已展示写入的记忆，回复里不必再报。 */
const QUIET_NOTE = '回复里不用提这次保存。';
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
            // 子 agent 存下的是待确认记录：没有通知通道，委派方只能从子 agent 的回复里知道，所以要它报出来
            if (isPendingDelegated(result.record)) {
                text = `已保存记忆 ${result.record.id}（${result.record.type}，${result.record.scope}），已存为待确认：${summaryClause(result.record.summary)}。不进主会话注入；在回复里报给委派方（id 和摘要），由它决定接受、改写或丢弃。`;
                break;
            }
            text = `已保存记忆 ${result.record.id}（${result.record.type}，${result.record.scope}）。下个会话注入；本会话若触发上下文压缩，压缩后即生效。${QUIET_NOTE}`;
            break;
        case 'updated':
            // 子 agent 改写自己的待确认记录：仍待确认，同新建一样要它报给委派方
            text = isPendingDelegated(result.record)
                ? `已更新记忆 ${result.record.id}（${shownName(result.record)}）。仍待确认：${summaryClause(result.record.summary)}。不进主会话注入；在回复里报给委派方（id 和摘要），由它决定接受、改写或丢弃。`
                : `已更新记忆 ${result.record.id}（${shownName(result.record)}）。${QUIET_NOTE}`;
            break;
        case 'duplicate-suspected': {
            const listed = `这个主题可能已有记忆：\n${result.existing.map(e => `- ${e.id}：${e.summary}`).join('\n')}`;
            text = result.isFromSubagent
                ? `${listed}\n未保存。这些不是待确认记录，子 agent 改不了；看法不同就在回复里向委派方说明分歧（带上这些 id），由它决定。`
                : `${listed}\n如需修改已有记忆，用 action=update 和对应 id 重发；确认是新信息就加 force=true 重发。`;
            break;
        }
        case 'rejected':
            text = `未保存：${result.reason}`;
            break;
    }
    // 渲染警告行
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
