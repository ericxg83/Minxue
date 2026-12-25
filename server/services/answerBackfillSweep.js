/**
 * 「参考答案自动补扫」（2026-12-10）—— 治「任务已完成、个别题永久卡在 AI 未判定」。
 *
 * 事故形态：批改 Step 7 的 generateMissingAnswers 为无参考答案的题逐题生成，
 * 单题失败（限流 / 超时 / 通道降级，如 2026-12-09 晚百炼通道降级）只记
 * answer_exception 就随任务一起结束；pendingTaskRecovery 只恢复整任务失败，
 * 不恢复「已完成任务里未判定的题」⇒ 这些题永远停在「参考答案为空 / AI 未判定」，
 * 只能等老师在复核页逐题点「重新解析」——而点一次就能算出来，缺的只是自动重试。
 *
 * 本清扫周期性捞出这类题，逐题走 recomputeAnswerCore#recomputeQuestionAnswer
 * （与手动「重新解析」**同一实现**：答案库直查 → 预判闸 → 严格通道链 → 写库 →
 * finalizeRejudgeResult 结算 → judgements 审计），补扫成功后的题目状态与手动
 * 点击完全一致；审计来源标记 origin='auto_backfill'（judgements.source=
 * auto_backfill / auto_backfill_bank、metadata.backfill=true），与人工点击可区分。
 *
 * 2026-12-15 整卷未判定截图：陈昊煜一整张 23 题全未判定，旧口径每轮只补
 * 10 题、10 分钟一轮、按 updated_at 升序排在老存量后面，整卷要等半小时以上。
 * 改：整卷未判定多的任务优先、单轮 25 题、5 分钟一轮、启动 30s 首扫，
 * 且任务完成时 worker 立即踢一轮（见 worker processTask 收尾动态 import）。
 *
 * 安全边界（不挤占正常批改、不烧配额）：
 *   · 全局配额熔断与 pendingTaskRecovery 共用同一判据（checkVisionQuotaExhausted），
 *     熔断时整轮跳过；
 *   · 串行处理（并发 1）：结算本身是逐题事务，且严格通道链是付费/限流敏感资源，
 *     不与批改高峰抢额度；单轮上限默认 10 题 + 单轮时间预算 6 分钟；
 *   · 每题跨轮最多尝试 MAX_BACKFILL_ATTEMPTS=3 次、轮间冷却 BACKFILL_COOLDOWN_MS，
 *     计数落 question_backfill_attempts 表（DB 为准，服务重启后接着算，
 *     不靠内存——RECOMPUTE_JOBS 那种进程内表重启即清，不适合做重试预算）；
 *     ⚠️ 只有「题目自身终态」才消耗尝试预算（countsTowardBackfillBudget）：
 *     引擎不可用/配额耗尽/异常这类基础设施失败不计数（只更新冷却时间）——
 *     2026-12-10 Bailian 月度额度耗尽期间，陆晨曦 6AU6 的 6 道题被补扫试满
 *     3 次全因引擎不可用失败、用尽预算出池，额度恢复后也不会再被捞，等于
 *     把一次供应商故障变成了永久未判定。
 *   · 终态题（作图 / AI 明确 decline / 缺图）由核心的预判闸在烧引擎前拦下，
 *     尝试计数照样递增，3 次后自动出池，留给老师人工处理，不会无限重试。
 *   · 缺图题（reason=缺图闸文案且仍无配图）在 SQL 层先排除：等配图补裁/重定位
 *     清扫把图补上后（geometry_image_url 非空）才重新入池，不占名额空转。
 */
import { query, TABLES } from '../config/neon.js'
import { recomputeQuestionAnswer } from './recomputeAnswerCore.js'
import { MISSING_FIGURE_SKIP_REASON } from '../utils/figureRequirementGuard.js'
import { placeholderReferenceSql } from './judgeService.js'
import { STEM_TRUNCATED_REASON } from '../utils/stemCompleteness.js'

