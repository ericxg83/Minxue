// 2026-12-16：exception 标记+真实参考答案+学生已答+未判定的题，
// 重判清扫因参考可靠性排除、答案补扫因已有答案排除，两边都不判，
// health 曾完全看不见（unjudged scanned=0 假清零，补扫 scanned=2
// 全 already-has-answer 无限重捞）。锁：只计数暴露 blockedException，
// 不得自动判 exception 题（参考答案准确底线）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(root, 'server/services/unjudgedRejudgeSweep.js'), 'utf8')

test('blockedException 计数暴露且不自动判 exception 题', () => {
  assert.ok(src.includes('blockedException'), '诊断须带 blockedException')
  assert.ok(src.includes('COALESCE(q.answer_exception, FALSE) = TRUE'),
    '计数口径须只数 exception 题')
  // 主候选仍排除 exception（不许顺手放行自动判）
  const candidate = src.slice(src.indexOf('CANDIDATE_SQL'), src.indexOf('let _running'))
  assert.ok(candidate.includes('COALESCE(q.answer_exception, FALSE) = FALSE'),
    '主候选仍须排除 exception 题')
  // 计数失败不阻断清扫（null 而非抛错假清零）
  assert.ok(src.includes('blockedException = null'), '计数失败须为 null 可见')
})

test('decideBlockedClear 闸：只清历史快照类确凿可判题', async () => {
  const { decideBlockedClear } = await import('../server/services/unjudgedRejudgeSweep.js')
  const { UNJUDGED_REASONS } = await import('../server/services/judgeService.js')
  const base = { reason: UNJUDGED_REASONS.subjective, questionType: 'answer', confidence: 0.95 }
  // 主观题判对放行；判错只认解集确凿不等，普通判错不放行（防假红叉）
  assert.equal(decideBlockedClear({ ...base, judgment: { isCorrect: true } }), true)
  assert.equal(decideBlockedClear({ ...base, judgment: { isCorrect: false } }), null)
  assert.equal(decideBlockedClear({ ...base, judgment: { isCorrect: false }, decisiveMismatch: true }), false)
  assert.equal(decideBlockedClear({ ...base, judgment: { isCorrect: null } }), null)
  // 低置信不放行
  assert.equal(decideBlockedClear({ ...base, confidence: 0.5, judgment: { isCorrect: true } }), null)
  assert.equal(decideBlockedClear({ ...base, confidence: null, judgment: { isCorrect: true } }), null)
  // 刻意转人工类永不自动判
  for (const reason of [UNJUDGED_REASONS.position_match,
    UNJUDGED_REASONS.low_confidence, UNJUDGED_REASONS.reference_mismatch,
    UNJUDGED_REASONS.unverifiable_reference, '', null]) {
    assert.equal(decideBlockedClear({ ...base, reason, judgment: { isCorrect: true } }), null, `reason=${reason}`)
  }
  // 逐字相同闸放宽（2026-12-17 用户拍板）：置信度≥0.9 判对放行，<0.9 仍转人工
  assert.equal(decideBlockedClear({ reason: UNJUDGED_REASONS.exact_match_suspect, questionType: 'fill', confidence: 0.95, judgment: { isCorrect: true } }), true)
  assert.equal(decideBlockedClear({ reason: UNJUDGED_REASONS.exact_match_suspect, questionType: 'fill', confidence: 0.85, judgment: { isCorrect: true } }), null)
  // 参考后补类客观题确凿判定可清
  assert.equal(decideBlockedClear({ reason: UNJUDGED_REASONS.no_reference_answer, questionType: 'fill', confidence: 0.9, judgment: { isCorrect: false } }), false)
})

test('blocked 诊断只出聚合计数，不下发答案内容', () => {
  assert.ok(src.includes('blockedReasons'), '须暴露原因分布')
  assert.ok(src.includes('blockedJudge'), '须暴露现行判题可判性计数')
  const diag = src.slice(src.indexOf('_lastRun = {'))
  assert.ok(!diag.includes('student_answer'), '诊断不得带学生答案内容')
  assert.ok(!diag.includes('b.answer'), '诊断不得带参考答案内容')
})

test('summarizeBlocked：卷状态分布/已删卷/低置信/判对卡点', async () => {
  const { summarizeBlocked } = await import('../server/services/unjudgedRejudgeSweep.js')
  const { UNJUDGED_REASONS } = await import('../server/services/judgeService.js')
  const s = summarizeBlocked([
    { task_id: 'a', task_status: 'done', confidence: 0.95, reason: UNJUDGED_REASONS.subjective, isCorrect: false },
    { task_id: 'a', task_status: 'done', confidence: 0.5, reason: UNJUDGED_REASONS.subjective, isCorrect: true },
    { task_id: 'b', task_status: 'reviewed', confidence: 0.9, reason: UNJUDGED_REASONS.position_match, isCorrect: true },
    { task_id: 'c', task_status: 'done', task_deleted_at: '2026-12-01', confidence: null, reason: '', isCorrect: null },
    { task_id: null, task_status: null, confidence: 0.9, reason: '', isCorrect: false },
  ])
  assert.equal(s.visibility.papers, 3)
  assert.deepEqual(s.visibility.byTaskStatus, { done: 2, reviewed: 1, '(已删卷)': 1, '(无任务)': 1 })
  assert.equal(s.visibility.deletedOrMissingTask, 2)
  assert.equal(s.visibility.lowConfidence, 2)
  assert.deepEqual(s.judge, { decisiveTrue: 2, decisiveFalse: 2, undecided: 1 })
  assert.deepEqual(s.trueBreakdown, { clearableReason: 1, manualReason: 1, lowConfidence: 1 })
  assert.ok(src.includes('blockedVisibility'), 'health 诊断须带 blockedVisibility')
})

