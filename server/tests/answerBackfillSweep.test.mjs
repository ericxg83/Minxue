// 参考答案自动补扫的最小自检（不连数据库）。
//
// answerBackfillSweep.js 顶层 import 了 worker.js 等重模块，无法独立 import，
// 因此沿用 judgementsHistoryCoverage.test.mjs 的切片范式：从源码切出
// CANDIDATE_SQL + 常量 + selectBackfillBatch 纯函数原文，用桩 TABLES 加载后
// 直接验证真实实现的行为：
//   · 选题 SQL 硬条件：任务 done / is_correct 为空 / 未删除 / 例外标记 /
//     占位答案 / 记账表 LEFT JOIN / LIMIT，且不捞主观题终态占位；
//   · 重试上限：attempts>=3 出池、冷却期内出池、冷却过可进、单轮 limit 截断；
// 另静态断言接线不漂移：无全局熔断整轮跳过、补扫与端点共用
// recomputeQuestionAnswer（origin 分别为 auto_backfill / pc）、审计来源标记、
// worker 任务内重试的 _retryPass 防递归与两处瞬时失败收集点。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { placeholderReferenceSql } from '../services/judgeService.js'

const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const sweepSrc = readFileSync(join(serverDir, 'services', 'answerBackfillSweep.js'), 'utf8')
const coreSrc = readFileSync(join(serverDir, 'services', 'recomputeAnswerCore.js'), 'utf8')
const indexSrc = readFileSync(join(serverDir, 'index.js'), 'utf8')
const workerSrc = readFileSync(join(serverDir, 'worker.js'), 'utf8')

function loadSweepPureParts() {
  const start = sweepSrc.indexOf('export const MAX_BACKFILL_ATTEMPTS')
  const end = sweepSrc.indexOf('// 尝试计数表')
  assert.ok(start > 0 && end > start, '应能在 answerBackfillSweep.js 中定位常量/SQL/纯函数段')
  const segment = sweepSrc.slice(start, end).replaceAll('export const', 'const')
  const TABLES = { QUESTIONS: 'questions', TASKS: 'tasks' }
  return new Function('TABLES', 'placeholderReferenceSql',
    `${segment}; return { CANDIDATE_SQL, selectBackfillBatch, countsTowardBackfillBudget, MAX_BACKFILL_ATTEMPTS, BACKFILL_COOLDOWN_MS, BACKFILL_ROUND_LIMIT }`
  )(TABLES, placeholderReferenceSql)
}

test('CANDIDATE_SQL: 选题硬条件齐全（done/failed/未判定/未删除/例外/占位/记账 JOIN）', () => {
  const { CANDIDATE_SQL } = loadSweepPureParts()
  // 2026-12-15 617e301：failed 任务的未判定题也要入池（整卷挂 failed 时旧口径永远捞不到）
  assert.ok(CANDIDATE_SQL.includes("t.status IN ('done', 'failed')"), '只捞 done/failed 任务的题')
  assert.ok(!CANDIDATE_SQL.includes("'pending'") && !CANDIDATE_SQL.includes("'processing'"),
    '进行中任务不捞（批改主流程自己会处理）')
  assert.ok(CANDIDATE_SQL.includes('q.is_correct IS NULL'), '只捞未判定题')
  assert.ok(CANDIDATE_SQL.includes('q.deleted_at IS NULL'), '排除已删除题')
  assert.ok(CANDIDATE_SQL.includes('t.deleted_at IS NULL'), '排除已删除任务')
  assert.ok(CANDIDATE_SQL.includes('q.answer_exception = TRUE'), '含答案异常题')
  assert.ok(CANDIDATE_SQL.includes("'无法唯一确定'") && CANDIDATE_SQL.includes('缺少条件'), '含占位答案题（含变体/元话语，与 isPlaceholderReference 同口径）')
  assert.ok(CANDIDATE_SQL.includes('LEFT JOIN question_backfill_attempts'), '带尝试记账')
  assert.ok(CANDIDATE_SQL.includes('LIMIT $2'), '池量有上限')
  assert.ok(!CANDIDATE_SQL.includes('此为主观题'), '主观题终态占位不捞')
  // 预算用尽的题在 SQL 层就排除，否则它们占满候选池 LIMIT 名额、后面的题永远捞不到
  assert.ok(CANDIDATE_SQL.includes('a.attempts < 3'), '尝试预算用尽的题应在 SQL 层排除')
  // 2026-12-16：exception+真实答案题核心必回 already-has-answer 且不耗预算，
  // 候选 SQL 必须排除真实答案在场（与 hasRealAnswer 口径对齐），防无限重捞
  assert.ok(CANDIDATE_SQL.includes('AND NOT (lower(regexp_replace'),
    '真实答案在场的题不得入补扫池')
  assert.ok(CANDIDATE_SQL.includes('answer_exception_reason'),
    'answer 等于 exception 占位原因时仍须入池')
  // 2026-12-24：题干截断题恒回 stem-truncated 且不耗预算，必须在 SQL 层
  // 排除防每 5 分钟无限重扫；等题干清扫清 exception 后自动回池
  assert.ok(CANDIDATE_SQL.includes("answer_exception_reason LIKE $3::text || '%'"),
    '题干截断等待题不得入补扫池')
  assert.ok(sweepSrc.includes('stem_truncated_waiting'), '积压计数须单列题干截断等待')
  assert.ok(sweepSrc.includes('[MISSING_FIGURE_SKIP_REASON, POOL_LIMIT, STEM_TRUNCATED_REASON]'),
    '候选 SQL 须传截断原因参数')
})

