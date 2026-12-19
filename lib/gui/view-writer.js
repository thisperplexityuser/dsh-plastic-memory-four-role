import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { byPosition } from "../storage/table.js";
import { isModelChange } from "../governance/undo-rules.js";
import { kindOf } from "../governance/schema.js";
import { staleIgnores } from "../governance/advice-ignores.js";
import { lastCheckupAt } from "../governance/checkup-records.js";
import { checkupWorkspaces, listingNotes, prereadScopes } from "../tools/scope-preread.js";
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, GUI_WORKSPACE_MAP_FILE, SCOPE_KEYS, checkupKey, sessionViewFile, workspaceMapViewSchema, } from "./contract.js";
import { GLOBAL_VIEW_NAMES, buildCheckupView, buildGlobalViews } from "./views.js";
import { scopeCacheKey, scopeOfLedger, scopeOfMemory } from "../scope.js";
import { isCopyOf } from "../tools/workspace-gate.js";
/**
 * 预读 → 四个全局视图。读 global + 全部 workspace 目录（含 .archive/；只剩归档的项目也读，最近删除要用），
 * 健康只列 global + 体检清单，与 memory_health 体检同一批作用域、同一个预读函数。
 * 顺带是建议忽略表的清理点：读的是全部作用域，引用的记忆已不在用（删除、归档、彻底删除）或内容变了的记录在这里删掉；
 * 也是体检记录表、自动体检设置表的清理点：项目目录不在了，它的记录和设置在这里删掉。
 */
export async function collectGlobalViews(deps) {
    const now = deps.now?.() ?? Date.now();
    const log = deps.log ?? console;
    const listing = await deps.store.listWorkspaceDirs();
    const ws = (workspacePath) => ({ kind: 'workspace', workspacePath });
    const readScopes = [{ kind: 'global' }, ...[...new Set(listing.entries.map(e => e.workspacePath))].sort().map(ws)];
    const healthScopes = [{ kind: 'global' }, ...checkupWorkspaces(listing).map(ws)];
    const data = await prereadScopes(deps, readScopes);
    const [open, settled] = await Promise.all([deps.decisions.list(), deps.decisions.listSettled()]);
    let modelChangeSnapshots;
    if (deps.snapshots !== undefined) {
        modelChangeSnapshots = new Map();
        for (const id of new Set(settled.filter(isModelChange).map(e => e.settled?.snapshotId))) {
            const snap = id === undefined ? undefined : await deps.snapshots.get(id);
            if (snap !== undefined)
                modelChangeSnapshots.set(snap.id, snap);
        }
    }
    // 条目所在作用域的那一份（与对它动手的命令定位同一份）：预读每个 id 只留一份，同 id 在别的作用域也有时可能是那份。
    // 提升候选取条目所在的项目，模型改写、替代取改前那份的作用域
    const entryCopies = new Map();
    const readCopy = async (entryId, memoryId, at) => {
        const r = data.byId.get(memoryId);
        if (r !== undefined && isCopyOf(r, at))
            return;
        const hit = await deps.store.locate(memoryId, at);
        // 按位置归一（同撤销与提升命令读到的）：.archive/ 里仍写着 active 的算已删
        if (hit !== undefined && isCopyOf(hit.record, at))
            entryCopies.set(entryId, { record: byPosition(hit), filePath: hit.filePath, dir: hit.dir });
    };
    for (const e of open) {
        const label = e.workspaces?.[0];
        const own = label === undefined ? undefined : scopeOfLedger(label);
        if (kindOf(e) === 'promote-candidate' && own?.kind === 'workspace' && data.byId.has(e.memoryIds[0] ?? ''))
            await readCopy(e.id, e.memoryIds[0], own);
    }
    for (const e of settled.filter(isModelChange)) {
        const memoryId = e.memoryIds[0] ?? '';
        const before = modelChangeSnapshots?.get(e.settled?.snapshotId ?? '')?.data.find(r => r.id === memoryId);
        const at = before === undefined ? undefined : scopeOfMemory(before);
        if (at !== undefined)
            await readCopy(e.id, memoryId, at);
    }
    const notes = listingNotes(listing, { includeEmpty: false });
    // 有缺标记或读不出的目录时，项目可能只是这次没认出来，不按「目录不在了」清它的体检记录
    const isListingComplete = !notes.some(n => n.code === 'marker-missing' || n.code === 'dir-unreadable');
    if (isListingComplete) {
        const present = new Set(listing.entries.map(e => e.workspacePath));
        try {
            await deps.checkups?.removeMissingWorkspaces(present);
        }
        catch (err) {
            log.warn("[plastic-tetralogy-memory] Failed to clean up the checkup record table. Please generate the view and try again next time.", err);
        }
        try {
            await deps.autoCheckups?.removeMissingWorkspaces(present);
        }
        catch (err) {
            log.warn("[plastic-tetralogy-memory] Automatic checkup setting table cleaning failed, try again next time to generate a view", err);
        }
    }
    if (deps.ignores !== undefined) {
        // 有读不出的文件或目录时，byId 里没有的 id 可能只是这次没读到，不按「已不在」清
        const isComplete = readScopes.every(s => (data.quarantined.get(scopeCacheKey(s)) ?? []).length === 0)
            && ![...notes, ...data.directoryNotes].some(n => n.code === 'marker-missing' || n.code === 'dir-unreadable');
        // 清理是顺带的：出错只记日志，不挡视图写出（没清掉的记录指纹对不上，本来就不起作用）
        try {
            await deps.ignores.remove(staleIgnores(data.ignores, data.byId, { isComplete, before: now }));
        }
        catch (err) {
            log.warn("[plastic-tetralogy-memory] It is recommended to ignore the table cleanup failure and try again next time to generate a view.", err);
        }
    }
    return buildGlobalViews({
        now, memoryRoot: deps.memoryRoot, registry: deps.registry, data, readScopes, healthScopes, open, settled,
        listingNotes: notes,
        governanceEnabled: deps.isGovernanceEnabled?.() ?? true,
        ...(deps.bootedAt !== undefined ? { bootedAt: deps.bootedAt } : {}),
        ...(modelChangeSnapshots !== undefined ? { modelChangeSnapshots } : {}),
        entryCopies,
        ...(deps.generatingSuggestions !== undefined ? { generatingSuggestions: deps.generatingSuggestions() } : {}),
    });
}
/**
 * 体检视图：只读目录清单、两张小侧表、各范围的认领文件和缓存的时间，不读记忆文件，调度器每次检查都可以读。
 * 列目录里的全部项目（同全局视图的读取范围），体检清单之外的标成不可体检。
 */