test('重判候选排除占位参考（- / 主观题占位 / exception 原因串），防拿占位判题误判', () => {
  const candidate = src.slice(src.indexOf('CANDIDATE_SQL'), src.indexOf('let _running'))
  assert.ok(candidate.includes("NOT ${placeholderReferenceSql('q.answer')}"),
    '候选须走统一占位口径排除全部占位参考（含变体/元话语）')
  assert.ok(candidate.includes('answer_exception_reason'), 'answer 等于 exception 原因串时不得判')
})

test('classifyUnjudgedCoverage：各池分桶与 orphan 原因', async () => {
  const { classifyUnjudgedCoverage } = await import('../server/services/unjudgedRejudgeSweep.js')
  const c = classifyUnjudgedCoverage([
    { task_status: 'done', student_answer: 'x=2', answer: 'x=2', answer_exception: false },
    { task_status: 'reviewed', student_answer: 'x=2', answer: 'x=3', answer_exception: true },
    { task_status: 'done', student_answer: 'x=2', answer: '-', answer_exception: false },
    { task_status: 'done', student_answer: '', answer: 'x=2', answer_exception: false },
    { task_status: 'reviewed', student_answer: 'x=2', answer: '-', answer_exception: false },
    { task_status: null, student_answer: 'x=2', answer: 'x=2', answer_exception: false },
    { task_status: 'done', student_answer: '未作答', answer: null, answer_exception: false },
    // 2026-12-24：题干截断等待单列，不冒充补扫池
    { task_status: 'done', student_answer: '120', answer: null, answer_exception: true,
      answer_exception_reason: '题干疑似跨页截断（缺前半条件），待人工补全题干' },
    // 2026-12-25 22:00：原图已丢变体（基础原因+后缀）同桶，前缀匹配
    { task_status: 'done', student_answer: '120', answer: null, answer_exception: true,
      answer_exception_reason: '题干疑似跨页截断（缺前半条件），待人工补全题干；原图已丢，需补拍上一页' },
  ])
  assert.equal(c.total, 9)
  assert.equal(c.stemTruncatedWaiting, 2)
  assert.equal(c.autoJudgeCandidate, 1)
  assert.equal(c.blockedException, 1)
  assert.equal(c.backfillPool, 2) // '-' 占位入补扫池 + 无学生答案但无参考入补扫池
  assert.equal(c.deletedOrMissingTask, 1)
  assert.equal(c.orphan, 2)
  assert.equal(c.orphanReasons.noStudentAnswer, 1)
  assert.equal(c.orphanReasons['placeholderRef/taskStatus=reviewed'], 1)
  assert.ok(src.includes('coverage'), 'health 诊断须带 coverage')
})

test('仲裁选批时间槽轮转：重启不从头、连续槽覆盖全部候选', async () => {
  const { selectArbitrationBatch } = await import('../server/services/unjudgedRejudgeSweep.js')
  const ids = Array.from({ length: 17 }, (_, i) => `q${String(i).padStart(2, '0')}`)
  const slotMs = 5 * 60_000
  // 不同时间槽（模拟不同次开机醒来）选出的批次不同，不永远重试头 3 道
  const a = selectArbitrationBatch(ids, new Map(), 1000 * slotMs).selected
  const b = selectArbitrationBatch(ids, new Map(), 1001 * slotMs).selected
  assert.equal(a.length, 3)
  assert.notDeepEqual(a, b)
  // 连续槽覆盖全部 17 道候选（排后面的也能轮到）
  const seen = new Set()
  for (let s = 0; s < 17; s++) {
    for (const id of selectArbitrationBatch(ids, new Map(), (2000 + s) * slotMs).selected) seen.add(id)
  }
  assert.equal(seen.size, 17)
  // 同一次开机内 24 小时冷却的题跳过、顺延下一道，不占本批名额
  const now = 3000 * slotMs
  const cooled = new Map([[a[0], now - 60_000]])
  const withCooldown = selectArbitrationBatch(ids, new Map(ids.map(id => [id, now - 60_000])), now)
  assert.deepEqual(withCooldown.selected, [])
  assert.equal(withCooldown.cooldownSkipped, 17)
  const partial = selectArbitrationBatch(ids, cooled, 1000 * slotMs)
  assert.equal(partial.selected.length, 3)
  assert.ok(!partial.selected.includes(a[0]))
  assert.equal(partial.cooldownSkipped, 1)
  // 候选少于每批上限 / 空池不报错
  assert.equal(selectArbitrationBatch(['q01'], new Map(), now).selected.length, 1)
  assert.deepEqual(selectArbitrationBatch([], new Map(), now), { selected: [], cooldownSkipped: 0 })
  // 2026-12-23 实测：候选 24 道时纯轮转周期 40 分钟，整点每 2 小时
  // 开机（24 个槽）落回同一批。1 小时/2 小时/24 小时后醒来都不得
  // 与当前批相同（无冷却记录模拟每次冷启动首扫）。
  const ids24 = Array.from({ length: 24 }, (_, i) => `q${String(i).padStart(2, '0')}`)
  const baseSlot = 5993328 // 2026-12-23 04:00 CST 对应的 5 分钟槽
  const base = selectArbitrationBatch(ids24, new Map(), baseSlot * slotMs).selected
  for (const dh of [1, 2, 24]) {
    const later = selectArbitrationBatch(ids24, new Map(), (baseSlot + dh * 12) * slotMs).selected
    assert.notDeepEqual(later, base, `${dh} 小时后冷启动不得重试同一批`)
  }
})

