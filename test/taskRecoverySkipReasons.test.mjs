// 回归锁：failed 任务恢复诊断必须带 skipReasons（2026-12-16）。
// 此前 health.taskRecovery 只报 scanned/recovered/skipped 计数，skipped>0 时
// 分不清「配额等待（预期、跨日自动推进）」与「永久黑名单/真卡住」，
// 每轮不变量核查（failed 挂等待应为 0）留不下可判读的证据。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const src = readFileSync(resolve(ROOT, 'server/pendingTaskRecovery.js'), 'utf8').replace(/\r\n/g, '\n')

function scanFailedBody() {
  const start = src.indexOf('async scanFailedTasks()')
  assert.ok(start > 0, '未找到 scanFailedTasks')
  const end = src.indexOf('async scanProcessingStuck()', start)
  assert.ok(end > start, '未找到 scanFailedTasks 结束标记')
  return src.slice(start, end)
}

test('scanFailedTasks: 每条跳过出口都记 skipReasons 类别', () => {
  const body = scanFailedBody()
  for (const reason of ['quota-waiting', 'transient-cooldown']) {
    assert.ok(body.includes(`'${reason}'`), `跳过类别 ${reason} 未记诊断，health 分不清等待与卡住`)
  }
  assert.ok(body.includes('noteSkip(verdict.kind'), '黑名单跳过须按 verdict.kind 记类别')
  assert.ok(body.includes('inFlightCount++'), '已在队列的任务须单列 inFlight 计数')
})

test('scanFailedTasks: 诊断保留旧字段并带 skipReasons/inFlight', () => {
  const body = scanFailedBody()
  const writes = body.match(/_recoveryDiagnostics = \{[\s\S]*?\n\s*\}/g) || []
  assert.ok(writes.length >= 2, '零行与正常两条诊断写入都应在')
  for (const w of writes) {
    for (const field of ['scanned', 'recovered', 'skipped', 'skipReasons', 'inFlight']) {
      assert.ok(w.includes(field), `诊断缺字段 ${field}: ${w}`)
    }
  }
})
