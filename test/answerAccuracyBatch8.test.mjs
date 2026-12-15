// 未交卷不显示旧判定（2026-12-15 原图核查发现）
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const index = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
test('列表与详情无答卷时判定清零', () => {
  assert.ok(index.includes("unjudged: qIds.length"))
  assert.ok(index.includes("hasSheet ? classifyQuestionResult(qr) : 'unjudged'"))
  assert.ok(index.includes('studentAnswer: hasSheet ?'))
})
