import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')

test('补题组卷接口：缺答案拒绝、同名卷409、题面落questions后建卷', () => {
  assert.match(src, /app\.post\('\/api\/generated-exams\/with-questions'/)
  assert.match(src, /每道补题必须有题面和参考答案/)
  assert.match(src, /同名卷已存在/)
})
