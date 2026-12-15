// 2026-12-15 朱思诺 Day04 事故三道防线回归锁：
// ① slim 纯转录提示词无 answer/is_correct 字段（模型无处安放自解结果）
// ② 人工改判对→错档位回退口径
// ③ 填空逐字相同转人工闸存在于 slim 判定分支
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildSlimOCRPrompt } from '../server/config/ai.js'
import { demoteLifecycleOnManualFlip } from '../server/services/retrySettlementDecision.js'

test('slim 提示词只转录：无标准答案/判对错字段，含空题草稿隔离', () => {
  const p = buildSlimOCRPrompt()
  assert.ok(!p.includes('"answer"'), '不得要求输出标准答案')
  assert.ok(!p.includes('"is_correct"'), '不得要求判断对错')
  assert.ok(!p.includes('"analysis"'), '不得要求解析')
  assert.ok(p.includes('不解题'))
  assert.ok(p.includes('答题位置空着'))
  assert.ok(p.includes('草稿'))
  assert.ok(p.includes('"student_answer"'))
})

test('改判对→错档位回退：review_1→new、mastered→review_1、new 不动', () => {
  assert.equal(demoteLifecycleOnManualFlip('review_1'), 'new')
  assert.equal(demoteLifecycleOnManualFlip('mastered'), 'review_1')
  assert.equal(demoteLifecycleOnManualFlip('new'), 'new')
})

test('slim 判定分支含逐字相同转人工闸，改判结算含退档落地', () => {
  const worker = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8')
  assert.ok(worker.includes("reason: 'exact_match_suspect'"))
  assert.ok(worker.includes('{ slim: true }'))
  const fin = readFileSync(new URL('../server/services/gradingFinalizer.js', import.meta.url), 'utf8')
  assert.ok(fin.includes('demoteLifecycleOnManualFlip(preExistingWq.lifecycle_status)'))
  assert.ok(fin.includes('isManualFlipToWrong'))
})
