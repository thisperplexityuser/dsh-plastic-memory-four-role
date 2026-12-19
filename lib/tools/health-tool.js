import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeHealth, renderHealthResult } from "./health.js";
import { toToolOutput } from "./output.js";
/** 把 memory_health 接到 dsh 框架上。测试只测 health.ts 纯逻辑，本文件由 typecheck 保证。 */
export function createHealthTool(deps) {
    return defineTool({
        name: 'memory_health',
        description: "نمره سلامت حافظه را بررسی کنید (0-100، سه سطح سبز/زرد/قرمز؛ کلید شناسایی شده مستقیماً با خط قرمز ارزیابی می شود). هزینه خواندن خالص صفر:"
            + "لایه قانون در زمان واقعی محاسبه می شود و لایه معنایی از کش آخرین memory_scan استفاده می کند (که به طور جداگانه بر اساس دامنه ذخیره می شود) و همچنین شامل محور تازه و یادآورهای تعارض در انتظار است."
            + "پیش فرض این است که به پروژه فعلی نگاه کنید (مخرج مقیاس خود پروژه است). scope=\"all\" خروجی هر جدول امتیاز workspace + global،"
            + "بدون نیاز به تماس LLM و نیازی به تأیید با کاربر نیست. هنگامی که کاربر در مورد وضعیت حافظه می پرسد یا برای مدت طولانی پردازش نشده است، تماس می گیرد.",
        parameters: {
            scope: { type: 'string', description: "پیش فرض = فعلی workspace; \"all\" = فرم بررسی حافظه سلسله مراتبی پایگاه داده کامل. مسیر مطلق workspace نیز قابل عبور است (مسیر فهرست پروژه، نام دایرکتوری ذخیره سازی حافظه یک مقدار قانونی نیست)" },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: renderHealthResult(value) }],
        },
        execute: async (args, exec) => toToolOutput(await executeHealth(args, deps, exec)),
    });
}
