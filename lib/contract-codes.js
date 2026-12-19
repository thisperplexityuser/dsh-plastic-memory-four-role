/**
 * 工具结果里稳定标识符的唯一权威清单（命名契约：进 wire 的标识符只在这一处定义）。
 * 文案可以改，code 不改；测试与程序化消费者按 code 分支，不按中文句子。
 */
/**
 * 模型用 memory_save 改写已有记忆（rewrite）、把同作用域旧记忆标成已取代（supersede）时留的撤销记录种类：
 * 待决账本的条目种类（governance/schema.ts）与 GUI 视图（gui/contract.ts）同用。
 */
export const MODEL_CHANGE_KINDS = ['rewrite', 'supersede'];
/** memory_scan 的说明性 note（scan.ts）。 */
export const SCAN_NOTE_CODES = [
    'semantic-unavailable', // layers=full 但拿不到 LLM，只返回规则层
    'no-layer-executed', // layers=semantic 且拿不到 LLM，什么都没跑
    'semantic-batched', // 记忆超出一次调用的 token 预算，语义层分批检查，跨批的成对问题可能漏
    'semantic-failed', // LLM 抛异常或两次输出无法解析，未更新语义缓存
    'model-unavailable', // 模型用不了：宿主报未登录或缺凭据（governance/host-llm.ts MODEL_UNAVAILABLE_HOST_CODES），未更新语义缓存；不算失败
    'baseline-missing', // 指令文件（AGENTS.md / CLAUDE.md）取不到，这个作用域的垂直冲突检测未执行
    'baseline-truncated', // 指令文件超过长度上限被截断，垂直冲突只对照了其中一部分
    'cross-ws-failed', // 跨项目重复分析失败，退用实体聚类保底
    'conflicts-settled', // 有冲突此前裁决为两边都留、双方未改，本次不再列出
];
/** 不再产生的说明码：旧版写进体检记录的，读的时候丢掉。 */
export const RETIRED_SCAN_NOTE_CODES = [
    'baseline-session-scoped', // 旧版的指令文件跟着会话取，查的不是会话所在项目时跳过垂直冲突检测
];
/**
 * 体检完成记录的发起方（体检记录表，storage/schema.ts）：manual = 界面手动（记忆页的 `/memory scan`），auto = 自动体检，
 * agent = agent 调 memory_scan。
 */
export const CHECKUP_INITIATORS = ['manual', 'auto', 'agent'];
/**
 * 自动体检这次没做完、或模型用不了的原因（体检记录表与体检视图）：no-default-model = 宿主没有可用的默认模型选择，
 * model-error = 模型调用出错（宿主给了错误码时带上），unparseable = 模型输出两次都解析不了，error = 体检本身出错。
 */
export const CHECKUP_CAUSE_KINDS = ['no-default-model', 'model-error', 'unparseable', 'error'];
/**
 * 处理方案的结论（待决账本的处理建议 governance/schema.ts 与 GUI 视图 gui/contract.ts 同用，存盘、上 wire）。
 * 横向冲突：merge 融合成一条（保留方按合并规则选，另一条删除）、keep-a / keep-b 只留一条、keep-both 都保留（不算冲突）。
 * 垂直冲突（记忆和 AGENTS.md / CLAUDE.md）：rewrite 改写这条记忆、delete 以文件为准删除这条、keep-both 都保留。指令文件插件不改。
 */
export const PROPOSAL_ACTIONS = ['merge', 'keep-a', 'keep-b', 'keep-both', 'rewrite', 'delete'];
/** 横向冲突能用的结论（生成器按它解析模型输出）。 */
export const HORIZONTAL_PROPOSAL_ACTIONS = ['merge', 'keep-a', 'keep-b', 'keep-both'];
/** 垂直冲突能用的结论。 */
export const VERTICAL_PROPOSAL_ACTIONS = ['rewrite', 'delete', 'keep-both'];
/**
 * 采纳处理建议时结论对应的裁决：只留一条记现有的删一方裁决（keep-a = 留 memoryIds[0]；垂直 delete 是基线胜、记忆删除，同 keep-right），
 * 都保留记现有的都保留裁决，和用户直接点候选项是同一种记法。融合、改写不是这几种裁决之一，返回 undefined。服务端核对采纳和浏览器写结果卡同用这一份。
 */
