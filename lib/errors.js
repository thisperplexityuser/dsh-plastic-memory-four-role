/** 按 id 找不到记录（store / file-table 的 update 路径）。 */
export class RecordNotFoundError extends Error {
    id;
    constructor(id) {
        super(`记录不存在：${id}`);
        this.name = 'RecordNotFoundError';
        this.id = id;
    }
}
/** 写入时记录文件被别处（别的进程、用户手编）接连改动，重读重算到上限仍不稳定：不写，免得覆盖别人的修改。 */
export class ConcurrentModificationError extends Error {
    id;
    constructor(id, attempts) {
        super(`记录 ${id} 在写入期间连续 ${attempts} 次被别处修改，未写入以免覆盖；稍后重试`);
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
        super(`等待记忆根写锁 ${waitedMs / 1000} 秒仍未拿到（别的进程正在写），本次写入未执行；稍后重试`);
        this.name = 'RootLockTimeoutError';
        this.code = 'root-lock-timeout';
    }
}
