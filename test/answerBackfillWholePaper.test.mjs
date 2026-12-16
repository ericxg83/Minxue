// 整卷未判定补扫优先级（2026-12-15 陈昊煜 23 题全未判定截图）
// 旧口径：每轮 10 题、10 分钟一轮、updated_at 升序排老存量后面，整卷等半小时+。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const sweepSrc = readFileSync(join(here, '..', 'server/services/answerBackfillSweep.js'), 'utf8')
const workerSrc = readFileSync(join(here, '..', 'server/worker.js'), 'utf8')

assert.ok(/BACKFILL_ROUND_LIMIT = 25/.test(sweepSrc), '单轮上限必须够一整张卷（25 题）')
assert.ok(/is_correct IS NULL\) DESC/.test(sweepSrc), '未判定多的任务（整卷）必须优先补扫')
assert.ok(/q\.updated_at DESC/.test(sweepSrc), '同等未判定数时新任务优先，不排老存量后面')
assert.ok(/setTimeout\(\(\) => run\('startup'\), 30_000\)/.test(sweepSrc), '启动后 30s 首扫，重启不让整卷干等')
assert.ok(/sweepAnswerBackfill\(\{ limit: 25, logTag: 'answer_backfill_sweep:task-done' \}\)/.test(workerSrc),
  '任务完成且有未判定题时必须立即踢一轮补扫')
console.log('✅ answerBackfillWholePaper: 整卷优先 + 单轮25 + 任务完成立即补扫')
const coreSrc = readFileSync(join(here, '..', 'server/services/recomputeAnswerCore.js'), 'utf8')
const indexSrc = readFileSync(join(here, '..', 'server/index.js'), 'utf8')
assert.ok(/model=\(\[\^\\s\]\+\)/.test(coreSrc), '配额跳过必须按模型粒度，kimi 耗尽不得连带 deepseek')
assert.equal(/checkVisionQuotaExhausted\(\)/.test(sweepSrc), false, '补扫不得被全局视觉熔断整轮挡住')
assert.ok(/t\.status IN \('done', 'failed'\)/.test(sweepSrc), 'failed 任务的未判定题也要入池')
assert.ok(/getAnswerBackfillDiagnostics/.test(indexSrc), 'health 必须暴露补扫自检诊断')
console.log('✅ 自检诊断 + 配额按模型跳过 + 无全局熔断误伤')
assert.ok(/RECONCILE_FAILED_TASKS_SQL/.test(sweepSrc), '题目补齐后 failed 任务必须对账转 done，不得挂等待恢复')
assert.ok(/reconcileFailedTasks\(\)/.test(sweepSrc), '每轮补扫后必须跑任务状态对账')
console.log('✅ failed 任务题目补齐后对账转 done')
// 2026-12-17：尝试耗尽/缺图等待出池积压须在 health 可见，scanned=0 不得假清零
assert.ok(/BACKLOG_SQL/.test(sweepSrc), '须有出池积压计数 SQL')
assert.ok(/exhausted/.test(sweepSrc) && /missingFigureWaiting/.test(sweepSrc), '积压须分尝试耗尽与缺图等待')
assert.ok(/backlog/.test(sweepSrc.slice(sweepSrc.indexOf('_lastRun = {'))), 'health 诊断须带 backlog')
console.log('✅ 出池积压计数暴露')
