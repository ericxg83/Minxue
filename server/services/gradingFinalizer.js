import { createHash } from 'node:crypto'
import { query, transaction, TABLES } from '../config/neon.js'
import { addWrongQuestions, createJudgement } from './neonService.js'
import { compensateWrongBook } from './wrongBookCompensation.js'
import { syncQuestionsKnowledgeAndMastery, syncReviewResultsMastery, adjustMasteryOnFlip } from './knowledgeMasteryService.js'
import { syncQuestionCompletenessQuietly } from './questionCompletenessSync.js'
import { checkQuestionCompleteness } from '../utils/questionCompleteness.js'
import { buildWrongQuestionSnapshotSql } from '../utils/wrongQuestionSnapshot.js'
import { requeueGeometryRedrawOnRejudgeWrong } from '../utils/geometryRequeueOnRejudge.js'
// 重练结算的单题判定（含 getNextLifecycle）已抽成纯函数，见文件头注释与
// test/retrySettlementEnrollGuard.test.mjs —— 抽出来的唯一目的是让「答对不得凭空入册」
// 这条不变量能被真跑覆盖，而不是只靠 grep 源码。
import { decideRetrySettlementItem, RETRY_SETTLE_ACTION, getNextLifecycle, demoteLifecycleOnManualFlip } from './retrySettlementDecision.js'
import { computeTaskStats } from '../utils/taskStats.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const getSettlementRows = async ({ questionIds, studentId, settlementKey }) => {
  if (!studentId || !settlementKey || questionIds.length === 0) return []

  // judgements.question_id / student_id 是 TEXT 列（见 010 迁移），
  // 按 uuid[] 转换会让 PG 报 "operator does not exist: text = uuid"，
  // 整个重判结算（POST /api/questions/:id/rejudge）直接 500。
  // [2026-11-04 补交对账] 补选出 is_correct / created_at / not_attempted 并按时间排序：
  //   同一题在同一种 settlement_key 下可以有多条审计（补交翻案会追加），
  //   「已结算值」= 每题最新一条**真实结算**（not_attempted 跳过行不算，见 finalizeGeneratedExamResults）。
  const { rows } = await query(
    `SELECT question_id, is_correct, created_at,
            (metadata->>'not_attempted')::boolean AS not_attempted
     FROM ${TABLES.JUDGEMENTS}
     WHERE student_id = $1
       AND question_id = ANY($2::text[])
       AND metadata->>'settlement_key' = $3
     ORDER BY created_at ASC`,
    [String(studentId), questionIds.map(String), settlementKey]
  )
  return rows
}

const toQuestionMap = (questions) => new Map(
  questions.filter(q => q?.id).map(q => [q.id, q])
)

/**
 * 批量回写 questions.is_correct 的 CASE 片段（结算收尾唯一出口）。
 *
 * ⚠️ THEN 分支必须显式写 `::boolean`，不能省。
 *   `SET is_correct = CASE id WHEN $1::uuid THEN $2 ... END` 里，$2 处在 THEN 位置
 *   没有任何类型上下文，PostgreSQL 会把它推断成 text，整条语句直接抛：
 *     `42804 column "is_correct" is of type boolean but expression is of type text`
 *   炸点在「错题生命周期已推进、exam.status 还没写」之间，异常又被上层静默吞掉，
 *   于是表现为：前端提示「复核完成，已保存」，但库里 exam.status 永远 ungraded
 *   → 左侧列表一直「待复核」、移动端一直「待完成」，且每点一次完成复核就把
 *   wrong_questions 的 lifecycle/practice_count 重复推进一次（假掌握）。
 *   （2026-09-14 错题再测-0911 事故根因）
 *   新增同类批量更新必须复用本函数，不要另写一份 CASE。
 */
const buildIsCorrectAssignments = (ids) =>
  ids.map((_, index) => `WHEN $${index * 2 + 1}::uuid THEN $${index * 2 + 2}::boolean`).join(' ')

export { buildIsCorrectAssignments }

// 确定性改判 / AI 重批「已下结论」的置信度（2026-09-23 P1）。
// 与 worker.js「AI 敢下结论 → confidence 抬到 0.9」同口径。
// 用途：重批链路把判分改对了却不写 confidence，questions.confidence 会残留旧管线的 0，
// 前端按「is_correct=true 且 confidence<0.5」一律打成「待复核」——
// 老师被迫对「学生答案与参考答案完全一致」的题再点一遍确认。
export const REJUDGE_CONFIDENCE = 0.9

const buildQuestionSettlementKey = ({ questionId, mode, fingerprint }) =>
  `${mode}:${questionId}:${fingerprint || 'default'}`

const hashRejudgeInput = ({ studentAnswer, answer, questionType, isCorrect }) =>
  createHash('sha1')
    .update(JSON.stringify({ studentAnswer, answer, questionType, isCorrect }))
    .digest('hex')

/**
 * Final settlement for an OCR/AI grading task.
 * OCR judgements remain evidence; only this method changes the durable learning state.
 */
