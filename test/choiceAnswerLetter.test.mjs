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
import { judgeAnswer, matchChoiceOptionLetter, normalizeChoiceReferenceAnswer, classifyChoiceReference } from '../server/services/judgeService.js'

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
  assert.match(block, /classifyChoiceReference\(candidateAnswer, question\.options\)/,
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
  assert.match(sweep, /classifyChoiceReference\(q\.answer, q\.options\)/)
  assert.match(sweep, /!q\.review_status/, '老师已人工复核的题不得自动翻案')
  assert.match(sweep, /WHERE id = \$2 AND answer = \$3/, '改写必须带乐观锁，不覆盖老师同时改的新值')
  const index = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
  assert.match(index, /scheduleChoiceAnswerLetterSweep\(\)/, '清扫必须在服务启动时排程')
})

// ── 2026-12-24 截图事故：双空选择题参考存成第一空的词 ──────────────
// Mary went __ after she finished __ her work.
// A. swim, to do  B. swim, doing  C. swimming, doing  D. swimming, to do
// 模型两路回 "swimming"、一路回 "C"，共识 2/3 采纳 swimming 入库，
// 学生选 C 被判错。正解 C。
const MARY_OPTIONS = ['swim, to do', 'swim, doing', 'swimming, doing', 'swimming, to do']

test('双空题只回第一空的词是部分匹配，绝不映射、绝不入库', () => {
  assert.deepEqual(classifyChoiceReference('swimming', MARY_OPTIONS), { kind: 'partial', letter: '' })
  assert.equal(normalizeChoiceReferenceAnswer('swimming', MARY_OPTIONS), '')
  assert.equal(matchChoiceOptionLetter('swimming', MARY_OPTIONS), '')
  // 全文唯一对应才映射
  assert.deepEqual(classifyChoiceReference('swimming, doing', MARY_OPTIONS), { kind: 'mapped', letter: 'C' })
  assert.equal(normalizeChoiceReferenceAnswer('swimming, doing', MARY_OPTIONS), 'C')
  assert.deepEqual(classifyChoiceReference('C', MARY_OPTIONS), { kind: 'letter', letter: 'C' })
})

test('判题闸：参考形态错误时判不出转待人工，绝不判错', () => {
  assert.equal(judgeAnswer('C', 'swimming', 'choice', MARY_OPTIONS).isCorrect, null)
  assert.equal(judgeAnswer('D', 'swimming', 'choice', MARY_OPTIONS).isCorrect, null)
  // 参考修成字母后照常判
  assert.equal(judgeAnswer('C', 'C', 'choice', MARY_OPTIONS).isCorrect, true)
  assert.equal(judgeAnswer('D', 'C', 'choice', MARY_OPTIONS).isCorrect, false)
  // 参考是选项全文时字母↔全文互认照常
  assert.equal(judgeAnswer('C', 'swimming, doing', 'choice', MARY_OPTIONS).isCorrect, true)
  assert.equal(judgeAnswer('D', 'swimming, doing', 'choice', MARY_OPTIONS).isCorrect, false)
  // 对不上选项表的参考同样判不出，不判错
  assert.equal(judgeAnswer('A', 'm+3n', 'choice', OPTION_VARIANTS[0]).isCorrect, null)
  // 词框单词与多选是合法形态，不被形态闸误伤
  assert.equal(judgeAnswer('name', 'name', 'choice', ['name', 'build', 'x', 'y']).isCorrect, true)
  assert.equal(judgeAnswer('build', 'name', 'choice', ['name', 'build', 'x', 'y']).isCorrect, false)
  assert.equal(judgeAnswer('AB', 'AB', 'choice', OPTION_VARIANTS[0]).isCorrect, true)
})

test('生成层拒收形态错误、共识形态闸先于票数（源码锁）', () => {
  const start = WORKER.indexOf('export function normalizeGeneratedAnswer')
  const block = WORKER.slice(start, WORKER.indexOf('\n/**', start))
  assert.match(block, /classifyChoiceReference\(candidateAnswer, question\.options\)/)
  assert.match(block, /return ''/, '部分匹配/对不上必须拒收返回空，不得原样入库')
  assert.doesNotMatch(block, /\|\| candidateAnswer/, '旧口径「认不出保留原样」不得复活')
  // 共识投票前先按选项表分类剔除形态不合格的票
  assert.match(WORKER, /opts\.choiceOptions/, '共识投票必须拿到选项表做形态闸')
  assert.match(WORKER, /formRejected/, '形态不合格的票必须计数剔除，不参与投票')
  // 三处求解调用都传选项表
  assert.match(WORKER, /choiceOptions: options/)
  const recompute = readFileSync(resolve(ROOT, 'server/services/recomputeAnswerCore.js'), 'utf8')
  assert.match(recompute, /choiceOptions: options/, '重算链共识同样要形态闸')
})

test('存量清扫：形态错误撤判定+重算，人工保留，诊断进 health（源码锁）', () => {
  const sweep = readFileSync(resolve(ROOT, 'server/services/choiceAnswerLetterSweep.js'), 'utf8')
  assert.match(sweep, /classifyChoiceReference\(q\.answer, q\.options\)/)
  assert.match(sweep, /manualPreserved/, '人工已拍板的形态错误题只计数不动')
  assert.match(sweep, /is_correct = NULL/, '形态错误必须撤旧判定')
  assert.match(sweep, /recomputeQuestionAnswer\(q\.id, \{ force: true/, '撤判定后必须触发重算')
  assert.match(sweep, /clearedToManual/, '重算未果清空无效参考转待人工')
  assert.match(sweep, /getChoiceLetterSweepDiagnostics/)
  const index = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
  assert.match(index, /choiceLetterSweep: getChoiceLetterSweepDiagnostics\(\)/)
})
