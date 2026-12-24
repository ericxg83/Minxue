/**
 * 回归锁（2026-12-17 08:00 轮）：占位参考「-」不得被当真实答案。
 * 06:00 轮已修重判/补扫清扫口径，但主链路仍有只认两串占位的闸：
 * 缓存命中「-」写回题目→进重判池拿「-」判学生、沉淀进答案库、
 * 缓存坑位永不被好答案覆盖、错题本对账把「-」当可用参考。
 * 「-3」等真实负数答案不得误伤。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const { __candidateRules } = await import('../server/services/wrongBookCompensation.js')
const { hasUsableAnswer, PLACEHOLDER_ANSWERS } = __candidateRules

test('错题本对账：「-」不是可用参考，真实负数是', () => {
  assert.equal(PLACEHOLDER_ANSWERS.has('-'), true)
  assert.equal(hasUsableAnswer({ answer: '-' }), false)
  assert.equal(hasUsableAnswer({ answer: ' - ' }), false)
  assert.equal(hasUsableAnswer({ answer: '-3' }), true)
  assert.equal(hasUsableAnswer({ answer: 'x=-3' }), true)
})

test('主链路各闸均排除「-」占位', () => {
  const worker = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8')
  const neon = readFileSync(new URL('../server/services/neonService.js', import.meta.url), 'utf8')
  // 缓存命中 / 引擎结果 / 缓存占坑采用 / 占位计数 / 重判池 / 答案库沉淀
  // 2026-12-17 12:00 轮：各闸统一走 isPlaceholderReference（判题入口同一判定），
  // 不再各写一份占位清单——清单漂移正是「-」/「不确定」漏闸的根源。
  for (const frag of [
    '!isPlaceholderReference(cached.answer)',
    '!isPlaceholderReference(result.answer)',
    '!isPlaceholderReference(claim.answer)',
    'isPlaceholderReference(finalAnswer)',
    '!isPlaceholderReference(q.answer)',
    'isPlaceholderReference(trimmed)',
  ]) assert.ok(worker.includes(frag), `worker 缺闸: ${frag}`)
  assert.ok(
    neon.includes('placeholderReferenceSql(`${TABLES.QUESTION_CACHE}.answer`)'),
    '缓存坑位覆盖闸须走统一占位口径，否则好答案救不回坑位',
  )
})

const { judgeAnswer, isPlaceholderReference } = await import('../server/services/judgeService.js')

test('判题入口：占位参考一律判不出，不判对也不判错', () => {
  for (const ref of ['-', ' 待人工补充 ', '此为主观题，无唯一标准答案', '不确定', '无法确定', '无法判断']) {
    assert.equal(isPlaceholderReference(ref), true, ref)
    for (const stu of ['x=2', 'A', ref.trim()]) {
      assert.deepEqual(judgeAnswer(stu, ref, 'fill'), { isCorrect: null, unrecognized: true }, `${stu} vs ${ref}`)
      assert.deepEqual(judgeAnswer(stu, ref, 'choice'), { isCorrect: null, unrecognized: true }, `${stu} vs ${ref} choice`)
    }
  }
})

test('判题入口：真实答案不误伤（负数、无解、正常值）', () => {
  assert.equal(isPlaceholderReference('-3'), false)
  assert.equal(judgeAnswer('-3', '-3', 'fill').isCorrect, true)
  assert.equal(judgeAnswer('x=-3', 'x=-3', 'fill').isCorrect, true)
  assert.equal(judgeAnswer('无解', '无解', 'fill').isCorrect, true)
  assert.equal(judgeAnswer('x=2', 'x=3', 'fill').isCorrect, false)
})

test('占位口径全对齐：「不确定/无法确定/无法判断」进补扫池、不进重判池、不算可用参考', async () => {
  for (const ref of ['不确定', '无法确定', '无法判断']) {
    assert.equal(hasUsableAnswer({ answer: ref }), false, ref)
  }
  const { classifyUnjudgedCoverage, CANDIDATE_SQL: rejudgeSql } =
    await import('../server/services/unjudgedRejudgeSweep.js')
  const { CANDIDATE_SQL: backfillSql, BACKLOG_SQL, RECONCILE_FAILED_TASKS_SQL } =
    await import('../server/services/answerBackfillSweep.js')
  for (const ref of ['不确定', '无法确定', '无法判断']) {
    assert.ok(rejudgeSql.includes(`'${ref}'`), `重判候选须排除 ${ref}`)
    for (const [name, sql] of [['补扫候选', backfillSql], ['出池积压', BACKLOG_SQL], ['任务对账', RECONCILE_FAILED_TASKS_SQL]]) {
      assert.ok(sql.includes(`'${ref}'`), `${name} 须认 ${ref} 为无可用参考`)
    }
    // done 卷 + 学生已答 + 占位参考：归补扫池补真答案，不冒充可自动判
    const cov = classifyUnjudgedCoverage([{
      task_status: 'done', task_deleted_at: null, student_answer: 'x=2',
      answer: ref, answer_exception: false, answer_exception_reason: null,
    }])
    assert.equal(cov.backfillPool, 1, ref)
    assert.equal(cov.autoJudgeCandidate, 0, ref)
    assert.equal(cov.orphan, 0, ref)
  }
})

test('无法比对参考（略/见解析/不唯一）不进重判池、coverage 单列不冒充自动候选', async () => {
  const { classifyUnjudgedCoverage, CANDIDATE_SQL: rejudgeSql } =
    await import('../server/services/unjudgedRejudgeSweep.js')
  for (const frag of ['略', '见(解析|答案|课本|详解|教材|上文|下文)', '不唯一', '证明[:：]']) {
    assert.ok(rejudgeSql.includes(frag), `重判候选须排除无法比对参考: ${frag}`)
  }
  for (const ref of ['略', '证明略', '见解析', '答案不唯一', '(1)证明略；(2)70°']) {
    const cov = classifyUnjudgedCoverage([{
      task_status: 'done', task_deleted_at: null, student_answer: 'x=2',
      answer: ref, answer_exception: false, answer_exception_reason: null,
    }])
    assert.equal(cov.unverifiableRef, 1, ref)
    assert.equal(cov.autoJudgeCandidate, 0, ref)
    assert.equal(cov.orphan, 0, ref)
  }
  // 真实可比对参考不受影响；带 exception 的仍归 blocked 桶
  const ok = classifyUnjudgedCoverage([
    { task_status: 'done', student_answer: 'x=2', answer: 'x=2', answer_exception: false },
    { task_status: 'reviewed', student_answer: 'x=2', answer: '证明略', answer_exception: true },
  ])
  assert.equal(ok.autoJudgeCandidate, 1)
  assert.equal(ok.blockedException, 1)
  assert.equal(ok.unverifiableRef, 0)
})

test('占位变体与元话语整句：判不出、进补扫池、不算可用参考，合法结论不误伤', async () => {
  const variants = ['待补充', '无法唯一确定', '不能确定', '无法作答', '暂无答案', '未知', '待定', 'N/A', 'null',
    '缺少条件', '题目不完整', '信息不足', '待人工补充。', '-。', '—',
    '无法确定，需人工补充题目内容后再作答', '需依据具体图形确定，故此处标记为待人工补充']
  const { classifyUnjudgedCoverage, CANDIDATE_SQL: rejudgeSql } =
    await import('../server/services/unjudgedRejudgeSweep.js')
  const { CANDIDATE_SQL: backfillSql } = await import('../server/services/answerBackfillSweep.js')
  for (const ref of variants) {
    assert.equal(isPlaceholderReference(ref), true, ref)
    assert.equal(judgeAnswer('x=2', ref, 'fill').isCorrect, null, ref)
    assert.equal(judgeAnswer(ref, ref, 'fill').isCorrect, null, ref)
    assert.equal(hasUsableAnswer({ answer: ref }), false, ref)
    const cov = classifyUnjudgedCoverage([{
      task_status: 'done', student_answer: 'x=2', answer: ref, answer_exception: false,
    }])
    assert.equal(cov.backfillPool, 1, ref)
    assert.equal(cov.autoJudgeCandidate, 0, ref)
  }
  for (const frag of ['无法唯一确定', '缺少条件', '题目不完整']) {
    assert.ok(rejudgeSql.includes(frag), `重判候选须排除 ${frag}`)
    assert.ok(backfillSql.includes(frag), `补扫候选须认 ${frag} 为无可用参考`)
  }
  assert.ok(!backfillSql.includes('此为主观题'), '主观题终态占位不进补扫')
  for (const ref of ['无解', '无实数根', '暂无实根', '未知数x=2', '-3']) {
    assert.equal(isPlaceholderReference(ref), false, ref)
    assert.equal(judgeAnswer(ref, ref, 'fill').isCorrect, true, ref)
  }
})

test('orphan 带题号/卷号样本可定位，不下发内容且最多10条', async () => {
  const { classifyUnjudgedCoverage } = await import('../server/services/unjudgedRejudgeSweep.js')
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: `q${i}abcdefgh`, task_id: `t${i}abcdefgh`,
    task_status: 'reviewed', task_deleted_at: null,
    student_answer: 'x=2', answer: '待人工补充',
    answer_exception: false, answer_exception_reason: null,
  }))
  const cov = classifyUnjudgedCoverage(rows)
  assert.equal(cov.orphan, 12)
  assert.equal(cov.orphanSamples.length, 10)
  assert.deepEqual(cov.orphanSamples[0], {
    q: 'q0abcdef', task: 't0abcdef', reason: 'placeholderRef/taskStatus=reviewed',
  })
  assert.ok(!JSON.stringify(cov.orphanSamples).includes('x=2'), '样本不下发学生答案')
})
