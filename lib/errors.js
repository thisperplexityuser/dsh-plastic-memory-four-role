/** 按 id 找不到记录（store / file-table 的 update 路径）。 */
export class RecordNotFoundError extends Error {
    id;
    constructor(id) {
        super(`Record does not exist:${id}`);
        this.name = 'RecordNotFoundError';
        this.id = id;
    }
}
/** 写入时记录文件被别处（别的进程、用户手编）接连改动，重读重算到上限仍不稳定：不写，免得覆盖别人的修改。 */
export class ConcurrentModificationError extends Error {
    id;
    constructor(id, attempts) {
        super(`Record${id}continuous during write${attempts}Modified elsewhere, not written to avoid overwriting; try again later`);
        this.name = 'ConcurrentModificationError';
        this.id = id;
    }
}
/** 记忆文件的 frontmatter 解析/校验失败，code 说明是哪一类。 */
export class FrontmatterError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'FrontmatterError';
        this.code = code;
    }
}
/** 类型注册表配置冲突（目前只有一种：自定义/模板类型与内置类型重名）。 */
export class TypeRegistryError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'TypeRegistryError';
        this.code = code;
    }
}
/** 等记忆根写锁到上限仍没拿到（别的进程一直在写）：这次写入没有执行，稍后重试即可。 */
export class RootLockTimeoutError extends Error {
    code;
    constructor(waitedMs) {
        super(`Waiting for memory root write lock${waitedMs / 1000}The second has not been obtained (other processes are writing), this write has not been executed; try again later`);
        this.name = 'RootLockTimeoutError';
        this.code = 'root-lock-timeout';
    }
}
