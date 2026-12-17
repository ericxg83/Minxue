// 等价写法假判错 + 数字袋假判对（2026-12-17 20:00 轮排查）：
// ±2 对 2或-2、sin30° 对 1/2、x₁=2 对 x1=2、0% 对 0 此前判错；
// sin30° 对 30、√2 对 2、x=2或x=-2 对 y=2或y=-2 此前判对。
import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeAnswer } from '../server/services/judgeService.js'

const j = (a, b) => judgeAnswer(a, b, 'fill').isCorrect

test('± 与或列举互认', () => {
  assert.equal(j('±2', '2或-2'), true)
  assert.equal(j('-2或2', '±2'), true)
  assert.equal(j('±√2', '√2或-√2'), true)
  assert.equal(j('±1/2', '1/2或-1/2'), true)
  assert.equal(j('x=±2', 'x=2或x=-2'), true)
  assert.equal(j('±0', '0'), true)
  assert.equal(j('±2', '2或2'), false)
  assert.equal(j('±2', '2'), false)
  assert.equal(j('±2', '2或-3'), false)
})

test('特殊角三角比与确切值互认', () => {
  assert.equal(j('sin30°', '1/2'), true)
  assert.equal(j('1/2', 'cos60°'), true)
  assert.equal(j('sin45°', '√2/2'), true)
  assert.equal(j('tan60°', '√3'), true)
  assert.equal(j('tan30°', '√3/3'), true)
  assert.equal(j('sin30°', 'cos60°'), true)
  assert.equal(j('sin30°', '1/3'), false)
  assert.equal(j('sin45°', '1/2'), false)
  assert.equal(j('sin30', '1/2'), false) // 无角度标记不猜弧度/角度
})

test('下标写法互认、0% 等于 0', () => {
  assert.equal(j('x₁=2', 'x1=2'), true)
  assert.equal(j('x_1=2', 'x1=2'), true)
  assert.equal(j('H₂O', 'H2O'), true)
  assert.equal(j('x₁=2', 'x₂=2'), false)
  assert.equal(j('0%', '0'), true)
  assert.equal(j('0', '0.0%'), true)
  assert.equal(j('50%', '50'), false)
  assert.equal(j('1%', '1'), false)
})

test('数字袋假判对窄拦', () => {
  assert.equal(j('sin30°', '30'), false)
  assert.equal(j('30', 'sin30°'), false)
  assert.equal(j('cos60°', '60'), false)
  assert.equal(j('√2', '2'), false)
  assert.equal(j('2', '√2'), false)
  assert.equal(j('√4', '2'), true)
  assert.equal(j('x=2或x=-2', 'y=2或y=-2'), false)
  assert.equal(j('x₁=2,x₂=-2', 'y₁=2,y₂=-2'), false)
  assert.equal(j('x=2,y=3', 'y=3,x=2'), true)
})

test('上标/π/系数根式对裸数假判对窄拦（2026-12-17 22:00 轮）', () => {
  assert.equal(j('2³', '2'), false)
  assert.equal(j('2', '2³'), false)
  assert.equal(j('3²', '3'), false)
  assert.equal(j('10²', '10'), false)
  assert.equal(j('(-3)²', '-3'), false)
  assert.equal(j('5⁰', '5'), false)
  assert.equal(j('2π', '2'), false)
  assert.equal(j('4π', '4'), false)
  assert.equal(j('2√2', '2'), false)
  assert.equal(j('2x²', '2'), false)
  assert.equal(j('3a²', '3'), false)
  // 真等价不误拦
  assert.equal(j('2²', '4'), true)
  assert.equal(j('2³', '8'), true)
  assert.equal(j('1³', '1'), true)
  assert.equal(j('0²', '0'), true)
  assert.equal(j('5⁰', '1'), true)
  assert.equal(j('2√2', '√8'), true)
})

test('纯数值绝对值与千分位等价判对', () => {
  assert.equal(j('|-2|', '2'), true)
  assert.equal(j('|−2|', '2'), true)
  assert.equal(j('|3|', '3'), true)
  assert.equal(j('|-1/2|', '1/2'), true)
  assert.equal(j('2', '|-2|'), true)
  assert.equal(j('|-2|', '-2'), false)
  assert.equal(j('1,000', '1000'), true)
  assert.equal(j('10,000', '10000'), true)
  assert.equal(j('1,000,000', '1000000'), true)
  assert.equal(j('1,2', '12'), false)
  assert.equal(j('12,34', '1234'), false)
})

test('等式反写等价（2026-12-18 轮）', () => {
  assert.equal(j('x=2', '2=x'), true)
  assert.equal(j('AB=5', '5=AB'), true)
  assert.equal(j('x+1=3', '3=x+1'), true)
  assert.equal(j('a=b', 'b=a'), true)
  assert.equal(j('x=2', '2=y'), false)
  assert.equal(j('x=2', 'y=2'), false)
})

