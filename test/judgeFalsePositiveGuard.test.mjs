// 答案准确性底线（2026-12-15 排查）：判等假阳性反例回归锁。
// 189 组反例实测确认的过宽通道：数字袋子/括号全剥/等号左侧/关系符号剥离。
import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeAnswer } from '../server/services/judgeService.js'

const j = (a, b) => judgeAnswer(a, b, 'fill').isCorrect

test('答错不得判对：单位/坐标/漏根/因式符号', () => {
  assert.notEqual(j('5cm', '5m'), true)
  assert.notEqual(j('(1,2)', '(2,1)'), true)
  assert.notEqual(j('x=2', 'x=2或x=3'), true)
  assert.notEqual(j('2', '2或3'), true)
  assert.notEqual(j('(x-3)(x+2)', '(x+3)(x-2)'), true)
  assert.notEqual(j('3，5', '5，3'), true)
  assert.notEqual(j('a=2，b=3', 'a=3，b=2'), true)
})

test('答错不得判对：括号/等号左侧/关系符号/百分号/±', () => {
  assert.notEqual(j('2x+3', '2(x+3)'), true)
  assert.notEqual(j('a-b^2', '(a-b)^2'), true)
  assert.notEqual(j('x=2', 'y=2'), true)
  assert.notEqual(j('AB=3', 'BC=3'), true)
  assert.notEqual(j('sinA=1/2', 'cosA=1/2'), true)
  assert.notEqual(j('x>2', 'x<2'), true)
  assert.notEqual(j('x≠2', 'x=2'), true)
  assert.notEqual(j('50%', '50'), true)
  assert.notEqual(j('±3', '3'), true)
  assert.notEqual(j('y=2x', 'y=x/2'), true)
  assert.notEqual(j('10÷2', '2÷10'), true)
  assert.notEqual(j('|-3|', '-3'), true)
})

test('真对仍判对：等价写法不误伤', () => {
  assert.equal(j('26', '26'), true)
  assert.equal(j('50%', '1/2'), true)
  assert.equal(j('0.25', '25%'), true)
  assert.equal(j('120秒', '2分钟'), true)
  assert.equal(j('x=2', '2'), true)
  assert.equal(j('y=2x', 'f(x)=2x'), true)
  assert.equal(j('a=2，b=3', 'b=3，a=2'), true)
  assert.equal(j('1/2', '0.5'), true)
  assert.equal(j('(x-3)(x+2)', '(x+2)(x-3)'), true)
})

test('上下标字符与^/_写法等价（2026-12-17截图：(y-5)²=31对(y-5)^2=31判错）', () => {
  assert.equal(j('(y-5)²=31', '(y-5)^2=31'), true)
  assert.equal(j('(y-5)^2=31', '(y-5)²=31'), true)
  assert.equal(j('x₁=3', 'x_1=3'), true)
  assert.notEqual(j('(y-5)²=31', '(y-6)^2=31'), true)
  assert.notEqual(j('(y-5)³=31', '(y-5)^2=31'), true)
})

test('带标号根顺序不构成对错（2026-12-17谭轶轩Day03第2题）', () => {
  assert.equal(j('x₁=2023, x₂=1', '1，2023'), true)
  assert.notEqual(j('x₁=2023, x₂=2', '1，2023'), true)
  assert.notEqual(j('3，5', '5，3'), true)
})

test('多行过程末行等价判对（2026-12-17配方法截图）', () => {
  assert.equal(j('2x²-4x-3=0\n(x-1)²=5/2\nx=(2±√10)/2', 'x₁=1+√10/2, x₂=1-√10/2'), true)
})
