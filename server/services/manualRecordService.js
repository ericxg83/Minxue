import { query as defaultQuery, transaction as defaultTransaction, TABLES } from '../config/neon.js'
import { buildWrongQuestionSnapshotSql } from '../utils/wrongQuestionSnapshot.js'
import { syncQuestionsKnowledgeAndMastery } from './knowledgeMasteryService.js'

// ============================================================
// 老师手批卷录入（manual record）
//
// 背景（2026-12-10）：老师自己出了一份复习卷、红笔手批完了，要求把结果
// 更新进数据库。此前只有「拍照上传 → AI 批改」一条路，手批结果无处落库：
// 错题不进错题本、判定流水没有、期末复习选题也看不到这份卷的对错。
//
// 本服务把一份已手批的卷按批改结算的同等口径写入：
//   tasks 一行（status=done，result.manualRecord=true 标记来源）、
//   questions 每题一行（is_correct + review_status=correct/wrong，
//     answer_source='manual_record'，ai_tags/manual_tags=录入时给的知识点）、
//   wrong_questions 只收错题（pending/new/error_count=1，含入册快照补齐）、
//   judgements 每题一条（source='manual_review'——老师人工最终判，
//     与复核改判同一来源口径，选题侧按最新判定取最终结论）、
//   事务后非阻塞同步知识点关联与掌握度（与批改管线同一入口）。
//
// 防重复：同学生 + 同卷名 + manualRecord 标记已存在 → 409 拒绝，
// 避免重试/误点把同一份卷录两遍、错题翻倍。
// ============================================================

function httpError(statusCode, message) {
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/** 纯函数：校验并归一化录入题目，返回 { questions, wrongCount, correctCount }。 */
export function normalizeManualQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    throw httpError(400, 'questions 必须是非空数组')
  }
  const questions = rawQuestions.map((raw, i) => {
    const content = String(raw?.content || '').trim()
    if (!content) throw httpError(400, `第 ${i + 1} 题缺少 content`)
    if (typeof raw?.isCorrect !== 'boolean') {
      throw httpError(400, `第 ${i + 1} 题缺少布尔型 isCorrect（老师手批结论）`)
    }
    return {
      questionNumber: Number.isFinite(raw.questionNumber) ? raw.questionNumber : i + 1,
      content,
      options: Array.isArray(raw.options) ? raw.options : null,
      // questions 表 CHECK 约束只允许 choice/fill/answer/judge，解答题归一为 answer
      questionType: raw.questionType === 'solution' ? 'answer' : (raw.questionType || null),
      subject: raw.subject || null,
      studentAnswer: raw.studentAnswer ?? null,
      answer: raw.answer ?? null,
      analysis: raw.analysis ?? null,
      isCorrect: raw.isCorrect,
      tags: Array.isArray(raw.tags) ? raw.tags.filter(Boolean).map(String) : [],
    }
  })
  return {
    questions,
    wrongCount: questions.filter(q => !q.isCorrect).length,
    correctCount: questions.filter(q => q.isCorrect).length,
  }
}

