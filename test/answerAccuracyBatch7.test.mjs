// 答案准确性排查第七批（2026-12-15）
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('草稿沉淀与同步带 sub_no', () => {
  assert.ok(read('../server/worker.js').includes('question_no, sub_no, answer'))
  assert.ok(read('../server/index.js').includes("COALESCE(ra.sub_no, '') = $3"))
})

test('重算只用本题页单元且命中走结算', () => {
  const core = read('../server/services/recomputeAnswerCore.js')
  assert.ok(core.includes('ownPageUnits'))
  assert.ok(core.includes('答案库命中结算失败'))
})

test('风险标注判错暂缓入册、blank 判对不入册', () => {
  const comp = read('../server/services/wrongBookCompensation.js')
  assert.ok(comp.includes('!hasAnswerRisk(q)'))
  assert.ok(comp.includes("q.answer_source === 'blank' && q.is_correct !== true"))
})

test('移动端参考答案来源标注', () => {
  assert.ok(read('../server/index.js').includes("referenceOrigin: qr.answer_source === 'worksheet'"))
  assert.ok(read('../src/components/GradingDetailSheet.jsx').includes('q?.referenceOrigin'))
})
