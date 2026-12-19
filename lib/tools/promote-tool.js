import { defineTool } from '@deepseek-ai/dsh-tools';
import { executePromote } from "./promote.js";
import { toToolOutput } from "./output.js";
import { ALLOW_CROSS_WORKSPACE_PARAM } from "./workspace-gate.js";
/**
 * memory_promote 框架绑定层：纯执行——把用户已确认的候选提升到 global / AGENTS.md。
 * 确认必须由模型先调 ask_user_question 完成（真机限制：ctx.userQuestions.ask 在工具内部调用
 * 会被 web 会话拒绝 "requires an agent-owned session"，而模型自己调 ask_user_question 允许）。
 * 故 global 写入的"用户确认"这道闸放在模型调本工具之前，本工具只落地已确认的 ids。
 */
export function createPromoteTool(deps) {
    return defineTool({
        name: 'memory_promote',
        description: "حافظه نامزد \"توصیه شده برای ترویج جهانی\" در طول حکومت را به جهانی ارتقا دهید. **قبل از تماس، ابتدا باید از ask_user_question استفاده کنید تا به کاربر اجازه دهید بررسی کند و تأیید کند که کدام یک را بهبود بخشد**——"
            + "فقط id که کاربر صراحتاً برای تبلیغ آن را بررسی کرده است به ids ارسال می‌شود و مواردی که کاربر آن‌ها را بررسی نکرده است هرگز ارسال نمی‌شوند. global نوشتن باید توسط کاربر تایید شود، شما نمی‌توانید خودتان تصمیم بگیرید."
            + "ids برگرفته از پیشنهادات بهبود memory_scan / memory_health. اگر هدف حذف شود، پیش فرض استفاده می شود."
            + "قبل از شروع تأیید برای کاربر، می‌توانید از memory_source برای بررسی زمینه تولد نامزد استفاده کنید تا تأیید کنید که واقعاً یک عبارت رایج در پروژه‌ها است."
            + "اگر کاربر صراحتاً اعلام کرد که نمی‌خواهد نامزد را ارتقاء دهد، برای پاک کردن علامت کاندید، رد کردن را پاس کنید: درست است، و سپس مدیریت دیگر این خاطرات را ایجاد نخواهد کرد. اگر کاربر موضع خود را بیان کرده است، مکرراً سؤال نکنید.",
        parameters: {
            ids: { type: 'array', items: { type: 'string' }, required: true, description: "خاطرات نامزدی که کاربر ارتقای آنها را تأیید می کند، یا به صراحت از تبلیغ خودداری می کند id" },
            target: { type: 'string', enum: ['global', 'agents-md'], description: "global= حافظه جهانی پلاگین (پیش‌فرض)؛ agents-md=~/.dsh/AGENTS.md بنویسید و برای نگهداری یکپارچه به کاربر بسپارید" },
            dismiss: { type: 'boolean', description: "true=کاربر به وضوح نمی‌خواهد ارتقاء دهد، فقط پرچم‌های تبلیغاتی این نامزدها پاک می‌شوند، حافظه در پروژه حفظ می‌شود و هدف نادیده گرفته می‌شود." },
            allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
        },
        output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: v.message }] },
        execute: async (args, exec) => {
            const target = args.target ?? deps.defaultTarget;
            const context = await deps.host.contextOf(exec);
            return toToolOutput(await executePromote({ confirmedIds: args.ids, target, dismiss: args.dismiss, allowCrossWorkspace: args.allowCrossWorkspace }, context, deps, { reviewedBy: 'main' }));
        },
    });
}
