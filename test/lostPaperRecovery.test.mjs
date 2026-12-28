import test from 'node:test'
import assert from 'node:assert/strict'
import { isExactCandidate, pickRecovery, coreChunk } from '../server/services/lostPaperRecoverySweep.js'

const FRAG = '则小海到A站之间的距离不能超过__m'
const FULL = {
  content: '小海想到A站乘公交车上学，已知他与某辆公交车的距离为720m，公交车速度是小海步行速度的5倍，若小海不会错过这辆公交车，则小海到A站之间的距离不能超过__m．',
  options: ['A. 100', 'B. 120', 'C. 150', 'D. 180'],
  answer: 'B', source: 'questions',
}

test('确切同题：片段被完整题干包含+选项齐+参考字母才可补', () => {
  assert.equal(isExactCandidate(FRAG, FULL), true)
  assert.equal(isExactCandidate(FRAG, { ...FULL, answer: '120' }), false)
  assert.equal(isExactCandidate(FRAG, { ...FULL, options: [] }), false)
  assert.equal(isExactCandidate('短片段', FULL), false)
  assert.equal(isExactCandidate(FRAG, { ...FULL, content: '完全无关的另一道题干内容在这里凑长度啊啊啊' }), false)
})

test('多源参考分歧不补，绝不猜', () => {
  const r = pickRecovery(FRAG, [FULL, { ...FULL, answer: 'D', source: 'cache' }])
  assert.equal(r.ambiguous, true)
  assert.equal(r.picked, null)
  const ok = pickRecovery(FRAG, [FULL, { ...FULL, source: 'cache' }])
  assert.equal(ok.picked.answer, 'B')
  assert.equal(pickRecovery(FRAG, []).picked, null)
})

test('核心检索块取最长中文串', () => {
  assert.ok(coreChunk(FRAG).length >= 4)
  assert.equal(coreChunk(''), null)
})