/** 每题跨扫描周期的最大自动尝试次数（用尽后出池，留人工） */
export const MAX_BACKFILL_ATTEMPTS = 3
/** 同一题两次自动尝试之间的最小间隔（与扫描间隔同量级，给限流/降级留恢复窗口） */
export const BACKFILL_COOLDOWN_MS = 2 * 60 * 1000
/** 单轮处理上限默认值（可被 env ANSWER_BACKFILL_SWEEP_LIMIT 覆盖） */
export const BACKFILL_ROUND_LIMIT = 25
/** 单轮时间预算：到点不再开启新题（在途的跑完），防一轮拖过整个扫描间隔 */
export const BACKFILL_ROUND_BUDGET_MS = 10 * 60 * 1000
/** 候选池一次捞取量（JS 侧再按尝试预算/冷却/单轮上限精选，策略只有一处） */
const POOL_LIMIT = 80

// 占位口径与 judgeService.isPlaceholderReference 同一实现（2026-12-17 变体/元话语补齐）
const PLACEHOLDER_SQL = placeholderReferenceSql('q.answer', { includeSubjective: false })

/**
 * 候选池 SQL：只管 DB 侧硬条件（任务已完成 / 未判定 / 无可用答案 / 未删除 /
 * 缺图未补先行排除）；尝试预算、冷却、单轮上限由 selectBackfillBatch 在 JS 侧
 * 统一裁决 —— 策略只写一处，SQL 不复制一份（防漂移，与 AUTO_RETRY_ILIKE 同理）。
 * 「无可用答案」= answer 为空、或占位串「待人工补充」/「-」/「不确定」/「无法确定」/「无法判断」（2026-12-17 补：'-' 与后三串此前既不入补扫池、又会被重判清扫反复捞却判不出，与 judgeService.isPlaceholderReference 同口径）、或 answer_exception=true
 * （与 worker 批改链路对占位答案的口径一致；主观题占位「此为主观题…」是终态，不捞）。
 */
export const CANDIDATE_SQL = `
  SELECT q.id, q.updated_at, a.attempts, a.last_attempt_at
    FROM ${TABLES.QUESTIONS} q
    JOIN ${TABLES.TASKS} t ON t.id = q.task_id
    LEFT JOIN question_backfill_attempts a ON a.question_id = q.id
   WHERE q.deleted_at IS NULL
     AND q.review_status IS NULL
     AND t.deleted_at IS NULL
     AND t.status IN ('done', 'failed')
     AND q.is_correct IS NULL
     AND (
       q.answer IS NULL OR btrim(q.answer) = '' OR ${PLACEHOLDER_SQL}
       OR q.answer_exception = TRUE
     )
     -- 2026-12-16：exception 标记但 answer 已是真实文本的题，核心必回
     -- already-has-answer 且不消耗预算，补扫每轮无限重捞（health 实测
     -- scanned=2 全 already-has-answer）。真实答案在场即非补扫职责，
     -- 与 recomputeAnswerCore 的 hasRealAnswer 口径对齐排除；这类题
     -- 未判定由 unjudgedRejudge 的 blockedException 计数暴露给人工。
     AND NOT (
       q.answer IS NOT NULL AND btrim(q.answer) <> ''
       AND NOT ${PLACEHOLDER_SQL}
       AND btrim(q.answer) IS DISTINCT FROM btrim(COALESCE(q.answer_exception_reason, ''))
     )
     AND NOT (q.answer_exception = TRUE AND q.answer_exception_reason = $1::text AND q.geometry_image_url IS NULL)
     -- 2026-12-24 20:00 轮实测：题干跨页截断题（exception 原因已明示）
     -- 进补扫池后核心恒回 stem-truncated 且不消耗尝试预算，每 5 分钟
     -- 无限重扫（health 实测池里 5 道全是它）。与缺图等待同口径先排除：
     -- 等题干清扫找回完整题干并清 exception 后自动回池，不烧预算。
     AND NOT (q.answer_exception = TRUE AND q.answer_exception_reason LIKE $3::text || '%')
     AND (a.attempts IS NULL OR a.attempts < ${MAX_BACKFILL_ATTEMPTS})
   ORDER BY (SELECT COUNT(*) FROM ${TABLES.QUESTIONS} q2
              WHERE q2.task_id = q.task_id AND q2.deleted_at IS NULL
                AND q2.is_correct IS NULL) DESC,
            q.updated_at DESC
   LIMIT $2`

