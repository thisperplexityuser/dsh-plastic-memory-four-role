/**
 * 子 agent 只读门：子 agent 的上下文是裁剪过的任务切片，写出的记忆缺主会话语境、出处锚也指向子会话，
 * 所以写入与治理工具在子 agent 会话里拒绝；search、source、health 与注入不经过这道门。
 * 例外只有 memory_save：注册时给放行条件（治理开启），子 agent 写入的记录落待确认，由主会话决定去留。
 * 门在注册处统一套上，各工具的参数与执行器不感知它。
 */
const SUBAGENT_READONLY = 'subagent-readonly';
const BRING_BACK = "حقایق یا اقدامات مدیریتی را که می خواهید به خاطر بسپارید به جلسه اصلی بازگردانید";
/** Preset IDs treated as trusted memory writers even when spawned as a subagent. */
export const TRUSTED_SUBAGENT_PRESETS = new Set(['secretary']);
export function isTrustedSubagentSession(session) {
    const preset = session?.header?.agentPreset;
    return typeof preset === 'string' && TRUSTED_SUBAGENT_PRESETS.has(preset);
}
/** Host delegationDepth, with the four-role secretary treated as a root memory writer. */
export function effectiveDelegationDepthOf(session) {
    if (isTrustedSubagentSession(session))
        return 0;
    return delegationDepthOf(session);
}
/** 宿主会话 header 的 delegationDepth：子 agent 为父深度 + 1，主会话缺省（按 0）。 */
export function delegationDepthOf(session) {
    return session?.header.delegationDepth ?? 0;
}
/**
 * 根会话：沿 parentSession 往上走，遇到深度为 0（或缺省）的会话即停，它就是根——用户 fork 出来的主会话也在这里停，
 * 是它自己那棵树的根。最多走 start 的深度那么多跳；任何一跳读不到、或走满仍没到深度 0，返回 undefined（记录照存、不带根）。
 */
export async function resolveRootSessionId(start, lookup) {
    let current = start;
    for (let hop = 0; hop < delegationDepthOf({ header: start }); hop++) {
        if (current.parentSession === undefined)
            return undefined;
        const parent = await lookup(current.parentSession);
        if (parent === undefined)
            return undefined;
        if (delegationDepthOf({ header: parent }) < 1)
            return parent.id;
        current = parent;
    }
    return undefined;
}
/**
 * 子会话是一次性还是持久型：读宿主 subagent 投影的 identity.mode，不读日志、不落盘。没有 identity（{}）按一次性；
 * 服务缺席、投影未注册、读取抛错也按一次性，fallback 写明原因（由调用方决定怎么留痕）。
 */
export function subagentModeOf(projections, session) {
    if (projections === undefined)
        return { mode: 'one-shot', fallback: 'sessionProjections service is absent' };
    try {
        const state = projections.stateOf(session, 'subagent');
        if (state === undefined)
            return { mode: 'one-shot', fallback: 'subagent projection is not registered' };
        return { mode: state.identity?.mode ?? 'one-shot' };
    }
    catch (error) {
        return { mode: 'one-shot', fallback: `projection read threw: ${String(error)}` };
    }
}
/**
 * 给写工具套上只读门：depth ≥ 1 时不进执行器，直接返回 subagent-readonly；工具说明补一句。
 * allowSubagent 是放行条件，每次调用现读（开关热切换后下一次调用即生效）；工具说明按注册时的取值写，条件变了由调用方重注册。
 */
export function gateSubagentWrites(tool, host, allowSubagent) {
    return {
        ...tool,
        description: allowSubagent?.()
            ? tool.description
            : `${tool.description}
sub agent در جلسه موجود نیست (بازگشت${SUBAGENT_READONLY}）：${BRING_BACK}。`,
        output: {
            ...tool.output,
            render: (args, value) => isSubagentReadonly(value)
                ? [{ type: 'text', text: value.message }]
                : tool.output.render(args, value),
        },
        execute: async (args, exec) => {
            if ((await host.contextOf(exec)).delegationDepth < 1 || allowSubagent?.())
                return tool.execute(args, exec);
            const result = {
                kind: 'rejected',
                code: SUBAGENT_READONLY,
                message: `زیر agent جلسه فقط خواندنی،${tool.name}در دسترس نیست. لطفا${BRING_BACK}، ذخیره یا پردازش شده توسط جلسه اصلی.`,
            };
            return result;
        },
    };
}
function isSubagentReadonly(value) {
    return typeof value === 'object' && value !== null && value.code === SUBAGENT_READONLY;
}
