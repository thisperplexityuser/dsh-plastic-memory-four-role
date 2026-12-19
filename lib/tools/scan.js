import { maskDiagnostic, maskSecretSurface } from "../secrets.js";
import { candidateFingerprint, conflictFingerprint } from "../governance/decisions.js";
import { runRuleScan, buildMalformedFindings } from "../governance/rule-scan.js";
import { runSemanticScan } from "../governance/semantic-scan.js";
import { isModelUnavailableCode } from "../governance/host-llm.js";
import { cacheInstructions, instructionTexts } from "../governance/instructions.js";
import { scoreScope, listWorkspaces, validateScopePaths, crossScopeConflicts, checkupRowBase, ignoredNote, findingFingerprints, GLOBAL_CACHE_KEY, TIER_LABEL } from "../governance/scope-health.js";
import { applyIgnores } from "../governance/advice-ignores.js";
import { prereadScopes, listingNotes, checkupWorkspaces, renderDirectoryNotes } from "./scope-preread.js";
import { runCrossWsScan, findEntityDuplicates } from "../governance/cross-ws.js";
import { decisionWorkspaces, decisionWorkspacesNote, workspaceLabel } from "./workspace-gate.js";
import { scopeCacheKey, scopeKey } from "../scope.js";
/** 提升候选一次最多列这些，其余折叠——不让治理报告被候选淹没。 */
const PROMOTE_LIMIT = 5;
/** 把扫描结果渲染成给模型看的一段文本。纯函数。 */
export function renderScanResult(result) {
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
        if (result.pendingDecisions.items.length > 0) {
            lines.push("تضادهایی که باید حل شوند (از memory_confirm برای حل کردن استفاده کنید، decisionId لازم است):");
            for (const item of result.pendingDecisions.items) {
                lines.push(`- [${item.id}] ${item.summary}${decisionWorkspacesNote(item.workspaces)}`);
            }
        }
        if (result.promoteCandidates.total > 0) {
            lines.push(`برای بهبود وضعیت کلی توصیه می شود (کل${result.promoteCandidates.total}مقاله، تایید کاربر لازم است memory_promote; اگر کاربر امتناع کرد، برای پاک کردن علامت از رد کردن استفاده کنید):`);
            for (const ws of result.promoteCandidates.byWorkspace) {
                for (const c of ws.items)
                    lines.push(`- [${c.id}] ${c.summary}（${ws.workspacePath}）`);
            }
        }
        if (result.duplicates.items.length > 0) {
            const via = result.duplicates.via === 'entity' ? "(ضمانت خوشه‌بندی نهاد، سرنخ‌های سطح مشکوک)" : '';
            lines.push(`global شکاف${via}——سوابق تکراری در چندین پروژه، global موضوعات از دست رفته:`);
            for (const d of result.duplicates.items) {
                lines.push(`- ${d.topic}（${d.workspaces.join('、')}）：${d.suggestion}`);
            }
            lines.push("پس از تأیید اینکه واقعاً جهانی است، یک حافظه global می‌تواند استخراج و پس از تأیید کاربر ارتقا یابد.");
        }
        if (result.notes.length > 0)
            lines.push(`（${result.notes.map(n => n.text).join('；')}）`);
        lines.push(...renderDirectoryNotes(result.directoryNotes));
        return lines.join('\n');
    }
    const lines = [result.message];
    for (const f of result.findings) {
        lines.push(`- [${f.severity}] ${f.type} ${f.memoryIds.join('+')}：${f.summary} → ${f.suggestedAction}`);
    }
    const ignored = ignoredNote(result.ignoredCount);
    if (ignored !== undefined)
        lines.push(ignored);
    // 证据下钻提示：治理裁决是高赌注不可逆动作，下钻引导不低于 strict
    if (result.findings.some(f => f.type === 'expired')) {
        lines.push("برای نامزدهای منقضی شده، ابتدا می‌توانید از memory_source برای بررسی منبع استفاده کنید، متن را برای کاربر تکرار کنید، و سپس تصمیم بگیرید که آیا بازخوانی کنید یا فراموش کنید.");
    }
    if (result.pendingDecisions.items.length > 0) {
        lines.push("تضادهایی که باید حل شوند (از memory_confirm برای حل کردن استفاده کنید، decisionId لازم است):");
        for (const item of result.pendingDecisions.items) {
            lines.push(`- [${item.id}] ${item.summary}${decisionWorkspacesNote(item.workspaces)}`);
        }
        lines.push("قبل از صدور حکم، می‌توانید از memory_source برای مرور منبع اصلی خاطرات هر دو طرف (چه کسی در آن زمان، در چه زمینه‌ای آن را گفته است) استفاده کنید. برای تداخل عمودی با خط پایه AGENTS.md، لطفاً محتوای خط پایه فعلی را بررسی کنید، و نیازی به بررسی مکالمات قدیمی نیست.");
    }
    if (result.promoteCandidates.items.length > 0) {
        lines.push("توصیه می شود جهانی را ارتقا دهید (علامت مدل، برای ارتقا باید آن را با memory_promote تأیید کنید؛ در صورت امتناع کاربر، از رد کردن برای پاک کردن علامت استفاده کنید):");
        for (const c of result.promoteCandidates.items) {
            lines.push(`- [${c.id}] ${c.summary}`);
        }
        if (result.promoteCandidates.more > 0)
            lines.push(`... دیگر${result.promoteCandidates.more}هیچ نامزد ارتقاء فهرست نشده است`);
        lines.push("قبل از ارتقاء، می‌توانید از memory_source برای بررسی زمینه تولد نامزد استفاده کنید تا تأیید کنید که این عبارت واقعاً یک عبارت بین پروژه‌ای بوده و نه یک عبارت فراگیر پروژه‌ای.");
    }
    lines.push(...renderDirectoryNotes(result.directoryNotes));
    return lines.join('\n');
}
/** 一次记录集的完整扫描（规则 + 语义 + 冲突挂账）。单个作用域的扫描与体检的逐作用域循环共用；语义缓存按 scope 写。onUsage 收各次模型调用的实际用量。 */
async function scanPass(deps, byId, records, scope, quarantined, layers, llm, instructions, now, signal, onUsage) {
    const notes = [];
    const findings = [];
    const cacheId = scopeCacheKey(scope);
    const scopeLabel = scopeKey(scope);
    let semanticBatches = 0;
    let isSemanticDone = false;
    // 这个作用域对照的指令文件：项目是全局层加本项目，全局只有全局层。只在跑内容检查时读
    let baseline = null;
    if (layers === 'rule' || layers === 'full') {
        findings.push(...runRuleScan(records, id => byId.get(id), now));
        findings.push(...buildMalformedFindings(quarantined));
    }
    let semanticCachedAt = (await deps.cache.get(cacheId))?.scannedAt ?? null;
    if (layers === 'semantic' || layers === 'full') {
        if (!llm) {
            notes.push(layers === 'semantic'
                ? { code: 'no-layer-executed', text: "لایه معنایی در دسترس نیست (LLM در محیط فعلی موجود نیست)، و layers=semantic حاوی لایه قانون نیست. این بار هیچ شناسایی انجام نشد." }
                : { code: 'semantic-unavailable', text: "لایه معنایی در دسترس نیست (LLM را نمی توان در محیط فعلی به دست آورد)، و فقط نتایج لایه قانون برگردانده می شود." });
        }
        else {
            const files = await instructions(scope);
            baseline = instructionTexts(files);
            notes.push(...instructionNotes(files));
            // 一批装得下时按治理优先级 + 新近度发给模型；分批时由 planSemanticBatches 按稳定键重排，批的边界不随编辑漂移
            const priorityOrder = { high: 0, medium: 1, low: 2 };
            const ordered = [...records].sort((a, b) => priorityOrder[deps.registry.get(a.type).governancePriority] - priorityOrder[deps.registry.get(b.type).governancePriority]
                || b.updatedAt - a.updatedAt);
            const scanned = await runSemanticScan(ordered, baseline, llm, signal, onUsage);
            // 项目这一轮的可见集合含全局记忆：全局记忆对指令文件的冲突只在全局这一轮查（对全局层），这里报出的丢掉
            const semantic = scope.kind === 'workspace'
                ? { ...scanned, findings: scanned.findings.filter(f => f.baselineRef === undefined || byId.get(f.memoryIds[0])?.scope === 'workspace') }
                : scanned;
            // 失败时这个作用域整个没有语义结果，只报失败
            if (semantic.batches > 1 && !semantic.failed) {
                semanticBatches = semantic.batches;
                notes.push({ code: 'semantic-batched', text: `${scopeLabel}خاطرات بیشتر، لایه های معنایی${semantic.batches}بازرسی دسته ای، هر مورد بررسی می شود، تداخل و تکرار بین دسته های مختلف ممکن است پیدا نشود` });
            }
            if (semantic.failed) {
                const { failure } = semantic;
                // 宿主报未登录、缺凭据：模型用不了，要用户去登录或补凭据，不算内容检查失败
                notes.push(failure.kind === 'model-error' && isModelUnavailableCode(failure.hostCode)
                    ? { code: 'model-unavailable', text: `اکنون نمی توان از مدل استفاده کرد (${failure.message ?? failure.hostCode}، کش معنایی این بار به روز نمی شود`, cause: failure }
                    : { code: 'semantic-failed', text: "تجزیه و تحلیل معنایی ناموفق بود (خطای تماس LLM یا خروجی قابل تجزیه نیست، دوباره امتحان شد)، کش معنایی این بار به‌روزرسانی نشد", cause: failure });
            }
            else {
                findings.push(...semantic.findings);
                // 写缓存前设检查点：取消后不留下半截的语义结果。
                signal?.throwIfAborted();
                // 不回退：别的扫描开始得比这次晚、已经写过的，留着它的
                const entry = {
                    id: cacheId, scannedAt: now, scope: scopeLabel, findings: semantic.findings,
                    fingerprints: findingFingerprints(semantic.findings, byId),
                    isTrackedByCheckups: true,
                };
                const isWritten = await deps.cache.update(cacheId, cur => (cur !== undefined && cur.scannedAt > now ? undefined : entry));
                semanticCachedAt = isWritten ? now : (await deps.cache.get(cacheId))?.scannedAt ?? now;
                isSemanticDone = true;
            }
        }
    }
    // conflict → 待决账本（不自动裁决）。用户裁决过两边都留、双方内容（垂直含基线）都没变的，不挂账也不进 findings
    let created = 0;
    let existing = 0;
    let settled = 0;
    const decisionItems = [];
    // 挂账前设检查点：取消后不再往 pending_decisions 写新冲突。
    signal?.throwIfAborted();
    for (const f of [...findings]) {
        if (f.type !== 'conflict')
            continue;
        // 语义层跑的这几十秒里用户可能已经裁决（败方软删、条目 settled 记了快照）：按预读数据挂账会把那条裁决
        // 当成「败方回来了」反撤。挂账前重读成员，任一方已不是 active 就跳过这条发现。
        const live = await Promise.all(f.memoryIds.map(id => deps.store.get(id)));
        if (live.some(r => r === undefined || r.status !== 'active')) {
            findings.splice(findings.indexOf(f), 1);
            continue;
        }
        const members = f.memoryIds.map(id => byId.get(id));
        const fingerprint = members.every(m => m !== undefined)
            ? conflictFingerprint(members, f.baselineRef !== undefined ? baseline ?? [] : undefined)
            : undefined;
        const r = await deps.decisions.upsert({
            memoryIds: f.memoryIds,
            ...(f.baselineRef !== undefined ? { baselineRef: f.baselineRef } : {}),
            summary: f.summary,
            workspaces: f.memoryIds.map(id => workspaceLabel(byId.get(id))),
            ...(fingerprint !== undefined ? { fingerprint } : {}),
        }, now, id => deps.store.get(id));
        // 条目正被裁决、或刚被裁决（败方已删）：不挂账也不进 findings
        if (r.isSkipped) {
            findings.splice(findings.indexOf(f), 1);
            continue;
        }
        if (r.settled) {
            settled++;
            findings.splice(findings.indexOf(f), 1);
            continue;
        }
        if (r.created)
            created++;
        else
            existing++;
        decisionItems.push({
            id: r.entry.id, memoryIds: r.entry.memoryIds, workspaces: decisionWorkspaces(r.entry, id => byId.get(id)),
            summary: r.entry.summary, isNew: r.created,
        });
    }
    if (settled > 0)
        notes.push({ code: 'conflicts-settled', text: `${settled}در یک درگیری، قبلاً تصمیم گرفته اید که هر دو مورد را نگه دارید و هیچ یک از طرفین آنها را تغییر نداده اند. آنها این بار در لیست قرار نخواهند گرفت.` });
    return { findings, scanned: records.length, semanticCachedAt, notes, decisionItems, created, existing, semanticBatches, isChecked: layers === 'full' && isSemanticDone };
}
/** 指令文件的说明：取不到时垂直冲突没查，被截断时只对照了一部分；没有指令文件是常态，不说明。 */
function instructionNotes(files) {
    if (files.kind === 'unavailable') {
        // 原因是读取时的报错原话，同其他诊断文字先遮密钥
        const reason = maskDiagnostic(files.reason);
        return [{ code: 'baseline-missing', text: `دریافت AGENTS.md / CLAUDE.md (${reason})، تشخیص تعارض عمودی انجام نمی شود`, cause: { kind: 'error', message: reason } }];
    }
    if (files.kind === 'found' && files.isTruncated)
        return [{ code: 'baseline-truncated', text: "AGENTS.md / CLAUDE.md از حداکثر طول فراتر رفته است و تنها بخشی از تضاد عمودی مقایسه می‌شود." }];
    return [];
}
/**
 * 提升候选入账：扫到的每个项目，把带 globalCandidate 的 active 记忆同步成 promote-candidate 条目（GUI 待处理读它）。
 * 只看规则数据、不调模型，所以 layers=rule 也做；只动本次扫到的项目，别的项目的条目等扫到它再说。
 * 语义层可能跑几十秒，期间用户可能在 GUI 里点了「提升」或撤销，所以不用扫描开头预读的数据，写账本前按项目重读一次。
 */
