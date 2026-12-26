/**
 * 「单题重算参考答案并结算」共享核心（2026-12-10 从 index.js 的 recompute-answer 端点抽取）。
 *
 * 抽取动因：批改 Step 7 的 generateMissingAnswers 对单题生成失败（限流/超时/通道降级）
 * 只记 answer_exception 就随任务结束，题从此永久停在「AI 未判定 / 参考答案为空」，
 * 只能靠老师在复核页逐题点「重新解析」——而点一次就能算出来，缺的只是自动重试。
 * 后台补扫（services/answerBackfillSweep.js）要复用与手动点击**完全一致**的
 * 求解 + 结算口径，故把端点核心抽成共享函数：端点与补扫共用同一实现，
 * 禁止任何一方另写一份判题/结算逻辑（同一件事只准一个实现）。
 *
 * 本模块只做「读题 → 答案库直查 → 预判闸 → 严格通道链求解 → 写库 → 重判结算 → 判题审计」，
 * 不碰 HTTP：调用方把结果 outcome 映射成各自的呈现（端点 → 状态码/JSON；
 * 补扫 → 计数与日志）。端点的 DEADLINE 兜底通过 shouldAbort 回调注入：
 * 引擎返回后、写库前若 shouldAbort() 为真，核心放弃写库并返回 outcome='aborted'
 * （与原端点「超时后不能再写库」口径一致）。
 *
 * origin 决定判题审计的来源语义（AGENTS #8：judgements 来源必须可区分）：
 *   · 'pc'（默认，老师手动点击）：judgement source 沿用 pc_recompute_answer /
 *     pc_recompute_bank，结算 source 沿用 gradingFinalizer 默认 pc_rejudge；
 *   · 'auto_backfill'（后台补扫）：judgement source = auto_backfill /
 *     auto_backfill_bank，结算 source = auto_backfill，且 metadata 带 backfill=true，
 *     便于日后区分自动补算与人工点击。
 */
import { query, TABLES } from '../config/neon.js'
import {
  generateAnswerForQuestion,
  extractAnswerFromAnalysis,
  normalizeGeneratedAnswer,
  validateAIAnswer
} from '../worker.js'
import { judgeAnswer, isPlaceholderReference, PLACEHOLDER_REFERENCE_ANSWERS } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'
import { createJudgement } from './neonService.js'
import { isDegradedAnswerEngine } from '../config/ai.js'
import { hasFigureReference } from '../utils/questionCompleteness.js'
import { isFigurePreflightSkipEnabled, MISSING_FIGURE_SKIP_REASON } from '../utils/figureRequirementGuard.js'
import { isConstructionQuestion } from '../utils/constructionQuestionGuard.js'
import { formatOptionsForPrompt } from '../utils/optionText.js'
import { snapshot as quotaSnapshot } from './quotaSentinel.js'

