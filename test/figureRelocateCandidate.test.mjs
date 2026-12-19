/**
 * 回归测试：视觉重定位清扫候选条件（2026-11-01 闭环缺口修复）
 *
 * 事故背景（2026-11-01「待复核作业全是缺配图」排查）：
 *   被缺配图预判闸（figureRequirementGuard）跳过解析的题：answer_exception=true、
 *   is_correct=NULL（未判定）、answer_source='recognized' —— 原候选条件
 *   `is_correct=FALSE OR answer_source='blank'` **永远不包含它们**，
 *   视觉重定位清扫自 2026-09-27 部署以来对这类题从未生效（实测重定位池=0）。
 *   而这类题恰是「OCR 模型确认有图却被 refine 误杀」后的唯一出路：
 *   补裁清扫会永远循环同一拒绝（refine 宁缺毋滥，判据不可放宽）。
 *
 * 锁定红线：
 *   ① 候选必须含「被缺图闸跳过解析」分支（answer_exception=true + reason 逐字等于闸文案）；
 *   ② 原有两类候选（判错题 / 空答题）不得丢失；
 *   ③ reason 匹配必须用 MISSING_FIGURE_SKIP_REASON 常量逐字匹配，不得 LIKE 宽匹配
 *      （防止把其它 answer_exception 的题误拉进付费视觉通道）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { CANDIDATE_SQL, relocateOneFigure } = await import('../server/services/figureRelocateSweep.js')
const { MISSING_FIGURE_SKIP_REASON } = await import('../server/utils/figureRequirementGuard.js')

test('★ 红线①：候选含「被缺图闸跳过解析」分支', () => {
  assert.match(CANDIDATE_SQL, /q\.answer_exception = TRUE/)
  assert.match(CANDIDATE_SQL, /q\.answer_exception_reason = \$2::text/)
})

test('★ 红线②：原有候选（判错 / 空答）不丢失', () => {
  assert.match(CANDIDATE_SQL, /q\.is_correct = FALSE/)
  assert.match(CANDIDATE_SQL, /q\.answer_source = 'blank'/)
})

test('★ 红线③：reason 逐字匹配闸文案常量（参数化，非 SQL 内宽匹配）', () => {
  // SQL 里不允许出现 LIKE '%...%' 形式的 reason 匹配
  assert.doesNotMatch(CANDIDATE_SQL, /answer_exception_reason LIKE/)
  // 常量必须与闸文案逐字一致（两模块各自 import 同一常量，这里防常量被本地改写）
  assert.equal(MISSING_FIGURE_SKIP_REASON, '题干要求配图但本题未采集到配图，已跳过 AI 解析（补图后可重算）')
})

test('候选 SQL 保留引图判据与页图/软删防护', () => {
  assert.match(CANDIDATE_SQL, /如图\|图\[0-9\]\+\|图示\|附图\|见图/)
  assert.match(CANDIDATE_SQL, /q\.geometry_image_url IS NULL/)
  assert.match(CANDIDATE_SQL, /q\.deleted_at IS NULL/)
  assert.match(CANDIDATE_SQL, /t\.deleted_at IS NULL/)
  assert.match(CANDIDATE_SQL, /t\.images IS NOT NULL/)
})

test('跨学生共享 targets 同样覆盖缺图闸跳过的题', async () => {
  // sweepFigureCrossStudentShare 的 SQL 内联在函数体里，读源码断言（无独立导出）
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('../server/services/figureRelocateSweep.js', import.meta.url), 'utf8')
  const crossShareIdx = src.indexOf('sweepFigureCrossStudentShare')
  assert.ok(crossShareIdx > 0)
  const body = src.slice(crossShareIdx, src.indexOf('scheduleFigureRelocateSweep'))
  assert.match(body, /q\.answer_exception = TRUE/)
  assert.match(body, /answer_exception_reason = \$1::text/)
})

test('模块导出完整（relocateOneFigure 可复用）', () => {
  assert.equal(typeof relocateOneFigure, 'function')
})

test('尝试预算/冷却/踢动节流（2026-12-18 20:00 轮：缺图题不再等 24h 周期）', async () => {
  const m = await import('../server/services/figureRelocateSweep.js')
  // 候选 SQL 带尝试记账过滤：预算用尽出池，不再每轮重复烧强视觉配额
  assert.match(m.CANDIDATE_SQL, /LEFT JOIN figure_relocate_attempts/)
  assert.match(m.CANDIDATE_SQL, /a\.attempts < 3/)
  const now = Date.now()
  const rows = [
    { id: 'a', attempts: 0, last_attempt_at: null },
    { id: 'b', attempts: 1, last_attempt_at: new Date(now - 3600_000).toISOString() }, // 冷却内
    { id: 'c', attempts: 1, last_attempt_at: new Date(now - 7 * 3600_000).toISOString() }, // 冷却外
    { id: 'd', attempts: 3, last_attempt_at: null }, // 预算用尽
  ]
  assert.deepEqual(m.selectRelocateBatch(rows, { now }).map(r => r.id), ['a', 'c'])
  // 踢动入口存在且节流：连踢第二次被节流（不真跑清扫，首踢异步后台）
  assert.equal(typeof m.kickFigureRelocateForMissingFigure, 'function')
  assert.equal(typeof m.getFigureRelocateDiagnostics, 'function')
})

test('冷却在 LIMIT 前过滤、缺图未判定题优先，池诊断分可跑/冷却/试满（2026-12-19）', async () => {
  const m = await import('../server/services/figureRelocateSweep.js')
  // 旧口径先 LIMIT 最新 20 道再 JS 剔冷却，最新一批全冷却时 scanned=0、
  // 后面已到期的缺图题永远轮不到；冷却判据必须进 SQL 且在 LIMIT 之前。
  assert.match(m.CANDIDATE_SQL, /a\.last_attempt_at <= NOW\(\) - \(\$3::bigint \* INTERVAL '1 millisecond'\)/)
  assert.ok(m.CANDIDATE_SQL.indexOf('last_attempt_at <=')
    < m.CANDIDATE_SQL.indexOf('LIMIT $1'), '冷却过滤必须在 LIMIT 之前')
  // 被缺图闸卡住的未判定题排在已判错/空答补图题前面（补上才能继续判题）
  assert.match(m.CANDIDATE_SQL,
    /ORDER BY \(q\.answer_exception = TRUE AND q\.answer_exception_reason = \$2::text\) DESC,\s+q\.updated_at DESC/)
  // 池诊断只出聚合：总池与缺图子集都分 eligible/cooling/exhausted + 下次重试
  for (const col of ['eligible', 'cooling_down', 'exhausted', 'next_retry_at',
    'missing_total', 'missing_eligible', 'missing_cooling_down', 'missing_exhausted', 'missing_next_retry_at']) {
    assert.match(m.POOL_DIAGNOSTIC_SQL, new RegExp(`AS ${col}\\b`), `诊断缺 ${col}`)
  }
  assert.doesNotMatch(m.POOL_DIAGNOSTIC_SQL.split('FROM')[0], /q\.id|q\.content|q\.parent_stem/,
    'health 诊断 SELECT 只出聚合数，不下发题目内容')
  const pool = m.summarizeRelocatePool({
    total: '9', eligible: 2, cooling_down: 3, exhausted: 4,
    next_retry_at: '2026-12-19T08:10:00.000Z',
    missing_total: 1, missing_eligible: 0, missing_cooling_down: 0,
    missing_exhausted: 1, missing_next_retry_at: null,
  })
  assert.deepEqual(pool, {
    total: 9, eligible: 2, coolingDown: 3, exhausted: 4,
    nextRetryAt: '2026-12-19T08:10:00.000Z',
    missing: { total: 1, eligible: 0, coolingDown: 0, exhausted: 1, nextRetryAt: null },
  })
})

test('单题自动补图状态：试满转人工、冷却给下次重试、到期可自动试', async () => {
  const m = await import('../server/services/figureRelocateSweep.js')
  const now = Date.parse('2026-12-19T10:00:00.000Z')
  assert.equal(m.summarizeFigureRelocateStatus(
    { attempts: 3, last_attempt_at: '2026-12-19T02:10:00.000Z', last_outcome: 'no_figure:model-none' },
    { now }).state, 'exhausted')
  const cooling = m.summarizeFigureRelocateStatus(
    { attempts: 2, last_attempt_at: '2026-12-19T08:10:00.000Z', last_outcome: 'no_figure:crop-rejected' },
    { now })
  assert.equal(cooling.state, 'cooling_down')
  assert.equal(cooling.nextRetryAt, '2026-12-19T14:10:00.000Z')
  assert.equal(m.summarizeFigureRelocateStatus(
    { attempts: 2, last_attempt_at: '2026-12-19T02:10:00.000Z' }, { now }).state, 'eligible')
  assert.deepEqual(m.summarizeFigureRelocateStatus(null, { now }), {
    attempts: 0, maxAttempts: 3, lastAttemptAt: null, lastOutcome: null,
    state: 'eligible', nextRetryAt: null,
  })
  assert.equal(typeof m.attachFigureRelocateStatus, 'function')
  // 复核页状态行必须在非编辑分支内，不能插进 v-if/v-else 链把填写框顶错位
  const fs = await import('node:fs')
  const panel = fs.readFileSync(
    new URL('../src/workbench/components/review/QuestionDetailPanel.vue', import.meta.url), 'utf8')
  // quick-answer-edit 在学生答案编辑区先出现一次（第66行），须从 wrap 之后找，
  // 否则 slice 起止倒置为空串、锁恒红（2026-12-19 12:00 轮全量发现）。
  const wrapStart = panel.indexOf('quick-answer-wrap')
  const wrap = panel.slice(wrapStart, panel.indexOf('quick-answer-edit', wrapStart))
  assert.match(wrap, /<template v-if="!quickAnswerEditing">[\s\S]*figureRelocateStatusText[\s\S]*<\/template>/)
  assert.match(panel, /已转人工处理：可点击填写参考答案/)
  assert.match(panel, /下一次自动重试约/)
})
