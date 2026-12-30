// 带宽降级开关回归（2026-12-30）：默认不拉长，BANDWIDTH_DEGRADED=1 拉长4倍，
// 显式倍数优先且封顶12，非法值回落默认。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sweepIntervalMs } from '../server/utils/sweepInterval.js'

test('默认间隔不变', () => {
  assert.equal(sweepIntervalMs(300_000, {}), 300_000)
})
test('降级开关拉长4倍', () => {
  assert.equal(sweepIntervalMs(300_000, { BANDWIDTH_DEGRADED: '1' }), 1_200_000)
})
test('显式倍数优先并封顶', () => {
  assert.equal(sweepIntervalMs(1000, { SWEEP_INTERVAL_FACTOR: '2', BANDWIDTH_DEGRADED: '1' }), 2000)
  assert.equal(sweepIntervalMs(1000, { SWEEP_INTERVAL_FACTOR: '99' }), 12000)
})
test('非法倍数回落', () => {
  assert.equal(sweepIntervalMs(1000, { SWEEP_INTERVAL_FACTOR: 'abc' }), 1000)
  assert.equal(sweepIntervalMs(1000, { SWEEP_INTERVAL_FACTOR: '0' }), 1000)
})

// 同类漏网锁（2026-12-30 10:00 轮）：降级开关须覆盖全部周期巡检，
// 只留批改主链路恢复/Redis 探活/每日用量巡检/手动 env 的 answerBackfill 不拉长。
import { readFileSync } from 'node:fs'
test('全部周期巡检都接降级开关', () => {
  const files = [
    'server/services/unjudgedRejudgeSweep.js',
    'server/services/choiceAnswerLetterSweep.js',
    'server/services/stemTruncationSweep.js',
    'server/services/figureTextStripRepairSweep.js',
    'server/services/referenceFragmentRepairSweep.js',
    'server/services/paperImageAuditSweep.js',
    'server/services/lostPaperRecoverySweep.js',
    'server/services/figureRecropSweep.js',
    'server/services/figureRelocateSweep.js',
    'server/services/wrongGateRequeue.js',
    'server/services/pageNumberAuditSweep.js',
    'server/index.js',
  ]
  for (const f of files) {
    assert.match(readFileSync(f, 'utf8'), /sweepIntervalMs\(/, f)
  }
})
