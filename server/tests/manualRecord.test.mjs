// 老师手批卷录入的最小自检（不连数据库）。
// 切出 normalizeManualQuestions 纯函数直接验证；静态断言接线：
// 端点存在、防重复录入 409、错题入册+快照、判定 manual_review、掌握度同步。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const svcSrc = readFileSync(join(serverDir, 'services', 'manualRecordService.js'), 'utf8')
const indexSrc = readFileSync(join(serverDir, 'index.js'), 'utf8')

function loadPureParts() {
  const start = svcSrc.indexOf('function httpError')
  const end = svcSrc.indexOf('export async function recordManualPaper')
  assert.ok(start > 0 && end > start, '应能定位纯函数段')
  const segment = svcSrc.slice(start, end).replaceAll('export function', 'function')
  return new Function(`${segment}; return { normalizeManualQuestions }`)()
}

test('normalizeManualQuestions: 对错计数与字段归一化', () => {
  const { normalizeManualQuestions } = loadPureParts()
  const { questions, wrongCount, correctCount } = normalizeManualQuestions([
    { content: '18 的因数有几个', isCorrect: true, tags: ['因数'] },
    { content: '50 与 51 的最大公因数', isCorrect: false, studentAnswer: '25', answer: '1' },
  ])
  assert.equal(questions.length, 2)
  assert.equal(correctCount, 1)
  assert.equal(wrongCount, 1)
  assert.equal(questions[0].questionNumber, 1)
  assert.deepEqual(questions[0].tags, ['因数'])
  assert.equal(questions[1].studentAnswer, '25')
})

test('normalizeManualQuestions: 缺结论/缺题干直接拒绝', () => {
  const { normalizeManualQuestions } = loadPureParts()
  assert.throws(() => normalizeManualQuestions([]), /非空数组/)
  assert.throws(() => normalizeManualQuestions([{ isCorrect: true }]), /缺少 content/)
  assert.throws(() => normalizeManualQuestions([{ content: 'x' }]), /isCorrect/)
})

test('接线: 端点/防重复/错题入册快照/判定来源/掌握度同步', () => {
  assert.ok(indexSrc.includes("app.post('/api/tasks/manual-record'"), '端点应存在')
  assert.ok(indexSrc.includes('recordManualPaper'), '端点应调用服务层')
  assert.ok(svcSrc.includes("result->>'manualRecord' = 'true'"), '应有防重复录入检查')
  assert.ok(svcSrc.includes('409'), '重复录入应 409')
  assert.ok(svcSrc.includes('buildWrongQuestionSnapshotSql'), '错题入册应补快照')
  assert.ok(svcSrc.includes("'manual_review'"), '判定来源应为老师人工最终判')
  assert.ok(svcSrc.includes('syncQuestionsKnowledgeAndMastery'), '应同步知识点与掌握度')
  assert.ok(svcSrc.includes("answer_source"), '题目应标记录入来源')
})