async function syncPromoteCandidates(deps, workspaces, now) {
    for (const ws of workspaces) {
        const fresh = await deps.store.readRaw({ kind: 'workspace', workspacePath: ws });
        const own = new Map();
        for (const { record: r } of fresh.records) {
            if (r.status === 'active' && r.scope === 'workspace' && r.workspacePath === ws && !own.has(r.id))
                own.set(r.id, r);
        }
        const candidates = [...own.values()].filter(r => r.globalCandidate).map(r => ({ id: r.id, summary: r.summary, fingerprint: candidateFingerprint(r) }));
        await deps.decisions.syncPromoteCandidates(ws, candidates, new Set(own.keys()), now, id => deps.store.get(id, { workspacePath: ws }));
    }
}
/**
 * memory_scan 的工具壳：从调用上下文解析模型、当前项目，把参数翻成扫描目标，交给 runScan。
 * 默认口径=当前 workspace 的可见集合（global + 本项目）；scope='all' 或 scopes 列表进入全库体检；
 * run.isGlobalOnly 只查全局（记忆页的全局体检），给出时忽略 scope / scopes。
 */
export async function executeScan(args, deps, exec, run = {}) {
    // 开始时间、模型在调用进来时就定，不等解析会话
    const startedAt = deps.now?.() ?? Date.now();
    const llm = deps.host.llmOf(exec);
    const currentWorkspace = exec !== undefined ? (await deps.host.contextOf(exec)).workspacePath : undefined;
    const isCheckup = !run.isGlobalOnly && (args.scope === 'all' || (args.scopes !== undefined && args.scopes.length > 0));
    // 单个作用域的目标：只查全局 > 显式路径 > 当前会话 workspace > 全局（无 workspace 会话）
    const wsPath = run.isGlobalOnly ? undefined : args.scope ?? currentWorkspace;
    const target = isCheckup
        ? { kind: 'checkup', ...(args.scopes !== undefined && args.scopes.length > 0 ? { workspaces: args.scopes } : {}) }
        : { kind: 'scope', scope: wsPath !== undefined ? { kind: 'workspace', workspacePath: wsPath } : { kind: 'global' } };
    return runScan({
        target,
        ...(args.layers !== undefined ? { layers: args.layers } : {}),
        llm,
        ...(currentWorkspace !== undefined ? { currentWorkspace } : {}),
        ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
        startedAt,
    }, deps, run);
}
/**
 * 扫描核心：只读+报告。副作用仅两处——语义结果写 scan_cache；conflict 与提升候选进 pending_decisions。
 * 清理动作由模型经用户确认后调 forget/save 执行。
 * 提交点：缓存、账本、提升候选都写完之后，给规则检查和内容检查都做完的每个作用域写完成记录（上次体检）；没走到这一步就不算做完。
 * 指令文件按作用域现读（项目：全局层加本项目；全局：只有全局层），这次扫描内每个作用域只读一次。全局做完时顺带清全局记忆的遗留垂直条目。
 */
