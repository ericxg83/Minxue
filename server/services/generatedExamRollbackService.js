import { query as defaultQuery, transaction as defaultTransaction, TABLES } from '../config/neon.js'
import { calculateMastery } from './knowledgeMasteryService.js'
import { trailingCorrect } from './taskReassignService.js'

// ============================================================
// 删除重练卷并回滚（拿错试卷作答的纠正入口，2026-12-21）
//
// 背景：学生拿错试卷作答、答卷已上传批改。旧「删除这份卷」只删
// generated_exams 一行，答卷任务、题目行上被覆盖的判定/学生答案、
// 结算推进的错题档位与知识点掌握度全部留着 —— 卷没了，污染还在。
//
// 回滚范围（同一事务，任一步说不清就整单拒绝、不猜）：
//   1. 答卷任务（tasks.generated_exam_id = 本卷）软删，与删任务同口径；
//   2. 题目行恢复到交卷前：is_correct / student_answer 取交卷前最后一条
//      判定流水的值（无流水则 is_correct=null、student_answer=null），
//      本卷造成的「AI未判定」异常原因清掉；
//   3. 本卷产生的判定流水删除：结算审计（settlement_key=本卷）与
//      交卷后自动补判（auto_backfill 且学生答案与题目行一致）；
//   4. 知识点掌握度：摘掉交卷后本卷题目写入的 history 条目并扣减计数
//      （翻转冲正条目按翻转逆操作，不扣 total），mastery 同公式重算；
//   5. 错题本：结算时在审计 metadata 里留了结算前快照
//      （wrong_book_before，2026-12-21 起写入）的，按快照原样恢复
//      （结算新建的行则删除）；没有结算就没有错题本写入，不动。
//
// 安全约束（宁可拒绝、不得猜测恢复）：
//   - 答卷还在批改中（pending/processing）→ 拒绝，等批改结束；
//   - 交卷后出现人工判定（老师改判过）→ 拒绝，人工结论不自动撤销；
//   - 交卷后出现来源说不清的判定 / 掌握度条目（可能来自别的卷）→ 拒绝；
//   - 已结算但审计里没有结算前快照（2026-12-21 之前的旧卷）→ 拒绝，
//     档位逆推有歧义（mastered 判对可能原本就是 mastered），不许猜。
// ============================================================

const MANUAL_SOURCES = new Set([
  'manual_review', 'pc_edit', 'review_edit', 'pc_rejudge',
  'manual', 'manual_record', 'teacher_verified', 'teacher_hand_graded',
])

