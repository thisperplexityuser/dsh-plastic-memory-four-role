import { overflowLevelOf, overflowScopeOf } from "../governance/decisions.js";
import { FINDING_TYPES } from "../governance/schema.js";
import { runRuleScan } from "../governance/rule-scan.js";
import { scoreScope, listWorkspaces, validateScopePaths, crossScopeConflicts, checkupRowBase, ignoredNote, TIER_LABEL } from "../governance/scope-health.js";
import { resolveAutoCheckup } from "../gui/contract.js";
import { prereadScopes, listingNotes, checkupWorkspaces, renderDirectoryNotes } from "./scope-preread.js";
import { decisionWorkspaces, decisionWorkspacesNote } from "./workspace-gate.js";
import { ledgerLabel } from "../scope.js";
const DAY = 86_400_000;
/** tier 枚举 → 用户面中文文案（结构化 tier 字段仍保留 green/amber/red 供程序用）。 */
export { TIER_LABEL };
/** 把健康检查结果渲染成给模型看的一段文本。纯函数。 */
export function renderHealthResult(result) {
    if (result.kind === 'error')
        return result.message;
    if (result.kind === 'checkup') {
        const lines = [result.message];
        for (const row of result.rows) {
            const name = row.layer === 'global' ? 'global' : row.workspacePath;
            const gateNote = row.gate.secret ? "✳️ کلید را بررسی کنید" : '';
            lines.push(`- ${name}：${Math.floor(row.score)}/100（${TIER_LABEL[row.tier]}）｜${row.totalMemories}مقاله |${row.issueSummary}${gateNote}`);
        }
        const ignored = ignoredNote(result.rows.reduce((n, row) => n + row.ignoredCount, 0));
        if (ignored !== undefined)
            lines.push(ignored);
        for (const c of result.crossLayerConflicts) {
            lines.push(`⚠️ تضاد بین لایه: global${c.globalId}و${c.workspaces.length}پروژه ها دارای تعارضات معلق هستند (${c.workspaces.join('、')})——پیشنهاد قانون جهانی که اکثریت پروژه ها با آن مخالفت می کنند برای حکم در اولویت قرار دارد (memory_confirm حل و فصل:${c.decisionIds.join('、')}）`);
        }
        if (result.promoteCandidates.total > 0) {
            const detail = result.promoteCandidates.byWorkspace.map(w => `${w.workspacePath} ${w.count}نوار`).join('、');
            lines.push(`تقویت کل نامزدها${result.promoteCandidates.total}نوار (${detail}، از memory_promote برای تبلیغ پس از تایید توسط کاربر استفاده کنید. در صورت امتناع کاربر، از dismiss برای پاک کردن علامت استفاده کنید.`);
        }
        lines.push(...renderDirectoryNotes(result.directoryNotes));
        return lines.join('\n');
    }
    const { breakdown } = result;
    const lines = [result.message];
    lines.push(`کسر سطح قانون${breakdown.ruleLayer.penalty}（secret ${breakdown.ruleLayer.secret} / expired ${breakdown.ruleLayer.expired} / bloat ${breakdown.ruleLayer.bloat} / orphan ${breakdown.ruleLayer.orphan} / malformed ${breakdown.ruleLayer.malformed}）；`
        + `استنتاج لایه معنایی${breakdown.semanticLayer.penalty}（conflict ${breakdown.semanticLayer.conflict} / redundancy ${breakdown.semanticLayer.redundancy} / misplaced ${breakdown.semanticLayer.misplaced} / unclear ${breakdown.semanticLayer.unclear}）；`
        + `کسر امتیاز تازگی${breakdown.freshness.penalty}（${breakdown.freshness.staleCount}مقاله منقضی شده است)`);
    const ignored = ignoredNote(result.ignoredCount);
    if (ignored !== undefined)
        lines.push(ignored);
    if (result.overflow !== null)
        lines.push(`فراتر از حد بالا (بدون کسر امتیاز):${result.overflow.summary}`);
    if (result.pendingDecisions.items.length > 0) {
        lines.push("تضاد قابل حل (memory_confirm حل شود):");
        for (const item of result.pendingDecisions.items) {
            lines.push(`- [${item.id}] ${item.summary}${decisionWorkspacesNote(item.workspaces)}${item.overdue ? `(آویزان شوید${result.pendingDecisions.overdueDays}آسمان)` : ''}`);
        }
    }
    lines.push(...renderDirectoryNotes(result.directoryNotes));
    return lines.join('\n');
}
/**
 * memory_health：纯读取。规则层实时算 + 语义层读 scan_cache + 新鲜度轴。
 * 从未 scan 时语义计 0，不因缺语义数据压分。
 * 默认口径=当前 workspace（占比分母是本项目规模，不被跨项目聚合稀释）；
 * scope='all' 输出各 workspace 分数表 + 全局（零成本，无需用户确认）。
 */
