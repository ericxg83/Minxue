// 不等式反写与集合换序等价（2026-12-17 排查）：
// x>2 对 2<x、链式反写、{1,2} 对 {2,1} 此前一律判错。
// 只加「规范形相等判对」窄通道，反例不得被放行。
import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeAnswer } from '../server/services/judgeService.js'

const j = (a, b) => judgeAnswer(a, b, 'fill').isCorrect

test('不等式反写判对', () => {
  assert.equal(j('x>2', '2<x'), true)
  assert.equal(j('2<x', 'x>2'), true)
  assert.equal(j('x≥-3', '-3≤x'), true)
  assert.equal(j('x<1/2', '1/2>x'), true)
  assert.equal(j('x>0.5', '1/2<x'), true)
  assert.equal(j('x>√2', '√2<x'), true)
  assert.equal(j('2x>4', '4<2x'), true)
  assert.equal(j('x+1>3', '3<x+1'), true)
  assert.equal(j('a>b', 'b<a'), true)
  assert.equal(j('∠A>30°', '30°<∠A'), true)
  assert.equal(j('x>=2', '2<=x'), true)
})

test('链式不等式反写判对', () => {
  assert.equal(j('-2<x<5', '5>x>-2'), true)
  assert.equal(j('2≤x<5', '5>x≥2'), true)
  assert.equal(j('2<x≤5', '5≥x>2'), true)
})

test('不等式方向/严格性不同不得判对', () => {
  assert.notEqual(j('x>2', '2>x'), true)
  assert.notEqual(j('x≥2', '2<x'), true)
  assert.notEqual(j('x>2', '2≤x'), true)
  assert.notEqual(j('x>2', 'x<2'), true)
  assert.notEqual(j('2<x<5', '2>x>5'), true)
  assert.notEqual(j('2≤x<5', '5≥x>2'), true)
  assert.notEqual(j('x>3', '2<x'), true)
  assert.notEqual(j('y>2', '2<x'), true)
})

test('集合换序判对', () => {
  assert.equal(j('{1,2}', '{2,1}'), true)
  assert.equal(j('{1,2,3}', '{3,1,2}'), true)
  assert.equal(j('{a,b}', '{b,a}'), true)
  assert.equal(j('{1/2,3}', '{3,0.5}'), true)
  assert.equal(j('A={1,2}', 'A={2,1}'), true)
  assert.equal(j('x∈{1,2}', 'x∈{2,1}'), true)
  assert.equal(j('∅', '{}'), true)
})

test('集合元素不同不得判对', () => {
  assert.notEqual(j('{1,2}', '{1,3}'), true)
  assert.notEqual(j('{1,2}', '{1,2,3}'), true)
  assert.notEqual(j('A={1,2}', 'B={2,1}'), true)
  assert.notEqual(j('(1,2)', '(2,1)'), true)
  assert.notEqual(j('3，5', '5，3'), true)
})
