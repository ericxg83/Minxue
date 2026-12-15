// 答案准确性排查第六批（2026-12-15）：识别分歧与对位
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const worker = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8')

test('空值占位形态一律 blank', () => {
  assert.ok(worker.includes("null|none|无|空|未填"))
  assert.ok(worker.includes('□☐○◇'))
})

test('hybrid 空/有分歧转人工且对齐含 sub_no', () => {
  assert.ok(worker.includes('priBlank !== secBlank'))
  assert.ok(worker.includes('`${no}(${sub})`'))
  assert.ok(!worker.includes('filled += 1\n      return { ...q, student_answer: secStu }'))
})

test('slim 位置对位转人工', () => {
  assert.ok(worker.includes("matchedBy === 'position'"))
  assert.ok(worker.includes("reason: 'position_match'"))
})

test('主批改 P3 逐字相同透传到重判转人工', () => {
  assert.ok(worker.includes('_exactMatchSuspect'))
  assert.ok(worker.includes('q._exactMatchSuspect && gradingResult.isCorrect === true'))
})
