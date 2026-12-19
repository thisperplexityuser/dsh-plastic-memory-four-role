import { conflictFingerprint, isBaselineCurrent, isBasisCurrent } from "../governance/decisions.js";
import { baselineFor } from "../governance/instructions.js";
import { kindOf, verdictLoser } from "../governance/schema.js";
import { editFingerprint } from "../governance/snapshots.js";
import { ALREADY_REVIEWED_REASON, NOT_DELEGATED_REASON, isPendingDelegated } from "../record-schema.js";
import { verdictOfAction } from "../contract-codes.js";
import { RecordNotFoundError } from "../errors.js";
import { crossWorkspaceNote, gateRecords, locateCopy } from "./workspace-gate.js";
import { executeForget } from "./forget.js";
import { hasCriticalSecret } from "../secrets.js";
export async function executeConfirm(rawArgs, context, deps, options = {}) {
    const args = rawArgs;
    const now = deps.now?.() ?? Date.now();
    // 预读范围：按 id 两级定位单条记录（含非 active，当前 workspace 优先，由下方逐处判 deleted）与账本单条目，不预读整层
    const locate = (id) => deps.store.get(id, { workspacePath: context.workspacePath });
    if (args.action === 'refresh') {
        const target = options.target === undefined ? await locate(args.memoryId) : await locateCopy(deps.store, args.memoryId, options.target);
        if (!target || target.status === 'deleted') {
            return { kind: 'error', message: `حافظه وجود ندارد یا حذف شده است:${args.memoryId}` };
        }
        const { rejected, otherWorkspaces } = gateRecords([target], context, args.allowCrossWorkspace);
        if (rejected.length > 0) {
            return { kind: 'error', code: 'cross-workspace', rejected, message: `حافظه تجدید نشد${args.memoryId}。${crossWorkspaceNote(rejected, [])}` };
        }
        // refresh 不是内容编辑，updatedAt 保持为最近一次内容修改的时刻；lastConfirmedAt 独立记录确认动作
        // （快照恢复按内容投影判断"快照后被修改"，不看 updatedAt，见 governance/snapshots.ts restoreProjection）。
        // 读到之后被别处删掉（硬删或软删）：与预读时就不在同一个答复
        // 指明了副本的按同一个作用域写回：别的作用域里同 id 的副本再新也不改到它头上
        if (!(await deps.store.updateIfLive(target, r => ({ ...r, lastConfirmedAt: now }), options.target))) {
            return { kind: 'error', message: `حافظه وجود ندارد یا حذف شده است:${args.memoryId}` };
        }
        return {
            kind: 'refreshed', memoryId: args.memoryId, lastConfirmedAt: now, otherWorkspaces,
            message: `حافظه تایید شده${args.memoryId}هنوز دقیق و تازه شده برای تازگی.${crossWorkspaceNote([], otherWorkspaces)}`,
        };
    }
    if (args.action === 'accept-subagent')
        return acceptSubagent(args, context, deps, now, locate);
    // 先认领条目再裁决：两条相反的裁决同时到（两个标签页、两个宿主进程），只让一条删败方，另一条什么都不动
    const claimed = await deps.decisions.withClaim(args.decisionId, () => resolveClaimed(args, context, deps, now, locate, options));
    if (!claimed.isClaimed) {
        return { kind: 'error', code: 'claimed', message: `موارد معلق${args.decisionId}در حال پردازش توسط حکم دیگری بدون هیچ تغییری.` };
    }
    return claimed.value;
}
/** 锁内发现目标不是在用的待确认记录：不写盘，带着原因退出 store.update。 */
class NotPendingError extends Error {
}
/** 目标为什么不能接受；是在用的待确认记录返回 undefined。 */
function notPendingReason(record) {
    if (record.status === 'deleted')
        return "حذف شد";
    if (record.status === 'superseded')
        return "جایگزین شده است";
    if (record.delegation === undefined)
        return NOT_DELEGATED_REASON;
    if (!isPendingDelegated(record))
        return record.delegation.reviewed?.by === 'user' ? "کاربر تغییر کرده است" : ALREADY_REVIEWED_REASON;
    return undefined;
}
/**
 * accept-subagent：只写 reviewed（by main）和 lastConfirmedAt，其余字段含 validTo 不动（不延长有效期）。
 * 状态在 store.update 锁内按磁盘上的当前内容判，读到之后被删、被取代、被接受的都不写。不入账本、不拍快照：
 * 内容没变，要撤就删。
 */
