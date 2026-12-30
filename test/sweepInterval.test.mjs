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