export async function executeHealth(rawArgs, deps, exec) {
    const args = rawArgs;
    const now = deps.now?.() ?? Date.now();
    const th = deps.thresholds;
    const overdueMs = th.pendingOverdueDays * DAY;
    // 预读范围：与 memory_scan 共用 prereadScopes——目标作用域（含 .archive/）的全部状态记录、作用域外引用按 id 定位、
    // 待决账本、语义缓存、按作用域归档的隔离文件；之后的评分与聚合都是同步纯计算。
    // 目录枚举只读标记与文件名：体检清单、scope 校验、缺标记 / 不可读目录的说明都出自它
    const listing = await deps.store.listWorkspaceDirs();
    if (args.scope === 'all') {
        // 全库：global + 体检清单里的全部 workspace 目录
        const data = await prereadScopes(deps, [{ kind: 'global' }, ...checkupWorkspaces(listing).map(workspacePath => ({ kind: 'workspace', workspacePath }))]);
        const scopes = [{ kind: 'global' }, ...listWorkspaces(data.byId.values()).map(workspacePath => ({ kind: 'workspace', workspacePath }))];
        const scored = scopes.map(scope => scoreScope(deps, data, scope, now));
        const rows = scored.map(r => ({
            ...checkupRowBase(r),
            semanticCachedAt: r.lastCheckupAt,
            promoteCandidates: r.promoteCandidates,
        }));
        const byWorkspace = rows
            .filter(r => r.layer === 'workspace' && r.promoteCandidates > 0)
            .map(r => ({ workspacePath: r.workspacePath, count: r.promoteCandidates }));
        const promoteCandidates = { total: byWorkspace.reduce((s, w) => s + w.count, 0), byWorkspace };
        const wsCount = rows.length - 1;
        return {
            kind: 'checkup', rows,
            crossLayerConflicts: crossScopeConflicts(data.byId, data.pending),
            promoteCandidates,
            pendingTotal: data.pending.length,
            directoryNotes: [...listingNotes(listing, { includeEmpty: true }), ...data.directoryNotes],
            message: `معاینه سلامت کل بانک: global +${wsCount}workspace، هر لایه به طور مستقل نمره گذاری می شود (مخرج اندازه خود لایه است).`,
        };
    }
    // 单个作用域：显式路径 > 当前会话 workspace > 全局（无 workspace 会话）
    const currentWs = exec !== undefined ? (await deps.host.contextOf(exec)).workspacePath : undefined;
    if (args.scope !== undefined) {
        const invalid = validateScopePaths(checkupWorkspaces(listing), currentWs, [args.scope]);
        if (invalid !== null)
            return { kind: 'error', message: invalid };
    }
    const wsPath = args.scope ?? currentWs;
    const scope = wsPath !== undefined ? { kind: 'workspace', workspacePath: wsPath } : { kind: 'global' };
    // 单个作用域：目标作用域 + global（workspace 视图要兜住 global 的密钥，待决项也看 global 一侧）
    const data = await prereadScopes(deps, scope.kind === 'workspace' ? [scope, { kind: 'global' }] : [scope], wsPath);
    const scored = scoreScope(deps, data, scope, now);
    const { health, records } = scored;
    const globalActive = [...data.byId.values()].filter(r => r.status === 'active' && r.scope === 'global');
    // 语义部分的时间按上次体检算（完成记录），不按缓存
    const cachedAt = scored.lastCheckupAt;
    // 这个范围开着自动体检：插件会按时自己查，不再提醒「语义扫描已是 N 天前」
    const isAutoCheckup = deps.autoCheckups !== undefined
        && resolveAutoCheckup(await deps.autoCheckups.read(), scope).frequency !== 'manual';
    const isSemanticStale = cachedAt !== null && !isAutoCheckup && now - cachedAt > th.scanStaleDays * DAY;
    // workspace 视图必须兜住全局的密钥——它在本会话同样生效，但归属（与修复责任）在全局，
    // 不计本作用域分数，走报警 + recommendation 置顶
    let globalSecretAlert = 0;
    if (scope.kind === 'workspace') {
        globalSecretAlert = runRuleScan(globalActive, id => data.byId.get(id), now).filter(f => f.type === 'secret').length;
    }
    // 待决项列可见集合（本作用域 + global——跨作用域的冲突影响本 workspace 的会话）内的
    const visibleIds = new Set([
        ...records.map(r => r.id),
        ...(scope.kind === 'workspace' ? globalActive.map(r => r.id) : []),
    ]);
    const pending = data.pending.filter(e => e.memoryIds.every(id => visibleIds.has(id)));
    const overdue = pending.filter(e => now - e.firstSeenAt >= overdueMs);
    // 超限按会话所属项目记账（无项目的会话记在 global）：列为问题，不进评分
    const overflowEntry = (await deps.decisions.listOverflow()).find(e => overflowScopeOf(e) === ledgerLabel(scope));
    const overflow = overflowEntry === undefined ? null : { ...overflowLevelOf(overflowEntry), summary: overflowEntry.summary };
    // recommendation 分层并列。独占层：密钥（本层红线或 global 报警）永远最高、不受档位
    // 影响，出现时不并列其他建议（避免稀释警报）。行动项层：条件独立成立的全部列出——
    // 单选链会让先命中的分支埋没档位早提示，sensitivity 差异在输出上失明。
    // 闲时层：提升候选是唯一的"闲时事务"——只在没有任何行动项时露出，避免粘性候选反复打扰
    let recommendation;
    const recommendationKinds = [];
    if (health.gate.secret) {
        recommendationKinds.push('secret');
        recommendation = `کشف کنید${health.counts.secret}گمان می رود که کلید لو رفته باشد. توصیه می شود فوراً تأیید کنید و از memory_forget برای حذف و چرخاندن گواهی استفاده کنید.`;
    }
    else if (globalSecretAlert > 0) {
        recommendationKinds.push('global-secret');
        recommendation = `global پرداخت لایه${globalSecretAlert}مشکوک به نشت کلید (بدون احتساب امتیاز این پروژه) وجود دارد. توصیه می شود فوراً تأیید کنید و از memory_forget برای حذف و چرخاندن اعتبارنامه ها استفاده کنید.`;
    }
    else {
        const actions = [];
        if (overdue.length > 0)
            recommendationKinds.push('pending-overdue');
        if (overdue.length > 0)
            actions.push(`${overdue.length}درگیری در انتظار${th.pendingOverdueDays}خدایا توصیه می شود برای حکومت از memory_confirm استفاده کنید`);
        if (overflow !== null)
            recommendationKinds.push('budget-overflow');
        if (overflow !== null)
            actions.push(`${overflow.summary}(هیچ امتیازی کسر نخواهد شد)، توصیه می شود حافظه را سازماندهی کنید یا snapshotTokenBudget را افزایش دهید.`);
        if (cachedAt === null)
            recommendationKinds.push('semantic-never-scanned');
        else if (isSemanticStale)
            recommendationKinds.push('semantic-stale');
        if (cachedAt === null)
            actions.push("اسکن معنایی هنوز انجام نشده است، توصیه می شود برای اولین بار آن را اجرا کنید memory_scan");
        else if (isSemanticStale)
            actions.push(`پویش معنایی است${Math.floor((now - cachedAt) / DAY)}چند روز پیش، توصیه می شود memory_scan را دوباره اجرا کنید`);
        if (health.freshness.staleCount > 0)
            recommendationKinds.push('freshness-stale');
        if (health.freshness.staleCount > 0)
            actions.push(`${health.freshness.staleCount}حافظه از دوره پوسیدگی فراتر رفته است، توصیه می شود از memory_confirm برای تأیید یا به روز رسانی استفاده کنید`);
        if (health.score < th.actionScoreThreshold)
            recommendationKinds.push('score-below-threshold');
        else if (health.rulePenalty + health.semanticPenalty > 0)
            recommendationKinds.push('issues-below-threshold');
        if (health.score < th.actionScoreThreshold)
            actions.push("مشکلاتی وجود دارد که باید پاکسازی شوند. برای مشاهده جزئیات توصیه می شود memory_scan را اجرا کنید.");
        else if (health.rulePenalty + health.semanticPenalty > 0) {
            const kinds = FINDING_TYPES.filter(t => health.counts[t] > 0).length;
            actions.push(`دارند${kinds}نوع مشکل (عدم رسیدن به آستانه اعلان)، می توانید memory_scan را برای بررسی اجرا کنید`);
        }
        if (actions.length === 0 && scored.promoteCandidates > 0)
            recommendationKinds.push('promote-candidates');
        recommendation = actions.length > 0 ? actions.join('；')
            : scored.promoteCandidates > 0
                ? `این پروژه دارد${scored.promoteCandidates}نامزدهای تبلیغات جهانی باید تأیید شوند - می‌توانید از memory_promote برای تبلیغ پس از شروع تأیید استفاده کنید. اگر کاربر امتناع کرد، از رد کردن برای پاک کردن علامت استفاده کنید و دیگر درخواست نکنید.`
                : "حافظه سالم است و نیازی به عملیات نیست.";
    }
    const semanticNote = cachedAt !== null
        ? `(معناشناسی تا حدی بر اساس${Math.floor((now - cachedAt) / DAY)}اسکن روز قبل)`
        : "(اسکن معنایی هرگز انجام نشده است، سوالات معنایی صفر محاسبه می شود)";
    const scopeLabel = scope.kind === 'global' ? "global حافظه"
        : wsPath === currentWs ? "خاطره این پروژه"
            : `workspace ${wsPath}حافظه`;
    const gateNote = health.gate.secret ? "(کلید تشخیص، قضاوت خط قرمز)" : '';
    return {
        kind: 'single',
        layer: scope.kind,
        ...(scope.kind === 'workspace' ? { workspacePath: scope.workspacePath } : {}),
        score: Math.round(health.score * 100) / 100,
        tier: health.tier,
        gate: health.gate,
        breakdown: {
            ruleLayer: {
                secret: health.counts.secret, expired: health.counts.expired,
                bloat: health.counts.bloat, orphan: health.counts.orphan, malformed: health.counts.malformed,
                penalty: Math.round(health.rulePenalty * 100) / 100,
            },
            semanticLayer: {
                conflict: health.counts.conflict, redundancy: health.counts.redundancy,
                misplaced: health.counts.misplaced, unclear: health.counts.unclear,
                penalty: Math.round(health.semanticPenalty * 100) / 100,
                cachedAt,
            },
            freshness: {
                avgRatio: Math.round(health.freshness.avgRatio * 100) / 100,
                staleCount: health.freshness.staleCount,
                penalty: Math.round(health.freshness.penalty * 100) / 100,
            },
        },
        pendingDecisions: {
            total: pending.length,
            overdue: overdue.length,
            overdueDays: th.pendingOverdueDays,
            items: pending.map(e => ({
                id: e.id, memoryIds: e.memoryIds, workspaces: decisionWorkspaces(e, id => data.byId.get(id)),
                summary: e.summary, overdue: now - e.firstSeenAt >= overdueMs,
            })),
        },
        totalMemories: records.length,
        ignoredCount: scored.ignored.length,
        promoteCandidates: scored.promoteCandidates,
        globalSecretAlert,
        overflow,
        recommendation,
        recommendationKinds,
        directoryNotes: [...listingNotes(listing, { includeEmpty: false }), ...data.directoryNotes],
        message: `${scopeLabel}نکات بهداشتی${Math.floor(health.score)}/100（${TIER_LABEL[health.tier]}）${gateNote}${semanticNote}。${recommendation}。`,
    };
}
