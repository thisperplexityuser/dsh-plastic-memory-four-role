import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeConfirm } from "./confirm.js";
import { toToolOutput } from "./output.js";
import { ALLOW_CROSS_WORKSPACE_PARAM } from "./workspace-gate.js";
/**
 * 把 memory_confirm 接到 dsh 框架上。测试只测 confirm.ts 纯逻辑，
 * 本文件由 typecheck + 真机冒烟保证。
 */
export function createConfirmTool(deps) {
    return defineTool({
        name: 'memory_confirm',
        description: "سه هدف: action=رفرش تأیید می کند که یک حافظه خاص هنوز دقیق است (تازه را تازه می کند). action=رفع تضاد معلق یافت شده توسط memory_scan را حل می کند. action=accept-subagent حافظه معلق ذخیره شده توسط agent را می پذیرد. پس از پذیرش، مانند سایر خاطرات این پروژه تزریق و بازیابی می شود (فقط وضعیت تأیید تغییر می کند، مدت زمان محتوا و اعتبار بدون تغییر باقی می ماند؛ برای تغییر محتوا از memory_save به روز رسانی استفاده کنید، فقط memory_forget را نکنید). توافق قضاوت: تعارض افقی چپ/راست مربوط به اولین/دومین مورد از مورد در انتظار memoryIds است. تضاد عمودی چپ=حافظه، راست=AGENTS.md خط مبنا، جایی که keep-چپ حافظه را حفظ می‌کند (بدون حذف هیچ محتوایی)، keep-راست برنده خط پایه است و حافظه را حذف می‌کند - انتخاب اشتباه باعث حذف حافظه به اشتباه می‌شود، لطفاً با دقت قضاوت کنید. keep-هر دو=همزیستی بدون درگیری، رد کردن=زنگ نادرست. این دو و عمودی keep-سمت چپ به خاطر سپرده می‌شوند، و زمانی که محتوای هر دو طرف (عمودی از جمله خط پایه) بدون تغییر باقی بماند، بررسی حافظه دیگر گزارش نمی‌شود. حذف‌های حکم به‌طور خودکار عکس‌برداری می‌شوند. در صورت شک، از memory_source برای بررسی منبع اصلی طرف‌های درگیر استفاده کنید (تعارض‌های افقی بستگی به این دارد که چه کسی در چه زمینه‌ای در آن زمان چه گفته است؛ تضادهای عمودی فقط محتوای اصلی فعلی را بررسی کنید، نیازی به بررسی مکالمات قدیمی نیست).",
        parameters: {
            action: { type: 'string', enum: ['refresh', 'resolve', 'accept-subagent'], required: true },
            memoryId: { type: 'string', description: "زمانی که action=بازخوانی، پذیرش-زیر عامل ضروری است" },
            decisionId: { type: 'string', description: "زمانی که action=تحلیل شود، مورد معلق id الزامی است (با pd_ شروع می‌شود)" },
            verdict: { type: 'string', enum: ['keep-left', 'keep-right', 'keep-both', 'dismiss'], description: "زمانی که action=حل و فصل مورد نیاز است" },
            allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: value.message }],
        },
        execute: async (args, exec) => toToolOutput(await executeConfirm(args, await deps.host.contextOf(exec), deps)),
    });
}