// ── 重解析 / 解析补全 共享通道链（2026-10-15 从 recompute-answer 提取为模块级）──────
// 「AI 重解析」（/recompute-answer）与「解析补全」（/ensure-analysis）是同一件事的两个入口，
// 必须走同一组实测合格的强模型通道 —— 同一件事只准一个实现，各写一份将来改配置必然分叉。
//
// ⚠️ 绝不能沿用答案引擎全局主模型 SenseNova:deepseek-flash —— 它可判正确率仅 33%，
//    且 10 道里 2 次返回非 JSON（`_三模型对比-缺答案求解-20260923.md`）。
//    **deepseek-flash 禁止用于解析答案**：它只适合批改/OCR/探活这类不写库的场景。
//
// ── 顺序 = 付费在前、免费在后（2026-09-24 用户拍板反转）────────────────────
// 原顺序是「免费 kimi-k3 在前」以省额度，但实测 kimi-k3 作为**同步接口的第一级**
// 频繁撞 429（tpm/rpm 限流），触发 `RETRY_DELAYS_429=[3000,5000]` 退避 ——
// 老师点一下按钮要白等 8s 才开始算，之后还要再等它 22–74s，体验不可接受。
// ⚠️ 关键区分：**429 退避在异步批改链路里无所谓（后台跑），在同步交互里是致命的**。
//   故同步接口把付费快通道提为主链；批改链路（generateMissingAnswers）不受影响。
//   ① Bailian:qwen3.8-flash —— 付费（Token Plan 套餐内≈0 边际成本）、约 9.5s、
//      实测 68 次调用零 429、质量与 kimi-k3 并列 71%。
//   ② SenseNova:kimi-k3 —— 免费、JSON 健康率 100%、对不可判题诚实返回「待人工补充」，
//      但慢（22–74s）且易 429 ⇒ 退为备份，只在主链没给出答案时才用。
// 各级各自走 strictPrimary（只打自己那一个通道、不降级），上一级没答案才让位下一级 ——
// 这与「降级到弱模型」是两回事：链内通道都是实测合格的强模型。
// ⚠️ 超时预算：整条链串行总时长封顶 RECOMPUTE_CHAIN_BUDGET_MS=190s（每级实际超时
//    取 min(本级预算, 剩余总预算)），须留在各端点的 DEADLINE_MS=210s 总兜底内。
// 提成 env 便于换通道/回滚，不必改代码。
// 2026-12-10：通道链与核心一并迁入本模块（原在 index.js 模块级），端点改回引。
//
// ── 第三级 + 配额跳过（2026-12-10 负责人截图）──────────────────────────────
// Bailian Token Plan 月度额度耗尽（重置要等 12-21 00:00），主通道整段不可用，
// 只剩 kimi-k3 一级、这次又没给出答案 ⇒ 老师点重算直接失败、无路可走。
// 修法（不花钱）：
//   ① 链尾加 SenseNova:deepseek-v4-pro —— 免费，12 道复杂数学题基准 12/12
//      （config/ai.js ANSWER_ENGINE 注释），是实测最强的文本求解模型；
//      它不支持图片输入（400），故标 vision:false，带图题不走它。
//   ② 带图题改走链内全部视觉通道（Bailian → kimi-k3，同 ANSWER_SOLVE_VISION
//      链口径），不再只跑第一级——主通道额度耗尽时带图题不至于整段瘫痪。
//   ③ 配额哨兵已记录 quota-exhausted 的供应商直接跳过（planRecomputeChain），
//      不再每题先撞一次注定失败的调用；哨兵 6h TTL 过期后会自动再探一次。
export const RECOMPUTE_ENGINE_TIMEOUT_MS = 120_000       // 主通道单次超时（难题实测 p90≈122s，45s 会当场掐死多数难题）
export const RECOMPUTE_SLOW_ENGINE_TIMEOUT_MS = 55_000   // 备用通道（kimi-k3 出答案 22–74s，给太短等于没备用）
export const RECOMPUTE_THIRD_ENGINE_TIMEOUT_MS = 90_000  // 第三级 deepseek-v4-pro（推理模型，给足思考时间）
export const RECOMPUTE_VISION_TIMEOUT_MS = Number(process.env.ANSWER_ENGINE_RECOMPUTE_VISION_TIMEOUT_MS) || 150_000
export const RECOMPUTE_CHAIN_BUDGET_MS = 190_000         // 整条链串行总预算（< 端点 DEADLINE 210s）
export const RECOMPUTE_CHAIN = [
  {
    vendor: process.env.ANSWER_ENGINE_RECOMPUTE_VENDOR || 'Bailian',
    model: process.env.ANSWER_ENGINE_RECOMPUTE_MODEL || 'qwen3.8-flash',
    timeoutMs: Number(process.env.ANSWER_ENGINE_RECOMPUTE_TIMEOUT_MS) || RECOMPUTE_ENGINE_TIMEOUT_MS,
    vision: true
  },
  {
    vendor: process.env.ANSWER_ENGINE_RECOMPUTE_FALLBACK_VENDOR || 'SenseNova',
    model: process.env.ANSWER_ENGINE_RECOMPUTE_FALLBACK_MODEL || 'kimi-k3',
    timeoutMs: Number(process.env.ANSWER_ENGINE_RECOMPUTE_FALLBACK_TIMEOUT_MS) || RECOMPUTE_SLOW_ENGINE_TIMEOUT_MS,
    vision: true
  },
  {
    // 第三视觉通道（2026-12-15 两道数轴题截图）：Bailian 月度额度耗尽到 12-21，
    // 带图题实际只剩 kimi-k3 一级，它一失败（429/超时/拒答）整题就没答案。
    // gemini-3.8-flash 是强视觉白名单（配图重定位/OCR 兜底已在用），
    // 只在前两级都失败时才轮到它，不增加正常路径成本。
    vendor: process.env.ANSWER_ENGINE_RECOMPUTE_VISION_FALLBACK_VENDOR || 'HuihuiyunGemini',
    model: process.env.ANSWER_ENGINE_RECOMPUTE_VISION_FALLBACK_MODEL || 'gemini-3.8-flash',
    timeoutMs: Number(process.env.ANSWER_ENGINE_RECOMPUTE_VISION_FALLBACK_TIMEOUT_MS) || RECOMPUTE_SLOW_ENGINE_TIMEOUT_MS,
    vision: true
  },
  {
    vendor: process.env.ANSWER_ENGINE_RECOMPUTE_THIRD_VENDOR || 'SenseNova',
    model: process.env.ANSWER_ENGINE_RECOMPUTE_THIRD_MODEL || 'deepseek-v4-pro',
    timeoutMs: Number(process.env.ANSWER_ENGINE_RECOMPUTE_THIRD_TIMEOUT_MS) || RECOMPUTE_THIRD_ENGINE_TIMEOUT_MS,
    vision: false
  }
]

/**
 * 本次实际要跑的通道：带图题只留视觉通道；配额已耗尽的供应商整段跳过。
 * 全部通道都被跳过时返回空数组，调用方按 engine-unavailable 收口。
 */
