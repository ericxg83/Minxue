// 任务改归属（上传选错学生）的最小自检（不连数据库）。
// 切出 taskReassignService 的纯函数段直接验证真实实现：
//   · planMasteryMove 只摘本任务题目的条目，对错计数正确，脏 history 不抛错；
//   · trailingCorrect 只数末尾连续答对；
// 另静态断言接线不漂移：端点存在、批改在途拒绝（409）、四张表都在事务内挪、
// judgements 按 TEXT 列匹配、掌握度用 calculateMastery 同公式重算。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const serverDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const svcSrc = readFileSync(join(serverDir, 'services', 'taskReassignService.js'), 'utf8')
const indexSrc = readFileSync(join(serverDir, 'index.js'), 'utf8')

function loadPureParts() {
  const start = svcSrc.indexOf('export const REASSIGN_BLOCKED_STATUSES')
  const end = svcSrc.indexOf('function httpError')
  assert.ok(start > 0 && end > start, '应能定位纯函数段')
  const segment = svcSrc.slice(start, end)
    .replaceAll('export const', 'const')
    .replaceAll('export function', 'function')
  return new Function(`${segment}; return { REASSIGN_BLOCKED_STATUSES, trailingCorrect, planMasteryMove }`)()
}

test('trailingCorrect: 只数末尾连续答对', () => {
  const { trailingCorrect } = loadPureParts()
  assert.equal(trailingCorrect([]), 0)
  assert.equal(trailingCorrect([{ isCorrect: true }, { isCorrect: true }]), 2)
  assert.equal(trailingCorrect([{ isCorrect: true }, { isCorrect: false }, { isCorrect: true }]), 1)
  assert.equal(trailingCorrect([{ isCorrect: true }, { isCorrect: false }]), 0)
})

test('planMasteryMove: 只摘本任务条目并正确计数', () => {
  const { planMasteryMove } = loadPureParts()
  const rows = [
    { kp_id: 'kp1', total_questions: 5, history: [
      { date: '2026-12-01', isCorrect: true, questionId: 'old1' },
      { date: '2026-12-10', isCorrect: false, questionId: 'q1' },
      { date: '2026-12-10', isCorrect: true, questionId: 'q2' },
    ] },
    { kp_id: 'kp2', total_questions: 2, history: [
      { date: '2026-12-02', isCorrect: false, questionId: 'old2' },
    ] },
    { kp_id: 'kp3', total_questions: 1, history: '脏数据' },
  ]
  const plans = planMasteryMove(rows, new Set(['q1', 'q2']))
  assert.equal(plans.length, 1)
  assert.equal(plans[0].kpId, 'kp1')
  assert.equal(plans[0].moved.length, 2)
  assert.equal(plans[0].movedCorrect, 1)
  assert.equal(plans[0].movedWrong, 1)
  assert.equal(plans[0].kept.length, 1)
  assert.equal(plans[0].kept[0].questionId, 'old1')
})

test('接线: 端点/在途拒绝/事务内四表齐挪/掌握度同公式', () => {
  const { REASSIGN_BLOCKED_STATUSES } = loadPureParts()
  assert.deepEqual(REASSIGN_BLOCKED_STATUSES, ['pending', 'processing'])
  assert.ok(indexSrc.includes("app.post('/api/tasks/:taskId/reassign'"), '端点应存在')
  assert.ok(indexSrc.includes('reassignTaskStudent'), '端点应调用服务层')
  assert.ok(svcSrc.includes('return transaction('), '挪动应在事务内')
  for (const t of ['TABLES.TASKS', 'TABLES.QUESTIONS', 'TABLES.WRONG_QUESTIONS', 'TABLES.JUDGEMENTS', 'TABLES.KNOWLEDGE_MASTERY']) {
    assert.ok(svcSrc.includes(t), `应挪动 ${t}`)
  }
  assert.ok(svcSrc.includes('ANY($3::text[])'), 'judgements 是 TEXT 列，须按字符串匹配')
  assert.ok(svcSrc.includes('calculateMastery('), '掌握度须用写入侧同一公式重算')
  assert.ok(svcSrc.includes('409'), '批改在途须拒绝（409）')
})
