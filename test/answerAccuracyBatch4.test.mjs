// 答案准确性排查第四批（2026-12-15）：结算链路源码锁
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const fin = readFileSync(new URL('../server/services/gradingFinalizer.js', import.meta.url), 'utf8')
const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')

test('非人工重判不得推翻人工终态', () => {
  assert.ok(fin.includes('manualProtected'), '入口必须有人工终态闸')
  assert.ok(fin.includes("['wrong', 'wrong_no_book', 'exclude']"))
})

test('AI 判对不删错题行，仅人工改判对删除', () => {
  assert.ok(fin.includes('isCorrect === true && manualOverride === true'))
})

test('改判指纹含旧结论，翻回不被幂等吞', () => {
  assert.ok(fin.includes('`${oldIsCorrect}->${isCorrect}`'))
})

test('空题结算回写 null 不写 false', () => {
  assert.ok(fin.includes('result.notAttempted ? null : result.isCorrect'))
})

test('grade 端点校验卷/学生/题目归属', () => {
  assert.ok(index.includes('studentId 与试卷归属不一致'))
  assert.ok(index.includes('results 含不在本卷内的题目'))
})