export async function collectCheckupView(deps) {
    const now = deps.now?.() ?? Date.now();
    const listing = await deps.store.listWorkspaceDirs();
    const checkable = new Set(checkupWorkspaces(listing));
    const scopes = [{ kind: 'global' }, ...[...new Set(listing.entries.map(e => e.workspacePath))].sort().map(workspacePath => ({ kind: 'workspace', workspacePath }))];
    const [settings, records] = await Promise.all([deps.autoCheckups.read(), deps.checkups.list()]);
    const byKey = new Map(records.map(r => [r.id, r]));
    const last = new Map();
    const inProgress = new Set();
    for (const scope of scopes) {
        const record = byKey.get(checkupKey(scope));
        last.set(scope, lastCheckupAt(record, record?.completed === undefined ? await deps.cache.get(scopeCacheKey(scope)) : undefined));
        if (await deps.checkups.isInProgress(scope))
            inProgress.add(scope);
    }
    return buildCheckupView({
        now, governanceEnabled: deps.isGovernanceEnabled?.() ?? true, settings, scopes,
        isCheckable: scope => scope.kind === 'global' || checkable.has(scope.workspacePath),
        lastCheckupAt: scope => last.get(scope) ?? null, isInProgress: scope => inProgress.has(scope), record: scope => byKey.get(checkupKey(scope)),
        allRecord: byKey.get(SCOPE_KEYS.all),
    });
}
/**
 * 视图写入器：把视图写成 `<memoryRoot>/.state/gui/*.json`（tmp + rename 原子替换）。
 * 节流：同一 tick 内的多次请求合并成一次收集、每个受影响的文件只写一遍；写入串行，进行中再来的请求排到下一轮。
 * 同一个文件两次替换至少隔开 VIEW_REPLACE_GAP_MS：宿主的文件观察对同一文件约 50ms 内的变更只通知第一次，
 * 紧挨着的第二次替换会被漏掉，浏览器半侧就停在上一版，直到下一次变化或刷新。上次替换取本进程记的和盘上的修改时刻中晚的，
 * 别的进程刚替换过（几个进程同时删记忆、各自重写视图）也隔开。
 * 几个进程（桌面版与 `dsh web`）同开时：全局视图和体检视图替换前比生成时刻，早收集的不盖晚收集的（见 writeText）；
 * 归属对照每次等完替换间隔、写前重读磁盘再合并。读盘、比较到 rename 整段在记忆根写锁内，别的进程的替换插不进中间。
 * 视图是派生缓存，写失败只记日志，不影响触发它的操作。
 * 卸载（dispose）后不再写：之后的请求直接返回，排队未开始的丢弃，进行中的那次写完才返回。
 */
