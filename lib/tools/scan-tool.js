import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeScan, renderScanResult } from "./scan.js";
import { toToolOutput } from "./output.js";
/** 把 memory_scan 接到 dsh 框架上。测试只测 scan.ts 纯逻辑，本文件由 typecheck 保证。 */
export function createScanTool(deps) {
    return defineTool({
        name: 'memory_scan',
        description: "اسکن مدیریتی حافظه را انجام دهید. لایه قانون (نشت کلید / انقضا / مرجع طولانی / یتیم) بلادرنگ رایگان. لایه معنایی (تعارض / افزونگی / عدم همسویی / ابهام)"
            + "برای اسکن عمیق با LLM تماس بگیرید، و نتایج به طور جداگانه بر اساس محدوده برای استفاده توسط memory_health ذخیره می‌شوند. تداخل های یافت شده به طور خودکار به عنوان موارد در انتظار ثبت می شوند."
            + "به طور پیش فرض، فقط حافظه قابل مشاهده پروژه فعلی اسکن می شود (global + این workspace)."
            + "** بررسی حافظه کل کتابخانه (scope=\"all\") LLM را حداقل یک بار برای هر workspace تنظیم می‌کند (حافظه به دسته‌هایی تقسیم می‌شود و تماس‌های بیشتری برقرار می‌شود). قبل از تماس، ابتدا باید از ask_user_question استفاده کنید تا به کاربر اجازه دهید محدوده را انتخاب کند**——"
            + "تمام workspace را اسکن کنید، یا فقط تعداد معینی را اسکن کنید (محدوده ها به مسیر انتخاب شده توسط کاربر منتقل می شوند)."
            + "اسکن فقط خواندنی است و پاک نمی شود - عمل پاکسازی باید یافته ها را به کاربر ارائه کند و آنها را تأیید کند، سپس از memory_forget / memory_save / memory_confirm برای اجرا استفاده کنید.",
        parameters: {
            scope: { type: 'string', description: "پیش فرض = فعلی workspace; \"all\" = بررسی حافظه کامل پایگاه داده (محدوده باید ابتدا توسط کاربر تأیید شود). مسیر مطلق workspace را نیز می توان عبور داد (مسیر فهرست پروژه، مانند /path/to/proj - نام دایرکتوری ذخیره سازی حافظه یک مقدار قانونی نیست)" },
            scopes: { type: 'array', items: { type: 'string' }, description: "محدوده بررسی حافظه: workspace لیست مسیر مطلق که توسط کاربر ask_user_question بررسی شده است (ابتدا مسیرهای قانونی را می توان با استفاده از memory_health scope=\"all\" به صورت رایگان مشاهده کرد). وقتی داده شد scope را نادیده بگیرید" },
            layers: { type: 'string', enum: ['rule', 'semantic', 'full'], description: "پیش فرض کامل است. قانون در عرض چند ثانیه به صورت رایگان برمی گردد. معنایی نیاز به تماس LLM دارد" },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: renderScanResult(value) }],
        },
        execute: async (args, exec) => toToolOutput(await executeScan(args, deps, exec)),
    });
}