test('countsTowardBackfillBudget: 基础设施失败不消耗尝试预算', () => {
  const { countsTowardBackfillBudget } = loadSweepPureParts()
  // 2026-12-10 Bailian 额度耗尽：6 道题试满 3 次全是 engine-unavailable 被踢出池
  for (const o of ['engine-unavailable', 'error', 'aborted', 'blocked-model', 'answered', 'answered-bank']) {
    assert.equal(countsTowardBackfillBudget(o), false, `${o} 不应消耗预算`)
  }
  for (const o of ['ai-declined', 'figure-missing', 'construction', 'empty-content', 'figure-unusable', 'already-has-answer']) {
    assert.equal(countsTowardBackfillBudget(o), true, `${o} 是题目终态，应消耗预算`)
  }
  // 存量修复接线：旧口径误扣满的题预算清零重新入池
  assert.ok(sweepSrc.includes("last_outcome IN ('engine-unavailable', 'error', 'aborted', 'blocked-model')"),
    '应有存量预算清零修复')
})

test('selectBackfillBatch: 尝试上限 3 次出池', () => {
  const { selectBackfillBatch, MAX_BACKFILL_ATTEMPTS } = loadSweepPureParts()
  assert.equal(MAX_BACKFILL_ATTEMPTS, 3)
  const now = Date.parse('2026-12-10T10:00:00Z')
  const rows = [
    { id: 'a', attempts: 0, last_attempt_at: null },
    { id: 'b', attempts: 3, last_attempt_at: null },
    { id: 'c', attempts: 5, last_attempt_at: null },
    { id: 'e' }
  ]
  assert.deepEqual(
    selectBackfillBatch(rows, { now }).map(r => r.id),
    ['a', 'e']
  )
})

test('selectBackfillBatch: 冷却期内出池、冷却过可进、单轮 limit 截断', () => {
  const { selectBackfillBatch, BACKFILL_COOLDOWN_MS } = loadSweepPureParts()
  // 2026-12-15 d5a37bc：冷却 10 分钟降到 2 分钟，残题不等整轮
  assert.equal(BACKFILL_COOLDOWN_MS, 2 * 60 * 1000)
  const now = Date.parse('2026-12-10T10:00:00Z')
  const rows = [
    { id: 'cooling', attempts: 1, last_attempt_at: '2026-12-10T09:59:00Z' },
    { id: 'ready', attempts: 2, last_attempt_at: '2026-12-10T09:57:00Z' },
    { id: 'fresh', attempts: 0, last_attempt_at: null }
  ]
  assert.deepEqual(
    selectBackfillBatch(rows, { now }).map(r => r.id),
    ['ready', 'fresh']
  )
  assert.deepEqual(
    selectBackfillBatch(rows, { now, limit: 1 }).map(r => r.id),
    ['ready']
  )
})

test('接线不漂移：无全局熔断、核心共用、来源标记齐全', () => {
  // 2026-12-15 617e301：去全局熔断误伤——旧口径 SenseNova 配额跳过连带挡住
  // deepseek 等可用通道、整轮不补；现配额按模型粒度跳过（核心链内），
  // 补扫不得再被 checkVisionQuotaExhausted 整轮挡住（与 answerBackfillWholePaper 同口径）
  assert.ok(!sweepSrc.includes('checkVisionQuotaExhausted()'), '补扫不得调用全局熔断判据整轮跳过')
  // 核心共用：端点与补扫都走 recomputeQuestionAnswer，只以 origin 区分
  assert.ok(indexSrc.includes("recomputeQuestionAnswer(id, { force, origin: 'pc'"), '端点应以 origin=pc 调用共享核心')
  assert.ok(sweepSrc.includes("recomputeQuestionAnswer(row.id, { origin: 'auto_backfill' })"), '补扫应以 origin=auto_backfill 调用共享核心')
  // 审计来源标记：auto_backfill / auto_backfill_bank + metadata.backfill
  assert.ok(coreSrc.includes("'auto_backfill'"), '核心应含 auto_backfill 来源')
  assert.ok(coreSrc.includes("'auto_backfill_bank'"), '核心应含 auto_backfill_bank 来源')
  assert.ok(coreSrc.includes('backfill: true'), '补扫审计 metadata 应带 backfill=true')
  // 补扫排程已挂进 index.js 启动序列
  assert.ok(indexSrc.includes('scheduleAnswerBackfillSweep()'), 'index.js 应排程补扫')
})

test('worker 任务内重试：防递归标记与两处瞬时失败收集点齐全', () => {
  assert.ok(workerSrc.includes("{ _retryPass = false }"), 'generateMissingAnswers 应有 _retryPass 参数')
  assert.ok(workerSrc.includes('!_retryPass && transientFailed.length > 0'), '重试轮应只跑一次')
  assert.equal(workerSrc.split('transientFailed.push(q)').length - 1, 2, '瞬时失败收集点应恰为两处（终 else + 校验失败且引擎空手）')
  assert.ok(workerSrc.includes('engineCameBackEmpty && !resolvedAtL1c'), '校验失败分支只收集引擎空手而归的题')
})

test('补扫失败明细与 health 内存数进诊断（2026-12-24：engine-unavailable 只给计数无法据实修、后端重启原因靠猜）', () => {
  assert.ok(sweepSrc.includes('failures.push'), '补扫失败须逐题记明细')
  assert.ok(sweepSrc.includes("q: String(row.id).slice(0, 8)"), '明细只记题号前缀不下发内容')
  assert.ok(/outcomes, failures, reconciled/.test(sweepSrc), 'lastRun 须带 failures')
  assert.ok(indexSrc.includes('memory: (() => { const m = process.memoryUsage()'), 'health 须带内存占用供重启原因定位')
  assert.ok(indexSrc.includes('rssMb') && indexSrc.includes('heapUsedMb'), '内存数须含 rss 与 heapUsed')
})
