import { query as defaultQuery, transaction as defaultTransaction, TABLES } from '../config/neon.js'
import { calculateMastery } from './knowledgeMasteryService.js'

// ============================================================
// 任务改归属（上传时选错学生 → 整份作业挪到正确学生名下）
//
// 背景（2026-12-10）：老师把陆晨曦的作业上传到了余晨瑞名下并已批改。
// 此前系统没有任何改归属的入口，只能删了重传（浪费批改配额，且已写入的
// 错题/判定/掌握度还会留在错的学生名下）。
//
// 挪动范围（同一事务内完成）：
//   tasks.student_id、questions.student_id（该任务全部题目）、
//   wrong_questions.student_id（该任务题目对应的错题记录）、
//   judgements.student_id（TEXT 列，按字符串匹配）、
//   knowledge_mastery：按 history 里的 questionId 把本任务的作答条目
//   从旧学生行中摘出、并入新学生同 kp 行，聚合计数同步增减，
//   mastery 用与写入侧同一公式 calculateMastery 重算。
//
// 安全约束：任务处于 pending/processing（批改在途）时拒绝执行——
// worker 的 job 载荷里带着旧 studentId，在途写入会继续落到旧学生名下，
// 必须等批改结束（done/failed）后再挪。
// ============================================================

export const REASSIGN_BLOCKED_STATUSES = ['pending', 'processing']

/** history 末尾连续答对的条数（consecutive_correct 的重算口径）。 */
export function trailingCorrect(history) {
  let n = 0
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] && history[i].isCorrect) n++
    else break
  }
  return n
}

/**
 * 纯函数：规划掌握度条目的搬家。
 * 输入旧学生的全部 mastery 行与本任务题目 id 集合，
 * 输出每个受影响 kp 的 { kpId, kept, moved, movedCorrect, movedWrong }。
 * history 可能不是数组（脏数据）时按空处理，不抛错。
 */
export function planMasteryMove(oldRows, questionIdSet) {
  const plans = []
  for (const row of oldRows || []) {
    const history = Array.isArray(row.history) ? row.history : []
    const moved = []
    const kept = []
    for (const entry of history) {
      if (entry && questionIdSet.has(String(entry.questionId))) moved.push(entry)
      else kept.push(entry)
    }
    if (moved.length === 0) continue
    plans.push({
      kpId: row.kp_id,
      row,
      kept,
      moved,
      movedCorrect: moved.filter(e => e.isCorrect).length,
      movedWrong: moved.filter(e => !e.isCorrect).length,
    })
  }
  return plans
}