export const finalizeGradingBatch = async ({
  taskId,
  studentId,
  questions,
  source = 'ai_answer_gen',
  settlementMode = 'initial_grading'
}) => {
  const validQuestions = Array.isArray(questions)
    ? questions.filter(q => q?.id && UUID_RE.test(q.id))
    : []

  if (!studentId || validQuestions.length === 0) {
    return { settled: 0, skipped: validQuestions.length, wrongQuestions: 0, mastery: 0 }
  }

  const settlementKey = `task:${taskId}:final`
  const existingRows = await getSettlementRows({
    questionIds: validQuestions.map(q => q.id),
    studentId,
    settlementKey
  })
  const settledIds = new Set(existingRows.map(row => row.question_id))
  const pendingQuestions = validQuestions.filter(q => !settledIds.has(q.id))

  if (pendingQuestions.length === 0) {
    return { settled: 0, skipped: validQuestions.length, wrongQuestions: 0, mastery: 0 }
  }

  const questionMap = toQuestionMap(pendingQuestions)
  // 判题域契约：is_correct === false（明确判错）或 answer_source='blank'（空答/不会）才入错题本。
  // 空题算"不会"等同错题，老师拍板入册；is_correct === null 的其它情况（缺参考答案/答案不唯一）
  // 仍由老师复核给结论，避免错题本混入系统噪音。
  //
  // 入册统一走 compensateWrongBook 对账：以数据库现况为准，
  //   · 能补上「判题时参考答案为空、随后才异步补齐」的漏网（本题在此处的 in-memory 快照可能已有答案，
  //     但历史批次/其它入口未必赶上，故以库为准再对一次账）；
  //   · 排除老师已给终态复核结论（correct / exclude / wrong_no_book）的题，避免把老师判对的题又拉回错题本；
  //   · 置信度闸 / 完整性闸 / 空答语义仍复用 addWrongQuestions，不在此另写口径。
  // 用 try/catch 包住：一次入册异常绝不能吞掉后面的 judgement 审计与掌握度更新（原实现即此处裸 await，异常会中断整轮结算）。
  let wrongBookStats = { added: 0 }
  try {
    wrongBookStats = await compensateWrongBook({
      studentId,
      questions: pendingQuestions,
      reason: `finalizeGradingBatch task=${taskId}`
    })
  } catch (e) {
    console.error(`[GradingFinalizer] 错题入册失败 task=${taskId}:`, e.message)
  }

  const updateIds = pendingQuestions.filter(q => q.is_correct !== null && q.is_correct !== undefined).map(q => q.id)
  if (updateIds.length > 0) {
    const params = updateIds.flatMap(id => {
      const question = questionMap.get(id)
      return [id, question.is_correct === true]
    })
    await query(
      `UPDATE ${TABLES.QUESTIONS}
       SET is_correct = CASE id ${buildIsCorrectAssignments(updateIds)} END, updated_at = NOW()
       WHERE id = ANY($${params.length + 1}::uuid[])`,
      [...params, updateIds]
    )
  }

  let masteryStats = { mastery: 0 }
  try {
    masteryStats = await syncQuestionsKnowledgeAndMastery({
      studentId,
      questions: pendingQuestions
    })
  } catch (error) {
    console.error(`[GradingFinalizer] mastery sync failed task=${taskId}:`, error.message)
  }

  for (const question of pendingQuestions) {
    await createJudgement({
      questionId: question.id,
      studentId,
      source,
      // L1-a（2026-09-23）：blank 的审计置信度统一 1.0，与 questions.confidence 同口径。
      confidence: question.answer_source === 'blank' ? 1.0 : (question.confidence ?? null),
      isCorrect: question.is_correct ?? null,
      content: question.content ?? null,
      answer: question.answer ?? null,
      studentAnswer: question.student_answer ?? null,
      aiAnswer: question.ai_answer ?? null,
      analysis: question.analysis ?? null,
      metadata: {
        question_type: question.question_type,
        settlement_key: settlementKey,
        settlement_mode: settlementMode,
        task_id: taskId
      }
    })
  }

  // 批改落库后把 is_complete 对齐到动态真值。OCR 阶段建的题答案为空 → 落 false，
  // 答案解析异步补齐后无人回写，错题本 / 周报 / 讲义按 `is_complete = TRUE` 过滤时会漏题。
  syncQuestionCompletenessQuietly(
    pendingQuestions.map(q => q.id),
    `finalizeGradingBatch task=${taskId}`
  )

  return {
    settled: pendingQuestions.length,
    skipped: settledIds.size,
    wrongQuestions: wrongBookStats.added,
    mastery: masteryStats.mastery || 0
  }
}

/**
 * 改判后重算受影响 task 的 result 统计快照（原作业 task + 含本题的重练答卷 task）。
 * 口径与 /api/tasks/:taskId/recalculate-stats 完全一致（computeTaskStats）。
 */
