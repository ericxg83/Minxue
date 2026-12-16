/**
 * 「有答案未判定」重判清扫（2026-12-16）。
 * 事故：陈昊煜卷第3/9/11/17题学生答案与参考答案都有，却显示 AI未判定。
 * 答案补扫只捞无参考答案的题，这类题永远没人判。本清扫捞 is_correct
 * 为空、双答案齐全、未人工复核的题，用 judgeAnswer 判，结论明确才
 * finalize 结算；判不出（null）留人工，不猜。人工结论不推翻。
 */
import { query, TABLES } from '../config/neon.js'
import { judgeAnswer, isDecisiveSolutionSetMismatch, UNJUDGED_REASONS } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'

export const UNJUDGED_REJUDGE_LIMIT = 200
export const CANDIDATE_SQL = `
  SELECT q.id, q.student_id, q.task_id, q.content, q.options, q.answer,
         q.student_answer, q.question_type, q.is_correct, q.review_status,
         q.confidence, q.status, q.subject
    FROM ${TABLES.QUESTIONS} q
    JOIN ${TABLES.TASKS} t ON t.id = q.task_id
   WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
     AND q.review_status IS NULL
     AND q.is_correct IS NULL
     AND q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
     AND btrim(q.student_answer) <> '未作答'
     AND q.answer IS NOT NULL AND btrim(q.answer) <> ''
     AND q.answer <> '待人工补充'
     AND COALESCE(q.answer_exception, FALSE) = FALSE
   ORDER BY q.updated_at DESC
   LIMIT $1`

// 2026-12-17：blockedException 实测 29 道原因分布——解答题未能确认一致 24、
// 位置对位 2、逐字相同防补全 1、无原因 2。前一类是「当时判不出」的历史
// 快照：判题规则升级/参考后补后，现行 judgeAnswer 可能已能确凿判定，
// 按 worker 主观题同一道闸自动清（判对放行、判错只认解集确凿不等、
// 置信度 ≥0.8），不留老师逐题点。后三类是刻意转人工的（答案归属存疑、
// 防空题识别补全、原因不明），永不自动判。参考后补类（缺参考/批改未
// 完成）同理：答案已真实在场才进 blocked 池，客观题确凿判定可清。
const SUBJECTIVE_TYPES = new Set(['answer', 'essay', 'proof', 'drawing', 'composition'])
const CLEARABLE_REASONS = new Set([
  UNJUDGED_REASONS.subjective,
  UNJUDGED_REASONS.no_reference_answer,
  UNJUDGED_REASONS.task_unfinished,
])
export function decideBlockedClear({ reason, questionType, confidence, judgment, decisiveMismatch } = {}) {
  if (!CLEARABLE_REASONS.has(String(reason || '').trim())) return null
  if (!(Number(confidence) >= 0.8)) return null
  if (judgment?.isCorrect === true) return true
  if (SUBJECTIVE_TYPES.has(String(questionType || '').toLowerCase())) {
    return decisiveMismatch ? false : null
  }
  return judgment?.isCorrect === false ? false : null
}

// 2026-12-17：blocked 只知道总数还不够——老师能不能在待复核列表里
// 找到这批题，取决于所在卷状态（已确认/已删的卷不在待办里，题就
// 沉底没人点）。只出聚合计数：卷数、按卷状态分布、落在已删/缺失
// 卷上的题数、低置信题数；判对题再分清是卡在刻意转人工原因还是
// 低置信，避免下一轮对着总数猜。
export function summarizeBlocked(rows = []) {
  const byTaskStatus = {}
  const papers = new Set()
  let deletedOrMissingTask = 0
  let lowConfidence = 0
  const judge = { decisiveTrue: 0, decisiveFalse: 0, undecided: 0 }
  const trueBreakdown = { clearableReason: 0, manualReason: 0, lowConfidence: 0 }
  for (const b of rows) {
    if (b.task_id) papers.add(b.task_id)
    const status = b.task_deleted_at ? '(已删卷)' : String(b.task_status || '(无任务)')
    byTaskStatus[status] = (byTaskStatus[status] || 0) + 1
    if (b.task_deleted_at || !b.task_status) deletedOrMissingTask++
    const low = !(Number(b.confidence) >= 0.8)
    if (low) lowConfidence++
    if (b.isCorrect === true) {
      judge.decisiveTrue++
      if (CLEARABLE_REASONS.has(String(b.reason || '').trim())) {
        trueBreakdown.clearableReason++
        if (low) trueBreakdown.lowConfidence++
      } else trueBreakdown.manualReason++
    } else if (b.isCorrect === false) judge.decisiveFalse++
    else judge.undecided++
  }
  return {
    visibility: { papers: papers.size, byTaskStatus, deletedOrMissingTask, lowConfidence },
    judge,
    trueBreakdown,
  }
}

let _running = false
let _lastRun = null
export const getUnjudgedRejudgeDiagnostics = () => _lastRun