test('仲裁冷却区分裁决与通道失败：全挂只冷却1小时、真裁决24小时', async () => {
  const { selectArbitrationBatch, arbitrationAttemptStamp, isArbitrationChannelFailure } =
    await import('../server/services/unjudgedRejudgeSweep.js')
  const now = 4000 * 5 * 60_000
  // 槽1判对、槽2全通道失败（14:00轮实景）→ 通道失败，1小时后可重试
  const channelFail = [
    { verdict: 'correct', confidence: 1, reason: '结论等价' },
    { verdict: 'uncertain', confidence: null, reason: '仲裁调用失败: HTTP 400 绑定缺失' },
  ]
  assert.equal(isArbitrationChannelFailure(channelFail), true)
  const stamp = arbitrationAttemptStamp(channelFail, now)
  const cooled = new Map([['q01', stamp]])
  assert.deepEqual(selectArbitrationBatch(['q01'], cooled, now + 30 * 60_000).selected, [])
  assert.deepEqual(selectArbitrationBatch(['q01'], cooled, now + 61 * 60_000).selected, ['q01'])
  // 模型真给了裁决（uncertain 实质理由）→ 24小时内不重复送
  const substantive = [{ verdict: 'uncertain', confidence: 0.5, reason: '漏解一种情况' }]
  assert.equal(isArbitrationChannelFailure(substantive), false)
  const cooled2 = new Map([['q01', arbitrationAttemptStamp(substantive, now)]])
  assert.deepEqual(selectArbitrationBatch(['q01'], cooled2, now + 2 * 3600_000).selected, [])
  assert.deepEqual(selectArbitrationBatch(['q01'], cooled2, now + 25 * 3600_000).selected, ['q01'])
})

test('仲裁后台串行：不在清扫主干内 await 模型，下一轮自动判题不被堵', () => {
  // 2026-12-23 20:00 轮实测整轮清扫 9–12 分钟 > 5 分钟间隔，
  // autoJudgeCandidate 5 道干等。锁：清扫循环只入队，后台处理。
  assert.match(src, /arbitrationQueue\.push\(b\)/)
  assert.match(src, /processArbitrationQueue\(arbitrationQueue, logTag, _lastRun\)/)
  assert.doesNotMatch(src, /await aiJudgeSubjectiveEquivalence\(\{\s*content: b\.content, studentAnswer: b\.student_answer, referenceAnswer: b\.answer,\s*\}\)\s*arbitrationAudit/)
  // 后台仍串行（防并发打爆模型限流）且有防重入
  assert.match(src, /_arbitrationRunning/)
  assert.match(src, /for \(const b of queue\)/)
})

test('待人工空原因补写明示文案：只补空、不动人工、不进可自动清名单', async () => {
  const { decideBlockedClear, MISSING_BLOCKED_REASON } = await import('../server/services/unjudgedRejudgeSweep.js')
  assert.equal(MISSING_BLOCKED_REASON, '系统未记录未判定原因，请人工核对')
  // 补写文案不是可自动清原因：哪怕现行判题能判，也留人工（原因不明不猜）
  assert.equal(decideBlockedClear({
    reason: MISSING_BLOCKED_REASON, questionType: 'fill', confidence: 0.99,
    judgment: { isCorrect: true }, decisiveMismatch: false,
  }), null)
  // 清扫须把空原因落库补写（带人工护栏），health 计数可核
  assert.match(src, /blockedReasonBackfilled/)
  assert.match(src, /answer_exception_reason IS NULL OR btrim\(answer_exception_reason\) = ''/)
  assert.match(src, /review_status IS NULL/)
})