export function planRecomputeChain(hasFigure) {
  // ⚠️ 按「供应商+模型」粒度跳过（2026-12-15 整卷未判定）：SenseNova 在链里
  // 有 kimi-k3 与 deepseek-v4-pro 两个模型，旧口径按供应商整段跳过，kimi 一
  // 耗尽就把 deepseek 一起关掉，文字题只剩 gemini 一级。哨兵 detail 带
  // model=xxx 时只跳那个模型；detail 没写模型才整供应商跳过。
  const exhausted = (quotaSnapshot().degraded || [])
    .filter(e => e.kind === 'quota-exhausted')
  const isExhausted = (ch) => exhausted.some(e => {
    if (String(e.supplier || '').toLowerCase() !== String(ch.vendor).toLowerCase()) return false
    const m = /model=([^\s]+)/.exec(String(e.detail || ''))
    return !m || m[1] === ch.model
  })
  return RECOMPUTE_CHAIN.filter(ch => (!hasFigure || ch.vision) && !isExhausted(ch))
}
// 硬闸：deepseek-flash **禁止**出现在重解析/解析补全通道链里（铁律 40）。
// 配错了当场炸出来，绝不静默放行 —— 静默的后果是老师拿到 33% 正确率的答案，
// 还拿它当标准答案去判学生。日志同步报错，方便在服务端一眼看到是谁配错的。
export const RECOMPUTE_BLOCKED_MODELS = ['deepseek-flash']

/**
 * 「AI 重解析」的练习册答案库直查（2026-10-10）。
 *
 * 背景：老师点「AI 重解析」时看到的题是**练习册题**，答案本来就在 worksheet_answers 里
 *   ——只是批改阶段的单元锚定把它漏挂了。此时让 AI 从零解一遍，等于用最慢最贵的路
 *   回答一个数据库里已经写好的问题（实测老师对着「AI 计算中 178s…」转圈 3 分钟）。
 *
 * 口径（三条都必须满足，缺一即返回 null 走引擎链）：
 *   ① 本题所属 task 挂了练习册（tasks.worksheet_id 非空）；
 *   ② 只查该 task 批改阶段**实际锚定到**的单元（tasks.result.sectionMatch.pages），
 *      不重新推断单元 —— 重新推断会把「批改时挂错」变成「重解析时也挂错」，
 *      只是把同一个错误换了个入口；
 *   ③ 该单元答案池里存在本题号（题号 + 小问号）的行。
 *
 * 查不到就返回 null，**绝不**因为"想帮上忙"而放宽到别的单元 —— 错挂比空着更危险。
 *
 * @returns {Promise<{answer:string, unit:string, questionNo:number}|null>}
 */
export async function lookupWorksheetAnswerForRecompute(questionId) {
  const { rows } = await query(
    `SELECT q.id, q.task_id, q.question_number, q.sub_no, q.question_type, q.page_number,
            t.worksheet_id, t.result->'sectionMatch'->'pages' AS pages
       FROM ${TABLES.QUESTIONS} q
       JOIN tasks t ON t.id = q.task_id
      WHERE q.id = $1 AND q.deleted_at IS NULL`,
    [questionId]
  )
  if (rows.length === 0) return null
  const row = rows[0]
  if (!row.worksheet_id) return null
  if (row.question_number == null) return null
  const pages = Array.isArray(row.pages) ? row.pages : []
  if (pages.length === 0) return null

  // ⛔ 2026-12-15：只用本题所在页锚定的单元。旧实现取全部页的单元，
  // 多页多单元时按页序取第一个含本题号的，可能取到别页单元的同号题答案。
  const ownPageUnits = pages
    .filter(p => p && p.matched_unit && row.page_number != null &&
      String(p.page_number ?? '') === String(row.page_number))
    .map(p => p.matched_unit)
  const units = [...new Set(ownPageUnits.length > 0
    ? ownPageUnits
    : pages.map(p => p && p.matched_unit).filter(Boolean))]
  if (units.length === 0) return null

  // ── 复刻 worker.js 的「题号上界闸」────────────────────────────────────
  // sectionMatch 记的是批改当时的锚定结果，可能本身就是错的（那正是本次事故：
  // 第 1 页被错挂到题号只到 15 的 20.2(4)，而这 4 题因此挂空、老师来点重解析）。
  // 直查若照着错单元取答案 = 把同一个错挂原样搬到重解析入口，等于没修。
  // 这里按单元答案池上界过滤：装不下本页最大题号的一律不算候选。
  const { rows: pageRows } = await query(
    `SELECT page_number, MAX(question_number)::int AS max_q
       FROM ${TABLES.QUESTIONS}
      WHERE task_id = $1 AND deleted_at IS NULL AND question_number IS NOT NULL
      GROUP BY page_number`,
    [row.task_id]
  )
  const pageMax = pageRows.map(r => r.max_q).filter(n => Number.isFinite(n))
  if (pageMax.length > 0) {
    const { rows: spanRows } = await query(
      `SELECT u.unit_key, MAX(a.question_no)::int AS max_q
         FROM worksheet_answers a JOIN resource_units u ON u.id = a.unit_id
        WHERE u.resource_id = $1 AND u.unit_key = ANY($2::text[])
        GROUP BY u.unit_key`,
      [row.worksheet_id, units]
    )
    const spanMap = new Map(spanRows.map(s => [s.unit_key, s.max_q]))
    const usable = units.filter(uk => {
      const up = spanMap.get(uk)
      if (up == null) return true          // 池信息缺失时不拦（宁可多查一次）
      return !pageMax.some(mq => mq > up)  // 任一页题号超上界 ⇒ 装不下本页
    })
    if (usable.length === 0) return null
    units.length = 0
    units.push(...usable)
  }

  const { rows: ansRows } = await query(
    `SELECT u.unit_key, a.question_no, a.sub_no, a.answer
       FROM worksheet_answers a
       JOIN resource_units u ON u.id = a.unit_id
      WHERE u.resource_id = $1
        AND a.question_no = $2
        AND u.unit_key = ANY($3::text[])
      ORDER BY array_position($3::text[], u.unit_key)`,
    [row.worksheet_id, row.question_number, units]
  )
  if (ansRows.length === 0) return null

  // 小问号优先精确匹配；本题无小问号时才接受整题行（'' 或 NULL）。
  const wantSub = row.sub_no == null ? '' : String(row.sub_no)
  const exact = ansRows.find(r => (r.sub_no == null ? '' : String(r.sub_no)) === wantSub)
  const picked = exact || (wantSub === '' ? ansRows[0] : null)
  if (!picked) return null
  const answer = String(picked.answer || '').trim()
  if (!answer) return null
  return { answer, unit: picked.unit_key, questionNo: picked.question_no }
}