export async function recordManualPaper({ studentId, name, subject, questions: rawQuestions }, deps = {}) {
  const query = deps.query || defaultQuery
  const transaction = deps.transaction || defaultTransaction
  if (!studentId) throw httpError(400, '缺少 studentId')
  if (!name || !String(name).trim()) throw httpError(400, '缺少卷名 name')
  const { questions, wrongCount, correctCount } = normalizeManualQuestions(rawQuestions)

  const { rows: studentRows } = await query(
    `SELECT id, name FROM ${TABLES.STUDENTS} WHERE id = $1`, [studentId]
  )
  if (studentRows.length === 0) throw httpError(404, '学生不存在')

  const { rows: dupRows } = await query(
    `SELECT id FROM ${TABLES.TASKS}
     WHERE student_id = $1 AND original_name = $2 AND result->>'manualRecord' = 'true'
     LIMIT 1`,
    [studentId, name]
  )
  if (dupRows.length > 0) {
    throw httpError(409, `这份卷已经录入过了（task=${String(dupRows[0].id).slice(0, 8)}），拒绝重复录入`)
  }

  const inserted = await transaction(async (client) => {
    const q = (text, params) => client.query(text, params)
    const { rows: taskRows } = await q(
      `INSERT INTO ${TABLES.TASKS} (student_id, original_name, status, task_type, subject, result)
       VALUES ($1, $2, 'done', 'general', $3, $4) RETURNING id`,
      [studentId, name, subject || null,
       JSON.stringify({ progress: 100, manualRecord: true, source: 'teacher_hand_graded', totalQuestions: questions.length, correctCount, wrongCount })]
    )
    const taskId = taskRows[0].id

    const insertedQuestions = []
    for (const item of questions) {
      const { rows } = await q(
        `INSERT INTO ${TABLES.QUESTIONS}
         (task_id, student_id, question_number, content, options, question_type, subject,
          student_answer, answer, analysis, is_correct, review_status, status,
          answer_source, ai_tags, manual_tags, tags_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending','manual_record',$13,$13,'manual')
         RETURNING id`,
        [taskId, studentId, item.questionNumber, item.content,
         item.options ? JSON.stringify(item.options) : null,
         item.questionType, item.subject || subject || null,
         item.studentAnswer, item.answer, item.analysis,
         item.isCorrect, item.isCorrect ? 'correct' : 'wrong',
         JSON.stringify(item.tags)]
      )
      insertedQuestions.push({ ...item, id: rows[0].id })
    }

    const wrongIds = insertedQuestions.filter(x => !x.isCorrect).map(x => x.id)
    if (wrongIds.length > 0) {
      for (const item of insertedQuestions.filter(x => !x.isCorrect)) {
        await q(
          `INSERT INTO ${TABLES.WRONG_QUESTIONS}
           (student_id, question_id, subject, status, lifecycle_status, error_count, practice_count, created_at)
           VALUES ($1, $2, $3, 'pending', 'new', 1, 0, NOW())
           ON CONFLICT DO NOTHING`,
          [studentId, item.id, item.subject || subject || null]
        )
      }
      await q(buildWrongQuestionSnapshotSql(), [wrongIds, studentId])
    }

    for (const item of insertedQuestions) {
      await q(
        `INSERT INTO ${TABLES.JUDGEMENTS} (question_id, student_id, source, is_correct, metadata)
         VALUES ($1, $2, 'manual_review', $3, $4)`,
        [String(item.id), String(studentId), item.isCorrect,
         JSON.stringify({ manual_record: true, paper: name, task_id: taskId })]
      )
    }

    return { taskId, insertedQuestions }
  })

  // 知识点关联 + 掌握度：与批改管线同一入口，非阻塞（失败不回滚录入）
  let mastery = null
  try {
    mastery = await syncQuestionsKnowledgeAndMastery({
      studentId,
      questions: inserted.insertedQuestions.map(x => ({
        id: x.id,
        content: x.content,
        subject: x.subject || subject || null,
        options: x.options,
        ai_tags: x.tags,
        is_correct: x.isCorrect,
        answer_source: 'manual_record',
        parent_stem: null,
      })),
    })
  } catch (err) {
    console.warn('[ManualRecord] 掌握度同步失败（录入本身已落库）:', err.message)
  }

  return {
    taskId: inserted.taskId,
    studentName: studentRows[0].name,
    name,
    totalQuestions: questions.length,
    correctCount,
    wrongCount,
    mastery,
  }
}

/**
 * 翻转一道已录入题目的手批结论（老师复核后改判）。
 * 同步三处：questions.is_correct/review_status、wrong_questions 入册或移除、
 * judgements 追加一条 manual_review（最新判定为准，旧记录保留审计）。
 */
export async function flipManualVerdict({ questionId, isCorrect }, deps = {}) {
  const query = deps.query || defaultQuery
  const transaction = deps.transaction || defaultTransaction
  if (!questionId) throw httpError(400, '缺少 questionId')
  if (typeof isCorrect !== 'boolean') throw httpError(400, '缺少布尔型 isCorrect')

  const { rows } = await query(
    `SELECT id, student_id, subject, is_correct FROM ${TABLES.QUESTIONS} WHERE id = $1`,
    [questionId]
  )
  if (rows.length === 0) throw httpError(404, '题目不存在')
  const q = rows[0]
  if (q.is_correct === isCorrect) {
    return { questionId, isCorrect, changed: false }
  }

  await transaction(async (client) => {
    const run = (text, params) => client.query(text, params)
    await run(
      `UPDATE ${TABLES.QUESTIONS} SET is_correct = $2, review_status = $3, updated_at = NOW() WHERE id = $1`,
      [questionId, isCorrect, isCorrect ? 'correct' : 'wrong']
    )
    if (!isCorrect) {
      await run(
        `INSERT INTO ${TABLES.WRONG_QUESTIONS}
         (student_id, question_id, subject, status, lifecycle_status, error_count, practice_count, created_at)
         VALUES ($1, $2, $3, 'pending', 'new', 1, 0, NOW())
         ON CONFLICT DO NOTHING`,
        [q.student_id, questionId, q.subject]
      )
      await run(buildWrongQuestionSnapshotSql(), [[questionId], q.student_id])
    } else {
      await run(
        `DELETE FROM ${TABLES.WRONG_QUESTIONS} WHERE student_id = $1 AND question_id = $2`,
        [q.student_id, questionId]
      )
    }
    await run(
      `INSERT INTO ${TABLES.JUDGEMENTS} (question_id, student_id, source, is_correct, metadata)
       VALUES ($1, $2, 'manual_review', $3, $4)`,
      [String(questionId), String(q.student_id), isCorrect,
       JSON.stringify({ manual_record_flip: true, prior_value: q.is_correct })]
    )
  })
  return { questionId, isCorrect, changed: true }
}