/**
 * 出池积压计数（2026-12-17）：尝试耗尽（终态 3 次）与缺图等待的题被
 * 候选 SQL 排除，health scanned=0 看起来像清零，实际是留人工的积压
 * 没人看见（同 blockedException 假清零形态）。口径与 CANDIDATE_SQL
 * 同基底，只把两条排除改成计数；只出聚合数，不下发题目内容。
 */
export const BACKLOG_SQL = `
  SELECT
    COUNT(*) FILTER (WHERE a.attempts >= ${MAX_BACKFILL_ATTEMPTS})::int AS exhausted,
    COUNT(*) FILTER (WHERE q.answer_exception = TRUE
                       AND q.answer_exception_reason = $1::text
                       AND q.geometry_image_url IS NULL)::int AS missing_figure_waiting,
    COUNT(*) FILTER (WHERE q.answer_exception = TRUE
                       AND q.answer_exception_reason LIKE $2::text || '%')::int AS stem_truncated_waiting
    FROM ${TABLES.QUESTIONS} q
    JOIN ${TABLES.TASKS} t ON t.id = q.task_id
    LEFT JOIN question_backfill_attempts a ON a.question_id = q.id
   WHERE q.deleted_at IS NULL
     AND q.review_status IS NULL
     AND t.deleted_at IS NULL
     AND t.status IN ('done', 'failed')
     AND q.is_correct IS NULL
     AND (
       q.answer IS NULL OR btrim(q.answer) = '' OR ${PLACEHOLDER_SQL}
       OR q.answer_exception = TRUE
     )
     AND NOT (
       q.answer IS NOT NULL AND btrim(q.answer) <> ''
       AND NOT ${PLACEHOLDER_SQL}
       AND btrim(q.answer) IS DISTINCT FROM btrim(COALESCE(q.answer_exception_reason, ''))
     )`

/**
 * 哪些 outcome 消耗尝试预算：只有题目自身终态（AI 明确 decline / 缺图 /
 * 作图 / 题干为空 / 配图不可用）——这类题重试多少次都一样，3 次后出池留人工。
 * 基础设施失败（engine-unavailable 含配额耗尽、error、aborted、blocked-model）
 * 不计数：故障恢复后题目必须能重新入池，只受 10 分钟冷却约束防 hammering。
 */
export const countsTowardBackfillBudget = (outcome) =>
  // already-has-answer：候选 SQL 已排除真实答案在场，此为竞态兜底，
  // 否则不消耗预算会每轮无限重捞同一题（2026-12-16 health 实测）。
  ['ai-declined', 'figure-missing', 'construction', 'empty-content', 'figure-unusable', 'already-has-answer']
    .includes(String(outcome || ''))

/**
 * 纯函数：从候选池里选出本轮要处理的题（尝试预算 + 冷却 + 单轮上限）。
 * @param {Array<{id:string, attempts?:number, last_attempt_at?:string|Date}>} rows
 * @param {{limit?:number, now?:number, maxAttempts?:number, cooldownMs?:number}} [opts]
 */
export const selectBackfillBatch = (rows, {
  limit = BACKFILL_ROUND_LIMIT,
  now = Date.now(),
  maxAttempts = MAX_BACKFILL_ATTEMPTS,
  cooldownMs = BACKFILL_COOLDOWN_MS
} = {}) => {
  const list = Array.isArray(rows) ? rows : []
  return list.filter(r => {
    if ((Number(r?.attempts) || 0) >= maxAttempts) return false
    if (r?.last_attempt_at) {
      const last = new Date(r.last_attempt_at).getTime()
      if (Number.isFinite(last) && now - last < cooldownMs) return false
    }
    return true
  }).slice(0, Math.max(0, limit))
}

