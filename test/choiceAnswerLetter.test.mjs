// 回归测试：选择题参考答案存成选项内容（m+n）而不是字母（A）
// （2026-12-15 负责人截图：六年级数学周末卷 15 第 5 题，
//   两正方形周长和 m+n，选项 A. m+n B. m-n C. 2m-n D. m+2n，
//   参考答案显示 m+n，学生选 C 判错——结果碰巧对，但选 A 也会被判错）。
//
// 三层一起锁：
//  1. 判题层：字母 ↔ 选项内容互认，选项带 $...$ / 前缀 / 空格都认；
//  2. 生成层：AI 只给内容时 normalizeGeneratedAnswer 唯一命中选项就存字母；
//  3. 调用层：主批改链路与 slim 重练链路必须把 options 透传给判题
//     （此前主链路 resolveGradingResult 漏传，映射再对也用不上）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { judgeAnswer, matchChoiceOptionLetter, normalizeChoiceReferenceAnswer } from '../server/services/judgeService.js'

const ROOT = resolve(import.meta.dirname, '..')
const WORKER = readFileSync(resolve(ROOT, 'server/worker.js'), 'utf8')

const OPTION_VARIANTS = [
  ['m+n', 'm-n', '2m-n', 'm+2n'],
  ['$m+n$', '$m-n$', '$2m-n$', '$m+2n$'],
  ['A. m+n', 'B. m-n', 'C. 2m-n', 'D. m+2n'],
  ['m + n', 'm - n', '2m - n', 'm + 2n'],
]

test('选项内容 m+n 唯一命中 A，选 A 判对、选 C 判错（各种选项存法）', () => {
  for (const options of OPTION_VARIANTS) {
    assert.equal(matchChoiceOptionLetter('m+n', options), 'A')
    assert.equal(judgeAnswer('A', 'm+n', 'choice', options).isCorrect, true)
    assert.equal(judgeAnswer('C', 'm+n', 'choice', options).isCorrect, false)
    // 反向：学生写内容、参考是字母，同样认
    assert.equal(judgeAnswer('m+n', 'A', 'choice', options).isCorrect, true)
  }
})

test('命中不唯一或不命中时不猜', () => {
  assert.equal(matchChoiceOptionLetter('m+n', ['m+n', 'm+n', 'x', 'y']), '')
  assert.equal(matchChoiceOptionLetter('m+3n', OPTION_VARIANTS[0]), '')
  assert.equal(matchChoiceOptionLetter('m+n', []), '')
  assert.equal(matchChoiceOptionLetter('m+n', null), '')
})

test('符号不许抹平：-2 与 2 是两个选项', () => {
  assert.equal(matchChoiceOptionLetter('-2', ['2', '-2', '3', '-3']), 'B')
  assert.equal(matchChoiceOptionLetter('2', ['2', '-2', '3', '-3']), 'A')
})

test('英语选词填空的字母↔单词映射不回退', () => {
  assert.equal(judgeAnswer('name', 'A', 'choice', ['name', 'build', 'x', 'y']).isCorrect, true)
})

test('生成层：normalizeGeneratedAnswer 内容命中选项时存字母', () => {
  const start = WORKER.indexOf('export function normalizeGeneratedAnswer')
  assert.ok(start > -1)
  const block = WORKER.slice(start, WORKER.indexOf('\n/**', start))
  assert.match(block, /normalizeChoiceReferenceAnswer\(candidateAnswer, question\.options\)/,
    'AI 只给选项内容时必须映射成字母再入库，否则参考答案又显示 m+n')
})

test('调用层：主链路与 slim 链路都把 options 透传给判题', () => {
  assert.match(WORKER, /judgeAnswer\(studentAnswer, answer, questionType, options, \{ stem \}\)/,
    'resolveGradingResult 必须把 options 传给 judgeAnswer')
  const resolveCalls = WORKER.match(/resolveGradingResult\(\{\s+studentAnswer:[^}]+\}\)/g) || []
  assert.ok(resolveCalls.length >= 2, '找不到 resolveGradingResult 调用点')
  for (const call of resolveCalls) {
    assert.match(call, /options: q\.options/, `调用点漏传 options：${call}`)
  }
  assert.match(WORKER, /judgeAnswer\(studentAnswer, stored\.answer, stored\.question_type, stored\.options, \{ stem: stored\.content \}\)/,
    'slim 重练客观题判题必须传 stored.options')
})

test('存量清扫判据：内容/带字母形态收口，英语单词与多选不动', () => {
  const options = OPTION_VARIANTS[0]
  assert.equal(normalizeChoiceReferenceAnswer('m+n', options), 'A')
  assert.equal(normalizeChoiceReferenceAnswer('A（m+n）', options), 'A')
  assert.equal(normalizeChoiceReferenceAnswer('选项 C', options), 'C')
  assert.equal(normalizeChoiceReferenceAnswer('name', ['name', 'build', 'x', 'y']), '')
  assert.equal(normalizeChoiceReferenceAnswer('AB', options), '')
  assert.equal(normalizeChoiceReferenceAnswer('m+3n', options), '')
})

test('存量清扫已排程且不推翻人工结论', () => {
  const sweep = readFileSync(resolve(ROOT, 'server/services/choiceAnswerLetterSweep.js'), 'utf8')
  assert.match(sweep, /normalizeChoiceReferenceAnswer\(q\.answer, q\.options\)/)
  assert.match(sweep, /!q\.review_status/, '老师已人工复核的题不得自动翻案')
  assert.match(sweep, /WHERE id = \$2 AND answer = \$3/, '改写必须带乐观锁，不覆盖老师同时改的新值')
  const index = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
  assert.match(index, /scheduleChoiceAnswerLetterSweep\(\)/, '清扫必须在服务启动时排程')
})