test('单位量纲与换算（2026-12-18 轮）', () => {
  assert.equal(j('5平方米', '5米'), false)
  assert.equal(j('5cm³', '5cm²'), false)
  assert.equal(j('30°', '30′'), false)
  assert.equal(j('5元', '5角'), false)
  assert.equal(j('50角', '5元'), true)
  assert.equal(j('500cm', '5m'), true)
  assert.equal(j('5cm²', '5平方厘米'), true)
  assert.equal(j('5平方厘米', '5cm'), false)
  assert.equal(j('2小时', '120分钟'), true)
})

test('带分数粘连窄拦（2026-12-18 轮）', () => {
  assert.equal(j('4:6', '2:3'), true)
  assert.equal(j('1 1/2', '11/2'), false)
  assert.equal(j('11/2', '1 1/2'), false)
  assert.equal(j('1 1/2', '3/2'), true)
  assert.equal(j('2 1/3', '7/3'), true)
})

test('负指数/立方根确切值与假判对窄拦（2026-12-18 02:00 轮）', () => {
  assert.equal(j('10⁻¹', '10'), false)
  assert.equal(j('10⁻¹', '0.1'), true)
  assert.equal(j('2⁻²', '2'), false)
  assert.equal(j('2⁻²', '1/4'), true)
  assert.equal(j('(-2)⁻¹', '-2'), false)
  assert.equal(j('(-2)⁻¹', '-1/2'), true)
  assert.equal(j('³√8', '2'), true)
  assert.equal(j('∛27', '3'), true)
  assert.equal(j('³√-8', '-2'), true)
  assert.equal(j('2∛8', '4'), true)
  assert.equal(j('³√8', '8'), false)
  assert.equal(j('∛8', '√8'), false)
})

test('角名反写/度分秒/点标号/裸单位（2026-12-18 02:00 轮）', () => {
  assert.equal(j('∠ABC', '∠CBA'), true)
  assert.equal(j('∠AOB', '∠BOA'), true)
  assert.equal(j('∠ABC=30°', '∠CBA=30°'), true)
  assert.equal(j('∠ABC', '∠ACB'), false)
  assert.equal(j('1°30′', '1.5°'), true)
  assert.equal(j('1°30′', '90′'), true)
  assert.equal(j('45′', '3/4°'), true)
  assert.equal(j('1°30′', '1°50′'), false)
  assert.equal(j('A(2,3)', 'B(2,3)'), false)
  assert.equal(j('A(2,3)', 'A(2,3)'), true)
  assert.equal(j('A(2,3)', '(2,3)'), true)
  assert.equal(j('cm²', '平方厘米'), true)
  assert.equal(j('平方米', '平方厘米'), false)
})

test('括号类型/负被开方数假判对窄拦（2026-12-18 04:00 轮）', () => {
  assert.equal(j('[1,2]', '(1,2)'), false)
  assert.equal(j('(1,2]', '[1,2)'), false)
  assert.equal(j('{1,2}', '(1,2)'), false)
  assert.equal(j('x∈[1,2]', 'x∈(1,2)'), false)
  assert.equal(j('[1,+∞)', '(1,+∞)'), false)
  assert.equal(j('[1,2]', '[1,2]'), true)
  assert.equal(j('{2,1}', '{1,2}'), true)
  assert.equal(j('[2,1]', '[1,2]'), false)
  assert.equal(j('(2,3)', '(3,2)'), false)
  assert.equal(j('√-2', '-√2'), false)
  assert.equal(j('√(-4)', '-2'), false)
  assert.equal(j('-√4', '-2'), true)
  // 参考本身是负被开方数 = 参考坏了，转人工不判学生错
  assert.equal(j('-√2', '√-2'), null)
})

test('线段名反写/平行垂直对称/·乘号（2026-12-18 04:00 轮）', () => {
  assert.equal(j('AB=5', 'BA=5'), true)
  assert.equal(j('AB=5cm', 'BA=5cm'), true)
  assert.equal(j('AB=CD', 'BA=DC'), true)
  assert.equal(j('AB∥CD', 'BA∥DC'), true)
  assert.equal(j('AB∥CD', 'CD∥AB'), true)
  assert.equal(j('AB⊥CD', 'DC⊥BA'), true)
  assert.equal(j('AB∥CD', 'AB⊥CD'), false)
  assert.equal(j('直线AB', '直线BA'), true)
  assert.equal(j('线段AB', '线段BA'), true)
  assert.equal(j('射线AB', '射线BA'), false)
  assert.equal(j('AB>CD', 'BA>DC'), true)
  assert.equal(j('AB=5', 'BC=5'), false)
  assert.equal(j('2·3', '6'), true)
  assert.equal(j('2·3', '23'), false)
  assert.equal(j('a·b', 'ab'), true)
  assert.equal(j('2·x', '2x'), true)
  assert.equal(j('AD²=AF·AB', 'AD²=AB·AF'), true)
})
