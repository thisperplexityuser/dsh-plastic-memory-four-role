import { maskSecretSurface } from "../secrets.js";
/** 窗口上限：readEvent 的 readWindowMax=50，我们收紧到 24 控制 token。 */
const WINDOW_CAP = 24;
const TEXT_CAP = 400;
/** 从事件 data 里提取可读文本（用户/助手消息、工具结果）；提不出返回 null（结构事件）。 */
export function extractEventText(event) {
    const data = event.data;
    if (!data)
        return null;
    const fromBlocks = (blocks) => (blocks ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
    // 宿主工具结果：tool/result 的 data.message 是工具角色消息，文本在它的 content 里（对齐宿主 agent-loop 的落盘形状）
    if (event.type === 'tool/result') {
        const text = fromBlocks(data.message?.content);
        return text.length > 0 ? { role: 'tool', text } : null;
    }
    if (Array.isArray(data.inserted)) {
        const texts = data.inserted
            .map(m => ({ role: m.role ?? '?', text: fromBlocks(m.content) }))
            .filter(m => m.text.length > 0);
        if (texts.length === 0)
            return null;
        return { role: texts[0].role, text: texts.map(t => t.text).join('\n') };
    }
    const direct = fromBlocks(data.content) || (typeof data.text === 'string' ? data.text : '');
    return direct.length > 0 ? { role: event.type ?? '?', text: direct } : null;
}
/**
 * 按记忆的出处锚开窗（memory_source 和处理建议的出处回查共用）。
 * 创建者仍是子会话（锚还在子会话里）：入口 = 保存点（end）往前开窗，不越过本轮起点（start），往后多读一条。
 * 子级整个任务常常只有一轮，往后开只看得到委派指令，它的观察在保存点之前的工具结果里；
 * 不越过本轮起点，fork 型子会话就读不到继承来的父会话前缀。
 * 其余（主会话的记录、主会话改写过的子会话记录）：入口 = 当轮 turn/start（start）往后开窗——触发保存的用户原话
 * 紧随 turn/start，必在窗内。真机教训：主会话长 turn（宽度 >> cap）从 end 往前开，只读到 turn 尾部的结构事件，用户原话够不着。
 * window 覆盖默认宽度，封顶 WINDOW_CAP。
 */
export function sourceWindow(record, window) {
    const { source } = record;
    const [start, end] = source.eventRange;
    const width = Math.min(Math.max(window ?? end - start, 1), WINDOW_CAP);
    return record.delegation?.sessionId === source.sessionId
        ? { sessionId: source.sessionId, seq: end, before: Math.min(width, end - start), after: 1 }
        : { sessionId: source.sessionId, seq: start, before: 2, after: width };
}
/**
 * memory_source 纯逻辑：memoryId → store 取锚 → readEvent 单点+窗口 → 紧凑渲染。
 * 锚在工具内部解析，模型构造不出任意 sessionId+seq；可读位置被记忆库枚举死。
 */
export async function executeSource(args, context, deps) {
    // 预读范围：按 id 两级定位单条（一级 global + 当前 workspace，含 .archive/），已删的按不存在处理
    const record = await deps.store.get(args.memoryId, { workspacePath: context.workspacePath });
    if (!record || record.status === 'deleted')
        return { kind: 'not-found', memoryId: args.memoryId };
    // 跨项目隔离：只准解引用当前项目或 global 记忆的锚
    if (record.scope === 'workspace' && record.workspacePath !== context.workspacePath) {
        return { kind: 'forbidden', memoryId: args.memoryId };
    }
    // 子 agent 只能回查出处是本会话的记录：委派方裁剪过它的上下文，溯源不能绕过裁剪去读别的会话
    const source = record.source;
    if (context.delegation !== undefined && source?.sessionId !== context.session?.id) {
        return { kind: 'rejected', memoryId: args.memoryId, code: 'subagent-restricted', reason: "منبع این خاطره در جلسه دیگری است. برای بررسی آن را به جلسه اصلی برگردانید." };
    }
    // 手编/手建文件没有出处锚：没有可回查的会话
    if (!source)
        return { kind: 'no-source', memoryId: args.memoryId };
    const readEvent = deps.getReadEvent();
    if (!readEvent)
        return { kind: 'unavailable', memoryId: args.memoryId, reason: "سرویس درخواست جلسه نصب نشده است" };
    const [start, end] = source.eventRange;
    const request = sourceWindow({ ...record, source }, args.window);
    let win;
    try {
        win = await readEvent(request);
    }
    catch (e) {
        return { kind: 'unavailable', memoryId: args.memoryId, reason: `جلسه اصلی قابل خواندن نیست (${e instanceof Error ? e.message : String(e)}）` };
    }
    const lines = [];
    let skipped = 0;
    for (const ev of win.events ?? []) {
        const extracted = extractEventText(ev);
        if (!extracted) {
            skipped++;
            continue;
        }
        const text = extracted.text.length > TEXT_CAP ? extracted.text.slice(0, TEXT_CAP) + '…' : extracted.text;
        lines.push(`- [${ev.seq}] ${extracted.role}: ${text}`);
    }
    return {
        kind: 'ok', memoryId: args.memoryId, name: maskSecretSurface(record).name, sessionId: source.sessionId,
        range: [win.startSeq ?? start, win.endSeq ?? end], lines, skipped,
    };
}
export function renderSourceResult(result) {
    switch (result.kind) {
        case 'not-found':
            return `حافظه وجود ندارد یا حذف شده است:${result.memoryId}`;
        case 'no-source':
            return `حافظه${result.memoryId}هیچ منشا (فایل حافظه دست نویس یا ویرایش شده) و هیچ اثری از مکالمه که بتوان آن را مرور کرد وجود ندارد. لطفاً آن را به عنوان محتوای نوشته شده توسط کاربر در نظر بگیرید.`;
        case 'forbidden':
            return `حافظه${result.memoryId}به پروژه فعلی تعلق ندارد و نمی تواند آهنگ های جلسه پروژه های دیگر را بررسی کند.`;
        case 'rejected':
            return `بدون بررسی مجدد:${result.reason}`;
        case 'unavailable':
            return `مدرک اصلی در دسترس نیست (${result.reason}). لطفاً با این خاطره به عنوان پیشینی برخورد کنید و توجه داشته باشید که در نتیجه گیری عدم قطعیت وجود دارد.`;
        case 'ok': {
            const head = `حافظه${result.memoryId}（${result.name}) از جلسه سرچشمه می گیرد${result.sessionId}دنباله${result.range[0]}–${result.range[1]}：`;
            const body = result.lines.length > 0 ? result.lines.join('\n') : "(هیچ متن گفتگوی قابل خواندنی در این پنجره وجود ندارد)";
            const tail = result.skipped > 0 ? `(همچنین${result.skipped}رویدادهای ساختار نشان داده نشده است)` : '';
            return [head, body, tail].filter(Boolean).join('\n');
        }
    }
}