// 尝试计数表：补扫专用记账（新增表，不动任何既有表结构）。
// 惰性建表（IF NOT EXISTS 幂等），进程内只跑一次；失败清缓存下轮重试。
let _tableReady = null
const ensureAttemptsTable = () => {
  if (!_tableReady) {
    _tableReady = query(
      `CREATE TABLE IF NOT EXISTS question_backfill_attempts (
         question_id UUID PRIMARY KEY,
         attempts INTEGER NOT NULL DEFAULT 0,
         last_attempt_at TIMESTAMP WITH TIME ZONE,
         last_outcome TEXT,
         updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
       )`
    ).then(async () => {
      // 存量修复（2026-12-10）：旧口径把基础设施失败也计入尝试预算，
      // 额度耗尽期间试满 3 次的题已被踢出池。把「最后一次是基础设施失败
      // 且预算已用尽」的题预算清零重新入池。新口径下这类失败不再计数，
      // 本 UPDATE 重跑是 no-op（attempts 本就是 0 或 last_outcome 已变）。
      await query(
        `UPDATE question_backfill_attempts
            SET attempts = 0, updated_at = NOW()
          WHERE attempts >= $1
            AND last_outcome IN ('engine-unavailable', 'error', 'aborted', 'blocked-model')`,
        [MAX_BACKFILL_ATTEMPTS]
      )
      return true
    }).catch(e => { _tableReady = null; throw e })
  }
  return _tableReady
}

const recordAttempt = async (questionId, outcome) => {
  try {
    // 只有题目自身终态消耗预算；基础设施失败只刷新冷却时间（见 countsTowardBackfillBudget）
    const inc = countsTowardBackfillBudget(outcome) ? 1 : 0
    await query(
      `INSERT INTO question_backfill_attempts (question_id, attempts, last_attempt_at, last_outcome, updated_at)
       VALUES ($1, $3, NOW(), $2, NOW())
       ON CONFLICT (question_id) DO UPDATE
         SET attempts = question_backfill_attempts.attempts + $3,
             last_attempt_at = NOW(),
             last_outcome = $2,
             updated_at = NOW()`,
      [questionId, String(outcome || '').slice(0, 120), inc]
    )
  } catch (e) {
    // 记账失败不阻断补扫本身（下一轮可能重复尝试同一题，核心写库有 already-has-answer 闸兜底）
    console.error(`[答案补扫] 尝试记账失败 q=${String(questionId).slice(0, 8)}:`, e.message)
  }
}

/**
 * 任务状态对账（2026-12-16 陈昊煜整卷）：整任务因配额 failed 后，题目已被
 * 补扫逐题补出答案/判定，任务行却仍挂 failed+quota-wait，界面显示「等待
 * AI 服务恢复」像没批完，恢复扫描还会整卷重跑 OCR。题目已齐且没有
 * 「无答案未判定」候选时，任务即已完成（剩人工复核题走 review 队列），
 * 对账为 done 并清 last_error。
 */
export const RECONCILE_FAILED_TASKS_SQL = `
  UPDATE ${TABLES.TASKS} t
     SET status = 'done', last_error = NULL, updated_at = NOW()
   WHERE t.status = 'failed' AND t.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM ${TABLES.QUESTIONS} q
                  WHERE q.task_id = t.id AND q.deleted_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM ${TABLES.QUESTIONS} q
                      WHERE q.task_id = t.id AND q.deleted_at IS NULL
                        AND q.review_status IS NULL
                        AND q.is_correct IS NULL
                        AND (q.answer IS NULL OR btrim(q.answer) = ''
                             OR ${PLACEHOLDER_SQL} OR q.answer_exception = TRUE)
                        AND NOT (
                          q.answer IS NOT NULL AND btrim(q.answer) <> ''
                          AND NOT ${PLACEHOLDER_SQL}
                          AND btrim(q.answer) IS DISTINCT FROM btrim(COALESCE(q.answer_exception_reason, ''))
                        )
                        AND NOT (q.answer_exception = TRUE
                                 AND q.answer_exception_reason = $1::text
                                 AND q.geometry_image_url IS NULL)
                        AND NOT (q.answer_exception = TRUE
                                 AND q.answer_exception_reason LIKE $2::text || '%'))
  RETURNING t.id`
export async function reconcileFailedTasks() {
  try {
    const { rows } = await query(RECONCILE_FAILED_TASKS_SQL, [MISSING_FIGURE_SKIP_REASON, STEM_TRUNCATED_REASON])
    if (rows.length) console.log(`  🔁 [答案补扫] 任务状态对账：${rows.length} 个 failed 任务题目已齐，转 done`)
    return rows.length
  } catch (e) {
    console.error('[答案补扫] 任务状态对账失败:', e.message)
    return 0
  }
}

