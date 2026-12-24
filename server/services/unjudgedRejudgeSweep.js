/**
 * 「有答案未判定」重判清扫（2026-12-16）。
 * 事故：陈昊煜卷第3/9/11/17题学生答案与参考答案都有，却显示 AI未判定。
 * 答案补扫只捞无参考答案的题，这类题永远没人判。本清扫捞 is_correct
 * 为空、双答案齐全、未人工复核的题，用 judgeAnswer 判，结论明确才
 * finalize 结算；判不出（null）留人工，不猜。人工结论不推翻。
 */
import { query, TABLES } from '../config/neon.js'
import { judgeAnswer, normalizeMathScripts, isDecisiveSolutionSetMismatch, detectUnverifiableReference, isPlaceholderReference, placeholderReferenceSql, isOpenEndedStem, OPEN_ENDED_STEM_PATTERN, isProofStem, PROOF_STEM_PATTERN, UNJUDGED_REASONS } from './judgeService.js'
import { finalizeRejudgeResult } from './gradingFinalizer.js'
import {
  AI_SUBJECTIVE_JUDGE_ENABLED, isSubjectiveArbitrationCandidate,
  aiJudgeSubjectiveEquivalence,
} from './aiJudgeService.js'

// 主观题等价仲裁试行（2026-12-19 20:46 拍板）：每轮清扫最多送裁 3 道、
// 同题 24 小时内不重复送（防每 5 分钟连环打模型）；只判对不判错。
const SUBJECTIVE_ARBITRATION_PER_SWEEP = 3
const _arbitrationAttemptedAt = new Map()