function httpError(statusCode, message) {
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/**
 * 把一份任务整份挪到另一个学生名下。
 * @returns {Promise<{taskId, fromStudentId, toStudentId, questions, wrongQuestions, judgements, masteryRows}>}
 */
export async function reassignTaskStudent({ taskId, newStudentId }, deps = {}) {
  const query = deps.query || defaultQuery
  const transaction = deps.transaction || defaultTransaction
  if (!taskId) throw httpError(400, '缺少 taskId')
  if (!newStudentId) throw httpError(400, '缺少目标学生 studentId')

  const { rows: taskRows } = await query(
    `SELECT id, student_id, status, original_name FROM ${TABLES.TASKS} WHERE id = $1`,
    [taskId]
  )
  if (taskRows.length === 0) throw httpError(404, '任务不存在')
  const task = taskRows[0]
  const oldStudentId = task.student_id
  if (String(oldStudentId) === String(newStudentId)) {
    throw httpError(400, '任务已经在该学生名下，无需挪动')
  }
  if (REASSIGN_BLOCKED_STATUSES.includes(task.status)) {
    throw httpError(409, `任务还在批改中（status=${task.status}），等批改结束后再挪，避免在途写入落到旧学生名下`)
  }

  const { rows: studentRows } = await query(
    `SELECT id, name FROM ${TABLES.STUDENTS} WHERE id = $1`,
    [newStudentId]
  )
  if (studentRows.length === 0) throw httpError(404, '目标学生不存在')

  return transaction(async (client) => {
    const q = (text, params) => client.query(text, params)

    const { rows: questionRows } = await q(
      `SELECT id FROM ${TABLES.QUESTIONS} WHERE task_id = $1`,
      [taskId]
    )
    const questionIds = questionRows.map(r => r.id)
    const questionIdSet = new Set(questionIds.map(String))

    await q(`UPDATE ${TABLES.TASKS} SET student_id = $1, updated_at = NOW() WHERE id = $2`,
      [newStudentId, taskId])
    const questionsRes = await q(
      `UPDATE ${TABLES.QUESTIONS} SET student_id = $1, updated_at = NOW() WHERE task_id = $2`,
      [newStudentId, taskId]
    )

    let wrongCount = 0
    let judgementCount = 0
    if (questionIds.length > 0) {
      const wrongRes = await q(
        `UPDATE ${TABLES.WRONG_QUESTIONS} SET student_id = $1
         WHERE student_id = $2 AND question_id = ANY($3::uuid[])`,
        [newStudentId, oldStudentId, questionIds]
      )
      wrongCount = wrongRes.rowCount || 0
      // judgements.question_id / student_id 是 TEXT 列（010 迁移），按字符串匹配
      const judgementRes = await q(
        `UPDATE ${TABLES.JUDGEMENTS} SET student_id = $1
         WHERE student_id = $2 AND question_id = ANY($3::text[])`,
        [String(newStudentId), String(oldStudentId), questionIds.map(String)]
      )
      judgementCount = judgementRes.rowCount || 0
    }

    // 掌握度：摘出本任务条目 → 旧行扣减、新行并入
    const { rows: oldMasteryRows } = await q(
      `SELECT * FROM ${TABLES.KNOWLEDGE_MASTERY} WHERE student_id = $1`,
      [oldStudentId]
    )
    const plans = planMasteryMove(oldMasteryRows, questionIdSet)
    for (const plan of plans) {
      const row = plan.row
      const total = Math.max(0, (row.total_questions || 0) - plan.moved.length)
      const correct = Math.max(0, (row.correct_questions || 0) - plan.movedCorrect)
      const wrong = Math.max(0, (row.wrong_questions || 0) - plan.movedWrong)
      if (total === 0) {
        // 这一行完全是本任务建的，摘完即删，不给旧学生留空壳
        await q(`DELETE FROM ${TABLES.KNOWLEDGE_MASTERY} WHERE student_id = $1 AND kp_id = $2`,
          [oldStudentId, plan.kpId])
      } else {
        const consecutive = trailingCorrect(plan.kept)
        const lastPracticed = plan.kept.length > 0 ? plan.kept[plan.kept.length - 1].date : null
        const mastery = calculateMastery({ total, correct, consecutiveCorrect: consecutive, lastPracticedAt: lastPracticed })
        await q(
          `UPDATE ${TABLES.KNOWLEDGE_MASTERY}
           SET mastery = $1, total_questions = $2, correct_questions = $3, wrong_questions = $4,
               consecutive_correct = $5, last_practiced_at = $6, history = $7, updated_at = NOW()
           WHERE student_id = $8 AND kp_id = $9`,
          [mastery, total, correct, wrong, consecutive, lastPracticed, JSON.stringify(plan.kept), oldStudentId, plan.kpId]
        )
      }

      const { rows: newRows } = await q(
        `SELECT * FROM ${TABLES.KNOWLEDGE_MASTERY} WHERE student_id = $1 AND kp_id = $2`,
        [newStudentId, plan.kpId]
      )
      if (newRows.length === 0) {
        const history = [...plan.moved].sort((a, b) => String(a.date).localeCompare(String(b.date)))
        const total = history.length
        const correct = plan.movedCorrect
        const wrong = plan.movedWrong
        const consecutive = trailingCorrect(history)
        const lastPracticed = history.length > 0 ? history[history.length - 1].date : null
        const mastery = calculateMastery({ total, correct, consecutiveCorrect: consecutive, lastPracticedAt: lastPracticed })
        await q(
          `INSERT INTO ${TABLES.KNOWLEDGE_MASTERY}
           (student_id, kp_id, mastery, total_questions, correct_questions, wrong_questions,
            consecutive_correct, last_practiced_at, history, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())`,
          [newStudentId, plan.kpId, mastery, total, correct, wrong, consecutive, lastPracticed, JSON.stringify(history)]
        )
      } else {
        const row = newRows[0]
        const existing = Array.isArray(row.history) ? row.history : []
        const history = [...existing, ...plan.moved]
          .sort((a, b) => String(a.date).localeCompare(String(b.date)))
          .slice(-50)
        const total = (row.total_questions || 0) + plan.moved.length
        const correct = (row.correct_questions || 0) + plan.movedCorrect
        const wrong = (row.wrong_questions || 0) + plan.movedWrong
        const consecutive = trailingCorrect(history)
        const lastPracticed = history.length > 0 ? history[history.length - 1].date : row.last_practiced_at
        const mastery = calculateMastery({ total, correct, consecutiveCorrect: consecutive, lastPracticedAt: lastPracticed })
        await q(
          `UPDATE ${TABLES.KNOWLEDGE_MASTERY}
           SET mastery = $1, total_questions = $2, correct_questions = $3, wrong_questions = $4,
               consecutive_correct = $5, last_practiced_at = $6, history = $7, updated_at = NOW()
           WHERE student_id = $8 AND kp_id = $9`,
          [mastery, total, correct, wrong, consecutive, lastPracticed, JSON.stringify(history), newStudentId, plan.kpId]
        )
      }
    }

    return {
      taskId,
      originalName: task.original_name,
      fromStudentId: oldStudentId,
      toStudentId: newStudentId,
      toStudentName: studentRows[0].name,
      questions: questionsRes.rowCount || 0,
      wrongQuestions: wrongCount,
      judgements: judgementCount,
      masteryRows: plans.length,
    }
  })
}