let _running = false
// 自检诊断（2026-12-15）：最近一轮补扫结果，供 /api/health 暴露——
// 整卷未判定到底是没扫到、被挡住还是引擎全失败，外部一次 curl 就能看清。
let _lastRun = null
let _progress = null
export const getAnswerBackfillDiagnostics = () => ({ running: _running, progress: _progress, lastRun: _lastRun })
/**
 * 跑一轮自动补扫。
 * @param {{limit?:number, logTag?:string}} [opts]
 * @returns {Promise<{scanned:number, attempted:number, answered:number, outcomes:object, skippedRun?:boolean, quotaBlocked?:boolean}>}
 */
export const sweepAnswerBackfill = async ({ limit = BACKFILL_ROUND_LIMIT, logTag = 'answer_backfill_sweep' } = {}) => {
  if (_running) return { scanned: 0, attempted: 0, answered: 0, outcomes: {}, skippedRun: true }
  _running = true
  const startedAt = Date.now()
  try {
    // ⚠️ 不再用全局视觉熔断整轮跳过（2026-12-15 整卷未判定）：熔断判据是
    // 「近 5 分钟有任务因配额失败」，批改高峰期它几乎常亮，文字题明明能走
    // deepseek/gemini 却被整轮挡住。配额跳过已由 planRecomputeChain 按
    // 供应商+模型粒度处理，基础设施失败不消耗尝试预算，熔断纯属误伤。
    await ensureAttemptsTable()
    const { rows } = await query(CANDIDATE_SQL, [MISSING_FIGURE_SKIP_REASON, POOL_LIMIT, STEM_TRUNCATED_REASON])
    const batch = selectBackfillBatch(rows, { limit })
    let answered = 0
    let attempted = 0
    const outcomes = {}
    // 失败明细进诊断（2026-12-24 00:00 轮：池里 1 道每轮 engine-unavailable
    // 试约 35 秒，health 只给 outcome 计数、看不出哪道/为什么，无法据实修）。
    // 只记题号前缀+outcome+引擎/原因截断，不下发题目与答案内容。
    const failures = []
    // 并发 3（2026-12-15 整卷未判定）：串行逐题时整卷 23 题要跑十几分钟，
    // 老师刷新看不到任何变化。全局 AI 并发闸仍在底层限流，这里开 3 路
    // 只是让慢通道等待重叠，不会把额度打爆。每题完成即更新自检进度。
    _progress = { trigger: logTag, scanned: rows.length, batch: batch.length, attempted: 0, answered: 0, outcomes: {} }
    let cursor = 0
    const runOne = async () => {
      while (cursor < batch.length) {
        if (attempted > 0 && Date.now() - startedAt > BACKFILL_ROUND_BUDGET_MS) return
        const row = batch[cursor++]
        attempted++
        let outcome
        try {
          const r = await recomputeQuestionAnswer(row.id, { origin: 'auto_backfill' })
          outcome = r.outcome
          if (outcome === 'answered' || outcome === 'answered-bank') answered++
          else if (failures.length < 10) failures.push({
            q: String(row.id).slice(0, 8), outcome,
            engine: r.engine || r.source || r.model || null,
            reason: String(r.reason || r.figureError || '').slice(0, 160) || null,
          })
        } catch (e) {
          outcome = 'error'
          if (failures.length < 10) failures.push({
            q: String(row.id).slice(0, 8), outcome, engine: null,
            reason: String(e?.message || e).slice(0, 160),
          })
          console.error(`  ❌ [${logTag}] 补扫单题异常 q=${String(row.id).slice(0, 8)}:`, e.message)
        }
        outcomes[outcome] = (outcomes[outcome] || 0) + 1
        _progress = { trigger: logTag, scanned: rows.length, batch: batch.length, attempted, answered, outcomes: { ...outcomes } }
        await recordAttempt(row.id, outcome)
      }
    }
    await Promise.all([runOne(), runOne(), runOne()])
    const reconciled = await reconcileFailedTasks()
    let backlog = null
    try {
      const { rows: backlogRows } = await query(BACKLOG_SQL, [MISSING_FIGURE_SKIP_REASON, STEM_TRUNCATED_REASON])
      backlog = {
        exhausted: Number(backlogRows[0]?.exhausted) || 0,
        missingFigureWaiting: Number(backlogRows[0]?.missing_figure_waiting) || 0,
        stemTruncatedWaiting: Number(backlogRows[0]?.stem_truncated_waiting) || 0,
      }
    } catch (e) { console.error(`[${logTag}] 出池积压计数失败:`, e.message) }
    // 缺图等待题不在补扫候选池（等配图补上才入池），此前只能等配图重定位
    // 24h 周期，今晚新卷缺图题最长等一天才自动判定（2026-12-18 20:00 轮
    // 实测 missingFigureWaiting=2）。发现即踢补图清扫（其内部 30min 节流 +
    // 每题冷却/预算），补上图后下一轮补扫（5min）自动判定。动态 import 防环。
    let relocateKick = null
    if ((backlog?.missingFigureWaiting || 0) > 0) {
      try {
        const m = await import('./figureRelocateSweep.js')
        relocateKick = m.kickFigureRelocateForMissingFigure({ logTag: `missing_figure_kick:${logTag}` })
      } catch (e) { console.error(`[${logTag}] 踢配图重定位失败:`, e.message) }
    }
    _progress = null
    if (attempted > 0 || rows.length > 0) {
      console.log(`  🔁 [${logTag}] 答案自动补扫：候选池 ${rows.length}，本轮处理 ${attempted}，补出答案 ${answered}，结果分布 ${JSON.stringify(outcomes)}`)
    }
    _lastRun = {
      at: new Date().toISOString(), trigger: logTag,
      scanned: rows.length, attempted, answered, outcomes, failures, reconciled, backlog, relocateKick,
      durationMs: Date.now() - startedAt,
    }
    return { scanned: rows.length, attempted, answered, outcomes, failures }
  } catch (e) {
    _lastRun = { at: new Date().toISOString(), trigger: logTag, error: String(e?.message || e).slice(0, 200) }
    throw e
  } finally {
    _running = false
  }
}

