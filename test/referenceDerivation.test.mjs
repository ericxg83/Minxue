// 回归锁（2026-12-26 用户拍板 A+B）：
// A 新生成的解答/证明类参考答案必须带推导，只有结论无推导拒收转人工；
// B 存量结论型参考抽样重算审计只分类不改存量。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  needsReferenceDerivation, hasReferenceDerivation, checkReferenceDerivation,
  DERIVATION_MISSING_REASON,
} from '../server/utils/referenceDerivation.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = p => fs.readFileSync(path.join(root, p), 'utf8')

test('解答/证明类必须带推导，选择/填空/作文不管', () => {
  assert.equal(needsReferenceDerivation({ questionType: 'answer' }), true)
  assert.equal(needsReferenceDerivation({ questionType: 'proof' }), true)
  assert.equal(needsReferenceDerivation({ questionType: 'choice' }), false)
  assert.equal(needsReferenceDerivation({ questionType: 'fill' }), false)
  assert.equal(needsReferenceDerivation({ questionType: 'essay', content: '写一篇作文' }), false)
  assert.equal(needsReferenceDerivation({ content: '求证：△ABC 是等腰三角形' }), true)
})

test('只有结论的 analysis 不算推导', () => {
  assert.equal(hasReferenceDerivation('', '5'), false)
  assert.equal(hasReferenceDerivation('答案为 5', '5'), false)
  assert.equal(hasReferenceDerivation('所以答案是 5。', '5'), false)
  assert.equal(hasReferenceDerivation('5', '5'), false)
  assert.equal(hasReferenceDerivation(null, 'x=3'), false)
})

test('有实质步骤的 analysis 算推导', () => {
  assert.equal(hasReferenceDerivation('由勾股定理得 AB²=3²+4²=25，所以 AB=5。答案为 5', '5'), true)
  assert.equal(hasReferenceDerivation('∵AD=BC，∴四边形 ABCD 是平行四边形。最终答案 平行四边形', '平行四边形'), true)
  assert.equal(hasReferenceDerivation('先把方程移项得 2x=6。再两边同除以 2。解得 x=3', 'x=3'), true)
})

test('checkReferenceDerivation：拒收只有结论的解答题，放行填空与占位', () => {
  assert.equal(checkReferenceDerivation({
    questionType: 'answer', content: '求 AB 的长', answer: '5', analysis: '答案为 5',
  }), DERIVATION_MISSING_REASON)
  assert.equal(checkReferenceDerivation({
    questionType: 'answer', content: '求 AB 的长', answer: '5',
    analysis: '由勾股定理得 AB²=3²+4²=25，所以 AB=5。答案为 5',
  }), null)
  assert.equal(checkReferenceDerivation({
    questionType: 'fill', content: 'AB=___', answer: '5', analysis: '',
  }), null)
  assert.equal(checkReferenceDerivation({
    questionType: 'answer', content: '求 AB', answer: '待人工补充', analysis: '',
  }), null)
})

test('生成提示词明写推导必填', () => {
  const ai = read('server/config/ai.js')
  assert.match(ai, /推导必填/)
  assert.match(ai, /只有结论无推导的产出会被系统拒收/)
})

test('全部生成入口都传题型并过推导闸', () => {
  const worker = read('server/worker.js')
  assert.match(worker, /derivation-missing/)
  assert.ok((worker.match(/questionType: q\.question_type|questionType: q\?\.question_type/g) || []).length >= 4)
  assert.match(read('server/services/recomputeAnswerCore.js'), /questionType: q\.question_type/)
  assert.match(read('server/index.js'), /questionType: q\.question_type/)
  assert.match(read('server/' + 'fixExistingAnswers.js'), /questionType: q\.question_type/)
})

test('B 审计：确定性抽样、只落审计表不改 questions 参考', () => {
  const audit = read('server/services/referenceAuditSweep.js')
  assert.match(audit, /md5\(q\.id::text/)
  assert.match(audit, /INSERT INTO reference_answer_audits/)
  assert.doesNotMatch(audit, /UPDATE\s+\$\{TABLES\.QUESTIONS\}|UPDATE questions/)
  assert.match(audit, /manual_confirmed/)
})