export function verdictOfAction(action) {
    return action === 'keep-a' ? 'keep-left' : action === 'keep-b' || action === 'delete' ? 'keep-right' : action === 'keep-both' ? 'keep-both' : undefined;
}
/**
 * 处理方案按什么落盘的（记在待决账本已结清条目上，存盘）：suggestion = 采纳了模型的处理建议，request = 按用户补充的要求生成的方案。
 * 用户直接点候选项处理的不记。
 */
export const PROPOSAL_SOURCES = ['suggestion', 'request'];
/**
 * 处理建议没生成成的原因（账本与视图同用）：model-error = 模型调用出错（宿主给了错误码时带上；鉴权错误不留原话），
 * unparseable = 输出不合格式，secret-in-draft = 稿里出现高危密钥或原文没有的疑似密钥，整份丢弃，
 * undecided = 模型正常答了，但判断不了哪条对（带它说明的理由；视图里是单独的原因码，不算生成失败），
 * quota-exhausted = 自动体检这次的建议名额用完，没轮到它（没调用模型，不算尝试；视图里是单独的原因码，不算生成失败），
 * no-baseline = 垂直冲突缺基线：这条记忆对应的指令文件取不到或不存在（没调用模型，不算尝试；视图里是单独的原因码）。
 */
export const SUGGESTION_FAILURE_KINDS = ['model-error', 'unparseable', 'secret-in-draft', 'undecided', 'quota-exhausted', 'no-baseline'];
// （同 id 多副本取舍后只计一份）；这个视图也为空时直说不限类型也没有查到有效记忆。
// 首次搜索有候选（经类型过滤、副本取舍、状态与有效期过滤）就算类型存在，不出此码。
// 结果只带一个码，互斥、按此顺序取第一个成立的：no-workspace → types-no-records → all-no-hit → or-fallback / low-coverage / substring-fallback；
// 不带码的空结果只在类型有记忆、关键词没对上时出现（all 一条都没滤掉时同样不带码）
/** 表示命中弱的检索说明码：说明里带换词再搜的建议与逐词命中条数。 */
export const WEAK_SEARCH_NOTE_CODES = ['low-coverage', 'substring-fallback'];
/** 读取记忆目录时的目录级说明（info 级，按文件或目录列出；storage/frontmatter.ts、storage/file-table.ts、tools/scope-preread.ts）。 */
export const DIRECTORY_NOTE_CODES = [
    'reserved-keys', // frontmatter 写了保留键（scope、workspacePath、召回统计、content），已忽略
    'marker-missing', // workspace 目录缺 .workspace 标记（或标记为空），目录不进清单、文件不读
    'dir-unreadable', // 目录不可读（权限等），计空
    'dir-empty', // workspace 目录顶层没有记忆文件（只剩归档或全空），不进体检清单
    'duplicate-id', // 同一 id 有多个文件：读取时按取舍规则用一份，其余副本不自动删（health / scan 报出）
];
/** 配置 snapshotOverflow 的取值：带入量超过 snapshotTokenBudget 时 relax 自动放宽、strict 严格按上限。 */
export const OVERFLOW_MODES = ['relax', 'strict'];
/**
 * 用户能「忽略」的体检发现类型（GUI 建议整理里除「很久没确认」外的各类，与体检发现同名）。忽略记录存这个值，
 * 治理侧评分前据它剔除、GUI 命令按它校验；以后加类型往这里追加，旧版本读到不认识的值只是不匹配。
 */
export const IGNORABLE_ADVICE_TYPES = ['expired', 'bloat', 'redundancy', 'orphan', 'misplaced', 'unclear'];
/** 通用场景的 id。沿用旧模板值 custom（已在公开配置里，改名是破坏性变更），界面上叫「通用」，固定内置五类。 */
export const GENERAL_SCENE = 'custom';
/** 每个场景最多几类（含通用五类）。 */
export const SCENE_MAX_TYPES = 8;
/** 通用以外最多几个场景（编码、办公也算）。 */
export const MAX_SCENES = 5;