// 2026-12-22 02:00 轮实测：同一次开机内靠内存冷却能轮到下一批，但免费
// 后端闲置即睡、醒来冷却记录清零，每次开机都从候选头 3 道重试，排在
// 后面的候选长期轮不到、还白打模型。选批改为按时间槽（5 分钟一槽，与
// 清扫间隔同长）确定性轮转：重启后落在哪个槽就从哪一批开始，连续槽
// 覆盖全部候选；内存冷却仍防同一次开机内重复送。纯函数便于单测。
// 2026-12-23 04:00 轮实测补洞：纯 slot*perSweep 的周期是
// 候选数/perSweep 个槽，候选 24 道时周期 40 分钟，整点每 2 小时开机
// （00:00/02:00/04:00 三轮 health 实锤）必然落回同一批头 3 道，其余
// 21 道在这种醒法下永远轮不到。起点再叠每小时 +1、每天 +5 的漂移，
// 打破 1 小时/2 小时/24 小时整倍数醒法与轮转周期的共振；同一次开机内
// 仍靠冷却顺延保证逐批覆盖全部候选。
export function selectArbitrationBatch(eligibleIds = [], attemptedAt = new Map(), now = Date.now(), perSweep = SUBJECTIVE_ARBITRATION_PER_SWEEP) {
  const ids = [...eligibleIds].sort()
  if (!ids.length) return { selected: [], cooldownSkipped: 0 }
  const slot = Math.floor(now / (5 * 60_000))
  const start = (slot * perSweep + Math.floor(slot / 12) + Math.floor(slot / 288) * 5) % ids.length
  const rotated = [...ids.slice(start), ...ids.slice(0, start)]
  const selected = []
  let cooldownSkipped = 0
  for (const id of rotated) {
    if (attemptedAt.has(id) && now - attemptedAt.get(id) <= 24 * 3600_000) { cooldownSkipped++; continue }
    if (selected.length < perSweep) selected.push(id)
  }
  return { selected, cooldownSkipped }
}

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
     -- 2026-12-17：占位串不是参考答案，拿它判题会误判（实测 judgeAnswer
     -- 学生 x=2 对 '-' 判错、学生 '-' 对 '-' 判对）。与 recomputeAnswerCore
     -- PLACEHOLDER_ANSWERS 同口径排除；这类题归答案补扫补参考，不自动判。
     AND NOT ${placeholderReferenceSql('q.answer')}
     -- 2026-12-17：无法自动比对的参考（略/见解析/答案不唯一/证明过程等，
     -- judgeService.detectUnverifiableReference 同口径）judgeAnswer 恒判不出，
     -- 入池只会每轮反复捞、占 LIMIT 饿死真候选，且 coverage 冒充
     -- autoJudgeCandidate。排除后由 coverage.unverifiableRef 计数暴露转人工。
     AND q.answer !~ '(过程|证明|解答|步骤|作图|画图|推导|说明|计算)略'
     AND q.answer !~ '^\\s*略\\s*[。.；;]?\\s*$'
     AND q.answer !~ '见(解析|答案|课本|详解|教材|上文|下文)'
     AND q.answer !~ '不唯一'
     AND q.answer !~ '(^|[；;，,])\\s*证明[:：]'
     AND q.answer !~ '[（(]\\s*(即|也就是|也就是说)\\s*[一-龥A-Za-z]'
     AND q.answer !~ '^\\s*(线段)?\\s*[A-Za-z]{1,3}\\s*是\\s*线段'
     AND btrim(q.answer) IS DISTINCT FROM btrim(COALESCE(q.answer_exception_reason, ''))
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
  // 2026-12-17 用户拍板放宽逐字相同闸：置信度≥0.9 自动判对
  // （decideBlockedClear 已有 confidence≥0.8 闸，这里再抬到 0.9）。
  UNJUDGED_REASONS.exact_match_suspect,
])
export function decideBlockedClear({ reason, questionType, confidence, judgment, decisiveMismatch } = {}) {
  if (!CLEARABLE_REASONS.has(String(reason || '').trim())) return null
  const confFloor = String(reason || '').trim() === UNJUDGED_REASONS.exact_match_suspect ? 0.9 : 0.8
  if (!(Number(confidence) >= confFloor)) return null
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

// 2026-12-17：未判定全覆盖诊断。此前 health 只数各清扫自己的池子，
// 池子之外的未判定题（学生答案没转录出来、参考是占位串、卷状态
// 不在补扫范围等）任何一处都看不见，同 blockedException 假清零形态。
// 把全部未判定（无人工结论、AI 无结论、非空题终态）按现行各池口径
// 分桶，剩下的 orphan 带原因计数暴露；只出聚合数，不下发答案内容。
export function classifyUnjudgedCoverage(rows = []) {
  const out = {
    total: 0, autoJudgeCandidate: 0, blockedException: 0, unverifiableRef: 0,
    backfillPool: 0, deletedOrMissingTask: 0, orphan: 0, orphanReasons: {},
    // orphan 只给计数时无从定位是哪道题（2026-12-24 实测 orphan 2→3，
    // 已复核卷里参考占位未判定，页面待确认口径又不含它，等于看不见）。
    // 带题号/卷号前缀样本（最多10条，不下发题目/答案内容），巡检能定位。
    orphanSamples: [],
  }
  for (const q of rows) {
    out.total++
    if (!q.task_status || q.task_deleted_at) { out.deletedOrMissingTask++; continue }
    const student = String(q.student_answer || '').trim()
    const studentPresent = student !== '' && student !== '未作答'
    const ref = String(q.answer || '').trim()
    const refReal = ref !== '' && !isPlaceholderReference(ref)
      && ref !== String(q.answer_exception_reason || '').trim()
    const exception = q.answer_exception === true
    // 参考无法自动比对（略/见解析等）且无 exception 标记：judgeAnswer 恒
    // 判不出，不算自动候选，单列计数暴露、转人工（与 CANDIDATE_SQL 同口径）。
    if (studentPresent && refReal && !exception && detectUnverifiableReference(ref)) { out.unverifiableRef++; continue }
    if (studentPresent && refReal && !exception) { out.autoJudgeCandidate++; continue }
    if (studentPresent && refReal && exception) { out.blockedException++; continue }
    // 答案补扫池基底（候选+出池积压同口径）：done/failed 卷、无可用参考
    // 或 exception、且非真实答案在场。尝试耗尽/缺图等待另有 backlog 计数。
    const backfillBase = ['done', 'failed'].includes(q.task_status)
      && ref !== '此为主观题，无唯一标准答案'
      && (ref === '' || isPlaceholderReference(ref) || exception)
      && !refReal
    if (backfillBase) { out.backfillPool++; continue }
    out.orphan++
    const reason = !studentPresent ? 'noStudentAnswer'
      : !refReal ? `placeholderRef/taskStatus=${q.task_status}`
      : `other/taskStatus=${q.task_status}`
    out.orphanReasons[reason] = (out.orphanReasons[reason] || 0) + 1
    if (out.orphanSamples.length < 10) {
      out.orphanSamples.push({
        q: String(q.id || '').slice(0, 8),
        task: String(q.task_id || '').slice(0, 8),
        reason,
      })
    }
  }
  return out
}

let _running = false
let _arbitrationRunning = false
let _lastRun = null

// 2026-12-23 20:00 轮实测：仲裁串行等模型（多供应商超时叠加）把整轮
// 清扫拖到 9–12 分钟，超过 5 分钟间隔，下一轮自动判题被 _running
// 挡住，双答案齐全的题干等十几分钟。仲裁改后台串行跑（不并发打
// 模型、防限流），清扫主干先完成释放 _running；结果回写本轮诊断
// （_lastRun 已被下一轮覆盖时不回写，避免污染新一轮计数）。
async function processArbitrationQueue(queue, logTag, runRef) {
  if (_arbitrationRunning || !queue.length) return
  _arbitrationRunning = true
  try {
    for (const b of queue) {
      try {
        const arb = await aiJudgeSubjectiveEquivalence({
          content: b.content, studentAnswer: b.student_answer, referenceAnswer: b.answer,
        })
        const accepted = arb.isCorrect === true
        if (accepted) {
          await finalizeRejudgeResult({
            question: b, isCorrect: true, oldIsCorrect: null,
            source: 'ai_subjective_arbitration', manualOverride: false, confidence: 0.9,
          })
          await query(
            `UPDATE ${TABLES.QUESTIONS}
                SET answer_exception = FALSE, answer_exception_reason = NULL, updated_at = NOW()
              WHERE id = $1 AND review_status IS NULL`,
            [b.id])
          console.log(`[${logTag}] 主观题仲裁判对 q=${String(b.id).slice(0, 8)}（双调用高把握，审计 source=ai_subjective_arbitration）`)
        } else {
          console.log(`[${logTag}] 主观题仲裁未达高把握 q=${String(b.id).slice(0, 8)} → 留人工`)
        }
        if (_lastRun === runRef && runRef.subjectiveArbitration) {
          runRef.subjectiveArbitration.audit.push({
            q: String(b.id).slice(0, 8),
            accepted,
            calls: arb.calls.map(c => ({
              verdict: c.verdict, confidence: c.confidence, reason: c.reason, model: c.model,
              attempts: c.attempts || [],
            })),
          })
          if (accepted) {
            runRef.subjectiveArbitration.accepted++
            if (typeof runRef.blockedException === 'number') runRef.blockedException--
            runRef.blockedCleared++
          }
        }
      } catch (e) {
        console.error(`[${logTag}] 主观题仲裁异常 q=${String(b.id).slice(0, 8)}:`, e.message)
      }
    }
  } finally { _arbitrationRunning = false }
}
export const getUnjudgedRejudgeDiagnostics = () => _lastRun

export const sweepUnjudgedRejudge = async ({ limit = UNJUDGED_REJUDGE_LIMIT, logTag = 'unjudged_rejudge' } = {}) => {
  if (_running) return { scanned: 0, judged: 0, skippedRun: true }
  _running = true
  let staleBlankCleared = 0
  try {
    // 残留 blank 清理（2026-12-24 跨页事故 #9）：answer_source='blank'
    // 与真实学生答案+真实参考并存、未判定、无人工结论——blank 终态
    // 把题压成「未作答」，coverage 又排除 blank，任何池子都看不见。
    // 清掉残留标记后本轮候选/blocked 池同轮接手判定；人工不动。
    try {
      const { rowCount } = await query(`
        UPDATE ${TABLES.QUESTIONS}
           SET answer_source = NULL, updated_at = NOW()
         WHERE deleted_at IS NULL AND review_status IS NULL
           AND answer_source = 'blank'
           AND student_answer IS NOT NULL AND btrim(student_answer) <> ''
           AND btrim(student_answer) <> '未作答'
           AND answer IS NOT NULL AND btrim(answer) <> ''
           AND NOT ${placeholderReferenceSql('answer')}`)
      staleBlankCleared = rowCount || 0
      if (staleBlankCleared > 0) {
        console.log(`[${logTag}] 残留 blank 清理 ${staleBlankCleared} 道（有真实学生答案却标未作答）`)
      }
    } catch (e) { console.error(`[${logTag}] 残留 blank 清理失败:`, e.message) }
    const { rows } = await query(CANDIDATE_SQL, [limit])
    let judged = 0
    for (const q of rows) {
      const judgment = judgeAnswer(String(q.student_answer).trim(), q.answer, q.question_type, q.options, { stem: q.content })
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
    let subjectiveArbitration = null
    const arbitrationQueue = []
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
           AND NOT ${placeholderReferenceSql('q.answer')}
           AND COALESCE(q.answer_exception, FALSE) = TRUE
         LIMIT 1000`)
      // 先按 decideBlockedClear 的闸清掉确凿可判的（见上方注释），
      // 结算成功后清 exception 标记，避免判完还挂「AI未判定」红条；
      // 清标记带 review_status IS NULL 护栏，人工结论永不被动。
      const blocked = []
      let arbitrationAttempted = 0
      let arbitrationAccepted = 0
      const arbitrationAudit = []
      // 仲裁选批先行：符合送裁条件的候选全集 + 时间槽轮转选出的本批。
      // eligible 数进诊断，老师/巡检能看见「共几道符合、这轮送了几道」，
      // 不再只有 attempted 一个数猜不出池子大小。
      const arbitrationEligibleIds = []
      if (AI_SUBJECTIVE_JUDGE_ENABLED) {
        for (const b of blockedAll) {
          if (String(b.answer_exception_reason || '').trim() !== UNJUDGED_REASONS.subjective) continue
          if (!isSubjectiveArbitrationCandidate(b)) continue
          const judgment = judgeAnswer(String(b.student_answer).trim(), b.answer, b.question_type, b.options, { stem: b.content })
          const verdict = decideBlockedClear({
            reason: b.answer_exception_reason,
            questionType: b.question_type,
            confidence: b.confidence,
            judgment,
            decisiveMismatch: isDecisiveSolutionSetMismatch(String(b.student_answer).trim(), b.answer),
          })
          if (verdict === null) arbitrationEligibleIds.push(b.id)
        }
      }
      const arbitrationBatch = selectArbitrationBatch(arbitrationEligibleIds, _arbitrationAttemptedAt, Date.now())
      const arbitrationSelected = new Set(arbitrationBatch.selected)
      for (const b of blockedAll) {
        const judgment = judgeAnswer(String(b.student_answer).trim(), b.answer, b.question_type, b.options, { stem: b.content })
        const verdict = decideBlockedClear({
          reason: b.answer_exception_reason,
          questionType: b.question_type,
          confidence: b.confidence,
          judgment,
          decisiveMismatch: isDecisiveSolutionSetMismatch(String(b.student_answer).trim(), b.answer),
        })
        if (verdict === null) {
          // 主观题等价仲裁小范围试：规则判不出 + 原因正是解答题未能确认
          // + 候选闸全过 → 双调用高把握才判对，其余原样留人工。
          if (arbitrationSelected.has(b.id) && !_arbitrationRunning) {
            arbitrationAttempted++
            _arbitrationAttemptedAt.set(b.id, Date.now())
            arbitrationQueue.push(b)
          }
          blocked.push(b); continue
        }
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
      subjectiveArbitration = {
        attempted: arbitrationAttempted, accepted: arbitrationAccepted,
        eligible: arbitrationEligibleIds.length,
        cooldownSkipped: arbitrationBatch.cooldownSkipped,
        audit: arbitrationAudit,
      }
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
        const j = judgeAnswer(String(b.student_answer).trim(), b.answer, b.question_type, b.options, { stem: b.content })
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
    // 未判定全覆盖分桶（见 classifyUnjudgedCoverage）：orphan 非零即
    // 有题不在任何自动池子里，须下一轮查原因，不许 health 假清零。
    let coverage = null
    try {
      const { rows: allUnjudged } = await query(`
        SELECT q.id, q.task_id, q.student_answer, q.answer, q.answer_exception,
               q.answer_exception_reason, q.confidence,
               t.status AS task_status, t.deleted_at AS task_deleted_at
          FROM ${TABLES.QUESTIONS} q
          LEFT JOIN ${TABLES.TASKS} t ON t.id = q.task_id
         WHERE q.deleted_at IS NULL AND q.review_status IS NULL
           AND q.is_correct IS NULL
           AND (q.answer_source IS DISTINCT FROM 'blank'
                OR (q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
                    AND btrim(q.student_answer) <> '未作答'))
         LIMIT 5001`)
      coverage = {
        ...classifyUnjudgedCoverage(allUnjudged.slice(0, 5000)),
        truncated: allUnjudged.length > 5000,
      }
    } catch (e) { console.error(`[${logTag}] 未判定覆盖诊断失败:`, e.message) }
    // 假判错翻正（2026-12-17 用户截图令修）：学生与参考归一后逐字相同
    // （含上下标写法差异）却判错的，按用户指令翻正，含人工标记错——
    // 逐字相同无自由裁量空间。只翻这一类，不做泛化自动翻案。
    let falseWrongFlipped = 0
    let openEndedFalseWrong = { scanned: 0, withdrawn: 0, flippedCorrect: 0, manualPreserved: 0 }
    let proofAutoCorrect = { scanned: 0, withdrawn: 0, manualPreserved: 0 }
    let subjectiveReferenceForms = null
    try {
      // 开放题/答案不唯一存量判错定向清扫（2026-12-21 截图 04-1214 第1题）：
      // 旧清扫只在「全部判错 LIMIT 2000」里顺带捞，题多时会被截断饿死，
      // 且撤判 UPDATE 会把人工 review_status 一并清掉（推翻人工结论）。
      // 现定向捞这一类：人工判过的保留不动只计数；系统判的先按题干条件
      // 验算（judgeAnswer 带 stem），验算通过翻正，其余撤判定转人工。
      const { rows: ow } = await query(`
        SELECT q.id, q.student_id, q.task_id, q.content, q.options, q.answer,
               q.student_answer, q.question_type, q.is_correct, q.review_status,
               q.confidence, q.status, q.subject
          FROM ${TABLES.QUESTIONS} q
          JOIN ${TABLES.TASKS} t ON t.id = q.task_id
         WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
           AND q.is_correct IS FALSE
           AND q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
           AND q.answer IS NOT NULL AND btrim(q.answer) <> ''
           AND (q.answer ~ '不唯一|见(解析|答案|课本|详解|教材|上文|下文)|(过程|证明|解答|步骤|作图|画图|推导|说明|计算)略'
                OR COALESCE(q.content, '') ~ $1)
         ORDER BY q.updated_at DESC
         LIMIT 2000`, [OPEN_ENDED_STEM_PATTERN])
      openEndedFalseWrong.scanned = ow.length
      for (const q of ow) {
        if (!detectUnverifiableReference(q.answer) && !isOpenEndedStem(q.content)) continue
        if (q.review_status) { openEndedFalseWrong.manualPreserved++; continue }
        try {
          const j = judgeAnswer(String(q.student_answer).trim(), q.answer, q.question_type, q.options, { stem: q.content })
          if (j.isCorrect === true) {
            await finalizeRejudgeResult({
              question: q, isCorrect: true, oldIsCorrect: false,
              source: 'auto_backfill', manualOverride: false, confidence: q.confidence,
            })
            openEndedFalseWrong.flippedCorrect++
          } else {
            await query(`UPDATE ${TABLES.QUESTIONS}
                SET is_correct = NULL, status = 'pending',
                    answer_exception = TRUE,
                    answer_exception_reason = '开放题/参考答案不唯一，请人工核对学生答案是否满足条件',
                    updated_at = NOW()
              WHERE id = $1 AND is_correct IS FALSE AND review_status IS NULL`, [q.id])
            await query(`DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`, [q.student_id, q.id])
            openEndedFalseWrong.withdrawn++
          }
          falseWrongFlipped++
        } catch (e) { console.error(`[${logTag}] 开放题判错清扫失败 q=${String(q.id).slice(0,8)}:`, e.message) }
      }
      // 证明题存量自动判对清扫（2026-12-21 第4题）：证明判过程不判结论，
      // 系统此前可能只凭末行结论判对（过程错也放行）。人工判过的保留不动
      // 只计数；系统判对的撤回转人工看过程，不自动改判错。
      const { rows: pw } = await query(`
        SELECT q.id, q.content, q.question_type, q.review_status
          FROM ${TABLES.QUESTIONS} q
          JOIN ${TABLES.TASKS} t ON t.id = q.task_id
         WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
           AND q.is_correct IS TRUE
           AND lower(COALESCE(q.question_type, '')) IN ('answer', 'essay', 'proof')
           AND COALESCE(q.content, '') ~ $1
         ORDER BY q.updated_at DESC
         LIMIT 2000`, [PROOF_STEM_PATTERN])
      proofAutoCorrect.scanned = pw.length
      for (const q of pw) {
        if (!isProofStem(q.content)) continue
        if (q.review_status) { proofAutoCorrect.manualPreserved++; continue }
        try {
          const r = await query(`UPDATE ${TABLES.QUESTIONS}
              SET is_correct = NULL, status = 'pending',
                  answer_exception = TRUE,
                  answer_exception_reason = '证明题需人工核对过程（结论对不等于证明对）',
                  updated_at = NOW()
            WHERE id = $1 AND is_correct IS TRUE AND review_status IS NULL`, [q.id])
          if (r.rowCount > 0) proofAutoCorrect.withdrawn++
        } catch (e) { console.error(`[${logTag}] 证明题自动判对撤回失败 q=${String(q.id).slice(0,8)}:`, e.message) }
      }
      // 解答题参考答案形态普查（2026-12-21 第4题追问）：AI 解答若普遍只有
      // 一句结论、没有推导，判题只能拿学生过程跟结论比对。计数三类：
      // 只有结论（短且无过程标记）/有过程（长或带∵∴解：等标记）/占位不可核对。
      // 结论本身算没算错无法全库自动验算（需逐题重算），此处只报形态实数，
      // 不冒充已验算；人工确认过的参考不擅自改。
      try {
        const { rows: rf } = await query(`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (WHERE ${placeholderReferenceSql('q.answer')}
              OR q.answer ~ '不唯一|见(解析|答案|课本|详解|教材)')::int AS unverifiable,
            count(*) FILTER (WHERE NOT (${placeholderReferenceSql('q.answer')}
              OR q.answer ~ '不唯一|见(解析|答案|课本|详解|教材)')
              AND (char_length(btrim(q.answer)) > 60
                   OR q.answer ~ '∵|∴|因为|所以|解[:：]|证明[:：]|步骤'))::int AS has_process,
            count(*) FILTER (WHERE NOT (${placeholderReferenceSql('q.answer')}
              OR q.answer ~ '不唯一|见(解析|答案|课本|详解|教材)')
              AND char_length(btrim(q.answer)) <= 60
              AND q.answer !~ '∵|∴|因为|所以|解[:：]|证明[:：]|步骤')::int AS conclusion_only
            FROM ${TABLES.QUESTIONS} q
            JOIN ${TABLES.TASKS} t ON t.id = q.task_id
           WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
             AND lower(COALESCE(q.question_type, '')) IN ('answer', 'essay', 'proof')
             AND q.answer IS NOT NULL AND btrim(q.answer) <> ''`)
        subjectiveReferenceForms = rf[0] || null
      } catch (e) { console.error(`[${logTag}] 参考形态普查失败:`, e.message) }
      const { rows: fw } = await query(`
        SELECT q.id, q.student_id, q.task_id, q.content, q.options, q.answer,
               q.student_answer, q.question_type, q.is_correct, q.review_status,
               q.confidence, q.status, q.subject
          FROM ${TABLES.QUESTIONS} q
          JOIN ${TABLES.TASKS} t ON t.id = q.task_id
         WHERE q.deleted_at IS NULL AND t.deleted_at IS NULL
           AND q.is_correct IS FALSE
           AND q.student_answer IS NOT NULL AND btrim(q.student_answer) <> ''
           AND q.answer IS NOT NULL AND btrim(q.answer) <> ''
         LIMIT 2000`)
      const normId = (v) => normalizeMathScripts(String(v)).replace(/[\s$]/g, '').toLowerCase()
      for (const q of fw) {
        // 参考明确「答案不唯一」等无法自动比对却判错（2026-12-17 截图）：
        // 判错无依据，撤判定转人工（不自动判对，学生答案是否满足条件
        // 须人工核），错题本行一并移除。
        if (detectUnverifiableReference(q.answer) || isOpenEndedStem(q.content)) {
          // 已由上方定向清扫处理；人工结论绝不推翻（旧实现清 review_status 是错的）
          continue
        }
        const identical = normId(q.student_answer) === normId(q.answer)
        const labeledRoots = judgeAnswer(String(q.student_answer).trim(), q.answer, q.question_type, q.options, { stem: q.content }).isCorrect === true
          && /[xX][₁₂₃₄_]/u.test(String(q.student_answer))
        if (!identical && !labeledRoots) continue
        try {
          await finalizeRejudgeResult({
            question: q, isCorrect: true, oldIsCorrect: false,
            source: 'auto_backfill', manualOverride: true, confidence: q.confidence,
          })
          falseWrongFlipped++
        } catch (e) { console.error(`[${logTag}] 假判错翻正失败 q=${String(q.id).slice(0,8)}:`, e.message) }
      }
    } catch (e) { console.error(`[${logTag}] 假判错翻正失败:`, e.message) }
    // 目标审计（2026-12-24 自检残留定性，只读）：Mary 双空选择题全库
    // 落点（含软删）、短暂出现的三名学生是否在库、占位/双写/单词参考
    // 残留计数。样本只带题号/卷号前缀与形态字段，不下发题干答案全文。
    let targetAudit = null
    try {
      const sample = (r) => ({
        q: String(r.id || '').slice(0, 8), task: String(r.task_id || '').slice(0, 8),
        no: r.question_number ?? null, type: r.question_type || null,
        hasOptions: Array.isArray(r.options) && r.options.length >= 2,
        answer: r.answer == null ? null : String(r.answer).slice(0, 20),
        student: r.student_answer == null ? null : String(r.student_answer).slice(0, 20),
        isCorrect: r.is_correct ?? null, review: r.review_status || null,
        deleted: !!r.deleted_at, exception: r.answer_exception === true,
      })
      const mary = await query(`
        SELECT id, task_id, question_number, question_type, options, answer,
               student_answer, is_correct, review_status, deleted_at, answer_exception
          FROM ${TABLES.QUESTIONS}
         WHERE content ILIKE '%Mary went%' OR answer = 'swimming'
         ORDER BY updated_at DESC LIMIT 10`)
      const maryCache = await query(`
        SELECT count(*)::int AS n FROM ${TABLES.QUESTION_CACHE}
         WHERE content ILIKE '%Mary went%' OR answer = 'swimming'`).catch(() => ({ rows: [{ n: -1 }] }))
      const ghosts = await query(`
        SELECT name, enrollment_status, count(*)::int AS n
          FROM ${TABLES.STUDENTS}
         WHERE name IN ('宋文博', '郑可欣', '潘欣雅')
         GROUP BY name, enrollment_status`)
      const residuals = await query(`
        SELECT
          count(*) FILTER (WHERE btrim(answer) ~ '^(答案)?见解析[。.]?$')::int AS jianjiexi,
          count(*) FILTER (WHERE btrim(answer) ~ '^[A-Ha-h]\\s*或\\s*[A-Ha-h]$')::int AS letterOrLetter,
          count(*) FILTER (WHERE question_type = 'choice' AND btrim(answer) = 'was')::int AS choiceWas
          FROM ${TABLES.QUESTIONS}
         WHERE deleted_at IS NULL AND answer IS NOT NULL`)
      const residualSamples = await query(`
        SELECT id, task_id, question_number, question_type, options, answer,
               student_answer, is_correct, review_status, deleted_at, answer_exception
          FROM ${TABLES.QUESTIONS}
         WHERE deleted_at IS NULL AND answer IS NOT NULL AND (
               btrim(answer) ~ '^(答案)?见解析[。.]?$'
            OR btrim(answer) ~ '^[A-Ha-h]\\s*或\\s*[A-Ha-h]$'
            OR (question_type = 'choice' AND btrim(answer) = 'was'))
         ORDER BY updated_at DESC LIMIT 10`)
      const maoTask = await query(`
        SELECT id, task_id, question_number, question_type, options, answer,
               student_answer, is_correct, review_status, deleted_at, answer_exception,
               answer_source, answer_exception_reason, parent_stem,
               left(content, 60) AS content_head
          FROM ${TABLES.QUESTIONS}
         WHERE task_id::text LIKE 'cb5cf576%'
         ORDER BY question_number NULLS LAST, created_at LIMIT 20`)
      const maryCacheRows = await query(`
        SELECT left(id::text, 8) AS id, answer, question_type
          FROM ${TABLES.QUESTION_CACHE}
         WHERE content ILIKE '%Mary went%' OR answer = 'swimming' LIMIT 5`)
        .catch(() => ({ rows: [] }))
      // 接口层证据+完整定位（2026-12-24 二次自检）：复核接口同口径
      // （deleted_at IS NULL + 非 exclude）下毛卷题数/题干头、Mary 卷
      // 学生/卷名/完整 id/状态，证明页面实际读到什么、卷在哪。
      const maoReview = await query(`
        SELECT question_number, left(content, 40) AS head
          FROM ${TABLES.QUESTIONS}
         WHERE task_id::text LIKE 'cb5cf576%' AND deleted_at IS NULL
           AND (review_status IS NULL OR review_status != 'exclude')
         ORDER BY question_number NULLS LAST, created_at`)
      const maryLocate = await query(`
        SELECT q.id AS qid, q.task_id, q.question_number, q.answer,
               q.student_answer, q.is_correct, t.student_id,
               t.original_name, t.status, t.task_type, s.name AS student_name
          FROM ${TABLES.QUESTIONS} q
          JOIN ${TABLES.TASKS} t ON t.id = q.task_id
          LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
         WHERE q.content ILIKE '%Mary went%' AND q.deleted_at IS NULL
           AND (q.review_status IS NULL OR q.review_status != 'exclude')
         ORDER BY q.updated_at DESC LIMIT 5`)
      // 2026-12-24 10:45 点验对不上定性：毛#10 页面题干(0.8/10cm/4m/s/80m)
      // 与库内(0.9/6m/s/120m,参考18)不一致、Mary 选项页面 home 组与
      // 用户截图 swim 组不一致。查全库导火线/Mary 行的题干+选项原文、
      // cache 原文、任务信息，定性是串题/改写/另一张卷。
      const fuseRows = await query(`
        SELECT q.id, q.task_id, q.question_number, q.question_type, q.options,
               q.answer, q.student_answer, q.is_correct, q.review_status,
               q.deleted_at, q.answer_exception, left(q.content, 160) AS content_head,
               t.original_name, t.status, s.name AS student_name
          FROM ${TABLES.QUESTIONS} q
          JOIN ${TABLES.TASKS} t ON t.id = q.task_id
          LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
         WHERE q.content LIKE '%导火线%'
         ORDER BY q.updated_at DESC LIMIT 15`)
      const maryFull = await query(`
        SELECT q.id, q.task_id, q.question_number, q.question_type, q.options,
               q.answer, q.student_answer, q.is_correct, q.review_status,
               q.deleted_at, q.answer_exception, left(q.content, 200) AS content_head,
               q.created_at, q.updated_at,
               t.original_name, t.status, s.name AS student_name
          FROM ${TABLES.QUESTIONS} q
          JOIN ${TABLES.TASKS} t ON t.id = q.task_id
          LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
         WHERE q.content ILIKE '%Mary went%' OR q.options::text ILIKE '%swimming%'
            OR q.options::text ILIKE '%home;doing%' OR q.options::text ILIKE '%home, doing%'
         ORDER BY q.updated_at DESC LIMIT 15`)
      const maryCacheFull = await query(`
        SELECT left(id::text, 8) AS id, answer, question_type, options,
               left(content, 200) AS content_head
          FROM ${TABLES.QUESTION_CACHE}
         WHERE content ILIKE '%Mary went%' OR options::text ILIKE '%swimming%'
            OR options::text ILIKE '%home%'
         LIMIT 10`).catch(() => ({ rows: [] }))
      const maoTaskInfo = await query(`
        SELECT t.id, t.student_id, t.original_name, t.status, t.task_type,
               s.name AS student_name
          FROM ${TABLES.TASKS} t
          LEFT JOIN ${TABLES.STUDENTS} s ON s.id = t.student_id
         WHERE t.id::text LIKE 'cb5cf576%' OR t.id::text LIKE 'e189f32f%'`)
      const linkedCache = await query(`
        SELECT left(q.id::text, 8) AS q, q.cache_id, q.updated_at,
               left(q.content, 120) AS q_content, q.options AS q_options,
               left(q.analysis, 120) AS q_analysis, left(q.parent_stem, 120) AS q_parent,
               left(qc.content, 200) AS cache_content, qc.options AS cache_options,
               qc.answer AS cache_answer, left(qc.analysis, 120) AS cache_analysis
          FROM ${TABLES.QUESTIONS} q
          LEFT JOIN ${TABLES.QUESTION_CACHE} qc ON qc.id = q.cache_id
         WHERE q.id::text LIKE '80bbb7de%' OR q.id::text LIKE '1d7a79ef%'`)
      const wrongRows = await query(`
        SELECT left(id::text, 8) AS id, left(question_id::text, 8) AS qid,
               left(content, 160) AS content_head, options, answer
          FROM ${TABLES.WRONG_QUESTIONS}
         WHERE question_id::text LIKE '80bbb7de%' OR question_id::text LIKE '1d7a79ef%'
            OR content LIKE '%导火线%' OR content ILIKE '%Mary went%'
         LIMIT 10`).catch(() => ({ rows: [] }))
      targetAudit = {
        linkedCache: linkedCache.rows,
        wrongRows: wrongRows.rows,
        fuseRows: fuseRows.rows,
        maryFull: maryFull.rows,
        maryCacheFull: maryCacheFull.rows,
        maoTaskInfo: maoTaskInfo.rows,
        maoReviewCount: maoReview.rows.length,
        maoReviewHeads: maoReview.rows.map(r => ({ no: r.question_number, head: r.head })),
        maryLocate: maryLocate.rows,
        maoTask: maoTask.rows.map(r => ({
          ...sample(r), answerSource: r.answer_source || null,
          exceptionReason: r.answer_exception_reason
            ? String(r.answer_exception_reason).slice(0, 40) : null,
          hasParentStem: !!r.parent_stem,
          contentHead: r.content_head || null,
        })),
        maryCache: maryCacheRows.rows,
        mary: mary.rows.map(sample),
        maryCacheCount: maryCache.rows[0]?.n ?? null,
        ghostStudents: ghosts.rows,
        residuals: residuals.rows[0] || null,
        residualSamples: residualSamples.rows.map(sample),
      }
    } catch (e) { console.error(`[${logTag}] 目标审计失败:`, e.message) }
    _lastRun = { at: new Date().toISOString(), scanned: rows.length, judged, staleBlankCleared, blockedException, blockedCleared, blockedReasons, blockedJudge, blockedVisibility, blockedTrueBreakdown, coverage, falseWrongFlipped, openEndedFalseWrong, proofAutoCorrect, subjectiveReferenceForms, subjectiveArbitration, targetAudit }
    // 仲裁后台串行，不阻塞清扫主干与下一轮自动判题（见 processArbitrationQueue）。
    if (arbitrationQueue.length) {
      processArbitrationQueue(arbitrationQueue, logTag, _lastRun)
        .catch(e => console.error(`[${logTag}] 主观题仲裁后台异常:`, e.message))
    }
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
