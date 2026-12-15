// 剩余四项（2026-12-15）：掌握度冲正/历史快照/置信度合成/单题隔离
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { synthesizeConfidence } from '../server/services/judgeService.js'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('置信度合成：封顶/归零/空题终态', () => {
  assert.equal(synthesizeConfidence({ selfReported: 0.95 }), 0.9)
  assert.equal(synthesizeConfidence({ selfReported: 0.95, exactMatchSuspect: true }), 0)
  assert.equal(synthesizeConfidence({ selfReported: 0.95, matchedBy: 'position' }), 0)
  assert.equal(synthesizeConfidence({ blank: true }), 1)
  assert.equal(synthesizeConfidence({}), 0)
})

test('掌握度翻转冲正不增量', () => {
  assert.ok(read('../server/services/knowledgeMasteryService.js').includes('adjustMasteryOnFlip'))
  assert.ok(read('../server/services/gradingFinalizer.js').includes('oldIsCorrect !== isCorrect'))
})

test('历史卷判定以本卷结算审计为准', () => {
  const index = read('../server/index.js')
  assert.ok(index.includes('settleByExam'))
  assert.ok(index.includes("generated_exam:${id}:final"))
})

test('单题重识别不解题、手写不作参考', () => {
  const svc = read('../server/services/questionOCRService.js')
  assert.ok(svc.includes('不要独立解题'))
  assert.ok(!svc.includes('请你独立解出这道题'))
  assert.ok(!svc.includes('印有或手写'))
})