/**
 * 排程：启动后 3 分钟首扫，之后每 N 分钟一轮（默认 10，env 可调，钳制 5–60）。
 * 开关 ANSWER_BACKFILL_SWEEP_ENABLED=false/0/off 可关停。
 * 单轮上限 env ANSWER_BACKFILL_SWEEP_LIMIT（默认 10，钳制 1–20）。
 */
export function scheduleAnswerBackfillSweep() {
  if (/^(0|false|off)$/i.test(String(process.env.ANSWER_BACKFILL_SWEEP_ENABLED || ''))) {
    console.log('🔁 参考答案自动补扫：已通过 ANSWER_BACKFILL_SWEEP_ENABLED 关闭')
    return
  }
  const minutes = Math.min(60, Math.max(5, Number(process.env.ANSWER_BACKFILL_SWEEP_INTERVAL_MINUTES) || 5))
  const limit = Math.min(30, Math.max(1, Number(process.env.ANSWER_BACKFILL_SWEEP_LIMIT) || BACKFILL_ROUND_LIMIT))
  ensureAttemptsTable().catch(e => console.error('[答案补扫] 记账表初始化失败（首轮会重试）:', e.message))
  const run = async (trigger) => {
    try { await sweepAnswerBackfill({ limit, logTag: `answer_backfill_sweep:${trigger}` }) }
    catch (e) { console.error(`[答案补扫] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 30_000).unref?.()
  setInterval(() => run('interval'), minutes * 60_000).unref?.()
  console.log(`🔁 参考答案自动补扫：已排程（启动后 3min 首扫，之后每 ${minutes}min，上限 ${limit} 题/轮，每题最多 ${MAX_BACKFILL_ATTEMPTS} 次）`)
}

export default { sweepAnswerBackfill, scheduleAnswerBackfillSweep, selectBackfillBatch, CANDIDATE_SQL, MAX_BACKFILL_ATTEMPTS, BACKFILL_COOLDOWN_MS }