async function acceptSubagent(args, context, deps, now, locate) {
    const target = await locate(args.memoryId);
    if (!target)
        return { kind: 'error', message: `حافظه وجود ندارد:${args.memoryId}` };
    const { rejected, otherWorkspaces } = gateRecords([target], context, args.allowCrossWorkspace);
    if (rejected.length > 0) {
        return { kind: 'error', code: 'cross-workspace', rejected, message: `حافظه پذیرفته نشده${args.memoryId}。${crossWorkspaceNote(rejected, [])}` };
    }
    try {
        await deps.store.update(target, (cur) => {
            const why = notPendingReason(cur);
            if (why !== undefined)
                throw new NotPendingError(why);
            return { ...cur, lastConfirmedAt: now, delegation: { ...cur.delegation, reviewed: { by: 'main', at: now } } };
        });
    }
    catch (err) {
        if (err instanceof RecordNotFoundError)
            return { kind: 'error', message: `حافظه وجود ندارد:${args.memoryId}` };
        if (!(err instanceof NotPendingError))
            throw err;
        return {
            kind: 'error', code: 'not-subagent-pending',
            message: `حافظه${args.memoryId} ${err.message}، یک حافظه در حال انتظار subagent نیست، بدون تغییر. accept-subagent فقط حافظه تایید نشده ای را می پذیرد که توسط زیر agent ذخیره شده و هنوز در حال استفاده است.`,
        };
    }
    return {
        kind: 'accepted', memoryId: args.memoryId, lastConfirmedAt: now, otherWorkspaces,
        message: `حافظه دریافتی ذخیره شده توسط کودک agent${args.memoryId}، دیگر مانند دیگر خاطرات این پروژه تایید، تزریق و بازیابی نمی شود.${crossWorkspaceNote([], otherWorkspaces)}`,
    };
}
/** 持有认领时裁决：条目在认领之后重读，刚被别人裁决完的这里读不到。 */
async function resolveClaimed(args, context, deps, now, locate, options) {
    const entry = await deps.decisions.get(args.decisionId);
    if (!entry) {
        return { kind: 'error', code: 'not-found', message: `مورد معلق وجود ندارد:${args.decisionId}(ممکن است قضاوت شده باشد یا حافظه مربوطه پاک شده باشد)` };
    }
    // 提升候选、超限提醒不是冲突，不能按 memoryIds 位置裁决（否则可能删掉候选记忆）；条目不动
    if (kindOf(entry) !== 'conflict') {
        return { kind: 'error', message: `موارد معلق${entry.id}درگیری نیست (${kindOf(entry)})، نمی توان از وضوح استفاده کرد و ورودی های دفتر حفظ می شوند.` };
    }
    if (verdictLoser(entry, args.verdict) === undefined)
        return resolveEntry(entry, args, context, deps, now, locate, options);
    // 要删一方的裁决再认领冲突身份：账本里同一对有两条条目时（旧版本并发挂账留下的，下次体检才收拢），两条相反的裁决
    // 各认领各的条目、都读到双方在用，会各删一方。认领之后才定位双方，后到的一条什么都不动
    const paired = await deps.decisions.withPairClaim(entry, () => resolveEntry(entry, args, context, deps, now, locate, options));
    if (!paired.isClaimed) {
        return { kind: 'error', code: 'claimed', message: `موارد معلق${entry.id}جفت حافظه توسط عملیات دیگری بدون هیچ تغییری پردازش می شود.` };
    }
    return paired.value;
}
/** 条目已认领（要删一方时冲突身份也已认领）后裁决。 */
async function resolveEntry(entry, args, context, deps, now, locate, { adopt }) {
    const vertical = entry.baselineRef !== undefined;
    // 账本里的条目也要过基数校验：横向必须是两个不同 id，垂直必须恰好一个。旧版本写入的或
    // 手工篡改的非法条目一旦按 memoryIds[0]/[1] 裁决，就可能删掉用户要保留的那条。
    const wellFormed = vertical
        ? entry.memoryIds.length === 1
        : entry.memoryIds.length === 2 && entry.memoryIds[0] !== entry.memoryIds[1];
    if (!wellFormed) {
        await deps.decisions.remove(entry.id);
        return { kind: 'error', message: `موارد معلق${entry.id}حافظه id غیرقانونی است (${entry.memoryIds.join('、')}) بدون هیچ گونه حذفی از دفتر کل پاک شد.` };
    }
    // 条目涉及的记忆逐条定位，过跨 workspace 门：任一方属于其他项目且未带参数，整条拒绝、账本不动
    const members = new Map();
    for (const id of entry.memoryIds) {
        const r = await locate(id);
        if (r)
            members.set(id, r);
    }
    // 垂直冲突这条记忆此刻对应的指令文件：采纳核对依据、旧条目现算指纹都用它
    const vertMemory = vertical ? members.get(entry.memoryIds[0]) : undefined;
    const baseline = vertMemory !== undefined ? await baselineFor(deps.instructions, vertMemory) : null;
    // 落盘处理方案：用户看到的是这一份方案、依据的是生成时的两条。认领后重读的条目上建议已换成别的一份，或两条（含只改了摘要、标签）被改过，都不落盘
    const plan = adopt === undefined ? undefined : 'request' in adopt
        ? { source: 'request', ...adopt.request }
        : entry.suggestion?.id === adopt.suggestionId ? { source: 'suggestion', action: entry.suggestion.action, basis: entry.suggestion.basis } : undefined;
    if (adopt !== undefined) {
        const live = entry.memoryIds.map(id => (members.get(id)?.status === 'active' ? members.get(id) : undefined));
        // 垂直冲突：采纳时按这条记忆此刻对应的指令文件重算，取不到或指令文件改过都对不上
        const isBaselineOk = !vertical || (plan !== undefined && live[0] !== undefined && isBaselineCurrent(plan.basis, baseline));
        if (plan === undefined || verdictOfAction(plan.action) !== args.verdict || !isBasisCurrent(entry, plan.basis, live) || !isBaselineOk) {
            return { kind: 'error', code: 'stale', message: `موارد معلق${entry.id}محلول منقضی شده است (توصیه می شود آن را جایگزین کنید، یا${vertical ? "این حافظه، فایل دستورالعمل" : "دو"}پس از ایجاد طرح اصلاح شد)، هیچ تغییری ایجاد نشد.` };
        }
    }
    const proposal = plan === undefined ? {} : { proposal: { source: plan.source, action: plan.action } };
    const { rejected, otherWorkspaces } = gateRecords([...members.values()], context, args.allowCrossWorkspace);
    if (rejected.length > 0) {
        return { kind: 'error', code: 'cross-workspace', rejected, message: `موارد معلق بلاتکلیف${entry.id}، ورودی های دفتر حفظ می شوند.${crossWorkspaceNote(rejected, [])}` };
    }
    // 败方（keep-left/keep-right 要删的记忆）；keep-both/dismiss 无败方。
    // 垂直：left=记忆 right=基线，keep-right = 基线胜、记忆删除；横向：left=memoryIds[0]、right=memoryIds[1]
    const loserId = verdictLoser(entry, args.verdict);
    const toDelete = loserId === undefined ? undefined : members.get(loserId);
    if (loserId !== undefined && toDelete === undefined) {
        return { kind: 'error', message: `نمی توان حافظه بازنده را پیدا کرد${loserId}، هیچ حذفی انجام نشده است، موارد در انتظار${entry.id}آن را در دفتر نگه دارید. می‌توانید id را تأیید کنید و دوباره امتحان کنید، یا از رد کردن برای پاک کردن ورودی استفاده کنید.` };
    }
    // 横向删一方前核对保留方仍在用：挂账之后它可能已被别处删掉或取代（另一条同一对的裁决、遗忘、替代），
    // 这时再删败方，两条就都没了。垂直冲突的保留方是基线，不用核对
    const winnerId = loserId === undefined || vertical ? undefined : entry.memoryIds.find(id => id !== loserId);
    if (winnerId !== undefined && members.get(winnerId)?.status !== 'active') {
        return { kind: 'error', message: `حافظه مهمانی را حفظ کنید${winnerId}دیگر در حال استفاده نیست (حذف شده، جایگزین شده یا قرار نگرفته است)، هیچ حذفی انجام نشده است، موارد معلق${entry.id}آن را در دفتر نگه دارید. ورودی را می توان با رد کردن پاک کرد.` };
    }
    const actions = [];
    let alsoCleared = 0;
    let isUnrecorded = false;
    let isHardDeleted = false;
    if (vertical && args.verdict === 'keep-left')
        actions.push(`حفظ حافظه${entry.memoryIds[0]}(کاربر لغو تایید کرد${entry.baselineRef}）`);
    if (toDelete && toDelete.status !== 'deleted') {
        // 走 forget 的同一条路：先拍快照；含高危密钥的物理删除、所有快照里脱敏，其余（含只有疑似密钥的，用户存的时候确认过）软删、误操作可以恢复。
        // 该记忆的一方删掉后，可能还挂在其他待决项上——这些冲突已无法再裁决，forget 一并清理（本次条目留着，
        // clearedDecisions 只统计「额外」清理的条目）。但不能悄悄发生：把清理数量报进 actions，让用户知道有条目被顺带处理
        // 采纳建议：核对之后、删之前败方被别处改过的，锁内按建议依据里它的指纹挡下
        const basisFingerprint = plan?.basis.memories.find(m => m.memoryId === toDelete.id)?.fingerprint;
        const forgot = await executeForget({ ids: [toDelete.id], reason: `قضاوت درگیری ها${entry.id}（${args.verdict}) بازنده را حذف کنید`, allowCrossWorkspace: args.allowCrossWorkspace }, context, { ...deps, now: () => now }, {
            keepDecisionId: entry.id, operation: 'pre-resolve', isSecret: hasCriticalSecret,
            ...(basisFingerprint !== undefined ? { isChanged: (cur) => cur.status !== 'active' || editFingerprint(cur) !== basisFingerprint } : {}),
        });
        if (!forgot.forgotten.includes(toDelete.id) && plan !== undefined) {
            return { kind: 'error', code: 'stale', message: `حافظه از دست رفته${toDelete.id}پس از ایجاد طرح اصلاح شده و حذف نشده است. موارد در حال تعلیق هستند.${entry.id}آن را در دفتر نگه دارید.` };
        }
        if (!forgot.forgotten.includes(toDelete.id)) {
            return { kind: 'error', message: `حافظه از دست رفته${toDelete.id}حذف نشده:${forgot.message}موارد معلق${entry.id}در دفتر ثبت می شود و می توان دوباره آن را امتحان کرد.` };
        }
        alsoCleared = forgot.clearedDecisions;
        if (forgot.hardDeleted.includes(toDelete.id)) {
            // 物理删除撤不回来：条目不留，界面上也不给撤销
            isHardDeleted = true;
            await deps.decisions.remove(entry.id);
            actions.push(`حافظه از دست رفته${toDelete.id}حاوی کلیدهای پرخطر است که به صورت فیزیکی حذف شده اند. آنها به مدت 14 روز بازیافت نخواهند شد و قابل بازیابی نیستند. کپی موجود در عکس فوری حساسیت زدایی شده است. لطفا اعتبارنامه های لو رفته را بچرخانید.`);
        }
        else {
            actions.push(`حافظه از دست رفته حذف شد${toDelete.id}(عکس فوری${forgot.snapshotId}）`);
            // 条目标 settled 留在账本里并记下快照 id，供撤销（撤销 = 去掉 settled、按快照恢复败方）
            await deps.decisions.settle(entry.id, args.verdict, now, { snapshotId: forgot.snapshotId, ...proposal });
        }
        if (alsoCleared > 0) {
            actions.push(`جداگانه تمیز کنید${alsoCleared}درگیری های معلق که به این حافظه نیز اشاره می کنند (یک طرف آن حذف شده است و دیگر قابل قضاوت نیست)`);
        }
    }
    else {
        if (toDelete)
            actions.push(`حافظه از دست رفته${toDelete.id}قبلاً حذف شده است، نیازی به حذف مجدد نیست`);
        if (args.verdict === 'keep-both')
            actions.push("دو همزیستی (کاربر تایید می کند که هیچ تضادی وجود ندارد)");
        if (args.verdict === 'dismiss')
            actions.push("پرچم گذاری به عنوان مثبت کاذب");
        // 两边都留（keep-both / dismiss / 垂直 keep-left）：记下裁决，双方内容不变时体检不再报。
        // 败方早已删除的删一方裁决同样记下（没有快照可恢复）。
        // 升级前导入的条目没有指纹：按双方此刻的内容现算（同体检），垂直冲突拿不到这条记忆对应的指令文件时算不出，只能移出账本
        const fingerprint = entry.fingerprint !== undefined || loserId !== undefined ? undefined : currentFingerprint(entry, members, baseline);
        if (await deps.decisions.settle(entry.id, args.verdict, now, { ...(fingerprint !== undefined ? { fingerprint } : {}), ...proposal })) {
            if (loserId === undefined)
                actions.push("این جفت دیگر در معاینات فیزیکی آینده گزارش نخواهد شد مگر اینکه یکی از آنها (یا خط پایه) بازنویسی شود.");
        }
        else
            isUnrecorded = true;
    }
    return {
        kind: 'resolved', decisionId: entry.id, verdict: args.verdict, actions, alsoCleared, otherWorkspaces,
        ...(isUnrecorded ? { isUnrecorded: true } : {}), ...(isHardDeleted ? { isHardDeleted: true } : {}),
        message: `درگیری حل شد (${args.verdict}）：${actions.join('；')}${crossWorkspaceNote([], otherWorkspaces)}`,
    };
}
/**
 * 冲突双方此刻的内容指纹（同体检挂账时算的）；有一方定位不到、或垂直冲突没有这条记忆对应的指令文件时为 undefined。
 */
function currentFingerprint(entry, members, baseline) {
    const records = entry.memoryIds.flatMap(id => members.get(id) ?? []);
    if (records.length !== entry.memoryIds.length)
        return undefined;
    if (entry.baselineRef === undefined)
        return conflictFingerprint(records);
    if (baseline === null)
        return undefined;
    return conflictFingerprint(records, baseline);
}
