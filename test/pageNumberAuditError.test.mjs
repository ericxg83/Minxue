import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAuditError, shapeAuditSamples } from '../server/services/pageNumberAuditSweep.js'

test('AggregateError 展开内层错误码，不只报四个字', () => {
  const e = new AggregateError([
    Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:5432'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('connect ETIMEDOUT 5.6.7.8:5432'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('connect ECONNREFUSED 9.9.9.9:5432'), { code: 'ECONNREFUSED' }),
  ])
  const s = formatAuditError(e)
  assert.match(s, /ECONNREFUSED/)
  assert.match(s, /ETIMEDOUT/)
  assert.equal(s.match(/ECONNREFUSED/g).length, 1, '重复错误码去重')
})

test('普通错误原样保留并截断', () => {
  assert.equal(formatAuditError(new Error('relation "x" does not exist')), 'relation "x" does not exist')
  assert.equal(formatAuditError(new Error('x'.repeat(500))).length, 200)
  assert.equal(formatAuditError(null), 'unknown')
})

test('审计样本只留卷号前缀+页数+题数，截断12条丢坏行', () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({
    task: String(i).padStart(8, '0'), images: 3, questions: 20, student: '不应透传',
  }))
  rows.push({ task: '完整卷号不应出现xxxx', images: 2, questions: 5 }, null, { images: 2 })
  const out = shapeAuditSamples(rows)
  assert.equal(out.length, 12)
  assert.deepEqual(out[0], { task: '00000000', images: 3, questions: 20 })
  assert.ok(!JSON.stringify(out).includes('不应透传'))
  assert.deepEqual(shapeAuditSamples(null), [])
  assert.deepEqual(shapeAuditSamples('x'), [])
})