/** 同一视图文件两次替换的最小间隔（ms）。宿主节流窗口约 50ms，文件事件送达还有抖动：实测隔 100ms 仍偶有漏推，150ms 不再漏。 */
export const VIEW_REPLACE_GAP_MS = 150;
/** 没注入写锁时：替换不另拿锁。 */
const NO_ROOT_LOCK = { run: fn => fn() };
export class ViewWriter {
    dir;
    queued = new Set();
    sessions = new Map();
    /** 待写进归属对照的条目（原始 cwd → 项目）。 */
    cwds = new Map();
    /** 最近一次落盘或读到的归属对照，只用来跳过和它一样的请求；写时总是重读磁盘再合并。 */
    workspaceMap;
    scheduled;
    tail = Promise.resolve();
    disposed = false;
    log;
    collect;
    collectCheckups;
    now;
    sleep;
    lock;
    /** 每个视图文件上次替换的时刻。 */
    replacedAt = new Map();
    /**
     * collectCheckups：体检视图的收集；缺省不写体检视图。
     * lock：记忆根写锁，每次替换从读盘到 rename 在锁内；接线层注入插件实例的那一把。缺省不拿锁。
     */
    constructor(opts) {
        this.dir = join(opts.memoryRoot, GUI_VIEW_DIR);
        this.log = opts.log ?? console;
        this.collect = opts.collect;
        this.collectCheckups = opts.collectCheckups;
        this.now = opts.now ?? Date.now;
        this.sleep = opts.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.lock = opts.lock ?? NO_ROOT_LOCK;
    }
    /** 只重写体检视图（设置改了、调度检查时）：不等节流，排在进行中的写入之后；内容和磁盘上的一样就不写。 */
    requestCheckups() {
        if (this.disposed)
            return Promise.resolve();
        return this.enqueue(() => this.writeCheckups());
    }
    /** 请求重写这些全局视图（缺省四个都写；写健康视图时体检视图跟着重写）。 */
    request(views = GLOBAL_VIEW_NAMES) {
        if (this.disposed)
            return Promise.resolve();
        for (const v of views)
            this.queued.add(v);
        return this.schedule();
    }
    /** 请求写一个会话的视图；同一 tick 内同一会话以最后一份为准。 */
    requestSession(view) {
        if (this.disposed)
            return Promise.resolve();
        this.sessions.set(view.sessionId, view);
        return this.schedule();
    }
    /** 记一笔会话归属（原始 cwd → 服务端解析出的项目）；和已落盘的一样就不写。 */
    requestWorkspace(cwd, workspacePath) {
        if (this.disposed || (this.workspaceMap?.[cwd] === workspacePath && !this.cwds.has(cwd)))
            return Promise.resolve();
        this.cwds.set(cwd, workspacePath);
        return this.schedule();
    }
    /**
     * 全量重写入口：不等节流，排在进行中的写入之后立即收集并写出四个全局视图。返回本次收集的视图（已卸载或写失败时为 undefined）；
     * 盘上已有别的进程写的更晚的视图时，对应文件不写，返回的仍是本次收集的那份。
     */
    async rewriteAll() {
        if (this.disposed)
            return undefined;
        let written;
        await this.enqueue(async () => { written = await this.writeGlobal(GLOBAL_VIEW_NAMES); });
        return written;
    }
    /** 只收集、不写视图文件（体检前记下当时的待处理，和体检后比出新增）；收集本身照常清理建议忽略表里失效的记录。 */
    collectViews() {
        return this.collect();
    }
    /** 插件卸载时调用：此后不再落盘；等进行中的写入结束再返回，免得旧实例的迟到写入盖掉新实例的视图。 */
    dispose() {
        this.disposed = true;
        this.queued.clear();
        this.sessions.clear();
        this.cwds.clear();
        return this.tail;
    }
    schedule() {
        this.scheduled ??= new Promise(resolve => setImmediate(resolve)).then(() => this.enqueue(async () => {
            this.scheduled = undefined;
            const views = [...this.queued];
            const sessions = [...this.sessions.values()];
            const cwds = [...this.cwds];
            this.queued.clear();
            this.sessions.clear();
            this.cwds.clear();
            if (views.length > 0)
                await this.writeGlobal(views);
            for (const s of sessions)
                await this.writeFile(sessionViewFile(s.sessionId), s);
            if (cwds.length > 0)
                await this.writeWorkspaceMap(cwds);
        }));
        return this.scheduled;
    }
    enqueue(job) {
        // 排队时还没卸载、轮到时已卸载的，跳过不写
        const run = this.tail.then(() => this.disposed ? undefined : job()).catch(err => this.log.warn("[plastic-tetralogy-memory] GUI View writing failed", err));
        this.tail = run;
        return run;
    }
    async writeGlobal(names) {
        const views = await this.collect();
        for (const name of names)
            await this.writeText(GUI_VIEW_FILES[name], JSON.stringify(views[name]), views[name].generatedAt);
        // 上次体检和健康视图同源：写健康视图的时机（体检、写工具、配置热更新、刷新）体检视图也跟着重写
        if (names.includes('health'))
            await this.writeCheckups();
        return views;
    }
    async writeCheckups() {
        if (this.collectCheckups === undefined)
            return;
        const view = await this.collectCheckups();
        // 比内容时去掉生成时刻：每次收集都换新时刻，只差它就重写会让界面白收一次文件事件
        const content = (v) => JSON.stringify({ ...v, generatedAt: undefined });
        const current = await readFile(join(this.dir, GUI_CHECKUP_VIEW_FILE), 'utf8').then(t => JSON.parse(t)).catch(() => undefined);
        if (current === undefined || content(current) !== content(view))
            await this.writeText(GUI_CHECKUP_VIEW_FILE, JSON.stringify(view), view.generatedAt);
    }
    async writeWorkspaceMap(entries) {
        // 等完替换间隔再重读磁盘合并：几个进程同开时各记各的会话，手里的旧对照、等待之前读到的对照都会盖掉别的进程刚记下的
        let merged;
        await this.replace(GUI_WORKSPACE_MAP_FILE, async () => {
            const onDisk = await this.readWorkspaceMap();
            merged = { ...onDisk.cwds };
            for (const [cwd, workspacePath] of entries)
                merged[cwd] = workspacePath;
            // 磁盘上是旧版本号的：客户端按版本认，不认就退回原始 cwd，内容没变也重写一次
            if (!onDisk.isOutdated && entries.every(([cwd, workspacePath]) => onDisk.cwds[cwd] === workspacePath))
                return undefined;
            const view = { version: GUI_VIEW_VERSION, cwds: merged };
            return JSON.stringify(view);
        });
        this.workspaceMap = merged;
    }
    /**
     * 磁盘上的旧对照；没有、读不懂（坏 JSON、形状不对）都从空表开始。读时不看版本号，只按 cwds 的形状读：视图版本升级时
     * 对照的形状没变，整份丢掉会让之前见过的会话都失去归属（写出时照旧写当前版本）。isOutdated：读到了、但版本号不是当前的。
     * 其他读错（权限、I/O）往外抛，本次不写：当空表合并会把别的会话的归属都清掉。
     */
    async readWorkspaceMap() {
        let text;
        try {
            text = await readFile(join(this.dir, GUI_WORKSPACE_MAP_FILE), 'utf8');
        }
        catch (err) {
            if (err.code === 'ENOENT')
                return { cwds: {}, isOutdated: false };
            throw err;
        }
        try {
            const json = JSON.parse(text);
            const parsed = workspaceMapViewSchema.pick({ cwds: true }).safeParse(json);
            const isOutdated = json?.version !== GUI_VIEW_VERSION;
            return parsed.success ? { cwds: { ...parsed.data.cwds }, isOutdated } : { cwds: {}, isOutdated: false };
        }
        catch {
            return { cwds: {}, isOutdated: false };
        }
    }
    async writeFile(fileName, view) {
        await this.writeText(fileName, JSON.stringify(view));
    }
    writeText(fileName, text, generatedAt) {
        return this.replace(fileName, async () => text, generatedAt);
    }
    /**
     * 替换一个视图文件。render 在替换间隔等完之后才调用，返回 undefined 就不写：要按盘上现状合并的（归属对照）在这里读盘。
     * generatedAt：这份视图的生成时刻。给了就紧贴 rename 读盘上那份，盘上的更晚就不写（删掉临时文件）：
     * 几个进程同开时，早收集、晚写完的视图不盖掉别的进程刚写的新视图。
     * 替换间隔在锁外等，从 render 到 rename 在写锁内：读盘合并、比生成时刻都不会被别的进程的替换插在中间。
     */
    async replace(fileName, render, generatedAt) {
        await mkdir(this.dir, { recursive: true });
        const path = join(this.dir, fileName);
        for (;;) {
            // 上次替换：本进程记的和盘上的修改时刻取晚的，别的进程刚替换过也要隔开
            const onDisk = await this.replacedOnDiskAt(path);
            const last = Math.max(this.replacedAt.get(fileName) ?? -Infinity, onDisk ?? -Infinity);
            // 封顶：时钟往回调过时 last 在此刻之后，不封顶就要多等回调的那段
            const wait = last === -Infinity ? 0 : Math.min(last + VIEW_REPLACE_GAP_MS - this.now(), VIEW_REPLACE_GAP_MS);
            if (wait > 0)
                await this.sleep(wait);
            const isReplaced = await this.lock.run(async () => {
                // 盘上已经是更晚生成的：这份不用写了，也不用再等
                if (generatedAt !== undefined && await this.generatedAtOnDisk(path) > generatedAt)
                    return true;
                // 等的时候别的进程又替换了：放开锁再等一轮（等待不占锁）
                const latest = await this.replacedOnDiskAt(path);
                if (latest !== undefined && latest !== onDisk && latest + VIEW_REPLACE_GAP_MS > this.now())
                    return false;
                const text = await render();
                if (text === undefined)
                    return true;
                const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
                await writeFile(tmp, text, 'utf8');
                if (generatedAt !== undefined && await this.generatedAtOnDisk(path) > generatedAt) {
                    await rm(tmp, { force: true });
                    return true;
                }
                await rename(tmp, path);
                this.replacedAt.set(fileName, this.now());
                return true;
            });
            if (isReplaced)
                return;
        }
    }
    /**
     * 盘上那份视图最近一次被替换的时刻（修改时刻，取整到毫秒）：没有文件、读不到，或晚于此刻（时钟往回调过）的为 undefined。
     * 取整是因为文件系统记到亚毫秒、此刻只到整毫秒，同一毫秒里刚替换的不取整就像在此刻之后。
     */
    async replacedOnDiskAt(path) {
        const at = await stat(path).then(s => Math.floor(s.mtimeMs), () => undefined);
        return at !== undefined && at <= this.now() ? at : undefined;
    }
    /** 盘上那份视图的生成时刻：读不到、没有这个字段、版本号不是当前的，或晚于此刻（时钟往回调过）的按 0 算。 */
    async generatedAtOnDisk(path) {
        const onDisk = await readFile(path, 'utf8').then(t => JSON.parse(t)).catch(() => undefined);
        const at = onDisk?.version === GUI_VIEW_VERSION ? onDisk.generatedAt : undefined;
        return typeof at === 'number' && at <= this.now() ? at : 0;
    }
}
