import { SEVERITY_BY_TYPE } from "./schema.js";
import { detectSecrets, maskDiagnostic } from "../secrets.js";
import { withinValidity } from "../record-freshness.js";
import { VALIDITY_DATE_FORMAT, VALIDITY_FORMAT, formatValidity } from "../validity.js";
export const BLOAT_THRESHOLD = 2000;
/**
 * 规则层四类检测（secret/expired/bloat/orphan）。纯函数、免费、memory_health 每次实时算。
 * lookup 用于 orphan 检测按 id 直查（含 deleted 记录），records 传入的应是 active 集合。
 */
export function runRuleScan(records, lookup, now) {
    const findings = [];
    for (const r of records) {
        // summary 进注入索引、name 进文件名、tags 进索引行——密钥藏这三处同样会泄漏，一起喂进检测。
        // 只算 critical：suspected 写入时已由用户确认不是密钥才放行，判红等于反复追问。
        const hits = detectSecrets(`${r.content}\n${r.name}\n${r.summary}\n${r.tags.join(' ')}`).filter(h => h.severity === 'critical');
        if (hits.length > 0) {
            findings.push({
                type: 'secret', layer: 'rule', severity: SEVERITY_BY_TYPE.secret,
                memoryIds: [r.id],
                summary: `Suspected key leak (${hits.map(h => h.name).join('、')}）`,
                suggestedAction: "After confirmation, use memory_forget to delete (memory_forget will be physically deleted immediately and will not be recycled for 14 days), and rotate the leaked credentials",
            });
        }
        if (r.validTo !== undefined && !withinValidity(r, now)) {
            findings.push({
                type: 'expired', layer: 'rule', severity: SEVERITY_BY_TYPE.expired,
                memoryIds: [r.id],
                summary: `Expired (validTo=${formatValidity(r.validTo)}）`,
                suggestedAction: `Confirm with the user: If it is still valid, use memory_save to extend validTo (write "${VALIDITY_FORMAT}", the user only gives the date and writes "${VALIDITY_DATE_FORMAT}"); if it expires, use memory_forget to archive it.`,
            });
        }
        if (r.content.length > BLOAT_THRESHOLD) {
            findings.push({
                type: 'bloat', layer: 'rule', severity: SEVERITY_BY_TYPE.bloat,
                memoryIds: [r.id],
                summary: `The content is too long (${r.content.length}Character >${BLOAT_THRESHOLD}）`,
                suggestedAction: "Use memory_save to streamline content and keep actionable points",
            });
        }
        const orphanRefs = (r.supersedes ?? []).filter(id => {
            const target = lookup(id);
            return !target || target.status === 'deleted';
        });
        if (orphanRefs.length > 0) {
            findings.push({
                type: 'orphan', layer: 'rule', severity: SEVERITY_BY_TYPE.orphan,
                memoryIds: [r.id],
                // 引用串原样来自文件（手建文件可能写进任何东西），按诊断口径遮
                summary: maskDiagnostic(`supersedes points to deleted/non-existent records:${orphanRefs.join('、')}`),
                suggestedAction: "Update this memory with memory_save to remove the invalid supersedes reference",
            });
        }
    }
    return findings;
}
/**
 * 隔离区（FileTable.quarantined，解析失败被隔离的记忆文件）→ malformed finding。
 * 无解析成功的记录，memoryIds 留空；路径与错误信息进 summary。
 */
export function buildMalformedFindings(quarantined) {
    return quarantined.map(({ path, error }) => ({
        type: 'malformed', layer: 'rule', severity: SEVERITY_BY_TYPE.malformed,
        memoryIds: [],
        // 报错在隔离时已遮过；路径里的文件名取自记忆名，也可能带密钥
        summary: maskDiagnostic(`Memory file cannot be parsed:${path}（${error}）`),
        suggestedAction: "Manually repair the frontmatter of this file, or delete it and rebuild it using memory_save",
    }));
}
