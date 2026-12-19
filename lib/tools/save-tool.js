import { defineTool } from '@deepseek-ai/dsh-tools';
import { executeSave, renderSaveResult } from "./save.js";
import { toToolOutput } from "./output.js";
import { VALIDITY_DATE_FORMAT, VALIDITY_FORMAT } from "../validity.js";

const WHOLE_WRITE = 'برای ساخت و به‌روزرسانی کامل لازم است؛ وقتی از ویرایش‌ها استفاده می‌کنی نده تا مقدارهای قبلی بمانند.';

export function createSaveTool(deps, options = {}) {
    const typeNames = deps.registry.all().map(t => t.name);
    const description = deps.registry.renderSaveDescription();
    return defineTool({
        name: 'memory_save',
        description,
        parameters: {
            action: { type: 'string', enum: ['create', 'update'], required: true },
            id: { type: 'string', description: 'شناسهٔ حافظهٔ هدف؛ برای به‌روزرسانی لازم است.' },
            name: { type: 'string', description: `عنوان کوتاه (۲ تا ۱۶ کلمه). ${WHOLE_WRITE}` },
            type: { type: 'string', enum: typeNames, description: WHOLE_WRITE },
            scope: { type: 'string', enum: ['global', 'workspace'], description: WHOLE_WRITE },
            content: { type: 'string', description: `متن کامل حافظه؛ متن قبلی را عوض می‌کند. برای تغییرهای کوچک از ویرایش‌ها استفاده کن. از الگوی نوشتن نوع انتخاب‌شده پیروی کن: اول نتیجه بیاید؛ «دلیل:»، «شاهد:» یا «زمینه:» بعد از نقطه در همان پاراگراف. جمله‌های سوم‌شخص با ذکر صاحب مطلب بنویس («کاربر...»، «پروژه تصمیم گرفت...»)؛ همیشه «کاربر» بنویس نه «او». با زبان خودت خلاصه کن، حرف‌های اضافه و محاوره‌ای را حذف کن و جزئیات بی‌پشتوانه را نیاور. اسم‌ها، مکان‌ها، عددها، واحدها، دستورها و مسیرها را دقیقاً نگه دار. به زبان کاربر بنویس (برای گفتگوی فارسی، فارسی). ${WHOLE_WRITE}` },
            edits: {
                type: 'array',
                description: 'برای عوض‌کردن چند بخش (با کنش به‌روزرسانی و بدون متن کامل). به ترتیب اعمال می‌شود؛ اگر یکی پیدا نشود هیچ‌چیز نوشته نمی‌شود.',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        oldString: { type: 'string', required: true, description: 'متن دقیق فعلی برای جایگزینی (نشانه‌گذاری، فاصله و خط جدید یکسان)؛ باید فقط یک بار در متن باشد، وگرنه زمینهٔ بیشتری بیاور.' },
                        newString: { type: 'string', required: true, description: 'متن جایگزین؛ برای حذف این بخش رشتهٔ خالی بگذار.' },
                        replaceAll: { type: 'boolean', description: 'فقط وقتی درست است که متن قبلی چند بار آمده و همه باید عوض شوند.' },
                    },
                },
            },
            summary: { type: 'string', description: `یک جمله که می‌گوید این حافظه دربارهٔ چیست؛ در فهرست نشان داده می‌شود تا ارتباطش را بفهمیم. عنوان را تکرار نکن و کلیدواژه انبار نکن. ${WHOLE_WRITE}` },
            tags: { type: 'array', items: { type: 'string' }, description: 'فقط واژه‌های جست‌وجوی اضافه که در متن، عنوان یا خلاصه نیستند: مترادف، نام دوم، مخفف. مفهوم کلی اضافه نکن. با ویرایش‌ها نده تا برچسب‌های قبلی بمانند.' },
            sourceMode: { type: 'string', enum: ['user-explicit', 'user-behavior', 'environment-observed', 'agent-inferred', 'agent-action-confirmed'], required: true, description: 'اطلاعات از کجا آمده و سقف اعتمادش چیست. user-explicit: خود کاربر گفته. agent-action-confirmed: کاری که کردی کاربر تأیید کرد یا پذیرفت. user-behavior: کارهای مکرر کاربر. environment-observed: از فایل، خروجی دستور یا تنظیمات مستقیم خواندی. agent-inferred: برداشت یا استنباط خودت.' },
            confidence: { type: 'number', description: 'از ۰ تا ۱ (۰٫۹ مطمئن، ۰٫۵ حدس). بیرون بازه به مرز برش می‌خورد؛ برای اعتماد کم مقدار کوچک بده.' },
            supersedes: { type: 'array', items: { type: 'string' }, description: 'شناسهٔ حافظه‌های قبلی که این حافظهٔ تازه جایگزینشان می‌شود (با کنش ساخت). حافظهٔ قبلی نامعتبر می‌شود و دیگر فرستاده نمی‌شود؛ وقتی حرف قبلی باید در تاریخچه بماند استفاده کن. برای اصلاح یا کامل‌کردن یک حافظه از به‌روزرسانی استفاده کن.' },
            validFrom: { type: 'string', description: `شروع اعتبار به وقت محلی. فقط وقتی پر کن که کاربر گفته از چه وقت شروع می‌شود؛ اگر فقط پایان معلوم است کافی است پایان را بدهی. برای وقت دقیق «${VALIDITY_FORMAT}» و برای تاریخ «${VALIDITY_DATE_FORMAT}» بگذار؛ خود پلاگین ساعت فعلی را اضافه می‌کند.` },
            validTo: { type: 'string', description: `پایان اعتبار به وقت محلی. فقط وقتی پر کن که کاربر پایان مشخصی داده یا خود اطلاعات تاریخ انقضا دارد (یک رویداد یا برنامهٔ موقت). برای وقت دقیق «${VALIDITY_FORMAT}» و برای تاریخ «${VALIDITY_DATE_FORMAT}» بگذار؛ مهلتی که امروز تمام می‌شود باید ساعت داشته باشد. باید بعد از الان و بعد از شروع اعتبار باشد. بعد از پایان دیگر فرستاده یا پیدا نمی‌شود؛ نسخه‌هایی که در گفتگوی فعلی آمده‌اند در گفتگوی بعد یا بعد از فشرده‌سازی کنار می‌روند.` },
            force: { type: 'boolean', description: 'از حذف تکراری ساختاری و جلوگیری از رمز مشکوک رد شو (فقط با تأیید صریح کاربر).' },
            confirmGlobal: { type: 'string', description: 'برای تأیید بازنویسی حافظهٔ سراسری: کد تأیید آخرین هشدار ذخیره‌نشده را عیناً بگذار؛ در بار اول نده.' },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: renderSaveResult(value) }],
        },
        execute: async (args, exec) => toToolOutput(await executeSave(args, exec, deps)),
    });
}