const recalcTaskStatsForQuestion = async (question) => {
  const { rows: taskRows } = await query(
    `SELECT id, generated_exam_id FROM ${TABLES.TASKS}
      WHERE deleted_at IS NULL AND (
        id = (SELECT task_id FROM ${TABLES.QUESTIONS} WHERE id = $1)
        OR generated_exam_id IN (
          SELECT id FROM ${TABLES.GENERATED_EXAMS}
           WHERE question_ids @> to_jsonb($1::text)
        )
      )`,
    [question.id]
  )
  for (const t of taskRows) {
    let rows
    if (t.generated_exam_id) {
      const { rows: examRows } = await query(
        `SELECT question_ids FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`, [t.generated_exam_id])
      const raw = examRows[0]?.question_ids
      const ids = Array.isArray(raw) ? raw : []
      if (ids.length === 0) continue
      rows = (await query(
        `SELECT is_correct, answer_source, review_status, confidence
           FROM ${TABLES.QUESTIONS} WHERE id = ANY($1::uuid[])`, [ids])).rows
    } else {
      rows = (await query(
        `SELECT is_correct, answer_source, review_status, confidence
           FROM ${TABLES.QUESTIONS} WHERE task_id = $1`, [t.id])).rows
    }
    const stats = computeTaskStats(rows)
    await query(
      `UPDATE ${TABLES.TASKS}
          SET result = COALESCE(result, '{}'::jsonb) || $1::jsonb, updated_at = NOW()
        WHERE id = $2`,
      [JSON.stringify({ ...stats, progress: 100 }), t.id]
    )
  }
}

/**
 * Final settlement for a deterministic rejudge.
 * The input fingerprint makes retrying the same request idempotent while allowing
 * a later rejudge after the answer data changes.
 */
