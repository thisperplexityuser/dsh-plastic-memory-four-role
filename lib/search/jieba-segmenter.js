var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { bigramSegmenter, createTokenizer } from "./tokenizer.js";
// specifier 放在变量里：类型检查与打包都不把它当静态依赖，没装这个包时编译照常通过。
const JIEBA_PACKAGE = '@node-rs/jieba';
export const defaultJiebaLoader = {
    async importJieba() {
        const mod = await import(__rewriteRelativeImportExtension(JIEBA_PACKAGE));
        const Jieba = mod.Jieba ?? mod.default?.Jieba;
        if (Jieba === undefined)
            throw new Error(`${JIEBA_PACKAGE}Jieba is not exported`);
        return Jieba;
    },
    // 只读 dict.txt：包自带的 dict 模块会把 idf.txt 也一并读成常驻 Buffer，而检索用不到 idf。
    readMainDictionary() {
        const manifest = createRequire(import.meta.url).resolve(`${JIEBA_PACKAGE}/package.json`);
        return readFileSync(join(dirname(manifest), 'dict.txt'));
    },
};
// 模块级单例：包每进程只 import 一次；实例按用户词典路径建，路径变了才重建。
let loader = defaultJiebaLoader;
let jiebaClass;
let current;
const warned = new Set();
/** 换加载器并清空单例与告警记录。测试用；不传参数回到真实加载器。 */
export function resetJieba(next = defaultJiebaLoader) {
    loader = next;
    jiebaClass = undefined;
    current = undefined;
    warned.clear();
}
function warnOnce(log, key, message, detail) {
    if (warned.has(key))
        return;
    warned.add(key);
    log.warn(message, detail);
}
function isModuleNotFound(err) {
    const code = err?.code;
    return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
}
function loadJiebaClass(log) {
    jiebaClass ??= loader.importJieba().catch((err) => {
        if (isModuleNotFound(err)) {
            warnOnce(log, 'package-missing', `[plastic-tetralogy-memory] Optional dependencies not installed${JIEBA_PACKAGE}, Chinese search returns two-character segmentation`, err);
        }
        else {
            warnOnce(log, 'native-binding', `[plastic-tetralogy-memory] ${JIEBA_PACKAGE}Loading failed (the current platform may lack precompiled binaries), Chinese search returns two-character segmentation`, err);
        }
        return undefined;
    });
    return jiebaClass;
}
function withMainDictionary(Jieba, log) {
    try {
        return Jieba.withDict(loader.readMainDictionary());
    }
    catch (err) {
        warnOnce(log, 'main-dictionary', "[plastic-tetralogy-memory] jieba main dictionary failed to load, Chinese search returns two-character segmentation", err);
        return undefined;
    }
}
/** 退化链：主词典 + 用户词典 → 只用主词典 → undefined（调用方退回 bigram）。不抛出。 */
async function buildJieba(dictionaryPath, log) {
    const Jieba = await loadJiebaClass(log);
    if (Jieba === undefined)
        return undefined;
    const jieba = withMainDictionary(Jieba, log);
    if (jieba === undefined || dictionaryPath === undefined)
        return jieba;
    const key = `user-dictionary:${dictionaryPath}`;
    if (!isAbsolute(dictionaryPath)) {
        warnOnce(log, key, `[plastic-tetralogy-memory] User dictionary path must be absolute (${dictionaryPath}), only use the main dictionary`, undefined);
        return jieba;
    }
    let dict;
    try {
        dict = readFileSync(dictionaryPath);
    }
    catch (err) {
        warnOnce(log, key, `[plastic-tetralogy-memory] User Dictionary${dictionaryPath}Failed to read, only use main dictionary`, err);
        return jieba;
    }
    try {
        jieba.loadDict(dict);
        return jieba;
    }
    catch (err) {
        warnOnce(log, key, `[plastic-tetralogy-memory] User Dictionary${dictionaryPath}Parsing failed (each line "word word frequency part of speech"), only the main dictionary is used`, err);
        // 解析到一半失败时实例可能已收进部分词条，换一个干净的只用主词典的实例
        return withMainDictionary(Jieba, log);
    }
}
const HAN = /\p{Script=Han}/u;
// 汉字段交给词典；假名、谚文 jieba 只会逐字切，仍走二字滑窗。
const HAN_OR_OTHER = /\p{Script=Han}+|[^\p{Script=Han}]+/gu;
/**
 * 切分用 cutForSearch：长词之外再出子词（「新鲜度」→ 新鲜 / 鲜度 / 新鲜度），查询只写了词的一部分也能按 token 命中。
 * 评估集上它比只出一种切法的 cut 多对两条「部分词」查询，其余持平。
 */
function jiebaSegmenter(jieba) {
    return {
        segment(run) {
            const out = [];
            for (const [part] of run.matchAll(HAN_OR_OTHER)) {
                // 逐项追加，理由同 createTokenizer：超长段展开成参数会抛 RangeError
                const toks = HAN.test(part) ? jieba.cutForSearch(part, true) : bigramSegmenter.segment(part);
                for (const tok of toks)
                    out.push(tok);
            }
            return out;
        },
    };
}
const bigramTokenizer = createTokenizer();
/**
 * 按查询选分词器，查询与记录两侧共用返回的这一个。查询不含汉字时直接用 bigram、不加载词典：
 * 纯 Latin 的查询 token 不会出现在记录的汉字段里，切法不影响结果。jieba 不可用时同样退回 bigram。
 */
export async function tokenizerForQuery(query, opts = {}) {
    if (!HAN.test(query))
        return bigramTokenizer;
    const log = opts.log ?? console;
    const dictionaryPath = opts.userDictionaryPath?.()?.trim() || undefined;
    if (current === undefined || current.dictionaryPath !== dictionaryPath) {
        current = { dictionaryPath, jieba: buildJieba(dictionaryPath, log) };
    }
    const jieba = await current.jieba;
    return jieba === undefined ? bigramTokenizer : createTokenizer({ cjk: jiebaSegmenter(jieba) });
}
