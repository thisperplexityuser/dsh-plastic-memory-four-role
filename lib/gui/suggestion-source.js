import { GLOBAL_SCOPE_KEY, scopeKey, scopeOfMemory } from "../scope.js";
import { maskSecrets } from "../secrets.js";
import { sourceWindow } from "../tools/source.js";
/** 每句的上限（同 memory_source）和每条出处的总上限：控制每次生成的 token。待实机看过用量和质量再定。 */
const LINE_CAP = 400;
const EXCERPT_CAP = 2000;
/**
 * 事件里带的消息：用户消息、助手消息。工具调用、工具结果和结构事件没有。收件箱里排队的消息不取：被当轮认领的随后会作为
 * 用户消息出现，只在收件箱出现过的是还没轮到、或用户撤回改写掉的。
 */
function messagesOf(event) {
    const data = event.data;
    if (data === undefined)
        return [];
    if (event.type === 'user/message')
        return [data];
    if (event.type === 'assistant/message')
        return data.message !== undefined ? [data.message] : [];
    return [];
}
/**
 * 窗口里用户和助手说的话：用户消息只认用户自己发的（注入的指令文件、通知这类上下文不算），助手只取文字块（不含推理和工具调用）。
 * 同一个 id 的消息只取一次。逐句遮疑似密钥再截断，免得截断留下识别不出的半截密钥。
 */
function conversationOf(events) {
    const seen = new Set();
    const lines = [];
    let total = 0;
    for (const event of events) {
        for (const m of messagesOf(event)) {
            const role = m.role === 'user' && (m.source?.kind === undefined || m.source.kind === 'user') ? 'user' : m.role === 'assistant' ? 'assistant' : undefined;
            if (role === undefined)
                continue;
            if (m.id !== undefined) {
                if (seen.has(m.id))
                    continue;
                seen.add(m.id);
            }
            const raw = (m.content ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('').trim();
            if (raw.length === 0)
                continue;
            const masked = maskSecrets(raw, { severity: 'suspected' });
            const text = masked.length > LINE_CAP ? `${masked.slice(0, LINE_CAP)}…` : masked;
            if (total + text.length > EXCERPT_CAP)
                return lines;
            total += text.length;
            lines.push({ role, text });
        }
    }
    return lines;
}
async function readOne(r, allowed, readEvent) {
    const own = scopeOfMemory(r);
    if (own === undefined || !allowed.has(scopeKey(own)))
        return undefined;
    // 手编的没有锚
    if (r.source === undefined)
        return undefined;
    try {
        const win = await readEvent(sourceWindow({ ...r, source: r.source }));
        const lines = conversationOf(win.events ?? []);
        return lines.length > 0 ? lines : undefined;
    }
    catch {
        return undefined;
    }
}
/** 按记忆的顺序给出各自的出处节选。workspaces 是条目记下的每条所属作用域（没记就不知道冲突属于哪里，一条都不读）。 */
export async function readSuggestionSources(input, readEvent) {
    if (readEvent === null || input.workspaces === undefined)
        return input.records.map(() => undefined);
    const allowed = new Set([...input.workspaces, GLOBAL_SCOPE_KEY]);
    return Promise.all(input.records.map(r => readOne(r, allowed, readEvent)));
}