export const finalizeRejudgeResult = async ({
  question,
  isCorrect,
  oldIsCorrect,
  source = 'pc_rejudge',
  manualOverride = false,
  confidence = null
}) => {
  if (!question?.id || !question.student_id) {
    return { settled: false, skipped: true }
  }

  // ⛔ 2026-12-15 答案准确性底线：非人工重判不得推翻老师人工终态。
  // 老师已标 wrong/wrong_no_book/exclude 的题，AI 重解析/补扫判对曾直接
  // 覆盖 is_correct 并删错题行，三处状态互相矛盾。非人工且已有人工终态
  // → 整单跳过（审计也不写，避免结算指纹占坑挡住老师后续改判）。
  let reviewStatus = question.review_status
  if (manualOverride !== true && reviewStatus === undefined) {
    const { rows } = await query(
      `SELECT review_status FROM ${TABLES.QUESTIONS} WHERE id = $1`, [question.id]
    ).catch(() => ({ rows: [] }))
    reviewStatus = rows[0]?.review_status ?? null
  }
  if (manualOverride !== true && ['wrong', 'wrong_no_book', 'exclude'].includes(reviewStatus)) {
    return { settled: false, skipped: true, manualProtected: true, isCorrect }
  }

  // 改判置信度（2026-09-23 P1）：显式传 confidence 才动 questions.confidence，缺省保持旧行为
  // —— 历史调用方（老师手工改判 pc_rejudge / review_edit）一律不受影响，
  //    避免把「老师拍板」的结论抬高成 AI 的高置信度、在复核页显示成「AI判对」。
  // 只在判等给出明确结论（true/false）时抬；isCorrect 为 null（判不出）不抬，让它继续进待办。
  // 只抬不降（GREATEST）：旧管线残留的低置信度会被抬到新值，而更高的历史值不被抹掉。
  const numericConfidence = (confidence != null && confidence !== '' && Number.isFinite(Number(confidence)))
    ? Number(confidence)
    : null
  const effectiveConfidence = (numericConfidence != null && (isCorrect === true || isCorrect === false))
    ? numericConfidence
    : null

  // L1-a（2026-09-23）：未作答（blank）**无条件**把 confidence 抬到 1.0。
  // 两个理由：
  //   ① 空题是终态，不需要老师拍板任何事；任何 <0.8 的值都会命中入册闸的
  //      low_confidence，把整卷拦在错题弹窗里（实测 14 天 27 道空题 conf=0）。
  //   ② 改判链路此前对 blank 传 effectiveConfidence=null（isCorrect 通常为 false
  //      但调用侧不传 confidence）⇒ CASE 走 `$2 IS NULL THEN confidence`，
  //      把**原作业残留的旧值**（可能是 0）留了下来。空题的置信度必须归位。
  // 注意 blank 的 is_correct 仍可能为 false（「未作答等同不会」已是统计口径），
  // 这里只动 confidence，不影响正误结论。
  const isBlankQuestion = question.answer_source === 'blank'
  const nextConfidence = isBlankQuestion ? 1.0 : effectiveConfidence

  const fingerprint = hashRejudgeInput({
    studentAnswer: question.student_answer,
    answer: question.answer,
    questionType: question.question_type,
    // ⛔ 2026-12-15：指纹含旧结论。错→对→错且答案文本未变时，第二次判错
    // 指纹与第一次相同曾被幂等吞掉（判定错、错题本无此题）。
    isCorrect: `${oldIsCorrect}->${isCorrect}`
  })
  const settlementKey = buildQuestionSettlementKey({
    questionId: question.id,
    mode: 'rejudge',
    fingerprint
  })
  const existing = await getSettlementRows({
    questionIds: [question.id],
    studentId: question.student_id,
    settlementKey
  })
  if (existing.length > 0) {
    return { settled: false, skipped: true, isCorrect }
  }

  // status 必须跟着 is_correct 一起翻：GET /api/questions?status=wrong 按它筛错题，
  // 只改 is_correct 会让重判为对的题继续挂在错题筛选里。
  // 翻对时退回 'pending' 而不是 'correct'——createQuestions 对判对的题落的就是 'pending'，
  // 前端 useExamReview 用 status !== 'correct' 判"AI 判过"，写 'correct' 会造成新旧数据两种形态。
  // 'mastered' 是错题本掌握态，不在此覆盖。
  await query(
    `UPDATE ${TABLES.QUESTIONS}
     SET is_correct = $1,
         status = CASE
           WHEN status = 'mastered' THEN status
           WHEN $1 IS FALSE THEN 'wrong'
           WHEN status = 'wrong' THEN 'pending'
           ELSE status END,
         review_status = CASE
           -- [2026-10-10 修复] 人工改判为「对」= 误判 ⇒ 错题标记必须一并解除。
           -- 判对时本函数下方已 DELETE wrong_questions（从错题本移除），
           -- 若还留着 review_status='wrong'，复核页就会同时显示「已标记错误」+判定为对
           -- （负责人报障的「已复核-AI翻案」形态，全库 31 条）。
           -- 只认人工触发（manualOverride）：AI 自动重解析（manualOverride=false）
           -- 不得推翻老师的人工结论。
           WHEN $5::boolean AND $1 IS TRUE AND review_status IN ('wrong', 'wrong_no_book') THEN NULL::text
           ELSE review_status END,
         confidence = CASE
           -- blank（L1-a 2026-09-23）：无条件覆盖，不保留旧值也不走 GREATEST。
           -- 旧值可能是 0（历史残留）或 0.95（错误管线写的），两种都要归到 1.0。
           WHEN $4::boolean THEN 1.0
           WHEN $2::numeric IS NULL THEN confidence
           WHEN $1 IS NULL THEN confidence
           ELSE GREATEST(COALESCE(confidence, 0), $2::numeric)
         END,
         updated_at = NOW()
     WHERE id = $3`,
    [isCorrect, nextConfidence, question.id, isBlankQuestion, manualOverride === true]
  )

  // 人工改判对→错的档位回退（2026-12-15 朱思诺 Day04 事故）：判对结算已把
  // 档位假推进一格，改判为错必须退回来，否则下次答对假掌握。先记下改判前
  // 是否已在册 —— 本次新入册的行 error_count 已是 1、档位 new，无需回退；
  // 已在册的行施加一次答错迁移并 error_count+1（口径见 demoteLifecycleOnManualFlip）。
  const isManualFlipToWrong = manualOverride === true && oldIsCorrect === true && isCorrect === false
  let preExistingWq = null
  if (isManualFlipToWrong) {
    const { rows: wqRows } = await query(
      `SELECT id, lifecycle_status FROM ${TABLES.WRONG_QUESTIONS}
       WHERE student_id = $1 AND question_id = $2`,
      [question.student_id, question.id]
    ).catch(() => ({ rows: [] }))
    preExistingWq = wqRows[0] || null
  }

  let wrongQuestionAdded = false
  if ((isCorrect === false || question.answer_source === 'blank') && question.answer && question.answer.trim()) {
    const completeness = checkQuestionCompleteness(question)
    if (completeness.isComplete) {
      const added = await addWrongQuestions(
        question.student_id,
        [question.id],
        null,
        new Map([[question.id, question]]),
        { skipConfidence: manualOverride }
      )
      wrongQuestionAdded = added.length > 0
      // [P1-几何重绘] 结算为错并入册 → 复活几何资产重绘（2026-10-09 根治 e7d73b27 案）。
      // 此前只有老师手动 3 端点（review_edit / 强入册 / rejudge）挂钩子；批改流 settle 把
      // 初判对的资产降级 none 后，AI 终裁改错、答案修订重判等**自动路径**经本函数入册却
      // 没人复活资产 ⇒ 错题本里的题永远显示原卷裁片。函数幂等：completed/pending 直接跳过，
      // 与手动端点钩子、批改流入队互不重复花钱。
      if (wrongQuestionAdded) {
        requeueGeometryRedrawOnRejudgeWrong(question.id, { logger: console }).catch(e =>
          console.warn(`[GradingFinalizer] 几何重绘复活异常 q=${String(question.id).slice(0, 8)}: ${e.message}`)
        )
      }
    }
  }
  if (isManualFlipToWrong && preExistingWq) {
    const demoted = demoteLifecycleOnManualFlip(preExistingWq.lifecycle_status)
    await query(
      `UPDATE ${TABLES.WRONG_QUESTIONS}
       SET lifecycle_status = $1,
           status = CASE WHEN status = 'mastered' THEN 'pending' ELSE status END,
           error_count = COALESCE(error_count, 0) + 1,
           updated_at = NOW()
       WHERE id = $2`,
      [demoted, preExistingWq.id]
    ).catch(e => console.error(`[GradingFinalizer] 改判退档失败 q=${String(question.id).slice(0, 8)}:`, e.message))
  }
  if (isCorrect === true && manualOverride === true) {
    // 人工改判对 = 老师确认误判，从错题本移除整行。
    // ⛔ 2026-12-15：AI 自动重判判对不得删行——错题历史（error_count/
    // practice_count/lifecycle）整行丢失后，再改判错只能以 new 重建，
    // 真实错题史清零。AI 判对只更新判定，行保留待重练/老师确认。
    // 真正的「已掌握」走 finalizeGeneratedExamResults 状态机（lifecycle_status='mastered'），
    // 不是 PC rejudge 路径。
    await query(
      `DELETE FROM ${TABLES.WRONG_QUESTIONS}
       WHERE student_id = $1 AND question_id = $2`,
      [question.student_id, question.id]
    )
  }

  try {
    // ⛔ 2026-12-15 掌握度冲正：结论翻转只对调一票，不再增量计数；
    // 结论未变不重复计数；旧结论为空（首次判定）才增量。
    if (typeof oldIsCorrect === 'boolean' && typeof isCorrect === 'boolean') {
      if (oldIsCorrect !== isCorrect) {
        await adjustMasteryOnFlip({
          studentId: question.student_id, questionId: question.id,
          oldIsCorrect, newIsCorrect: isCorrect
        })
      }
    } else if (typeof isCorrect === 'boolean') {
      await syncReviewResultsMastery({
        studentId: question.student_id,
        results: [{ questionId: question.id, isCorrect }]
      })
    }
  } catch (error) {
    console.error(`[GradingFinalizer] mastery sync failed rejudge=${question.id}:`, error.message)
  }

  await createJudgement({
    questionId: question.id,
    studentId: question.student_id,
    source,
    isCorrect,
    // 审计留痕：可观测这次改判到底按什么置信度落的（历史行多为 null，此前从不写）
    // L1-a：blank 与 questions.confidence 同口径写 1.0，否则回看审计会把空题
    // 误读成"没跑完"（与 SQL 里落库的值不一致本身就是排查陷阱）。
    confidence: isBlankQuestion ? 1.0 : (effectiveConfidence ?? question.confidence ?? null),
    answer: question.answer,
    studentAnswer: question.student_answer,
    metadata: {
      oldIsCorrect,
      questionType: question.question_type,
      settlement_key: settlementKey,
      settlement_mode: 'rejudge'
    }
  })

  // ⛔ 2026-12-15 统计 stale 修复：改判后服务端重算相关 task 的 result 快照。
  // 旧实现只靠前端点「完成复核」调 recalculate-stats（重练卷还直接 return），
  // 改判后列表错题数/通知/周报长期停留在改判前（Day04 实证）。
  await recalcTaskStatsForQuestion(question).catch(e =>
    console.error(`[GradingFinalizer] task 统计重算失败 q=${String(question.id).slice(0, 8)}:`, e.message))

  // 重判常发生在老师补完答案/配图/选项之后，此时落库列最容易偏旧。
  syncQuestionCompletenessQuietly([question.id], `finalizeRejudgeResult q=${question.id}`)

  return { settled: true, skipped: false, isCorrect, wrongQuestionAdded, confidence: isBlankQuestion ? 1.0 : effectiveConfidence }
}

