import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

test('未出框拆原图已失效档，样本只给还能点验的卷（2027-01-02 九卷点验后）', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../server/services/pageNumberAuditSweep.js'), 'utf8')
  assert.ok(src.includes('subset_unboxed_image_unavailable_tasks'), '须计原图已失效档')
  assert.ok(src.includes('unboxedImageUnavailable'), 'health 须明示该档')
  assert.ok(src.includes("NOT LIKE '%.aliyuncs.com/%'"), '旧阿里址判据与 objectStorage.isLegacyOssUrl 同口径')
  assert.match(src, /WHERE is_all_first AND boxed_questions = 0 AND NOT image_unavailable/,
    'unboxedSamples 排除原图已失效卷，免得巡检重复点验死图')
})

test('部分缺失拆原图已失效档，样本只给还能点验的卷（2027-01-02 两卷点验后）', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../server/services/pageNumberAuditSweep.js'), 'utf8')
  assert.ok(src.includes('partial_image_unavailable_tasks'), '须计原图已失效档')
  assert.ok(src.includes('partialImageUnavailable'), 'health 须明示该档')
  assert.match(src, /WHERE is_partial AND NOT image_unavailable/,
    'partialSamples 排除原图已失效卷，免得巡检重复点验死图')
})
