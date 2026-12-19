import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeForget } from "./forget.js";
import { toToolOutput } from "./output.js";
import { ALLOW_CROSS_WORKSPACE_PARAM } from "./workspace-gate.js";
/**
 * 把 memory_forget 工具接到 dsh 框架上。纯逻辑在 forget.ts，不依赖框架包，测试直接测它；
 * 本文件由 typecheck + 真机验证保证。
 */
export function createForgetTool(deps) {
    return defineTool({
        name: 'memory_forget',
        description: "یک یا چند خاطره را به عنوان حذف شده علامت گذاری کنید (نرم حذف شده، دیگر تزریق یا بازیابی نشده است). عکس فوری خودکار قبل از حذف، قابل بازیابی در عرض 14 روز. استثناها برای حافظه‌های حاوی کلید: حذف فیزیکی فوری، عدم بازیابی در 14 روز، غیرقابل بازیابی، و تمام کپی‌های موجود در عکس‌های فوری حساسیت زدایی می‌شوند. زمانی استفاده می‌شود که کاربر صریحاً درخواست فراموشی می‌کند، یا تأیید می‌کند که حافظه نادرست/منقضی شده است. هنگام تمیز کردن به صورت دسته‌ای، همه id به یکباره ارسال می‌شوند.",
        parameters: {
            ids: { type: 'array', items: { type: 'string' }, required: true, description: "خاطراتی که باید فراموش شوند id فهرست، آیتم‌های تکی نیز می‌توانند از آرایه‌ها استفاده کنند" },
            reason: { type: 'string', required: true, description: "چرا فراموش کن" },
            allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: value.message }],
        },
        execute: async (args, exec) => toToolOutput(await executeForget(args, await deps.host.contextOf(exec), deps)),
    });
}
