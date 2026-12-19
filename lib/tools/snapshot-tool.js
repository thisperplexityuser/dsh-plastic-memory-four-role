import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeSnapshotTool } from "./snapshot.js";
import { toToolOutput } from "./output.js";
import { ALLOW_CROSS_WORKSPACE_PARAM } from "./workspace-gate.js";
/**
 * 把 memory_snapshot 接到 dsh 框架上。测试只测 snapshot.ts 纯逻辑，
 * 本文件由 typecheck + 真机冒烟保证。
 */
export function createSnapshotTool(deps) {
    return defineTool({
        name: 'memory_snapshot',
        description: "مدیریت عکس لحظه ای حافظه: action=ایجاد عکس فوری دستی (قبل از پاکسازی بزرگ گرفته شده است؛ وقتی memoryIds داده نمی شود، تمام پروژه فعلی و حافظه جهانی را بگیرید). لیست عکس های فوری را در عرض 14 روز لیست می کند (به طور خودکار قبل از فراموش کردن / قضاوت گرفته می شود). نمایش تفاوت بین یک عکس فوری خاص و وضعیت فعلی را بررسی می کند. بازیابی حافظه های حذف شده تصادفی را بازیابی می کند (memoryIds را می توان فقط برای بازیابی بخشی مشخص کرد، و رکوردهایی که پس از عکس فوری تغییر کرده اند به طور پیش فرض نادیده گرفته می شوند).",
        parameters: {
            action: { type: 'string', enum: ['create', 'list', 'show', 'restore'], required: true },
            snapshotId: { type: 'string', description: "مورد نیاز برای نمایش/بازیابی، شروع با snap_" },
            memoryIds: { type: 'array', items: { type: 'string' }, description: "ایجاد: فقط از این خاطرات عکس بگیرید. restore: فقط این خاطرات را بازیابی کنید" },
            description: { type: 'string', description: "یادداشت ها هنگام ایجاد" },
            overwriteChanged: { type: 'boolean', description: "هنگام بازیابی، رکوردهایی را که پس از عکس فوری اصلاح شده اند، بازنویسی کنید (نیاز به تأیید کاربر دارد)" },
            allowCrossWorkspace: { ...ALLOW_CROSS_WORKSPACE_PARAM, description: `ایجاد (مشخص memoryIds) / لیست / نمایش / بازیابی قابل اجرا است. بدون لیست، فقط عکس های فوری از پروژه فعلی یا حافظه جهانی فهرست شده است.${ALLOW_CROSS_WORKSPACE_PARAM.description}` },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: value.message }],
        },
        execute: async (args, exec) => toToolOutput(await executeSnapshotTool(args, await deps.host.contextOf(exec), deps)),
    });
}