/**
* 单题重算参考答案并结算 —— /recompute-answer 端点与自动补扫的唯一实现。
*
* @param {string} questionId
* @param {object} [opts]
* @param {boolean} [opts.force=false] 覆盖已有答案（口径同端点 force）
* @param {'pc'|'auto_backfill'} [opts.origin='pc'] 审计来源语义（见文件头）
* @param {(() => boolean)|null} [opts.shouldAbort=null] 返回 true 时在写库前放弃
* （端点用它实现「超时后不能再写库」；补扫传 null）
* @returns {Promise<object>} outcome 结果对象（形态见各 return 处）；
* DB/引擎异常直接抛出，由调用方按各自口径归因（端点区分 db-unavailable）。
*/
export async function recomputeQuestionAnswer(questionId, { force = false, origin = 'pc', shouldAbort = null} = {}) {
const id = questionId
const isBackfill = origin === 'auto_backfill'
const TAG = isBackfill? '自动补扫': 'AI 重解析'
const judgementSource = isBackfill? 'auto_backfill': 'pc_recompute_answer'
const bankJudgementSource = isBackfill? 'auto_backfill_bank': 'pc_recompute_bank'

// is_correct 一并读出（2026-09-23）：原先在写库后又单独 SELECT 一次拿旧值，
// 在 Neon 慢连接下等于多付一次 20s 超时风险。读题时一次拿全。
// geometry_image_url 一并读出（2026-09-24）：带配图题现在会走视觉读图求解（见下方
// 缺图闸后的 hasFigure 分支），无图题仍走纯文字链。先读出配图才能分流。
const { rows} = await query(
`SELECT id, task_id, student_id, student_answer, answer, question_type,
content, parent_stem, options, answer_source, ai_answer, is_correct,
geometry_image_url, answer_exception_reason
FROM ${TABLES.QUESTIONS} WHERE id = $1 AND deleted_at IS NULL`,
[id]
)
if (rows.length === 0) return { outcome: 'not-found'}
const q = rows[0]
const oldIsCorrect = q.is_correct

// 答案非空且未要求 force：拒绝覆盖老师已填的答案，避免误操作。
// ⚠️ 占位串不算答案（2026-12-15 数轴题截图）：answer 里存的是「待人工补充」/
// 缺配图跳过原因这类系统占位时，页面显示为空、重算却报 already-has-answer，
// 老师被一句 force=true 挡在门外。占位一律按无答案处理，直接重算覆盖。
const PLACEHOLDER_ANSWERS = new Set([
  ...PLACEHOLDER_REFERENCE_ANSWERS, MISSING_FIGURE_SKIP_REASON,
])
const existingAnswerText = String(q.answer || '').trim()
const hasRealAnswer = existingAnswerText
  && !PLACEHOLDER_ANSWERS.has(existingAnswerText)
  && !isPlaceholderReference(existingAnswerText)
  && existingAnswerText !== String(q.answer_exception_reason || '').trim()
if (hasRealAnswer && !force) {
return { outcome: 'already-has-answer', existingAnswer: q.answer}
}

// 与 worker.js 批改链路逐字同构：parent_stem + content + options
// （缺其中任一项都会被引擎判为缺条件 → 答案永久空）。
const content = [q.parent_stem, q.content].filter(s => s && String(s).trim()).join('\n')
const options = Array.isArray(q.options)? q.options: []
const fullContent = options.length > 0
? `${content}\n选项：${formatOptionsForPrompt(options)}`
: content

// ── 重解析的准确性口径（2026-09-24 定调）：只走实测合格的强模型，拿不到就失败 ──
// 参考答案必须准确，**不接受弱模型的答案**：
// 弱模型单次采样就是掷骰子（实测同题连出 ±5/±10/±10），而多路投票只是从若干次
// 随机采样里挑多数派 —— 那仍是「抖出来的答案」，不是「算出来的答案」，
// 写成标准答案比留空更危险（老师会照单全收，还会用它去判学生的对错）。
// ⇒ 链内每一级都走 strictPrimary（只打自己那一个通道，**绝不降级**到
// FALLBACK_MODELS / 备用供应商）；上一级没答案才让位给下一级 ——
// 那不是「降级」，链里两个通道都是 9-23 实测合格的强模型（并列 71%）。
//
// 顺带解决 150s 超时：原实现复用批改口径，降级后 3 路投票被 429 信号量压成串行
// （单题 140–230s）必然撞穿兜底。严格模式不降级 ⇒ 不触发投票，等待可控。

// 硬闸：RECOMPUTE_BLOCKED_MODELS（deepseek-flash，模块级共享）检查 ——
// 配错当场炸出来，绝不静默放行（注释见模块级定义处）。
for (const ch of RECOMPUTE_CHAIN) {
if (RECOMPUTE_BLOCKED_MODELS.includes(ch.model)) {
console.error(`[${TAG}] 通道链配置了禁用模型 ${ch.model}，拒绝执行`)
return { outcome: 'blocked-model', model: ch.model}
}
}

let result = null
let finalAnswer = ''
let usedChannel = null
let rejectReason = null
let figureUnusableReason = null

// ── 练习册答案库直查闸（2026-10-10）──────────────────────────────────
// 为什么放在最前面（这是「AI 重解析点了 3 分钟还没完」的直接原因）：
// 老师点「AI 重解析」时看到的题是练习册题，答案本来就在 worksheet_answers 里
// ——只是批改阶段的单元锚定把它漏挂了（题号越界的单元抢走，见 worker.js
// unitQuestionSpan 注释）。这时让 AI 从零解一遍题，是**用最慢最贵的路去回答
// 一个数据库里已经写好的问题**：主通道 120s + 备用 55s 串行 = 最长 175s，
// 实测老师对着转圈等 3 分钟。
// 口径：只在时回查，且只查该 task 批改阶段实际
// 锚定到的单元（tasks.result.sectionMatch），不重新推断单元 —— 重新推断会
// 把「批改时挂错」变成「重解析时也挂错」，只是把同一个错误换个入口。
// 查到即返回，不烧额度、不等待；查不到才走原有引擎链。
// 2026-11-06：答案库直查提前到「参考答案为空」也生效。
// 上面的 already-has-answer 闸已挡掉「答案非空且未 force」(409)，能走到这里的
// 只有两种：force 覆盖、或答案为空。两种都该先查库 —— 尤其答案为空时，
// 库里明明写着官方答案却让 AI 从零解一遍，是最慢最贵的一条路。
// 命中即返回、不烧额度；查不到才走下面的引擎链（后续口径不变）。
if (force || !hasRealAnswer) {
try {
const bankHit = await lookupWorksheetAnswerForRecompute(id)
console.log(`[${TAG}] 答案库直查 q=${String(id).slice(0, 8)} → ${bankHit? `命中 unit="${bankHit.unit}" ans="${String(bankHit.answer).slice(0, 20)}"`: '未命中'}`)
if (bankHit && bankHit.answer) {
const bankAnswer = String(bankHit.answer).trim()
if (bankAnswer) {
const upd = await query(
`UPDATE ${TABLES.QUESTIONS}
SET answer = $1, answer_source = 'worksheet', answer_exception = false,
answer_exception_reason = NULL, confidence = 1.0, updated_at = NOW()
WHERE id = $2 AND deleted_at IS NULL RETURNING id`,
[bankAnswer, id]
)
if (upd.rows.length > 0) {
await query(
`INSERT INTO judgements (question_id, student_id, source, is_correct, content, answer, student_answer, confidence, metadata)
VALUES ($1, $2, $7, NULL, $3, $4, $5, 1.0, $6)`,
[id, q.student_id, q.content, bankAnswer, q.student_answer,
JSON.stringify({ via: 'worksheet_answer_bank', unit: bankHit.unit, questionNo: bankHit.questionNo,...(isBackfill? { backfill: true}: {})}),
bankJudgementSource]
).catch(() => { /* 审计写失败不阻塞主流程 */})
console.log(`[${TAG}] 题目 ${String(id).slice(0, 8)} 命中练习册答案库（unit="${bankHit.unit}" 题号${bankHit.questionNo}），跳过 AI 引擎`)
const judged = judgeAnswer(q.student_answer || '', bankAnswer, q.question_type || 'answer', q.options, { stem: q.content })
// ⛔ 2026-12-15：命中答案库也要走结算（旧实现只写 answer 不回写判定，
// 题永久悬空、补扫被 already-has-answer 挡住）。与引擎路径同口径。
if (q.student_id) {
  try {
    await finalizeRejudgeResult({
      question: { ...q, answer: bankAnswer },
      isCorrect: judged?.isCorrect ?? null,
      oldIsCorrect,
      manualOverride: false,
      ...(isBackfill ? { source: 'auto_backfill' } : {})
    })
  } catch (settleErr) {
    console.error(`[${TAG}] 答案库命中结算失败 q=${id}:`, settleErr.message)
  }
}
return {
outcome: 'answered-bank',
answer: bankAnswer,
isCorrect: judged?.isCorrect?? null,
unit: bankHit.unit,
questionNo: bankHit.questionNo
}
}
}
}
} catch (e) {
// 回查失败绝不阻断：直查只是优化，失败就照常走引擎链。
console.warn(`[${TAG}] 练习册答案库直查失败，降级为引擎求解：${e.message}`)
}
}

// ── 缺配图预判闸（2026-09-24，用户要求：缺图就别解析，别浪费 token 和时间）──────
// 题干明示引图（如图①②③ / 数轴 / 统计图 / 函数图象）而本题**无配图**时：
// 无论纯文字还是视觉链路都无图可读，引擎实测 100% 回「待人工补充」——
// 老师白等 37~150s，还烧掉一次额度。拦在调引擎之前，文案直接给可执行动作
//（补图 / 手填），比"AI 说不会"更早、更省。（注：有配图时不再走此闸，改走下方视觉求解）
if (isFigurePreflightSkipEnabled() && hasFigureReference(q) &&
!(q.geometry_image_url && String(q.geometry_image_url).trim())) {
console.log(`[${TAG}] 题目 ${String(q.id).slice(0, 8)} 缺配图，跳过引擎调用（省额度与等待）`)
return { outcome: 'figure-missing', hasFigure: false}
}

// ── 带配图题：走视觉读图求解（2026-09-24）──────────────────────────────
// 本接口原先是纯文字链路，带图题必然回「待人工补充」。现在把 geometry_image_url
// 交给多模态强模型看图求解。2026-12-10 起带图题走链内全部视觉通道
// （Bailian → kimi-k3），配额耗尽的供应商由 planRecomputeChain 跳过，
// 整条链总时长封顶 RECOMPUTE_CHAIN_BUDGET_MS，避免撞穿 DEADLINE。
const hasFigure =!!(q.geometry_image_url && String(q.geometry_image_url).trim())
const solveChain = planRecomputeChain(hasFigure)

// ── 作图题预判闸（2026-09-25）：答案是一张画在图上的图形、AI 给不出可核对文字参考 ──
// 带配图且为题干明写「保留作图痕迹/不写作法/尺规作图」的作图题 → 跳过视觉、转人工。
// 证明/作文/解答类不拦（模型能写出可参考的解答文本，且判分链路对主观参考本就自动转人工）。
// 复用 ai-declined 错误码：前端已按「终态 / warning」处理，避免误导老师反复重试。
if (hasFigure && isConstructionQuestion(q)) {
console.log(`[${TAG}] 题目 ${String(id).slice(0, 8)} 为作图题，跳过视觉求解，转人工`)
return { outcome: 'construction', hasFigure: true}
}

  const chainStartedAt = Date.now()
  for (let chainIdx = 0; chainIdx < solveChain.length; chainIdx++) {
    const ch = solveChain[chainIdx]
    if (shouldAbort && shouldAbort()) break // 已经超时了，别再烧额度（也别让老师等更久）
    // 整条链总预算封顶，剩余不足 20s 就不再开新一级（撞穿端点 DEADLINE）。
    // ⚠️ 每级必须给后面每一级预留至少 45s（2026-12-15）：旧口径本级可吃满
    // 剩余预算，第一级慢/挂 150s 后兜底通道连开都开不了，链等于只有一级。
    const remainingMs = RECOMPUTE_CHAIN_BUDGET_MS - (Date.now() - chainStartedAt)
    if (remainingMs < 20_000) break
    const reserveMs = 45_000 * (solveChain.length - chainIdx - 1)
    const channelTimeoutMs = Math.max(20_000, Math.min(
      hasFigure ? RECOMPUTE_VISION_TIMEOUT_MS : ch.timeoutMs, remainingMs - reserveMs))
    usedChannel = `${ch.vendor}:${ch.model}`
    const r = await generateAnswerForQuestion(fullContent, 0, hasFigure ? {
      // 带图：把配图 URL 交给 generateAnswerForQuestion 内部下载并走视觉链（单级、不降级）
      imageUrl: q.geometry_image_url,
      visionVendorChain: [{ vendor: ch.vendor, model: ch.model }],
      timeoutMs: channelTimeoutMs,
      maxRetries: 0,
      // ⚠️ 引擎内部「配图下载失败 → 回退纯文字」时，文字分支读的就是下面三个字段。
      //    不传 ⇒ 回退丢掉「严格单通道」纪律，改跑默认引擎全链（kimi-k3 → glm-5.2 →
      //    Bailian → Huihuiyun，每级最长 150s），多级串行必然撞穿 210s 总兜底 ——
      //    2026-10-30 实测 q=32c286f1（数轴配图 433×93 过小被下载闸拒收）老师白等 210s 后 503。
      //    传上 ⇒ 回退后仍只打本通道一个模型，单级 ≤150s，不变量（单级/两级串行 < 总兜底）成立。
      vendorOverride: ch.vendor,
      modelOverride: ch.model,
      strictPrimary: true,
      // 题干明示引图的题，图不可用 ⇒ 引擎内快速失败、不再烧文字链（同缺配图预判闸口径）
      figureRequired: isFigurePreflightSkipEnabled() && hasFigureReference(q),
      choiceOptions: options, questionType: q.question_type
    } : {
      vendorOverride: ch.vendor,
      modelOverride: ch.model,
      strictPrimary: true,
      timeoutMs: channelTimeoutMs,
      choiceOptions: options, questionType: q.question_type,
      // 不做整轮递归重跑（HTTP 层的 429 退避仍保留），否则超时预算被重试吃光。
      maxRetries: 0
    })
    result = r
    // 题干为空是终态：换哪个模型都一样没答案，别再往下试第二级。
    if (r.source === 'empty-input') break
    // 题干跨页截断是终态：换通道同样缺前半条件，别逐级烧额度。
    if (r.source === 'stem-truncated') { rejectReason = r.reason; break }
    if (r.source === 'derivation-missing') { rejectReason = r.reason; continue }
    // 题干明示引图但配图不可用（下载失败/分辨率过小）：换哪个模型都同样无图可读，终态。
    if (r.source === 'figure-unusable') { figureUnusableReason = r.figureError; break }
    // 与 worker.js 同口径：先尝试从 analysis 抽出标准答案，再用归一化兜底。
    const rawAnswer = extractAnswerFromAnalysis(r.answer || '', r.analysis || '', options)
    const normalized = normalizeGeneratedAnswer({ question_type: q.question_type, options }, rawAnswer || '')
    // ⚠️ 必须过 validateAIAnswer（与批改链路同口径，2026-09-24 实测补上这一闸）：
    //   kimi-k3 / qwen3.8-flash 对「无图不可判」的题会诚实返回「待人工补充」——
    //   那是**AI 自述不会**，不是答案。它非空、能轻易穿过 `!answer.trim()` 的检查，
    //   一旦写库就成了「标准答案」，随后拿它判学生：学生写的 -4 对不上「待人工补充」
    //   ⇒ 好端端做对的题被判成错。
    //   「AI 不会」必须体现为「这次没拿到答案」，绝不能当成答案落库。
    const check = normalized && normalized.trim()
      ? validateAIAnswer(normalized, r.analysis || '', { questionType: q.question_type, content: q.content })
      : { isValid: false, reason: '答案为空' }
    if (check.isValid) { finalAnswer = normalized; break }
    rejectReason = check.reason
    console.warn(`[${TAG}] ${usedChannel} 产出无效答案（${check.reason}），让位给下一通道`)
  }

  if (!finalAnswer || !finalAnswer.trim()) {
    // 题干本身就是空的：这不是引擎忙，重算多少次都不会有答案，
    // 明确提示老师去补题干，别让他对着按钮反复点。
    if (result?.source === 'empty-input') {
      return { outcome: 'empty-content' }
    }
    if (result?.source === 'stem-truncated') {
      return { outcome: 'stem-truncated', reason: result.reason }
    }
    // 题干明示引图但配图不可用（引擎内下载失败/分辨率过小的快速失败）：
    // 与「缺配图预判闸」同口径 —— 无图可读的题重试多少次都一样，给可行动文案，别让老师白等。
    if (figureUnusableReason) {
      return { outcome: 'figure-unusable', figureError: figureUnusableReason, hasFigure }
    }
    // 「AI 自己说不会」（待人工补充 / 主观题无唯一答案 / '-'）——
    // 这与「引擎忙/不可用」是两回事：它是**终态**，再点多少次、换哪个模型都一样。
    // 必须说清楚，否则老师会一直重试，而重试只会重复烧额度。
    if (rejectReason === 'AI标记需要人工补充') {
      // 带图题现在已走视觉读图求解（2026-09-24）：若仍回「待人工补充」，说明图不清晰、
      // 条件不足或需人工判读 —— 这是终态，再点多少次都一样，说清楚让老师直接手填。
      return { outcome: 'ai-declined', engine: result?.engine, reason: rejectReason, hasFigure }
    }
    // 严格模式下「没答案」只有一个含义：链上这些实测合格的强模型这次都没给出可信答案。
    // 文案必须说清「不是系统偷懒，是刻意不用不合格的模型顶替」——否则老师会以为系统坏了，
    // 或者以为换个方式就能拿到一个（但不准的）答案。
    return { outcome: 'engine-unavailable', engine: result?.engine, source: result?.source, reason: rejectReason }
  }

  // ⚠️ 超时后不能再写库（2026-09-24）：端点的兜底 timer 只负责「先给老师回一个 503」，
  // 它中断不了已经在途的引擎调用。若引擎在 150s 之后才返回，下面的 UPDATE 仍会执行，
  // 结果是老师看到「重算失败」、库里却悄悄多了一个 AI 答案 —— 老师随后手填或再点一次
  // 都会和这个没人认领的答案打架。响应已经发出去了，此时直接放弃写库。
  if (shouldAbort && shouldAbort()) {
    console.warn(`[${TAG}] 引擎在超时后才返回，放弃写库 q=${id}`)
    return { outcome: 'aborted' }
  }

  // 降级留痕（与批改链路 buildAnswerTrustNotes 同口径）：主模型不可用时答案来自降级
  // 通道，必须让老师知道该自己核一遍，而不是当成标准答案照单全收。
  // 标尺用「本次点名的通道」而不是全局主模型：重解析点名的是 kimi-k3 / qwen3.8-flash，
  // 拿全局主模型（SenseNova:deepseek-flash）当标尺会把一次成功的点名误判成降级。
  // ⚠️ 2026-10-10：「同档通道」（Bailian:qwen3.8-flash 等，见 config/ai.js
  //    ANSWER_ENGINE_TRUSTED）不算降级，不出这条标注 —— 重解析第 1 跳正是它。
  const degraded = isDegradedAnswerEngine(result?.engine, result?.expectedProvider)
  // 与人工改写参考答案同一口径（见 index.js 人工改写处的注释）：
  // 新答案写库后，针对**旧**答案写下的风险标注全部失效，必须清掉或换成新的，
  // 否则重解析成功了，页面仍永久挂着「⚠ 参考答案不可信」，老师会以为没生效。
  const riskReason = degraded
    ? `参考答案由降级通道 ${result.engine} 生成（主模型不可用），建议核对`
    : null

  // 写库：force 模式直接覆盖，非 force 模式只填空（双保险）。
  await query(
    `UPDATE ${TABLES.QUESTIONS}
     SET answer = $1,
         analysis = COALESCE(NULLIF($2, ''), analysis),
         ai_answer = $1,
         answer_exception = FALSE,
         answer_exception_reason = NULL,
         ai_answer_risk_reason = $4,
         updated_at = NOW()
     WHERE id = $3`,
    [finalAnswer, result.analysis || '', id, riskReason]
  )

  // 用新答案重判对错并走结算（错题本/掌握度同步）。
  const { isCorrect } = judgeAnswer(q.student_answer, finalAnswer, q.question_type, q.options, { stem: q.content })
  if (q.student_id) {
    // 结算失败不能吞掉「答案已写库」这个主结果：答案已经算出来并落库了，
    // 错题本/掌握度同步失败只告警，仍把新答案返回给老师（否则老师会以为白跑了）。
    try {
      await finalizeRejudgeResult({
        question: { ...q, answer: finalAnswer, analysis: result.analysis || '' },
        isCorrect,
        oldIsCorrect,
        manualOverride: false,
        // 补扫结算的审计来源标记为 auto_backfill；手动点击不传 ⇒ 沿用默认 pc_rejudge。
        ...(isBackfill ? { source: 'auto_backfill' } : {})
      })
    } catch (settleErr) {
      console.error(`[${TAG}] 结算失败 q=${id}（答案已写库，不影响本次结果）:`, settleErr.message)
    }
  } else {
    await query(
      `UPDATE ${TABLES.QUESTIONS}
       SET is_correct = $1,
           status = CASE
             WHEN status = 'mastered' THEN status
             WHEN $1 IS FALSE THEN 'wrong'
             WHEN status = 'wrong' THEN 'pending'
             ELSE status END,
           updated_at = NOW()
       WHERE id = $2`,
      [isCorrect, id]
    )
  }
  createJudgement({
    questionId: id,
    studentId: q.student_id,
    source: judgementSource,
    isCorrect,
    answer: finalAnswer,
    studentAnswer: q.student_answer,
    metadata: {
      engine: result.engine, source: result.source, questionType: q.question_type,
      ...(isBackfill ? { backfill: true } : {})
    }
  }).catch(e => console.error('[Shadow] judgements写入失败 (recompute core):', e.message))

  return {
    outcome: 'answered',
    answer: finalAnswer,
    analysis: result.analysis || '',
    engine: result.engine,
    degraded,
    isCorrect
  }
}

export default { recomputeQuestionAnswer, lookupWorksheetAnswerForRecompute, RECOMPUTE_CHAIN, RECOMPUTE_BLOCKED_MODELS, RECOMPUTE_VISION_TIMEOUT_MS, RECOMPUTE_CHAIN_BUDGET_MS, planRecomputeChain }