function httpError(statusCode, message) {
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/**
 * 纯函数：分类交卷后的判定流水。
 * @returns {{settlement: Array, autoBackfill: Array, blocking: Array}}
 *   settlement / autoBackfill = 本卷产生、可随卷删除；
 *   blocking = 人工判定或来源说不清，整单拒绝。
 */
export function classifyPostWindowJudgements(rows, examId, questionById) {
  const settlementKey = `generated_exam:${examId}:final`
  const settlement = []
  const autoBackfill = []
  const blocking = []
  for (const row of rows || []) {
    const meta = row.metadata || {}
    if (meta.settlement_key === settlementKey || String(meta.generated_exam_id || '') === String(examId)) {
      settlement.push(row)
      continue
    }
    if (MANUAL_SOURCES.has(row.source)) {
      blocking.push(row)
      continue
    }
    // 自动补判：交卷时未判出的题被补扫判掉，学生答案与题目行现值一致
    // 才认定是本卷的作答触发的；对不上就说不清来源，拒绝。
    const q = questionById?.get(String(row.question_id))
    if (row.source === 'auto_backfill' && q
      && row.student_answer != null && String(row.student_answer) === String(q.student_answer ?? '')) {
      autoBackfill.push(row)
      continue
    }
    blocking.push(row)
  }
  return { settlement, autoBackfill, blocking }
}

/**
 * 纯函数：规划掌握度回滚。
 * 只摘「交卷后 + 本卷可删判定涉及的题目」的 history 条目；
 * 交卷后出现其它本卷题目的条目说明可能有别的卷练过同一题 → blocking。
 */
export function planMasteryRollback(masteryRows, { questionIdSet, deletableQuestionIds, windowStart }) {
  const plans = []
  const blocking = []
  const start = new Date(windowStart).getTime()
  for (const row of masteryRows || []) {
    const history = Array.isArray(row.history) ? row.history : []
    const removed = []
    const kept = []
    for (const entry of history) {
      const qid = entry ? String(entry.questionId) : ''
      const at = entry?.date ? new Date(entry.date).getTime() : NaN
      const inWindow = questionIdSet.has(qid) && Number.isFinite(at) && at >= start
      if (!inWindow) { kept.push(entry); continue }
      if (deletableQuestionIds.has(qid)) removed.push(entry)
      else blocking.push({ kpId: row.kp_id, name: row.name || null, entry })
    }
    if (removed.length === 0) continue
    let total = row.total_questions || 0
    let correct = row.correct_questions || 0
    let wrong = row.wrong_questions || 0
    for (const entry of removed) {
      if (entry.reversal) {
        // 翻转冲正只对调一票、total 不变 ⇒ 逆操作同样只对调
        correct += entry.isCorrect ? -1 : 1
        wrong += entry.isCorrect ? 1 : -1
      } else {
        total -= 1
        if (entry.isCorrect) correct -= 1
        else wrong -= 1
      }
    }
    total = Math.max(0, total)
    correct = Math.min(total, Math.max(0, correct))
    wrong = Math.max(0, wrong)
    const consecutive = trailingCorrect(kept)
    const lastPracticed = kept.length > 0 ? kept[kept.length - 1].date : null
    plans.push({
      kpId: row.kp_id,
      name: row.name || null,
      row,
      kept,
      removed,
      before: {
        mastery: row.mastery, total: row.total_questions || 0,
        correct: row.correct_questions || 0, wrong: row.wrong_questions || 0,
      },
      after: {
        total, correct, wrong, consecutive, lastPracticed,
        mastery: calculateMastery({ total, correct, consecutiveCorrect: consecutive, lastPracticedAt: lastPracticed }),
      },
    })
  }
  return { plans, blocking }
}

/**
 * 删除一份重练卷并回滚它造成的判定/掌握度/错题档位。
 * @returns {Promise<object>} 回滚摘要（供前端如实展示恢复了什么）
 */
export async function deleteGeneratedExamWithRollback({ examId }, deps = {}) {
  const transaction = deps.transaction || defaultTransaction
  if (!examId) throw httpError(400, '缺少试卷 ID')

  return transaction(async (client) => {
    const q = (text, params) => client.query(text, params)

    const { rows: examRows } = await q(
      `SELECT * FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1 FOR UPDATE`, [examId]
    )
    if (examRows.length === 0) throw httpError(404, '试卷不存在')
    const exam = examRows[0]
    const studentId = exam.student_id
    const questionIds = (Array.isArray(exam.question_ids) ? exam.question_ids : [])
      .map(x => String(typeof x === 'object' ? x.id : x))
    const questionIdSet = new Set(questionIds)

    const { rows: taskRows } = await q(
      `SELECT id, status, created_at, deleted_at FROM ${TABLES.TASKS}
       WHERE generated_exam_id = $1 ORDER BY created_at ASC FOR UPDATE`, [examId]
    )
    const inFlight = taskRows.filter(t => ['pending', 'processing'].includes(t.status) && !t.deleted_at)
    if (inFlight.length > 0) {
      throw httpError(409, '这份卷的答卷还在批改中，等批改结束后再删，避免在途写入落回已恢复的数据上')
    }

    const summary = {
      examId, examName: exam.name, studentId,
      answerTasks: 0, questionsRestored: 0, judgementsDeleted: 0,
      wrongBookRestored: 0, masteryRows: [],
    }

    // 没交过卷：卷面题目行没被本卷动过，只删卷本身。
    if (taskRows.length === 0 || questionIds.length === 0) {
      await q(`DELETE FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`, [examId])
      return summary
    }

    const windowStart = taskRows[0].created_at

    const { rows: questionRows } = await q(
      `SELECT id, is_correct, student_answer, answer_source, review_status, status,
              answer_exception_reason
       FROM ${TABLES.QUESTIONS} WHERE id = ANY($1::uuid[]) FOR UPDATE`, [questionIds]
    )
    const questionById = new Map(questionRows.map(r => [String(r.id), r]))

    // 交卷前最后一条判定 = 恢复目标；交卷后的判定分类决定能不能删。
    const { rows: judgementRows } = await q(
      `SELECT id, question_id, source, is_correct, student_answer, metadata, created_at
       FROM ${TABLES.JUDGEMENTS}
       WHERE student_id = $1 AND question_id = ANY($2::text[])
       ORDER BY created_at ASC`,
      [String(studentId), questionIds]
    )
    const preByQuestion = new Map()
    const postRows = []
    for (const row of judgementRows) {
      if (new Date(row.created_at).getTime() < new Date(windowStart).getTime()) {
        preByQuestion.set(String(row.question_id), row)
      } else {
        postRows.push(row)
      }
    }
    const { settlement, autoBackfill, blocking } =
      classifyPostWindowJudgements(postRows, examId, questionById)
    if (blocking.length > 0) {
      const manual = blocking.filter(r => MANUAL_SOURCES.has(r.source)).length
      throw httpError(409, manual > 0
        ? '这份卷交卷后有老师人工改判过的题，人工结论不能自动撤销。这份卷先不删，找助理核对后再处理。'
        : '这份卷交卷后有来源说不清的判定记录（可能来自别的卷），为避免误删恢复错数据，这份卷先不删，找助理核对后再处理。')
    }
    const deletableJudgements = [...settlement, ...autoBackfill]
    const deletableQuestionIds = new Set(deletableJudgements.map(r => String(r.question_id)))

    // 错题本：有结算才有写入；每题取最早一条结算审计的结算前快照。
    const settledQuestionIds = [...new Set(settlement.map(r => String(r.question_id)))]
    const snapshotByQuestion = new Map()
    for (const row of settlement) {
      const qid = String(row.question_id)
      if (!snapshotByQuestion.has(qid) && row.metadata && 'wrong_book_before' in row.metadata) {
        snapshotByQuestion.set(qid, row.metadata.wrong_book_before)
      }
    }
    const missingSnapshot = settledQuestionIds.filter(qid => !snapshotByQuestion.has(qid))
    if (missingSnapshot.length > 0) {
      throw httpError(409, '这份卷已经结算过、错题档位被推进过，但结算时没留结算前快照（旧卷），档位无法原样恢复、不能靠猜。这份卷先不删，找助理核对后再处理。')
    }

    // 掌握度规划（先规划、确认无 blocking 再写）
    const { rows: masteryRows } = await q(
      `SELECT km.*, kp.name FROM ${TABLES.KNOWLEDGE_MASTERY} km
       LEFT JOIN ${TABLES.KNOWLEDGE_POINTS} kp ON kp.id = km.kp_id
       WHERE km.student_id = $1 FOR UPDATE OF km`, [studentId]
    )
    const { plans: masteryPlans, blocking: masteryBlocking } = planMasteryRollback(masteryRows, {
      questionIdSet, deletableQuestionIds, windowStart,
    })
    if (masteryBlocking.length > 0) {
      throw httpError(409, '这份卷的题目在交卷后还被别的练习动过掌握度，为避免把别的练习一起撤掉，这份卷先不删，找助理核对后再处理。')
    }

    // ── 落地 ──────────────────────────────────────────────
    for (const plan of masteryPlans) {
      if (plan.after.total === 0) {
        await q(`DELETE FROM ${TABLES.KNOWLEDGE_MASTERY} WHERE student_id = $1 AND kp_id = $2`,
          [studentId, plan.kpId])
      } else {
        await q(
          `UPDATE ${TABLES.KNOWLEDGE_MASTERY}
           SET mastery = $1, total_questions = $2, correct_questions = $3, wrong_questions = $4,
               consecutive_correct = $5, last_practiced_at = $6, history = $7, updated_at = NOW()
           WHERE student_id = $8 AND kp_id = $9`,
          [plan.after.mastery, plan.after.total, plan.after.correct, plan.after.wrong,
            plan.after.consecutive, plan.after.lastPracticed, JSON.stringify(plan.kept),
            studentId, plan.kpId]
        )
      }
      summary.masteryRows.push({ name: plan.name, before: plan.before, after: plan.after })
    }

    for (const qid of settledQuestionIds) {
      const before = snapshotByQuestion.get(qid)
      if (!before || !before.exists) {
        // 结算时新建的错题行：整行删掉，回到「不在册」
        await q(
          `DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
          [studentId, qid]
        )
      } else {
        await q(
          `UPDATE ${TABLES.WRONG_QUESTIONS}
           SET status = $1, lifecycle_status = $2, error_count = $3, practice_count = $4,
               updated_at = NOW()
           WHERE student_id = $5 AND question_id = $6`,
          [before.status, before.lifecycle_status, before.error_count, before.practice_count,
            studentId, qid]
        )
      }
      summary.wrongBookRestored++
    }

    for (const questionId of questionIds) {
      const current = questionById.get(questionId)
      if (!current) continue
      const pre = preByQuestion.get(questionId)
      const restoredAnswer = pre?.student_answer ?? null
      // 本卷造成的未判定异常原因清掉；已判出结论的题的异常标记可能早于本卷，不动。
      const clearException = current.is_correct == null
      await q(
        `UPDATE ${TABLES.QUESTIONS}
         SET is_correct = $1, student_answer = $2, answer_source = $3,
             answer_exception_reason = CASE WHEN $4 THEN NULL ELSE answer_exception_reason END,
             updated_at = NOW()
         WHERE id = $5`,
        [pre ? pre.is_correct : null, restoredAnswer,
          restoredAnswer ? 'recognized' : null, clearException, questionId]
      )
      summary.questionsRestored++
    }

    if (deletableJudgements.length > 0) {
      const res = await q(
        `DELETE FROM ${TABLES.JUDGEMENTS} WHERE id = ANY($1::bigint[])`,
        [deletableJudgements.map(r => r.id)]
      )
      summary.judgementsDeleted = res.rowCount || 0
    }

    const taskRes = await q(
      `UPDATE ${TABLES.TASKS} SET deleted_at = NOW(), updated_at = NOW()
       WHERE generated_exam_id = $1 AND deleted_at IS NULL`, [examId]
    )
    summary.answerTasks = taskRes.rowCount || 0

    await q(`DELETE FROM ${TABLES.GENERATED_EXAMS} WHERE id = $1`, [examId])
    return summary
  })
}
