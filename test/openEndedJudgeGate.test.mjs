import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeAnswer, isOpenEndedStem, verifyQuadraticConstruction } from '../server/services/judgeService.js'

const STEM = '已知一个一元二次方程有一个根是1，且它的一次项系数是-3，写出一个符合要求的方程：__。'

test('截图原题：学生 3x²-3x=0 满足条件，判对（参考只是合法解之一）', () => {
  assert.equal(isOpenEndedStem(STEM), true)
  assert.equal(verifyQuadraticConstruction('3x²-3x=0', STEM), true)
  assert.equal(judgeAnswer('3x²-3x=0', 'x²-3x+2=0（答案不唯一）', 'fill', null, { stem: STEM }).isCorrect, true)
  // 参考没带「答案不唯一」尾注时旧实现会判错，现同样判对
  assert.equal(judgeAnswer('3x²-3x=0', 'x²-3x+2=0', 'fill', null, { stem: STEM }).isCorrect, true)
})

test('开放题不满足条件/验不了：判不出转人工，绝不判错', () => {
  assert.equal(judgeAnswer('x²-3x+1=0', 'x²-3x+2=0', 'fill', null, { stem: STEM }).isCorrect, null)
  assert.equal(judgeAnswer('x²+3x-4=0', 'x²-3x+2=0', 'fill', null, { stem: STEM }).isCorrect, null)
  assert.equal(judgeAnswer('13/48', '13/48', 'fill', null, { stem: '写出一个比1/4大，比1/3小且分母为48的最简分数' }).isCorrect, true)
  assert.equal(judgeAnswer('14/48', '13/48', 'fill', null, { stem: '写出一个比1/4大，比1/3小且分母为48的最简分数' }).isCorrect, null)
})

test('非开放题不受影响：照常判错', () => {
  assert.equal(isOpenEndedStem('解方程 x²-3x+2=0'), false)
  assert.equal(judgeAnswer('3x²-3x=0', 'x²-3x+2=0', 'fill', null, { stem: '解方程' }).isCorrect, false)
  assert.equal(judgeAnswer('2', '3', 'fill').isCorrect, false)
})

import { isProofStem } from '../server/services/judgeService.js'
test('证明题：过程错结论碰巧对，末行通道不判对', () => {
  const stem = '求证：方程 x²+(2k+1)x+k-1=0 有两个不相等的实数根'
  assert.equal(isProofStem(stem), true)
  const stu = 'Δ=(2k+1)²-4k+1>0\n4k²+2>0\n4k²>5\nk²>-5/4'
  assert.notEqual(judgeAnswer(stu, 'k²>-5/4', 'answer', null, { stem }).isCorrect, true)
  // 非证明题多行过程末行结论等价仍判对（原通道不误伤）
  assert.equal(judgeAnswer('x²-3x+2=0\n(x-1)(x-2)=0\nx=1或x=2', 'x=1或x=2', 'answer', null, { stem: '解方程' }).isCorrect, true)
})