export const sweepUnjudgedRejudge = async ({ limit = UNJUDGED_REJUDGE_LIMIT, logTag = 'unjudged_rejudge' } = {}) => {
  if (_running) return { scanned: 0, judged: 0, skippedRun: true }
  _running = true
  try {
    const { rows } = await query(CANDIDATE_SQL, [limit])
    let judged = 0
    for (const q of rows) {
      const judgment = judgeAnswer(String(q.student_answer).trim(), q.answer, q.question_type, q.options)
      if (judgment.isCorrect !== true && judgment.isCorrect !== false) continue
      try {
        await finalizeRejudgeResult({
          question: q, isCorrect: judgment.isCorrect, oldIsCorrect: null,
          source: 'auto_backfill', manualOverride: false, confidence: q.confidence,
        })
        judged++
      } catch (e) {
        console.error(`[${logTag}] 结算失败 q=${String(q.id).slice(0, 8)}:`, e.message)
      }
    }
    // 2026-12-16：exception 标记+真实参考答案+学生已答+未判定这类题，
    // 本清扫因参考可靠性排除、答案补扫因已有答案排除，两边都不判，
    // 此前 health 完全看不见（unjudged scanned=0 假清零）。2026-12-17
    // 按原因分布分流：历史快照类确凿可判的自动清（decideBlockedClear
    // 闸），刻意转人工类只计数暴露，参考答案准确底线不猜。
    let blockedException = null
    let blockedReasons = null
    let blockedJudge = null
    let blockedVisibility = null
    let blockedTrueBreakdown = null
    let blockedCleared = 0
    try {
      const { rows: blockedAll } = await query(`
        SELECT q.id, q.student_id, q.task_id, q.content, q.options, q.answer,
               q.student_answer, q.question_type, q.is_correct, q.review_status,
               q.confidence, q.status, q.subject, q.answer_exception_reason,
               t.status AS task_status, t.deleted_at AS task_deleted_at
          FROM ${TABLES.QUESTIONS} q
          LEFT JOIN ${TABLES.TASKS} t ON t.id = q.task_id
         WHERE q.deleted_at IS NULL AND q.review_status IS NULL
           AND q.is_correct IS NULL
           AND q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
           AND btrim(q.student_answer) <> '未作答'
           AND q.answer IS NOT NULL AND btrim(q.answer) <> ''
           AND btrim(q.answer) NOT IN ('待人工补充', '-')
           AND COALESCE(q.answer_exception, FALSE) = TRUE
         LIMIT 1000`)
      // 先按 decideBlockedClear 的闸清掉确凿可判的（见上方注释），
      // 结算成功后清 exception 标记，避免判完还挂「AI未判定」红条；
      // 清标记带 review_status IS NULL 护栏，人工结论永不被动。
      const blocked = []
      for (const b of blockedAll) {
        const judgment = judgeAnswer(String(b.student_answer).trim(), b.answer, b.question_type, b.options)
        const verdict = decideBlockedClear({
          reason: b.answer_exception_reason,
          questionType: b.question_type,
          confidence: b.confidence,
          judgment,
          decisiveMismatch: isDecisiveSolutionSetMismatch(String(b.student_answer).trim(), b.answer),
        })
        if (verdict === null) { blocked.push(b); continue }
        try {
          await finalizeRejudgeResult({
            question: b, isCorrect: verdict, oldIsCorrect: null,
            source: 'auto_backfill', manualOverride: false, confidence: b.confidence,
          })
          await query(
            `UPDATE ${TABLES.QUESTIONS}
                SET answer_exception = FALSE, answer_exception_reason = NULL, updated_at = NOW()
              WHERE id = $1 AND review_status IS NULL`,
            [b.id])
          blockedCleared++
        } catch (e) {
          console.error(`[${logTag}] blocked 清扫结算失败 q=${String(b.id).slice(0, 8)}:`, e.message)
          blocked.push(b)
        }
      }
      blockedException = blocked.length
      // 2026-12-17：只暴露聚合计数（原因分布 + 现行 judgeAnswer 可判性），
      // 不下发任何学生/参考答案内容。exception 原因有的是「当时判不出」
      // 的历史快照（参考后补、判题规则已升级），有的是必须人工的
      // （低置信/防空题补全/位置对位/参考不匹配）；没有分布就分不清
      // 哪些能安全自动清、哪些必须留人工，积压只能干等老师逐题点。
      const reasonCounts = new Map()
      const summaryRows = []
      for (const b of blocked) {
        const reason = String(b.answer_exception_reason || '(无原因)').trim().slice(0, 60) || '(无原因)'
        reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1)
        const j = judgeAnswer(String(b.student_answer).trim(), b.answer, b.question_type, b.options)
        summaryRows.push({
          task_id: b.task_id, task_status: b.task_status, task_deleted_at: b.task_deleted_at,
          confidence: b.confidence, reason: b.answer_exception_reason, isCorrect: j.isCorrect,
        })
      }
      const summary = summarizeBlocked(summaryRows)
      blockedJudge = summary.judge
      blockedVisibility = summary.visibility
      blockedTrueBreakdown = summary.trueBreakdown
      blockedReasons = [...reasonCounts.entries()]
        .map(([reason, n]) => ({ reason, n }))
        .sort((a, b) => b.n - a.n)
        .slice(0, 15)
    } catch (e) { console.error(`[${logTag}] blockedException 计数失败:`, e.message) }
    _lastRun = { at: new Date().toISOString(), scanned: rows.length, judged, blockedException, blockedCleared, blockedReasons, blockedJudge, blockedVisibility, blockedTrueBreakdown }
    if (judged > 0 || blockedCleared > 0) console.log(`⚖️ [${logTag}] 有答案未判定重判：扫描 ${rows.length}，判定 ${judged}，blocked 清扫 ${blockedCleared}，剩余 blocked ${blockedException}`)
    return { scanned: rows.length, judged }
  } finally { _running = false }
}

export function scheduleUnjudgedRejudgeSweep() {
  const run = async (trigger) => {
    try { await sweepUnjudgedRejudge({ logTag: `unjudged_rejudge:${trigger}` }) }
    catch (e) { console.error(`[unjudged_rejudge] (${trigger}) 异常:`, e.message) }
  }
  setTimeout(() => run('startup'), 25_000).unref?.()
  setInterval(() => run('interval'), 5 * 60_000).unref?.()
  console.log('⚖️ 有答案未判定重判清扫：已排程（启动后 25s 首扫，之后每 5min）')
}
export default { sweepUnjudgedRejudge, scheduleUnjudgedRejudgeSweep, CANDIDATE_SQL }
