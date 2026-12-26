// 回归锁（2026-12-26）：BullMQ 空转不得高频烧 Upstash 免费额度。
//
// 背景：Upstash 主库 Exam_process_New 12-26 告警已用 450,194/500,000（90%）。
// 三个 Worker（批改/TikZ/几何）空转时每 drainDelay 秒发 BZPOPMIN + moveToActive
// 两条命令；drainDelay=60 ⇒ 每进程约 8,640 条/天纯空转，本地+生产双进程叠加
// 是月配额的主要消耗。默认拉到 300 秒后空转降到 1/5；新任务入队会插入 marker
// 立刻唤醒 BZPOPMIN，不增加批改等待，延迟任务仍走 BullMQ 自身 ≤10s 上限。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const queueSrc = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'queue.js'),
  'utf8'
)

test('drainDelay 默认值 ≥300 秒（空转烧量上限），env 仍可覆盖', () => {
  const m = queueSrc.match(/REDIS_DRAIN_DELAY\)\s*\|\|\s*(\d+)/)
  assert.ok(m, 'queue.js 应保留 REDIS_DRAIN_DELAY env 覆盖入口')
  assert.ok(Number(m[1]) >= 300, `drainDelay 默认应 ≥300s，实际 ${m[1]}s`)
})

test('三个 Worker 共用同一 drainDelay（无一漏改回高频）', () => {
  const uses = queueSrc.match(/^\s+drainDelay,$/gm) || []
  assert.equal(uses.length, 3, `应有 3 个 Worker 使用 drainDelay，实际 ${uses.length}`)
})
