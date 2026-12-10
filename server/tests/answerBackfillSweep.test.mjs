// 参考答案自动补扫的最小自检（不连数据库）。
//
// answerBackfillSweep.js 顶层 import 了 worker.js 等重模块，无法独立 import，
// 因此沿用 judgementsHistoryCoverage.test.mjs 的切片范式：从源码切出
// CANDIDATE_SQL + 常量 + selectBackfillBatch 纯函数原文，用桩 TABLES 加载后
// 直接验证真实实现的行为：
//   · 选题 SQL 硬条件：任务 done / is_correct 为空 / 未删除 / 例外标记 /
//     占位答案 / 记账表 LEFT JOIN / LIMIT，且不捞主观题终态占位；
//   · 重试上限：attempts>=3 出池、冷却期内出池、冷却过可进、单轮 limit 截断；
// 另静态断言接线不漂移：熔断共用 checkVisionQuotaExhausted、补扫与端点共用
// recomputeQuestionAnswer（origin 分别为 auto_backfill / pc）、审计来源标记、
// worker 任务内重试的 _retryPass 防递归与两处瞬时失败收集点。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const sweepSrc = readFileSync(join(serverDir, 'services', 'answerBackfillSweep.js'), 'utf8')
const coreSrc = readFileSync(join(serverDir, 'services', 'recomputeAnswerCore.js'), 'utf8')
const indexSrc = readFileSync(join(serverDir, 'index.js'), 'utf8')
const workerSrc = readFileSync(join(serverDir, 'worker.js'), 'utf8')
const recoverySrc = readFileSync(join(serverDir, 'pendingTaskRecovery.js'), 'utf8')

function loadSweepPureParts() {
  const start = sweepSrc.indexOf('export const MAX_BACKFILL_ATTEMPTS')
  const end = sweepSrc.indexOf('// 尝试计数表')
  assert.ok(start > 0 && end > start, '应能在 answerBackfillSweep.js 中定位常量/SQL/纯函数段')
  const segment = sweepSrc.slice(start, end).replaceAll('export const', 'const')
  const TABLES = { QUESTIONS: 'questions', TASKS: 'tasks' }
  return new Function('TABLES',
    `${segment}; return { CANDIDATE_SQL, selectBackfillBatch, countsTowardBackfillBudget, MAX_BACKFILL_ATTEMPTS, BACKFILL_COOLDOWN_MS, BACKFILL_ROUND_LIMIT }`
  )(TABLES)
}

test('CANDIDATE_SQL: 选题硬条件齐全（done/未判定/未删除/例外/占位/记账 JOIN）', () => {
  const { CANDIDATE_SQL } = loadSweepPureParts()
  assert.ok(CANDIDATE_SQL.includes("t.status = 'done'"), '只捞已完成任务的题')
  assert.ok(CANDIDATE_SQL.includes('q.is_correct IS NULL'), '只捞未判定题')
  assert.ok(CANDIDATE_SQL.includes('q.deleted_at IS NULL'), '排除已删除题')
  assert.ok(CANDIDATE_SQL.includes('t.deleted_at IS NULL'), '排除已删除任务')
  assert.ok(CANDIDATE_SQL.includes('q.answer_exception = TRUE'), '含答案异常题')
  assert.ok(CANDIDATE_SQL.includes("q.answer = '待人工补充'"), '含占位答案题')
  assert.ok(CANDIDATE_SQL.includes('LEFT JOIN question_backfill_attempts'), '带尝试记账')
  assert.ok(CANDIDATE_SQL.includes('LIMIT $2'), '池量有上限')
  assert.ok(!CANDIDATE_SQL.includes('此为主观题'), '主观题终态占位不捞')
  // 预算用尽的题在 SQL 层就排除，否则它们占满候选池 LIMIT 名额、后面的题永远捞不到
  assert.ok(CANDIDATE_SQL.includes('a.attempts < 3'), '尝试预算用尽的题应在 SQL 层排除')
})

test('countsTowardBackfillBudget: 基础设施失败不消耗尝试预算', () => {
  const { countsTowardBackfillBudget } = loadSweepPureParts()
  // 2026-12-10 Bailian 额度耗尽：6 道题试满 3 次全是 engine-unavailable 被踢出池
  for (const o of ['engine-unavailable', 'error', 'aborted', 'blocked-model', 'answered', 'answered-bank']) {
    assert.equal(countsTowardBackfillBudget(o), false, `${o} 不应消耗预算`)
  }
  for (const o of ['ai-declined', 'figure-missing', 'construction', 'empty-content', 'figure-unusable']) {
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
  assert.equal(BACKFILL_COOLDOWN_MS, 10 * 60 * 1000)
  const now = Date.parse('2026-12-10T10:00:00Z')
  const rows = [
    { id: 'cooling', attempts: 1, last_attempt_at: '2026-12-10T09:55:00Z' },
    { id: 'ready', attempts: 2, last_attempt_at: '2026-12-10T09:49:00Z' },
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

test('接线不漂移：熔断共用、核心共用、来源标记齐全', () => {
  // 熔断：pendingTaskRecovery 导出模块级判据，补扫 import 同一函数
  assert.ok(recoverySrc.includes('export async function checkVisionQuotaExhausted'), '熔断判据应为模块级导出')
  assert.ok(sweepSrc.includes('checkVisionQuotaExhausted()'), '补扫应调用共用熔断判据')
  assert.ok(sweepSrc.includes('quotaBlocked'), '熔断时应整轮跳过并留痕')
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