/**
 * 掌握度状态机（2026-09-13 队列分层定稿）：
 *
 * 状态：NEW（新错题/累计答对 0 次）→ REVIEW_1（基本掌握/累计答对 1 次）→ MASTERED（完全掌握/累计答对 2 次）
 * 答对：NEW → REVIEW_1 → MASTERED；MASTERED 保持
 * 答错：NEW 保持原位（error_count+1）；
 *       REVIEW_1 答错 → 退回 NEW（「基本掌握」是假象，回池重练）；
 *       MASTERED 答错 → 退回 REVIEW_1（基本掌握，重新走周回顾验证）
 *
 * REVIEW_2 保留为历史兼容枚举（生产库 0 条），不再被写入；
 * 遇到旧 review_2 数据时按 REVIEW_1 语义处理。
 *
 * 与前端展示层两份同构实现保持逐字一致：
 *   - 移动端 src/pages/Grading/index.jsx 的 getNextLifecycle（仅预览统计，结算仍走服务端）
 *   - PC 端 src/workbench/stores/lifecycleStore.js 的 processReviewResult
 *
 * 2026-10-15：实现体已移到 services/retrySettlementDecision.js（纯函数，可被真跑测试），
 * 这里只做再导出，保持既有调用方（test/lifecycleQueue.test.mjs 等）不变。
 */
export { getNextLifecycle }

/**
 * Final settlement for generated retry exams.
 * Keeps the existing wrong-question lifecycle while sharing audit and mastery writes.
 */
