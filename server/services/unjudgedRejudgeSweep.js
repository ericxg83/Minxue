/**
 * 「有答案未判定」重判清扫（2026-12-16）。
 * 事故：陈昊煜卷第3/9/11/17题学生答案与参考答案都有，却显示 AI未判定。
 * 答案补扫只捞无参考答案的题，这类题永远没人判。本清扫捞 is_correct
 * 为空、双答案齐全、未人工复核的题，用 judgeAnswer 判，结论明确才
 * finalize 结算；判不出（null）留人工，不猜。人工结论不推翻。
 */
import { query, TABLES } from '../config/neon.js'
import { judgeAnswer } from './judgeService.js'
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
    // 此前 health 完全看不见（unjudged scanned=0 假清零）。只计数暴露
    // 给人工，不自动判（参考答案准确底线，exception 题不猜）。
    let blockedException = null
    try {
      const { rows: blocked } = await query(`
        SELECT COUNT(*)::int AS n FROM ${TABLES.QUESTIONS} q
         WHERE q.deleted_at IS NULL AND q.review_status IS NULL
           AND q.is_correct IS NULL
           AND q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
           AND btrim(q.student_answer) <> '未作答'
           AND q.answer IS NOT NULL AND btrim(q.answer) <> ''
           AND btrim(q.answer) NOT IN ('待人工补充', '-')
           AND COALESCE(q.answer_exception, FALSE) = TRUE`)
      blockedException = blocked[0]?.n ?? null
    } catch (e) { console.error(`[${logTag}] blockedException 计数失败:`, e.message) }
    _lastRun = { at: new Date().toISOString(), scanned: rows.length, judged, blockedException }
    if (judged > 0) console.log(`⚖️ [${logTag}] 有答案未判定重判：扫描 ${rows.length}，判定 ${judged}`)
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
