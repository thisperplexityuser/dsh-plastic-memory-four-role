import { editFingerprint } from "../governance/snapshots.js";
import { isPendingDelegated } from "../record-schema.js";
import { hasSecret } from "../secrets.js";
import { crossWorkspaceNote, gateRecords, locateCopy, } from "./workspace-gate.js";
/**
 * memory_promote 纯逻辑：把已确认的候选记忆提升到 global 或写入 AGENTS.md。
 * confirmedIds 是用户已确认的 id 列表——确认由模型先调 ask_user_question 完成
 * （工具内部弹窗会被 web 会话拒绝，见 promote-tool.ts），纯逻辑不弹窗，便于测。
 * - target=global：scope 改 global（FileTable persist 检测目录变化自动搬家），清除候选标记。
 * - target=agents-md：内容写进 ~/.dsh/AGENTS.md 专属区块，原项目记忆软删（已脱离插件治理，避免重复）。
 * - 两种 target 下，待确认的子 agent 记忆都同时升档（reviewed 记 options.reviewedBy）。
 *   含密钥（critical 或 force 放行的 suspected）的记录拒绝写入，原样留在项目内，计入 skipped。
 * - dismiss=true：用户明确不想提升，只清除候选标记、记忆留在项目内，忽略 target。
 */
export async function executePromote(args, context, deps, options = {}) {
    const now = deps.now?.() ?? Date.now();
    // 预读范围：按 id 逐条两级定位（含非 active，当前 workspace 优先；带 target 时只认那一份），已删的计入 skipped；
    // 定位到的再过跨 workspace 门，其他项目的记录不带参数时单独列出、不动
    const promoted = [];
    const skipped = [];
    const located = [];
    // 指明了副本的按同一个作用域写回，别的作用域里同 id 的副本再新也不改到它头上，也不被当成其余副本清掉
    const from = options.target;
    for (const id of args.confirmedIds) {
        const r = options.target === undefined
            ? await deps.store.get(id, { workspacePath: context.workspacePath })
            : await locateCopy(deps.store, id, options.target);
        if (!r || r.status === 'deleted') {
            skipped.push(id);
            continue;
        }
        located.push(r);
    }
    const { allowed, rejected, otherWorkspaces } = gateRecords(located, context, args.allowCrossWorkspace);
    const wsNote = crossWorkspaceNote(rejected, otherWorkspaces);
    // AGENTS.md 是宿主的全局指令文件，原文进每个项目的每次会话，不遮密钥，也不归插件管（forget 擦不到）；
    // 原记忆进回收站后，留下的只剩这份明文。
    // 两级密钥一视同仁：suspected 是用户确认过才放行保存的，但那份确认只针对本地记忆库，不针对提交进仓库。
    const secretIds = args.dismiss || args.target !== 'agents-md' ? [] : allowed.filter(hasSecret).map(r => r.id);
    const found = secretIds.length === 0 ? allowed : allowed.filter(r => !secretIds.includes(r.id));
    skipped.push(...secretIds);
    const secretNote = secretIds.length > 0 ? `${secretIds.length}حافظه حاوی کلید را نمی‌توان به AGENTS.md نوشت (متن اصلی این فایل به تمام جلسات پروژه تزریق می‌شود و توسط افزونه‌ها نمی‌توان آن را لغو یا حذف کرد) و به همان شکلی که هست در پروژه حفظ شده است.` : '';
    // dismiss：用户表态不提升，清除候选标记即可。清标记可逆（模型可经 update 重新标记），故不拍快照、
    // 不写 AGENTS.md、不搬目录。updatedAt 不动——这不是内容编辑，改了会让快照把记忆误判为"快照后被
    // 编辑过"而拒绝恢复（对齐 confirm refresh 的同款理由）；put 语义保留召回统计。
    if (args.dismiss) {
        const dismissed = [];
        for (const r of found) {
            // 无损 JSON 不变式：解构剔键而非置 undefined。读到之后被别处删掉的计入 skipped，同预读时就不在
            if (await deps.store.updateIfLive(r, ({ globalCandidate, ...rest }) => rest, from))
                dismissed.push(r.id);
            else
                skipped.push(r.id);
        }
        const skipNote = skipped.length > 0 ? `（${skipped.length}ورودی وجود ندارد یا حذف شده است، به حذف مراجعه کنید)` : '';
        return {
            promoted: [], dismissed, skipped, taken: [], rejected, otherWorkspaces, snapshotId: null,
            message: `پاک شد${dismissed.length}پرچم‌های کاندیدای ارتقاء، این خاطرات در پروژه باقی می‌مانند و دیگر درخواست ارتقاء نمی‌دهند.${skipNote}${wsNote}`,
        };
    }
    // 全局已有这个 id（在用的或最近删除里的）：搬过去会盖掉或撞上它，原样留在项目内，什么都不动
    const taken = [];
    if (args.target === 'global') {
        for (const r of found) {
            if (r.scope === 'workspace' && (await deps.store.copiesOf(r.id)).some(scope => scope.kind === 'global'))
                taken.push(r.id);
        }
    }
    const targets = taken.length === 0 ? found : found.filter(r => !taken.includes(r.id));
    const takenNote = taken.length > 0 ? `${taken.length}همان حافظه قبلاً در سطح جهانی وجود دارد (شاید در مواردی که اخیراً حذف شده است) ، تبلیغات آن را بازنویسی می کند و همانطور که هست در پروژه باقی می ماند.` : '';
    // 缺失/已删的已计 skipped、其他项目被拒的已计 rejected、全局已有的已计 taken，都不进快照；targets 才是本次实际提升的目标。
    // 快照先行（对齐 forget/confirm）：global 分支搬家、agents-md 分支软删，都在改动前对整批目标
    // 拍一次快照——否则 agents-md 软删后 14 天 sweep 就不可恢复。无目标时不拍。
    let snapshot;
    if (targets.length > 0) {
        snapshot = await deps.snapshots.capture({
            operation: 'pre-promote',
            description: `ترویج کنند${targets.length}موارد حفظ شده${args.target}به جلو`,
            records: targets,
        }, now);
    }
    // 待确认的子 agent 记忆提升即升档（两种 target 都算）：global 不让一条谁都看不到的待确认记录落在全局，
    // agents-md 的软删记录从最近删除恢复后也不该回到待确认——正文已经进了 AGENTS.md。
    const review = (r) => isPendingDelegated(r)
        ? { ...r, delegation: { ...r.delegation, reviewed: { by: options.reviewedBy ?? 'main', at: now } } }
        : r;
    for (const r of targets) {
        // 快照和搬家（写 AGENTS.md 的正文）都按预读的这一版：读到之后被别处改过、或已被搬到别的作用域（比如另一次提升先搬走了）就不动，
        // 计入 skipped，快照里才总是被提升的那一版
        const isChanged = (current) => current.scope !== r.scope || current.workspacePath !== r.workspacePath || editFingerprint(current) !== editFingerprint(r);
        if (args.target === 'global') {
            // 无损 JSON 不变式：不能把 workspacePath/globalCandidate 置为 undefined 键，解构剔键。
            // 按原记录的 workspace 定位：同 id 多副本时搬走的才是门放行的这份，不是 global 或别的项目的副本
            const promote = ({ workspacePath, globalCandidate, ...rest }) => review({ ...rest, scope: 'global' });
            if (!(await deps.store.updateIfLive(r, promote, from, { isChanged }))) {
                skipped.push(r.id); // 读到之后被别处删掉或改过
                continue;
            }
        }
        else {
            // 两步无法原子：先软删再写 AGENTS.md，append 失败回滚软删——失败方向宁可"没提升"
            // 也不能"两处并存"（原顺序 append 成功+softDelete 失败会双份注入且结果谎报 promoted）。
            if (!(await deps.store.updateIfLive(r, cur => review({ ...cur, status: 'deleted', updatedAt: now, deletedAt: cur.deletedAt ?? now }), from, { isChanged }))) {
                skipped.push(r.id); // 读到之后被别处删掉（软删）或改过：不写 AGENTS.md
                continue;
            }
            try {
                await deps.agentsMd.append(`${r.name} — ${r.content}`);
            }
            catch {
                await deps.store.put(r, from);
                skipped.push(r.id);
                continue;
            }
        }
        promoted.push({ id: r.id, target: args.target });
    }
    const snapNote = snapshot ? `عکس برداری خودکار (${snapshot.id}، برای بازیابی ظرف 14 روز در دسترس است memory_snapshot.` : '';
    const message = promoted.length === 0
        ? ((secretIds.length > 0 || taken.length > 0) && skipped.length === secretIds.length ? "هیچ حافظه ای ترویج نمی شود." : "هیچ حافظه ای ارتقا پیدا نکرد (هدف حذف شد، وجود ندارد، یا نوشتن ناموفق بود، نگاه کنید به رد شد).")
        : args.target === 'global'
            ? `ارتقاء یافت${promoted.length}حافظه به جهانی (افزونه global حافظه).${snapNote}`
            : `نوشته شده است${promoted.length}حافظه پروژه در ~/.dsh/AGENTS.md ذخیره می شود و حافظه اصلی پروژه بایگانی شده و به صورت نرم افزاری حذف شده است.${snapNote}`;
    return { promoted, dismissed: [], skipped, taken, rejected, otherWorkspaces, snapshotId: snapshot?.id ?? null, message: `${message}${secretNote}${takenNote}${wsNote}` };
}