export const finalizeGeneratedExamResults = async ({
  generatedExamId,
  studentId,
  results
}) => {
  const normalizedResults = Array.isArray(results)
    ? results.filter(r => r?.questionId && UUID_RE.test(r.questionId))
      .map(r => ({
        questionId: r.questionId,
        isCorrect: r.isCorrect === true,
        skipWrongBook: r.skipWrongBook === true,
        // [2026-11-04 空题新口径] 客户端声明「学生未作答且老师未明确判定」。
        // 服务端不盲信：下面用 DB 的 answer_source 复核（复核页加载后老师可能
        // 做过「AI 重解析」补出学生答案，旧快照里的 blank 已不成立），
        // 过期的声明降级为普通结算，避免静默吞掉一次真实判错。
        notAttempted: r.notAttempted === true
      }))
    : []

  if (!studentId || normalizedResults.length === 0) {
    return {
      total: 0,
      masteredCount: 0,
      upgradedCount: 0,
      resetCount: 0,
      lifecycleChanges: []
    }
  }

  // [2026-11-04] notAttempted 复核：只信此刻 DB 里仍是 answer_source='blank' 的题。
  const claimedBlankIds = normalizedResults.filter(r => r.notAttempted).map(r => r.questionId)
  if (claimedBlankIds.length > 0) {
    const { rows: notBlankRows } = await query(
      `SELECT id FROM ${TABLES.QUESTIONS}
       WHERE id = ANY($1::uuid[]) AND (answer_source IS DISTINCT FROM 'blank')`,
      [claimedBlankIds]
    )
    if (notBlankRows.length > 0) {
      const staleBlankIds = new Set(notBlankRows.map(row => row.id))
      for (const r of normalizedResults) {
        if (staleBlankIds.has(r.questionId)) r.notAttempted = false
      }
    }
  }

  const questionIds = [...new Set(normalizedResults.map(r => r.questionId))]
  const settlementKey = `generated_exam:${generatedExamId}:final`
  const existingSettlements = await getSettlementRows({
    questionIds,
    studentId,
    settlementKey
  })
  // [2026-11-04 补交对账翻案] 已结算值 = 每题最新一条「真实结算」审计行
  // （not_attempted 跳过行是零信号留痕，不算结算 —— 空题在补交判对时应走正常结算，
  //   而不是被当成「已结算为错」去翻案）。同一题多条审计时取时间最新。
  const settledValueById = new Map()
  const settledAtById = new Map()
  for (const row of existingSettlements) {
    if (row.not_attempted === true) continue
    settledValueById.set(row.question_id, row.is_correct === true)
    settledAtById.set(row.question_id, row.created_at)
  }
  const settledIds = new Set(settledValueById.keys())
  // 分类：未结算 → 正常结算；已结算为「错」+ 本次判「对」→ 翻案；其余已结算 → 维持首判。
  // 仅单向翻案（错→对）：对→错不借补交落锤，OCR 抖动不得降掌握度（老师可手动改判）。
  const pendingResults = []
  const reversalResults = []
  for (const r of normalizedResults) {
    const prevSettled = settledValueById.get(r.questionId)
    if (prevSettled === undefined) {
      pendingResults.push(r)
      continue
    }
    if (prevSettled === false && r.isCorrect) {
      r.priorSettledAt = settledAtById.get(r.questionId)
      reversalResults.push(r)
    }
    // prevSettled === true，或 prevSettled === false 且本次仍判错/空 ⇒ 维持首判，跳过
  }

  const { rows: existingWqRows } = await query(
    `SELECT id, question_id, status, lifecycle_status, error_count, practice_count, updated_at
     FROM ${TABLES.WRONG_QUESTIONS}
     WHERE student_id = $1 AND question_id = ANY($2::uuid[])`,
    [studentId, questionIds]
  )
  const wqByQuestionId = new Map(existingWqRows.map(row => [row.question_id, row]))

  let masteredCount = 0
  let upgradedCount = 0
  let resetCount = 0
  const lifecycleChanges = []
  const insertedRows = []
  const updatedRows = []
  const updateQuestionIds = []
  const updateQuestionValues = []

  // [2026-11-04 补交对账] 翻案题与首判题走同一个纯函数决策 + 同一个落地方，
  // 差异只通过 reversal 输入与 conservative 输出表达（同一件事只准一个实现）。
  for (const result of [...pendingResults, ...reversalResults]) {
    const existing = wqByQuestionId.get(result.questionId)

    // 单题判定收在纯函数里（services/retrySettlementDecision.js），本循环只负责落地。
    // ★ 关键红线：答对 + 不在错题本 ⇒ action='skip'，不得凭空建行。
    //   历史缺陷（全库 47 条「我没有做错过这道题」）见该文件头注释。
    const decision = decideRetrySettlementItem({
      existing,
      isCorrect: result.isCorrect,
      skipWrongBook: result.skipWrongBook,
      notAttempted: result.notAttempted,
      reversal: result.priorSettledAt != null
        ? {
            // 上次结算本身也会写错题行（同事务 NOW()，时间戳相等）；
            // 严格大于 = 结算之后又被别人动过 ⇒ 保守翻案（只回 error_count）。
            rowTouchedSince: existing ? existing.updated_at > result.priorSettledAt : false
          }
        : null
    })

    if (decision.countsAs === 'mastered') masteredCount++
    else if (decision.countsAs === 'upgraded') upgradedCount++
    else if (decision.countsAs === 'reset') resetCount++

    if (decision.action === RETRY_SETTLE_ACTION.INSERT) {
      insertedRows.push({
        questionId: result.questionId,
        status: decision.status,
        lifecycleStatus: decision.nextLifecycle,
        errorCount: decision.errorCount
      })
    } else if (decision.action === RETRY_SETTLE_ACTION.UPDATE) {
      updatedRows.push({
        id: existing.id,
        status: decision.status,
        lifecycleStatus: decision.nextLifecycle,
        errorCount: decision.errorCount,
        // 保守翻案只回 error_count，不动 lifecycle/status/practice_count
        conservative: decision.conservative === true
      })
    }

    if (decision.action !== RETRY_SETTLE_ACTION.SKIP) {
      lifecycleChanges.push({
        questionId: result.questionId,
        previous: decision.previousLifecycle,
        current: decision.nextLifecycle
      })
    }

    // 无论是否入册，学生这次的判定结论都要落回 questions.is_correct
    // （skip 分支只跳过错题本写入，不跳过题目判定回写）。
    updateQuestionIds.push(result.questionId)
    // ⛔ 2026-12-15 空题口径：notAttempted 回写 null（恒空信号），
    // 旧实现写 false 与 answer_source='blank' 双信号打架，统计/红叉误判。
    updateQuestionValues.push(result.notAttempted ? null : result.isCorrect)
  }

  // ⚠️ 结算原子化（2026-09-14 根治，勿拆回逐步提交）：以下全部写入在同一个事务里，
  // 要么整体提交、要么整体回滚。历史事故（42804）正是「错题推进已提交、后续步骤炸」的
  // 半提交状态，叠加结算审计未落库 ⇒ 老师每点一次复核就重复推进一次
  // （error_count 刷到 28、practice_count 刷到 31、new→review_1→mastered 假升级）。
  // 事务化后任何一步失败即整体回滚并向上抛，不存在"写了一半"，重试也天然幂等。
  // 注意：结算审计必须在本事务内用 client 直写（createJudgement 自带重试且吞异常、
  // 且走连接池，进不了事务）——审计缺失正是当年重复推进的前提条件之一。
  await transaction(async (client) => {
    if (insertedRows.length > 0) {
      const placeholders = insertedRows.map((_, index) => {
        const base = index * 5
        return `($1, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, NOW())`
      }).join(', ')
      const params = [studentId]
      for (const row of insertedRows) {
        // practice_count 起始为 1：本次是第一次重练；UPDATE 路径后续每次 +1
        params.push(row.questionId, row.status, row.lifecycleStatus, row.errorCount, 1)
      }
      await client.query(
        `INSERT INTO ${TABLES.WRONG_QUESTIONS}
         (student_id, question_id, status, lifecycle_status, error_count, practice_count, created_at)
         VALUES ${placeholders}
         ON CONFLICT DO NOTHING`,
        params
      )

      // 入册快照补齐（同一事务内，紧跟 INSERT）：
      //   上面的 INSERT 只写生命周期字段，出处分 (last_wrong_task_id / page_number /
      //   question_no / content / question_type / block_coordinates) 全为空。后果是
      //   周末班白板「学生原卷（整页图）」按 last_wrong_task_id 取 tasks.images 取不到，
      //   弹窗永远「无原卷图」（2026-09-19 用户报障）。这里从题目行补齐快照，
      //   口径见 utils/wrongQuestionSnapshot.js（只补空、不覆盖、失败即整体回滚）。
      await client.query(
        buildWrongQuestionSnapshotSql(),
        [insertedRows.map(r => r.questionId), studentId]
      )
    }

    for (const row of updatedRows) {
      if (row.conservative === true) {
        // [2026-11-04 补交对账] 保守翻案：上次结算后错题行被别人动过（老师改判 /
        // 另一份卷结算过）⇒ 只回退 error_count，不碰 lifecycle/status/practice_count，
        // 防止把别人刚推进的档位再推一格（假掌握保险丝）。
        await client.query(
          `UPDATE ${TABLES.WRONG_QUESTIONS}
           SET error_count = $1, updated_at = NOW()
           WHERE id = $2`,
          [row.errorCount, row.id]
        )
        continue
      }
      await client.query(
        `UPDATE ${TABLES.WRONG_QUESTIONS}
         SET status = $1, lifecycle_status = $2, error_count = $3,
             practice_count = practice_count + 1, updated_at = NOW()
         WHERE id = $4`,
        [row.status, row.lifecycleStatus, row.errorCount, row.id]
      )
    }

    if (updateQuestionIds.length > 0) {
      const params = updateQuestionIds.flatMap((questionId, index) => [
        questionId,
        updateQuestionValues[index]
      ])
      // [2026-10-10 修复] 重练判对 = 这道错题被消灭，题目上的错题标记必须一并解除：
      //   · review_status='wrong' / 'wrong_no_book' → NULL（否则复核页同时显示
      //     「已标记错误」+「已复核-AI翻案」）
      //   · status='wrong' → 'pending'（与 finalizeRejudgeResult 判对时的翻法同口径，
      //     否则 GET /api/questions?status=wrong 仍把这题当错题筛出来）
      // 此前只写 is_correct ⇒ 老师看到「重练都做对了，标记还写着错」（负责人报障，全库 31 条）。
      // 只清判「对」的题；判错的题保持原标记不动。
      const correctIds = updateQuestionIds.filter((_, index) => updateQuestionValues[index] === true)
      const correctParam = params.length + 1
      const idsParam = params.length + 2
      await client.query(
        `UPDATE ${TABLES.QUESTIONS}
         SET is_correct = CASE id ${buildIsCorrectAssignments(updateQuestionIds)} END,
             review_status = CASE
               WHEN id = ANY($${correctParam}::uuid[]) AND review_status IN ('wrong', 'wrong_no_book')
                 THEN NULL::text
               ELSE review_status END,
             status = CASE
               WHEN id = ANY($${correctParam}::uuid[]) AND status = 'wrong' THEN 'pending'
               ELSE status END,
             updated_at = NOW()
         WHERE id = ANY($${idsParam}::uuid[])`,
        [...params, correctIds, updateQuestionIds]
      )
    }

    // 本语句保持在题目回写之后（原注释约定不变）；事务化后即使失败也已整体回滚，
    // 不会再出现「错题已推进、exam 还是 ungraded」的撕裂状态。
    await client.query(
      `UPDATE ${TABLES.GENERATED_EXAMS}
       SET status = 'graded', updated_at = NOW()
       WHERE id = $1`,
      [generatedExamId]
    )

    // 结算审计（settlement_key 是幂等判据）：必须在事务内落库。
    // [2026-11-04 补交对账] 翻案题追加审计行（同 key 下每题可有多条，取最新为准），
    //   metadata 带 reversal + prior_value，回放对账时能区分「首判」与「撤销上次结算」。
    // [2026-12-21 删卷回滚] metadata 带 wrong_book_before 结算前快照：学生拿错
    //   试卷作答时删卷要把错题档位原样恢复，档位逆推有歧义（mastered 判对可能
    //   原本就是 mastered），只能靠结算时留的快照，见 generatedExamRollbackService。
    for (const result of [...pendingResults, ...reversalResults]) {
      const isReversal = result.priorSettledAt != null
      const wqBefore = wqByQuestionId.get(result.questionId)
      await client.query(
        `INSERT INTO ${TABLES.JUDGEMENTS}
         (question_id, student_id, source, is_correct, metadata)
         VALUES ($1, $2, $3, $4, $5)`,
        [result.questionId, studentId, 'manual_review', result.isCorrect,
         JSON.stringify({
           generated_exam_id: generatedExamId,
           settlement_key: settlementKey,
           settlement_mode: 'retry',
           // [2026-11-04] 空题跳过也记 'skip'，审计里不再伪装成真实判错（'settle'）；
           //   not_attempted 留痕让回填/审计能精确区分「未作答跳过」与「真实判错」，
           //   不必再靠 questions.answer_source 的"当前值"反推历史。
           wrong_book_action: isReversal
             ? 'reversal'
             : ((result.skipWrongBook || result.notAttempted) ? 'skip' : 'settle'),
           not_attempted: result.notAttempted === true,
           reversal: isReversal,
           wrong_book_before: wqBefore
             ? {
                 exists: true,
                 status: wqBefore.status,
                 lifecycle_status: wqBefore.lifecycle_status,
                 error_count: wqBefore.error_count,
                 practice_count: wqBefore.practice_count,
               }
             : { exists: false },
           ...(isReversal ? { prior_value: false } : {})
         })]
      )
    }
  })

  // 知识点/掌握度同步是尽力而为的旁路（失败仅告警），放在事务外避免长事务持锁。
  // [2026-11-04 空题新口径] notAttempted 的题是零信号，不参与知识点掌握度同步
  // （syncQuestionsKnowledgeAndMastery 内部本就按 answer_source='blank' 跳过，
  // 这里在结算侧显式过滤，把口径写死在源头，防上游跳过逻辑日后被改动）。
  // [2026-11-04 补交对账] 翻案题是真实信号（判对），必须参与掌握度同步。
  const settleAndReversalResults = [...pendingResults, ...reversalResults]
  if (settleAndReversalResults.length > 0) {
    const masteryResults = settleAndReversalResults.filter(r => !(r.notAttempted && !r.isCorrect))
    if (masteryResults.length > 0) {
      try {
        await syncReviewResultsMastery({ studentId, results: masteryResults })
      } catch (error) {
        console.error(`[GradingFinalizer] mastery sync failed exam=${generatedExamId}:`, error.message)
      }
    }
  }

  return {
    total: normalizedResults.length,
    masteredCount,
    upgradedCount,
    resetCount,
    reversalCount: reversalResults.length,
    lifecycleChanges,
    settled: settleAndReversalResults.length,
    skipped: settledIds.size
  }
}