export async function runScan(input, deps, run = {}) {
    const { llm, signal, currentWorkspace: currentWs } = input;
    const layers = input.layers ?? 'full';
    const instructions = cacheInstructions(deps.instructions);
    const now = input.startedAt ?? deps.now?.() ?? Date.now();
    // 本次扫描各次模型调用的实际用量合计；宿主一次都没报时保持 undefined，不拿估算顶替
    let usageTokens;
    const onUsage = (tokens) => { usageTokens = (usageTokens ?? 0) + tokens; };
    const extras = (semanticBatches) => ({
        ...(semanticBatches > 0 ? { semanticBatches } : {}),
        ...(usageTokens !== undefined ? { usageTokens } : {}),
    });
    /**
     * 扫完之后的收尾管道：扫到的项目同步提升候选；全局做完了就按全局层的指令文件清全局记忆的遗留垂直条目（取不到时不清）；
     * 再给做完的作用域写完成记录（开始时间是这次扫描开始的时刻，完成时间现读）。byId 是这次扫描读到的记忆。
     */
    const settle = async (workspaces, checked, byId) => {
        signal?.throwIfAborted();
        await syncPromoteCandidates(deps, workspaces, now);
        if (checked.some(scope => scope.kind === 'global')) {
            const globalFiles = await instructions({ kind: 'global' });
            signal?.throwIfAborted();
            if (globalFiles.kind !== 'unavailable')
                await deps.decisions.dropStaleGlobalVertical(instructionTexts(globalFiles), id => byId.get(id));
        }
        if (deps.checkups !== undefined && checked.length > 0) {
            signal?.throwIfAborted();
            await deps.checkups.complete(checked, { startedAt: now, completedAt: deps.now?.() ?? Date.now(), by: run.by ?? 'agent' });
        }
        run.onCommitted?.();
    };
    // 目录枚举只读标记与文件名：体检清单、scope 校验、缺标记 / 不可读目录的说明都出自它
    const listing = await deps.store.listWorkspaceDirs();
    const checkup = input.target.kind === 'checkup';
    const requestedWs = input.target.kind === 'checkup' ? input.target.workspaces : undefined;
    const target = input.target.kind === 'scope' ? input.target.scope : { kind: 'global' };
    const wsPath = target.kind === 'workspace' ? target.workspacePath : undefined;
    {
        // 当前项目本来就算认得，所以单个作用域落到它时校验总能过
        const requested = checkup ? requestedWs ?? [] : wsPath !== undefined ? [wsPath] : [];
        const invalid = validateScopePaths(checkupWorkspaces(listing), currentWs, requested);
        if (invalid !== null)
            return { kind: 'error', message: invalid };
    }
    // 预读范围：与 memory_health 共用 prereadScopes——目标作用域（含 .archive/）的全部状态记录、作用域外引用按 id 定位、
    // 待决账本、语义缓存、按作用域归档的隔离文件。体检读 global + 所选 workspace；单个作用域读可见集合（global + 本项目）。
    // 扫描输入（active 的可见集合 / 本作用域集合）从这份预读里筛
    const readScopes = checkup
        ? [{ kind: 'global' }, ...(requestedWs ?? checkupWorkspaces(listing)).map(workspacePath => ({ kind: 'workspace', workspacePath }))]
        : wsPath !== undefined ? [target, { kind: 'global' }] : [target];
    const data = await prereadScopes(deps, readScopes, checkup ? undefined : wsPath);
    const active = (pred) => [...data.byId.values()].filter(r => r.status === 'active' && pred(r));
    const visibleTo = (ws) => (r) => r.scope === 'global' || (ws !== undefined && r.workspacePath === ws);
    const isGlobal = (r) => r.scope === 'global';
    // malformed 按扫描的作用域归属（与 memory_health 的 scoreScope 同口径）：隔离文件按读到它的目录归作用域
    const quarantinedIn = (scope) => data.quarantined.get(scopeCacheKey(scope)) ?? [];
    if (checkup) {
        const wsList = requestedWs ?? listWorkspaces(data.byId.values());
        const notes = [];
        const decisionItems = [];
        const seenDecisions = new Set();
        let semanticBatches = 0;
        const collect = (pass) => {
            semanticBatches += pass.semanticBatches;
            for (const item of pass.decisionItems) {
                if (seenDecisions.has(item.id))
                    continue; // 同一冲突可能在多个作用域被复扫，呈现去重
                seenDecisions.add(item.id);
                decisionItems.push(item);
            }
            notes.push(...pass.notes.filter(n => !notes.some(m => m.code === n.code && m.text === n.text)));
        };
        // 每个 workspace 独立扫描：输入是该 ws 的可见集合（含 global，跨作用域的冲突要在同一 prompt 里才可判），
        // 语义缓存按作用域分别写；分数由 scoreScope 按归属规则计算（纯 global 噪音不进 ws 分数）。
        // 垂直冲突各对各的指令文件：本项目记忆对本项目的（含全局层），全局记忆只在下面全局这一轮对全局层
        const byWorkspace = new Map();
        const checked = [];
        for (const ws of wsList) {
            signal?.throwIfAborted();
            const visible = active(visibleTo(ws));
            const scope = { kind: 'workspace', workspacePath: ws };
            const pass = await scanPass(deps, data.byId, visible, scope, quarantinedIn(scope), layers, llm, instructions, now, signal, onUsage);
            collect(pass);
            run.onScopeNotes?.(scope, pass.notes);
            if (pass.isChecked)
                checked.push(scope);
            byWorkspace.set(ws, active(r => r.scope === 'workspace' && r.workspacePath === ws));
        }
        // 全局：global-only 输入，单独一个缓存键
        signal?.throwIfAborted();
        const globalRecords = active(isGlobal);
        const globalPass = await scanPass(deps, data.byId, globalRecords, { kind: 'global' }, quarantinedIn({ kind: 'global' }), layers, llm, instructions, now, signal, onUsage);
        collect(globalPass);
        run.onScopeNotes?.({ kind: 'global' }, globalPass.notes);
        if (globalPass.isChecked)
            checked.push({ kind: 'global' });
        await settle(wsList, checked, data.byId);
        const created = decisionItems.filter(i => i.isNew).length;
        const existing = decisionItems.length - created;
        // 按作用域计分（与 memory_health 共用 prereadScopes + scoreScope，两个工具对同一作用域永远同分）。
        // 上面的扫描写了语义缓存与待决账本，计分前重读一份，口径与 health 读到的现状一致
        const scored = await prereadScopes(deps, readScopes);
        const scoredScopes = [{ kind: 'global' }, ...wsList.map(workspacePath => ({ kind: 'workspace', workspacePath }))];
        const rows = scoredScopes.map(scope => {
            const r = scoreScope(deps, scored, scope, now);
            return {
                ...checkupRowBase(r),
                issues: r.ruleFindings.length + r.semanticFindings.length,
            };
        });
        // global 视角一：缺口检测——已标记候选聚合 + 跨项目重复主题
        const byWorkspaceCandidates = [...byWorkspace.entries()]
            .map(([workspacePath, records]) => ({
            workspacePath,
            items: records.filter(r => r.globalCandidate).map(r => ({ id: r.id, summary: maskSecretSurface(r).summary })).slice(0, PROMOTE_LIMIT),
        }))
            .filter(w => w.items.length > 0);
        const promoteCandidates = {
            total: [...byWorkspace.values()].reduce((s, rs) => s + rs.filter(r => r.globalCandidate).length, 0),
            byWorkspace: byWorkspaceCandidates,
        };
        let duplicates = { items: [], via: 'none' };
        if (byWorkspace.size >= 2) {
            // layers=rule 承诺不碰 LLM——此时跨项目重复也只走实体聚类保底，不发语义调用。
            if (llm && layers !== 'rule') {
                const cross = await runCrossWsScan(byWorkspace, globalRecords, llm, signal, onUsage);
                if (!cross.failed)
                    duplicates = { items: cross.items, via: 'semantic' };
                else {
                    notes.push({ code: 'cross-ws-failed', text: "تجزیه و تحلیل مکرر پروژه‌ای ناموفق (LLM خروجی قابل تجزیه نیست)، و ضمانت خوشه‌بندی موجودیت بازنشسته شد." });
                    duplicates = { items: findEntityDuplicates(byWorkspace, globalRecords), via: 'entity' };
                }
            }
            else {
                duplicates = { items: findEntityDuplicates(byWorkspace, globalRecords), via: 'entity' };
            }
        }
        // 体检收尾：清理孤儿语义缓存条目（废弃 workspace 的、历史遗留键）——体检本就是全库视角，
        // 天然的清扫时机；合法缓存键按"库里现存的全部 workspace"算，不受本次 scopes 子集影响
        signal?.throwIfAborted();
        const validKeys = new Set([GLOBAL_CACHE_KEY, ...checkupWorkspaces(listing).map(workspacePath => scopeCacheKey({ kind: 'workspace', workspacePath }))]);
        for (const key of scored.cache.keys()) {
            if (!validKeys.has(key))
                await deps.cache.delete(key);
        }
        signal?.throwIfAborted();
        return {
            kind: 'checkup', rows,
            pendingDecisions: { created, existing, items: decisionItems },
            crossLayerConflicts: crossScopeConflicts(scored.byId, scored.pending),
            promoteCandidates, duplicates, notes,
            directoryNotes: [...listingNotes(listing, { includeEmpty: true }), ...data.directoryNotes],
            message: `بررسی حافظه کامل تکمیل شد: global +${wsList.length}هر workspace به طور مستقل اسکن و امتیاز می‌دهد${created > 0 ? `، اضافه کنید${created}درگیری های معلق` : ''}. پاکسازی قبل از اجرا به تأیید کاربر نیاز دارد: برای حذف از memory_forget، برای رفع تضادها از memory_confirm و برای ارتقاء جهانی از memory_promote استفاده کنید.`,
            ...extras(semanticBatches),
        };
    }
    // 单个作用域：输入用可见集合（global + 本项目）——global 里的问题（含最高危的 secret）对本会话同样生效，
    // 跨作用域的冲突也要双方同在 prompt 里才可判；分数归属的拆分在 memory_health（scoreScope）做。
    const records = active(wsPath !== undefined ? visibleTo(wsPath) : isGlobal);
    signal?.throwIfAborted();
    const pass = await scanPass(deps, data.byId, records, target, quarantinedIn(target), layers, llm, instructions, now, signal, onUsage);
    await settle(wsPath !== undefined ? [wsPath] : [], pass.isChecked ? [target] : [], data.byId);
    const notes = [...pass.notes];
    // 用户忽略的建议不列为发现（语义缓存仍存完整结果：取消忽略后不用重扫就能回来）
    const { kept: findings, ignored } = applyIgnores(pass.findings, data.ignores, data.byId);
    const problemIds = new Set(findings.flatMap(f => f.memoryIds));
    const byType = {};
    for (const f of findings)
        byType[f.type] = (byType[f.type] ?? 0) + 1;
    const stats = {
        scanned: records.length,
        clean: records.filter(r => !problemIds.has(r.id)).length,
        issues: findings.length,
        byType,
    };
    // global 提升候选：只吃模型主动标的 globalCandidate（不掺 misplaced——它双向，该降级的会被误列）。限流。
    const allCandidates = records.filter(r => r.globalCandidate).map(r => ({ id: r.id, summary: maskSecretSurface(r).summary }));
    const promoteCandidates = {
        items: allCandidates.slice(0, PROMOTE_LIMIT),
        more: Math.max(0, allCandidates.length - PROMOTE_LIMIT),
    };
    const noteSuffix = notes.length > 0 ? `（${notes.map(n => n.text).join('；')}）` : '';
    const scopeLabel = wsPath === undefined ? "global حافظه"
        : wsPath === currentWs ? "حافظه قابل مشاهده برای این پروژه"
            : `workspace ${wsPath}حافظه قابل مشاهده`;
    signal?.throwIfAborted();
    return {
        kind: 'single',
        layer: wsPath !== undefined ? 'workspace' : 'global',
        ...(wsPath !== undefined ? { workspacePath: wsPath } : {}),
        findings,
        pendingDecisions: { created: pass.created, existing: pass.existing, items: pass.decisionItems },
        stats, ignoredCount: ignored.length, promoteCandidates,
        semanticCachedAt: pass.semanticCachedAt,
        notes,
        directoryNotes: [...listingNotes(listing, { includeEmpty: false }), ...data.directoryNotes],
        message: `اسکن کردن${scopeLabel} ${stats.scanned}مقاله، یافت شد${stats.issues}سوالات${pass.created > 0 ? `، اضافه کنید${pass.created}درگیری های معلق` : ''}${promoteCandidates.items.length > 0 ? `，${allCandidates.length}پیشنهاداتی برای بهبود وضعیت کلی` : ''}${noteSuffix}. پاکسازی قبل از اجرا به تأیید کاربر نیاز دارد: برای حذف از memory_forget، برای رفع تضادها از memory_confirm و برای ارتقاء جهانی از memory_promote استفاده کنید.`,
        ...extras(pass.semanticBatches),
    };
}
