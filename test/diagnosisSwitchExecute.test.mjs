import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { executeApprovedDiagnosisSwitches } from '../server/services/diagnosisSwitchExecute.js'

function fakeDb(initial = {}) {
  const switches = { ...initial }
  const calls = []
  const q = async (sql, params) => {
    calls.push(sql)
    if (sql.includes('SELECT key, value FROM diag_switches')) {
      return { rows: Object.entries(switches).map(([key, value]) => ({ key, value })) }
    }
    if (sql.includes("SET pool_status = 'frozen'")) return { rows: [], rowCount: 2274 }
    if (sql.includes('INSERT INTO diag_switches')) {
      const key = sql.includes('daily_review_stopped') ? 'daily_review_stopped' : 'old_pool_frozen'
      switches[key] = JSON.parse(params[0])
      return { rows: [] }
    }
    throw new Error('unexpected sql: ' + sql)
  }
  return { q, switches, calls }
}

test('开关1+2执行一次并落库，冻结数取实际更新行数', async () => {
  const db = fakeDb()
  const r = await executeApprovedDiagnosisSwitches({ q: db.q, now: () => '2026-12-28T06:10:00Z' })
  assert.deepEqual(r.executed, ['stop-daily-review', 'freeze-old-pool'])
  assert.equal(r.frozenCount, 2274)
  assert.equal(db.switches.daily_review_stopped.stopped, true)
  assert.equal(db.switches.old_pool_frozen.count, 2274)
})

test('已执行过永不重跑，新增错题不被误冻', async () => {
  const db = fakeDb({ daily_review_stopped: { stopped: true }, old_pool_frozen: { frozen: true, count: 2274 } })
  const r = await executeApprovedDiagnosisSwitches({ q: db.q })
  assert.deepEqual(r.executed, [])
  assert.equal(db.calls.filter(s => s.includes('UPDATE')).length, 0)
})

test('开关3不动：执行模块绝不碰 generated_exams', () => {
  const src = readFileSync(new URL('../server/services/diagnosisSwitchExecute.js', import.meta.url), 'utf8')
  assert.ok(!/GENERATED_EXAMS|generated_exams\s+SET|status\s*=\s*'cancelled'/.test(src.replace(/绝不碰 generated_exams/, '')))
})
