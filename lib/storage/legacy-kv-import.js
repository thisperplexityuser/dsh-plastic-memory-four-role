import { mkdir, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { kvImportMarkerSchema } from "./schema.js";
import { RootLockTimeoutError } from "../errors.js";
import { SAFE_KEY_RE, atomicWrite, breakStaleLock, createExclusive, describeError, errnoCode, isStaleLock, lockOwner } from "./state-files.js";
/**
 * 旧宿主 KV 导入（0.1.x → 0.2.0 升级用，0.3.0 整个模块删掉）：把旧 KV 里的快照与待决账本搬进侧表的两个目录。
 *
 *   .state/kv-import.json           导入的完成标记
 *   .state/kv-import.lock           导入期间的跨进程锁，导完即删
 *
 * 侧表（sidecar.ts）的快照、待决账本、扫描缓存每个读写方法先 await 一次 ensureImported（memoize；先在锁外读一次标记，
 * 已结清就不进锁；否则在侧表的进程内锁里、再持跨进程锁文件执行，锁内重查标记）。导入只碰那两个目录和自己的标记、锁文件。
 */
export const KV_IMPORT_MARKER = 'kv-import.json';
export const KV_IMPORT_LOCK = 'kv-import.lock';
/** 持锁期间每隔这么久刷新一次锁的时间戳；超过 STALE 没刷新按残留处理（兜底持锁进程崩溃后 pid 被复用）。 */
const IMPORT_LOCK_REFRESH_MS = 10_000;
const IMPORT_LOCK_STALE_MS = 60_000;
const IMPORT_LOCK_POLL_MS = 50;
/**
 * 已存在的目标文件：读得出、合 schema 为 ok；内容坏（JSON 解析不了、不合 schema）为 corrupt；读时已经没了（别处刚删掉）为 gone。
 * 其他读错（权限、I/O）往上抛，本次导入中止：读不出不等于坏了，拿旧值覆盖会盖掉迁移后的删除和脱敏。
 */
async function existingState(path, schema) {
    let text;
    try {
        text = await readFile(path, 'utf8');
    }
    catch (err) {
        if (errnoCode(err) === 'ENOENT')
            return 'gone';
        throw err;
    }
    try {
        return schema.safeParse(JSON.parse(text)).success ? 'ok' : 'corrupt';
    }
    catch {
        return 'corrupt';
    }
}
/** 标记在且无需再清理旧 KV 行。 */
function isSettled(marker) {
    return marker.source === 'none' || marker.discarded === true;
}
export class LegacyKvImport {
    opts;
    imported;
    markerWarned = false; // 坏标记每个实例只告警一次（锁外、锁内各读一次）
    constructor(opts) {
        this.opts = opts;
    }
    /** 先过一次导入，再看标记：导完且旧行已删才算结清。 */
    async isImportSettled() {
        await this.ensureImported();
        const marker = await this.readMarker(join(this.opts.stateDir, KV_IMPORT_MARKER));
        return marker !== undefined && isSettled(marker);
    }
    /** 初始化屏障，memoize 成一个 Promise。标记已结清（常态）就不进写锁：认领的快速路径不该等别人的裁决段。
     *  失败或服务缺席都不写标记：本进程不再重试，下次启动标记仍缺失，续传（排他创建保证已迁入的条目不被覆盖）。
     *  拿写锁超时例外：不记住这次失败，下次访问重试；超时往上抛，挡住这次访问。导入没结清时放行写入，
     *  删掉的条目会在重试时从旧 KV 导回来。 */
    ensureImported() {
        this.imported ??= this.importOnce().catch(err => {
            const isLockTimeout = err instanceof RootLockTimeoutError;
            this.opts.log.warn(`[plastic-tetralogy-memory] Old KV side table import failed,${isLockTimeout ? "Try again next time" : "Start resuming next time"}：${describeError(err)}`);
            if (!isLockTimeout)
                return;
            this.imported = undefined;
            throw err;
        });
        return this.imported;
    }
    async importOnce() {
        const seen = await this.readMarker(join(this.opts.stateDir, KV_IMPORT_MARKER));
        if (seen !== undefined && isSettled(seen))
            return;
        await this.opts.locked(() => this.importInner());
    }
    async importInner() {
        const markerPath = join(this.opts.stateDir, KV_IMPORT_MARKER);
        const seen = await this.readMarker(markerPath);
        if (seen !== undefined && isSettled(seen))
            return; // 等写锁期间别的进程刚结清：不抢导入锁
        const release = await this.acquireImportLock();
        try {
            await this.importLocked(markerPath);
        }
        finally {
            await release();
        }
    }
    /** 持跨进程锁执行。等锁期间别的进程可能已导完：锁内重查标记，标记在就一条不写，只补做未完成的清理。
     *  旧行也在锁内现取，不用锁外拿到的旧副本。 */
    async importLocked(markerPath) {
        const existing = await this.readMarker(markerPath);
        if (existing !== undefined) {
            if (isSettled(existing))
                return;
            const legacy = await this.opts.openLegacyKv?.();
            if (legacy !== undefined)
                await this.discardLegacy(markerPath, existing, legacy); // 服务缺席：保持待清理
            return;
        }
        let legacy;
        if (this.opts.openLegacyKv !== undefined) {
            legacy = await this.opts.openLegacyKv();
            if (legacy === undefined)
                return; // 服务缺席：不写「没东西可导」的标记，旧数据可能还在 KV 里
            if (legacy.snapshots.length === 0 && legacy.pending.length === 0)
                legacy = undefined;
        }
        const counts = { snapshots: 0, pending: 0 };
        if (legacy !== undefined) {
            counts.snapshots = await this.importTable(legacy.snapshots, this.opts.dirs.snapshots, this.opts.schemas.snapshots);
            counts.pending = await this.importTable(legacy.pending, this.opts.dirs.pending, this.opts.schemas.pending);
        }
        const marker = {
            version: 1,
            importedAt: this.opts.now(),
            source: legacy === undefined ? 'none' : 'kv',
            counts,
            ...(legacy === undefined ? {} : { discarded: false }),
        };
        await mkdir(this.opts.stateDir, { recursive: true });
        await atomicWrite(markerPath, JSON.stringify(marker));
        if (legacy !== undefined) {
            this.opts.log.info(`[plastic-tetralogy-memory] The old KV side table has been imported: snapshot${counts.snapshots}Article, pending${counts.pending}strip`);
            await this.discardLegacy(markerPath, marker, legacy);
        }
    }
    /** 删旧 KV 行，成功后把标记改成已清理。标记已挡住重导，失败不影响本次操作，只留痕、下次启动重试。 */
    async discardLegacy(markerPath, marker, legacy) {
        try {
            await legacy.discard();
        }
        catch (err) {
            this.opts.log.warn(`[plastic-tetralogy-memory] The old KV side table has been imported, but deleting the old rows failed. Try again next time:${describeError(err)}`);
            return;
        }
        await atomicWrite(markerPath, JSON.stringify({ ...marker, discarded: true }));
    }
    /** 排他创建锁文件；已被占用就轮询等待。持锁进程已退出或锁久未刷新按残留清掉。
     *  持锁期间定时刷新时间戳，慢导入不会被当成残留。返回释放函数。 */
    async acquireImportLock() {
        const lockPath = join(this.opts.stateDir, KV_IMPORT_LOCK);
        await mkdir(this.opts.stateDir, { recursive: true });
        const id = Math.random().toString(36).slice(2);
        const lockText = () => JSON.stringify({ pid: process.pid, at: this.opts.now(), id });
        for (;;) {
            if (await createExclusive(lockPath, lockText())) {
                // 刷新串成一条链，释放时等它跑完，免得删锁之后又被在途的刷新写回来
                let refreshing = Promise.resolve();
                const timer = setInterval(() => {
                    refreshing = refreshing.then(async () => {
                        if (await lockOwner(lockPath) === id)
                            await atomicWrite(lockPath, lockText());
                    }).catch(err => {
                        this.opts.log.warn(`[plastic-tetralogy-memory] Refreshing old KV import lock failed:${describeError(err)}`);
                    });
                }, IMPORT_LOCK_REFRESH_MS);
                timer.unref(); // 不因这个计时器拖住进程退出
                return async () => {
                    clearInterval(timer);
                    await refreshing;
                    // 只删自己的锁：被当成残留清掉并重建时不误删对方的
                    if (await lockOwner(lockPath) === id)
                        await rm(lockPath, { force: true });
                };
            }
            let held;
            try {
                held = await readFile(lockPath, 'utf8');
            }
            catch (err) {
                if (errnoCode(err) === 'ENOENT')
                    continue; // 刚被释放
                throw err;
            }
            if (!isStaleLock(held, this.opts.now(), IMPORT_LOCK_STALE_MS)) {
                await delay(IMPORT_LOCK_POLL_MS);
                continue;
            }
            this.opts.log.warn(`[plastic-tetralogy-memory] The old KV import lock remains (the holding process has exited or timed out), clean it and try again:${lockPath}`);
            await breakStaleLock(lockPath, held);
        }
    }
    async readMarker(path) {
        let text;
        try {
            text = await readFile(path, 'utf8');
        }
        catch (err) {
            if (errnoCode(err) === 'ENOENT')
                return undefined;
            throw err;
        }
        try {
            return kvImportMarkerSchema.parse(JSON.parse(text));
        }
        catch (err) {
            if (!this.markerWarned)
                this.opts.log.warn(`[plastic-tetralogy-memory] The import mark is damaged, handle it as missing and re-import:${path}（${describeError(err)}）`);
            this.markerWarned = true;
            return undefined;
        }
    }
    /**
     * 逐条排他创建；已存在不覆盖（中断后续传不会盖掉迁移后产生的新状态）。已存在却解析不了的换成完整内容：卷不支持硬链接时
     * 排他创建退回复制，中断会留下半截文件，原样跳过它这条就丢了（读侧表时坏文件跳过）。已存在、读时又没了的不重建：
     * 是别处刚删掉的。返回落成文件的条数。
     */
    async importTable(entries, dirName, schema) {
        const dir = join(this.opts.stateDir, dirName);
        await mkdir(dir, { recursive: true });
        let count = 0;
        for (const [key, value] of entries) {
            if (!SAFE_KEY_RE.test(key)) {
                this.opts.log.warn(`[plastic-tetralogy-memory] The key of the old KV entry cannot be used as the file name, skip:${dirName}/${key}`);
                continue;
            }
            const parsed = schema.safeParse(value);
            if (!parsed.success || parsed.data.id !== key) {
                this.opts.log.warn(`[plastic-tetralogy-memory] Old KV entry does not fit the schema, skipped:${dirName}/${key}`);
                continue;
            }
            const path = join(dir, `${key}.json`);
            const text = JSON.stringify(parsed.data);
            if (!await createExclusive(path, text)) {
                const state = await existingState(path, schema);
                if (state === 'gone')
                    continue;
                if (state === 'corrupt')
                    await atomicWrite(path, text);
            }
            count++;
        }
        return count;
    }
}
