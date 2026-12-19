import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeSource, renderSourceResult } from "./source.js";
import { toToolOutput } from "./output.js";
/**
 * memory_source 绑定：回查某条记忆的原始出处窗口。
 * 何时该调由注入快照里的档位文案（EVIDENCE_GUIDANCE）引导，工具描述只说能力不说姿态——
 * 姿态归档位管，写进描述会让 off 档的"不鼓励"失效。
 */
export function createSourceTool(deps) {
    return defineTool({
        name: 'memory_source',
        description: [
            "منبع اصلی یک حافظه بلندمدت را بازیابی کنید: قطعه ردپای مکالمه (متن اصلی مکالمه در آن زمان) که حافظه را ایجاد کرده است را بخوانید.",
            "برای بررسی متن منبع خاطرات، مانند تضاد بین خاطرات، یا مایل به دیدن آنچه کاربران قبل از تصمیم گیری های حاکمیتی گفته اند، استفاده می شود.",
            "فقط خواندنی، شما فقط می توانید پروژه فعلی و حافظه جهانی را بررسی کنید. هنگامی که جلسه اصلی دیگر قابل خواندن نباشد به وضوح به شما اطلاع داده می شود.",
        ].join(''),
        parameters: {
            memoryId: { type: 'string', required: true, description: "حافظه برای مرور id (mem_ در عکس فوری/نتایج جستجو با id شروع می‌شود)" },
            window: { type: 'number', description: "تعداد رویدادهای خوانده شده، پیش‌فرض بازنویسی گفتگوی دور فعلی تولید شده توسط حافظه است، حد بالایی 24 است." },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: renderSourceResult(value) }],
        },
        execute: async (args, exec) => {
            const context = await deps.host.contextOf(exec);
            return toToolOutput(await executeSource(args, context, deps));
        },
    });
}
