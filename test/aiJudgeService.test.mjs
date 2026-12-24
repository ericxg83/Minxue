/**
 * 回归测试：判题终裁 aiJudgeService（grok-4.5 L3 仲裁）
 *
 * 锁定两块纯逻辑，防止将来改坏安全边界：
 *   1. parseJudgeVerdict —— AI 返回的裁决解析：非法值/无 JSON/围栏一律按 uncertain 处理
 *      （uncertain = 维持 is_correct=null 转人工，绝不猜）。
 *   2. selectJudgeCandidates —— 只送「学生作答 + 参考答案可验证 + 客观题」；
 *      解答题、未作答、无参考、开放题（"证明略"）永不送裁。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseJudgeVerdict, selectJudgeCandidates, isSubjectiveArbitrationCandidate, decideSubjectiveArbitration, SUBJECTIVE_ARBITRATION_SLOTS, describeArbitrationError } from '../server/services/aiJudgeService.js'

// ── parseJudgeVerdict ──────────────────────────────────────────────

test('parseJudgeVerdict: 标准三态裁决', () => {
  assert.deepEqual(parseJudgeVerdict('{"verdict":"correct","reason":"等价未化简"}'),
    { verdict: 'correct', reason: '等价未化简', confidence: null })
  assert.deepEqual(parseJudgeVerdict('{"verdict":"wrong","reason":"丢负号"}'),
    { verdict: 'wrong', reason: '丢负号', confidence: null })
  assert.deepEqual(parseJudgeVerdict('{"verdict":"uncertain","reason":"题目截断"}'),
    { verdict: 'uncertain', reason: '题目截断', confidence: null })
})

test('parseJudgeVerdict: 带代码围栏和前后杂讯也能解析', () => {
  const noisy = '好的，判定如下：\n```json\n{"verdict":"correct","reason":"0.5=1/2"}\n```\n以上。'
  assert.equal(parseJudgeVerdict(noisy).verdict, 'correct')
})

test('parseJudgeVerdict: 非法裁决值按 uncertain 处理（绝不猜）', () => {
  assert.equal(parseJudgeVerdict('{"verdict":"maybe","reason":"嗯"}').verdict, 'uncertain')
  assert.equal(parseJudgeVerdict('{"verdict":"","reason":""}').verdict, 'uncertain')
})

test('parseJudgeVerdict: 无 JSON / 空返回 / 解析失败一律 uncertain', () => {
  assert.equal(parseJudgeVerdict('我觉得是对的').verdict, 'uncertain')
  assert.equal(parseJudgeVerdict('').verdict, 'uncertain')
  assert.equal(parseJudgeVerdict(null).verdict, 'uncertain')
  assert.equal(parseJudgeVerdict('{"verdict":"correct" broken').verdict, 'uncertain')
})

test('parseJudgeVerdict: reason 超长截断到 50 字', () => {
  const r = parseJudgeVerdict('{"verdict":"wrong","reason":"' + 'x'.repeat(200) + '"}')
  assert.equal(r.reason.length, 50)
})

// ── selectJudgeCandidates ──────────────────────────────────────────

const mk = (over = {}) => ({
  id: 'q-1',
  is_correct: null,
  answer_source: 'recognized',
  student_answer: '2√3',
  answer: '-2√3',
  question_type: 'fill',
  ...over,
})

test('selectJudgeCandidates: 规则判不出 + 作答 + 有参考的客观题入选', () => {
  const picked = selectJudgeCandidates([mk()])
  assert.equal(picked.length, 1)
})

test('selectJudgeCandidates: 已判出正误的不送裁', () => {
  assert.equal(selectJudgeCandidates([mk({ is_correct: true })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ is_correct: false })]).length, 0)
})

test('selectJudgeCandidates: 未作答（blank / 空 / 未作答文案）不送裁', () => {
  assert.equal(selectJudgeCandidates([mk({ answer_source: 'blank' })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ student_answer: '' })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ student_answer: '未作答' })]).length, 0)
})

test('selectJudgeCandidates: 无参考答案 / 开放题参考（证明略）不送裁', () => {
  assert.equal(selectJudgeCandidates([mk({ answer: '' })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ answer: '证明略' })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ answer: '答案不唯一' })]).length, 0)
})

test('selectJudgeCandidates: 主观题（解答）永不送裁，客观三题型可送', () => {
  assert.equal(selectJudgeCandidates([mk({ question_type: 'answer' })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ question_type: 'solve' })]).length, 0)
  assert.equal(selectJudgeCandidates([mk({ question_type: 'choice' })]).length, 1)
  assert.equal(selectJudgeCandidates([mk({ question_type: 'judge' })]).length, 1)
  assert.equal(selectJudgeCandidates([mk({ question_type: 'FILL' })]).length, 1) // 大小写宽容
})

test('selectJudgeCandidates: 已终裁过（_ai_judged）不重复送裁', () => {
  assert.equal(selectJudgeCandidates([mk({ _ai_judged: true })]).length, 0)
})

test('selectJudgeCandidates: 空列表 / null 元素安全', () => {
  assert.equal(selectJudgeCandidates([]).length, 0)
  assert.equal(selectJudgeCandidates([null, undefined]).length, 0)
})

// ── 主观题等价仲裁小范围试（2026-12-19 20:46 拍板） ─────────────────
// 只判对不判错：双调用都 correct 且把握 ≥0.9 才结算，低把握留人工。
test('decideSubjectiveArbitration: 双调用高把握才判对', () => {
  const hi = { verdict: 'correct', confidence: 0.95 }
  assert.equal(decideSubjectiveArbitration([hi, { verdict: 'correct', confidence: 0.9 }]), true)
  assert.equal(decideSubjectiveArbitration([hi, { verdict: 'correct', confidence: 0.89 }]), false)
  assert.equal(decideSubjectiveArbitration([hi, { verdict: 'uncertain', confidence: 0.99 }]), false)
  assert.equal(decideSubjectiveArbitration([hi]), false)
  assert.equal(decideSubjectiveArbitration([]), false)
  assert.equal(decideSubjectiveArbitration([{ verdict: 'correct', confidence: null }, hi]), false)
})

test('isSubjectiveArbitrationCandidate: 窄闸', () => {
  const base = {
    is_correct: null, review_status: null, question_type: 'answer',
    confidence: 0.9, student_answer: 'x=2或x=-2', answer: 'x=±2',
  }
  assert.equal(isSubjectiveArbitrationCandidate(base), true)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, question_type: 'proof' }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, question_type: 'fill' }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, confidence: 0.79 }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, review_status: 'wrong' }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, is_correct: false }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, answer: '证明略' }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, answer: '答案不唯一' }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, answer: 'x'.repeat(201) }), false)
  assert.equal(isSubjectiveArbitrationCandidate({ ...base, student_answer: '未作答' }), false)
})

test('parseJudgeVerdict: confidence 解析与钳制', () => {
  assert.equal(parseJudgeVerdict('{"verdict":"correct","confidence":0.95,"reason":"等价"}').confidence, 0.95)
  assert.equal(parseJudgeVerdict('{"verdict":"correct","confidence":7,"reason":"x"}').confidence, 1)
  assert.equal(parseJudgeVerdict('{"verdict":"correct","reason":"x"}').confidence, null)
})

test('SUBJECTIVE_ARBITRATION_SLOTS: 双槽模型不重叠、慢通道限时、首选实测能答', () => {
  // 2026-12-22 04:00 实测槽2 glm-4.5-flash 两道 30s 超时整槽作废；
  // 2026-12-24 02:00 审计：坏通道排前面每道白等约一分钟。
  // 锁住：两槽无共同模型（独立性）、glm-4.5-flash 超时 ≤15s 让路、
  // 每槽首选是实测能答的（槽1 glm-4-flash、槽2 百炼关思考 qwen）。
  const [s1, s2] = SUBJECTIVE_ARBITRATION_SLOTS
  const m1 = new Set(s1.map(c => c.model))
  assert.equal(s2.some(c => m1.has(c.model)), false)
  const slow = s2.find(c => c.model === 'glm-4.5-flash')
  assert.ok(slow.timeout <= 15000)
  assert.equal(s1[0].model, 'glm-4-flash')
  assert.equal(s2[0].vendor, 'Bailian')
  assert.equal(s2[0].extraBody.enable_thinking, false)
})

test('describeArbitrationError: 原因永不为空，百炼式报文与状态码都带上', () => {
  // 2026-12-24 14:00 审计：百炼首选失败 reason=""，看不出为什么。
  assert.match(describeArbitrationError({ response: { status: 429, data: { code: 'Throttling', message: 'Requests rate limit exceeded' } }, message: '' }), /HTTP 429.*rate limit/)
  assert.match(describeArbitrationError({ response: { status: 400, data: { error: { message: 'Invalid model' } } } }), /HTTP 400.*Invalid model/)
  assert.equal(describeArbitrationError(new Error('timeout of 15000ms exceeded')), 'timeout of 15000ms exceeded')
  assert.ok(describeArbitrationError({}).length > 0)
  assert.ok(describeArbitrationError(null).length > 0)
})

test('SUBJECTIVE_ARBITRATION_SLOTS: 槽2慢兜底超时≤12秒不堵队列', () => {
  const [, s2] = SUBJECTIVE_ARBITRATION_SLOTS
  for (const ch of s2.slice(1)) {
    if (ch.model === 'glm-5.2') continue // 绑定缺失即时失败，留作绑定恢复后的兜底
    assert.ok(ch.timeout <= 12000, `${ch.model} timeout=${ch.timeout}`)
  }
})
