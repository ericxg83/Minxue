/**
 * 回归锁：「拿错试卷作答，删卷必须把判定/掌握度恢复到交卷前」（2026-12-21）
 *
 * 报障（负责人截图）：陆晨曦《期末复习Day09-1216》是同学拿错试卷作答，
 * 要求删除这份试卷，并恢复原有的掌握度和对错数。
 *
 * 当时实测状态：答卷已批改（2 对 2 错 2 未判定），但结算没跑通
 * （worker 回环调用 /generated-exams/:id/grade 没带单口令恒 401），
 * 所以错题档位没被推进；污染只有三处 —— 题目行判定/学生答案被覆盖、
 * 1 题被自动补判判对并写入掌握度（3 个知识点各 +1 对）。
 * 旧「删除这份卷」只删 generated_exams 一行，三处污染全部留着。
 *
 * 本文件锁四件事：
 *   A. 判定流水分类：结算审计与自动补判可随卷删，人工判定整单拒绝；
 *   B. 掌握度回滚规划：只摘交卷后本卷条目、计数扣减、翻转条目只对调；
 *   C. 服务端到端（假 DB）：Day09 形态下题目恢复交卷前判定、补判流水
 *      删除、答卷软删、卷删除，错题本不动；
 *   D. 源码锁：worker 直调结算函数（不再 HTTP 回环）、结算审计带
 *      wrong_book_before 快照、删卷回滚接口存在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  classifyPostWindowJudgements,
  planMasteryRollback,
  deleteGeneratedExamWithRollback,
} from '../server/services/generatedExamRollbackService.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const EXAM_ID = '3a26e30c-3113-47f2-a067-98471b875085'
const WINDOW = '2026-12-17T09:39:54.107Z'

// ── A. 判定流水分类 ──────────────────────────────────────
test('分类：结算审计与自动补判可删，人工判定拒绝', () => {
  const questionById = new Map([['q3', { id: 'q3', student_answer: '2027' }]])
  const rows = [
    { id: 1, question_id: 'q1', source: 'manual_review', metadata: { settlement_key: `generated_exam:${EXAM_ID}:final` } },
    { id: 2, question_id: 'q3', source: 'auto_backfill', student_answer: '2027', metadata: {} },
    { id: 3, question_id: 'q2', source: 'pc_edit', metadata: {} },
    { id: 4, question_id: 'q4', source: 'auto_backfill', student_answer: '别的卷的答案', metadata: {} },
  ]
  const { settlement, autoBackfill, blocking } = classifyPostWindowJudgements(rows, EXAM_ID, questionById)
  assert.deepEqual(settlement.map(r => r.id), [1])
  assert.deepEqual(autoBackfill.map(r => r.id), [2])
  assert.deepEqual(blocking.map(r => r.id), [3, 4], '人工判定与答案对不上的补判都必须拒绝，不能猜')
})

// ── B. 掌握度回滚规划 ────────────────────────────────────
test('掌握度：只摘交卷后本卷条目，计数与连对重算', () => {
  const rows = [{
    kp_id: 'kp1', name: '代入法求参数', mastery: 81,
    total_questions: 4, correct_questions: 3, wrong_questions: 1,
    history: [
      { date: '2026-11-27T11:40:01.808Z', isCorrect: false, questionId: 'q3' },
      { date: '2026-11-27T11:40:02.088Z', isCorrect: true, questionId: 'other' },
      { date: '2026-12-15T00:56:58.660Z', isCorrect: true, questionId: 'other2' },
      { date: '2026-12-17T10:20:08.092Z', isCorrect: true, questionId: 'q3' },
    ],
  }]
  const { plans, blocking } = planMasteryRollback(rows, {
    questionIdSet: new Set(['q3']),
    deletableQuestionIds: new Set(['q3']),
    windowStart: WINDOW,
  })
  assert.equal(blocking.length, 0)
  assert.equal(plans.length, 1)
  assert.deepEqual(
    { total: plans[0].after.total, correct: plans[0].after.correct, wrong: plans[0].after.wrong, consecutive: plans[0].after.consecutive },
    { total: 3, correct: 2, wrong: 1, consecutive: 2 }
  )
  assert.equal(plans[0].kept.length, 3, '交卷前的同题条目是原始错题记录，必须保留')
})

test('掌握度：交卷后同题条目说不清来源 → blocking，不摘', () => {
  const rows = [{
    kp_id: 'kp1', name: '方程', mastery: 62,
    total_questions: 26, correct_questions: 15, wrong_questions: 11,
    history: [{ date: '2026-12-18T00:00:00.000Z', isCorrect: true, questionId: 'q2' }],
  }]
  const { plans, blocking } = planMasteryRollback(rows, {
    questionIdSet: new Set(['q2']),
    deletableQuestionIds: new Set(),
    windowStart: WINDOW,
  })
  assert.equal(plans.length, 0)
  assert.equal(blocking.length, 1)
})

test('掌握度：翻转冲正条目逆操作只对调一票，total 不变', () => {
  const rows = [{
    kp_id: 'kp1', name: '方程', mastery: 60,
    total_questions: 10, correct_questions: 6, wrong_questions: 4,
    history: [
      { date: '2026-12-01T00:00:00.000Z', isCorrect: false, questionId: 'q1' },
      { date: '2026-12-17T12:00:00.000Z', isCorrect: true, questionId: 'q1', reversal: true, from: false },
    ],
  }]
  const { plans } = planMasteryRollback(rows, {
    questionIdSet: new Set(['q1']),
    deletableQuestionIds: new Set(['q1']),
    windowStart: WINDOW,
  })
  assert.equal(plans[0].after.total, 10)
  assert.equal(plans[0].after.correct, 5)
  assert.equal(plans[0].after.wrong, 5)
})

// ── C. 服务端到端（假 DB，Day09 形态）────────────────────
function fakeDb({ postJudgements = [], settlementRows = [] } = {}) {
  const writes = []
  const exam = {
    id: EXAM_ID, name: '期末复习Day09-1216', student_id: 'stu1',
    question_ids: ['q1', 'q2', 'q3'],
  }
  const client = {
    async query(sql, params) {
      const s = sql.replace(/\s+/g, ' ')
      if (s.startsWith('UPDATE') || s.startsWith('DELETE')) {
        writes.push({ sql: s, params })
        return { rows: [], rowCount: 1 }
      }
      if (s.includes('FROM generated_exams') && s.includes('FOR UPDATE')) return { rows: [exam] }
      if (s.includes('FROM tasks') && s.includes('generated_exam_id')) {
        return { rows: [{ id: 'task1', status: 'done', created_at: WINDOW, deleted_at: null }] }
      }
      if (s.includes('FROM questions')) {
        return { rows: [
          { id: 'q1', is_correct: null, student_answer: '', answer_source: 'blank', review_status: 'wrong', status: 'wrong', answer_exception_reason: null },
          { id: 'q2', is_correct: true, student_answer: 'x=-1', answer_source: 'recognized', review_status: null, status: 'pending', answer_exception_reason: null },
          { id: 'q3', is_correct: true, student_answer: '2027', answer_source: 'recognized', review_status: null, status: 'pending', answer_exception_reason: null },
        ] }
      }
      if (s.includes('FROM judgements')) {
        return { rows: [
          { id: 11, question_id: 'q1', source: 'manual_review', is_correct: false, student_answer: null, metadata: {}, created_at: '2026-12-15T14:13:25.000Z' },
          { id: 12, question_id: 'q2', source: 'ai_answer_gen', is_correct: false, student_answer: 'x=1/5', metadata: {}, created_at: '2026-12-02T11:29:28.000Z' },
          { id: 13, question_id: 'q3', source: 'ai_ocr', is_correct: false, student_answer: null, metadata: {}, created_at: '2026-11-27T11:38:08.000Z' },
          ...settlementRows,
          ...postJudgements,
        ] }
      }
      if (s.includes('FROM knowledge_mastery')) {
        return { rows: [{
          kp_id: 'kp1', name: '代入法求参数', mastery: 81,
          total_questions: 4, correct_questions: 3, wrong_questions: 1,
          history: [
            { date: '2026-11-27T11:40:01.808Z', isCorrect: false, questionId: 'q3' },
            { date: '2026-12-17T10:20:08.092Z', isCorrect: true, questionId: 'q3' },
          ],
        }] }
      }
      throw new Error(`fakeDb 未覆盖的 SQL: ${s}`)
    },
  }
  return { writes, deps: { transaction: async (cb) => cb(client) } }
}

test('端到端：题目恢复交卷前、补判流水删除、答卷软删、卷删除、错题本不动', async () => {
  const { writes, deps } = fakeDb({
    postJudgements: [
      { id: 13417, question_id: 'q3', source: 'auto_backfill', is_correct: true, student_answer: '2027', metadata: {}, created_at: '2026-12-17T10:20:08.000Z' },
    ],
  })
  const summary = await deleteGeneratedExamWithRollback({ examId: EXAM_ID }, deps)
  assert.equal(summary.questionsRestored, 3)
  assert.equal(summary.judgementsDeleted, 1)
  assert.equal(summary.wrongBookRestored, 0, '没结算就没有错题本写入，不许动错题本')
  assert.equal(summary.masteryRows.length, 1)
  assert.equal(summary.masteryRows[0].after.total, 3)
  assert.equal(summary.masteryRows[0].after.correct, 2)

  const questionWrites = writes.filter(w => w.sql.includes('UPDATE questions'))
  assert.equal(questionWrites.length, 3)
  // q2 恢复交卷前判定（错）与交卷前学生答案；q3 同理
  const q2 = questionWrites.find(w => w.params[4] === 'q2')
  assert.equal(q2.params[0], false)
  assert.equal(q2.params[1], 'x=1/5')
  const q3 = questionWrites.find(w => w.params[4] === 'q3')
  assert.equal(q3.params[0], false)
  assert.equal(q3.params[1], null)

  assert.ok(writes.some(w => w.sql.includes('DELETE FROM judgements')), '补判流水必须删除')
  assert.ok(writes.some(w => w.sql.includes('UPDATE tasks') && w.sql.includes('deleted_at')), '答卷软删')
  assert.ok(writes.some(w => w.sql.includes('DELETE FROM generated_exams')), '卷删除')
  assert.ok(!writes.some(w => /^(UPDATE|DELETE FROM) wrong_questions/.test(w.sql)), '错题本零写入')
})

test('端到端：交卷后有人工改判 → 409 拒绝且零写入', async () => {
  const { writes, deps } = fakeDb({
    postJudgements: [
      { id: 99, question_id: 'q2', source: 'pc_edit', is_correct: false, student_answer: 'x=-1', metadata: {}, created_at: '2026-12-18T00:00:00.000Z' },
    ],
  })
  await assert.rejects(
    () => deleteGeneratedExamWithRollback({ examId: EXAM_ID }, deps),
    (err) => err.statusCode === 409 && /人工/.test(err.message)
  )
  assert.equal(writes.length, 0)
})

test('端到端：已结算但无结算前快照（旧卷）→ 409 拒绝且零写入', async () => {
  const { writes, deps } = fakeDb({
    settlementRows: [
      { id: 50, question_id: 'q2', source: 'manual_review', is_correct: true, student_answer: null,
        metadata: { settlement_key: `generated_exam:${EXAM_ID}:final` }, created_at: '2026-12-17T09:42:30.000Z' },
    ],
  })
  await assert.rejects(
    () => deleteGeneratedExamWithRollback({ examId: EXAM_ID }, deps),
    (err) => err.statusCode === 409 && /快照/.test(err.message)
  )
  assert.equal(writes.length, 0)
})

// ── D. 源码锁 ────────────────────────────────────────────
test('源码锁：worker 直调结算、结算带快照、回滚接口存在', () => {
  const worker = readFileSync(join(ROOT, 'server/worker.js'), 'utf8')
  assert.ok(worker.includes('finalizeGeneratedExamResults({'), 'worker 必须直调结算函数')
  assert.ok(!worker.includes('callGradeEndpoint'), 'HTTP 回环结算不得复活（单口令下恒 401）')

  const finalizer = readFileSync(join(ROOT, 'server/services/gradingFinalizer.js'), 'utf8')
  assert.ok(finalizer.includes('wrong_book_before'), '结算审计必须带结算前快照')

  const index = readFileSync(join(ROOT, 'server/index.js'), 'utf8')
  assert.ok(index.includes('/delete-with-rollback'), '删卷回滚接口必须存在')
})
