// 答案准确性排查第五批（2026-12-15）：展示统计口径
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { classifyQuestionResult, sqlWrongExpr, sqlUnjudgedExpr } from '../server/utils/questionResultCaliber.js'

test('空题终态归错桶不进未判定', () => {
  assert.equal(classifyQuestionResult({ is_correct: null, answer_source: 'blank', review_status: null }), 'wrong')
  assert.equal(classifyQuestionResult({ is_correct: null, answer_source: 'recognized', review_status: null }), 'unjudged')
  assert.equal(classifyQuestionResult({ is_correct: null, answer_source: 'blank', review_status: 'correct' }), 'correct')
  assert.ok(sqlWrongExpr().includes("answer_source = 'blank'"))
  assert.ok(sqlUnjudgedExpr().includes("IS DISTINCT FROM 'blank'"))
})

test('改判后重算 task 统计 / 作业卡待处理读真实值（源码锁）', () => {
  const fin = readFileSync(new URL('../server/services/gradingFinalizer.js', import.meta.url), 'utf8')
  assert.ok(fin.includes('recalcTaskStatsForQuestion'))
  const vue = readFileSync(new URL('../src/workbench/views/GradeCenterWorkbench.vue', import.meta.url), 'utf8')
  assert.ok(vue.includes('task.result?.pendingCount'))
  assert.ok(!vue.includes("pendingCount: state.workflowStatus === 'completed' ? 0 : questionCount"))
})
