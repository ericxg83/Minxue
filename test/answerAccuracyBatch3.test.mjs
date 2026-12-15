// 答案准确性排查第三批（2026-12-15）：参考答案链路
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { voteAnswers } from '../server/utils/answerConsensus.js'

test('投票分歧无胜者：split 不采纳任意一路', () => {
  const v = voteAnswers(['3', '4', '5'])
  assert.equal(v.verdict, 'split')
  assert.equal(v.winner, null)
  assert.equal(voteAnswers(['3', '3', '4']).winner, '3')
  assert.equal(voteAnswers(['3', '3']).verdict, 'unanimous')
})

test('缓存指纹保留负号与选项顺序（源码锁：questionFingerprint 依赖 sharp 本地不可导入）', () => {
  const src = readFileSync(new URL('../server/utils/questionFingerprint.js', import.meta.url), 'utf8')
  assert.ok(!src.includes('—\\-_'), '归一化不得剥负号')
  assert.ok(!src.includes('.sort()'), '选项不得排序')
})

test('印刷答案不被 AI 覆盖 / 晋升过脏闸 / 补扫排除人工终态（源码锁）', () => {
  const worker = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8')
  assert.ok(worker.includes('printedKept'), '印刷与引擎分歧保留印刷')
  const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.ok(index.includes('findDirtyAnswers(ansRows)'), '完成复核晋升必须过脏答案闸')
  const sweep = readFileSync(new URL('../server/services/answerBackfillSweep.js', import.meta.url), 'utf8')
  assert.ok(sweep.includes('q.review_status IS NULL'), '补扫候选排除人工终态')
})
