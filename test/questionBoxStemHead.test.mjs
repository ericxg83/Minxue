/**
 * 普通量框题干核对闸（2026-12-26 陆晨曦12/23英语卷实锤）：
 * Q1框只罩题干漏选项、Q2框罩Q1选项行、Q3框罩Q2题干——段整体上移一行，
 * 而答案行锚点与框同源错位，锚点闸/框序闸全放行并入缓存。
 * 子集模式已有 stem_head 核对，普通模式此前没有：模型逐段报段首题干原文，
 * 与清单该题题干对不上（尤其整批对上上一题）= 段题错位，作废重试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateMeasureSegments } from '../server/services/questionBoxMeasure.js'

const list = [
  { id: 'q1', content: 'Would you mind ___ the window please it is cold outside' },
  { id: 'q2', content: 'The farmers on the farm are busy ___ apples on the trees' },
  { id: 'q3', content: 'We should keep the window ___ so that fresh air can come in' },
  { id: 'q4', content: 'My brother enjoys playing football with his classmates after school' },
]
const seg = (no, top, stem_head) => ({ no, y_top: top, y_bottom: top + 55, x_left: 60, x_right: 960, ...(stem_head ? { stem_head } : {}) })

test('段整体上移一行：stem_head 整批对上上一题 → 作废', () => {
  const segs = [
    seg(1, 439, 'Would you mind the window please'),
    seg(2, 472, 'A to close B close C closing D closest'),
    seg(3, 497, 'The farmers on the farm are busy'),
    seg(4, 527, 'We should keep the window so that'),
  ]
  const r = validateMeasureSegments(segs, 4, list)
  assert.equal(r.ok, false)
  assert.match(r.error, /题干核对/)
})

test('stem_head 与清单题干逐段对上 → 放行', () => {
  const segs = [
    seg(1, 439, 'Would you mind the window please'),
    seg(2, 497, 'The farmers on the farm are busy'),
    seg(3, 560, 'We should keep the window so that'),
    seg(4, 620, 'My brother enjoys playing football with'),
  ]
  assert.equal(validateMeasureSegments(segs, 4, list).ok, true)
})

test('模型全不报 stem_head（旧通道）→ 不可核，不整页作废', () => {
  const segs = [seg(1, 100), seg(2, 200), seg(3, 300), seg(4, 400)]
  assert.equal(validateMeasureSegments(segs, 4, list).ok, true)
})

test('报了 stem_head 但命中不足三分之一 → 作废重试', () => {
  const segs = [
    seg(1, 100, 'Would you mind the window please'),
    seg(2, 200, 'Choose the best answer below'),
    seg(3, 300, 'Read the passage and answer'),
    seg(4, 400, 'Complete the following sentences'),
  ]
  const r = validateMeasureSegments(segs, 4, list)
  assert.equal(r.ok, false)
  assert.match(r.error, /题干核对/)
})

test('不传清单（旧调用口径）→ 行为不变', () => {
  const segs = [seg(1, 100, 'anything here now'), seg(2, 200, 'whatever else here')]
  assert.equal(validateMeasureSegments(segs, 2).ok, true)
})
