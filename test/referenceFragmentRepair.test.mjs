// 回归锁（2026-12-26 用户拍板「3道参考改完整，2处误判改回对」）：
// 存量残缺参考修复清扫的靶单、护栏与正规结算路径不许被改弱。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = p => fs.readFileSync(path.join(root, p), 'utf8')
const svc = read('server/services/referenceFragmentRepairSweep.js')
const index = read('server/index.js')

test('靶单恰好4处：3道残缺参考+朱思诺同题，完整结论逐字', async () => {
  const { REPAIR_TARGETS } = await import('../server/services/referenceFragmentRepairSweep.js')
  assert.equal(REPAIR_TARGETS.length, 4)
  const byPrefix = Object.fromEntries(REPAIR_TARGETS.map(t => [t.prefix, t]))
  assert.equal(byPrefix['0bdecbfc'].newAnswer, '(1) AB/EB=DC/FC；(2) AB/AE=DC/DF')
  assert.equal(byPrefix['a0ea0d0d'].newAnswer, 'AE/AB=AF/FD')
  assert.equal(byPrefix['b85491fd'].newAnswer, '3+√6')
  assert.equal(byPrefix['fcc70ec3'].newAnswer, '3+√6')
  assert.equal(byPrefix['b85491fd'].flipToCorrect, true)
  assert.equal(byPrefix['fcc70ec3'].flipToCorrect, true)
  // 证明题只改参考不擅自判定
  assert.equal(byPrefix['0bdecbfc'].flipToCorrect, false)
  assert.equal(byPrefix['a0ea0d0d'].flipToCorrect, false)
})

test('护栏：旧值逐字乐观锁+人工确认不动+误判形态核对', () => {
  assert.match(svc, /review_status IS NULL/)
  assert.match(svc, /人工已确认，不动/)
  assert.match(svc, /btrim\(COALESCE\(answer, ''\)\) = \$3/)
  assert.match(svc, /q\.is_correct !== false/)
  assert.match(svc, /studentConclusionEquivalent\(q\.student_answer, target\.newAnswer\)/)
  assert.match(svc, /rows\.length !== 1/)
})

test('改前备份落表且幂等，改判走正规结算+审计留痕', () => {
  assert.match(svc, /reference_repair_backups/)
  assert.match(svc, /ON CONFLICT \(repair_key, question_id\) DO NOTHING/)
  assert.match(svc, /finalizeRejudgeResult\(\{/)
  assert.match(svc, /manualOverride: true/)
  assert.match(svc, /createJudgement\(\{/)
  assert.match(svc, /alreadyDone/)
})

test('已接线：启动排程+health诊断计数', () => {
  assert.match(index, /scheduleReferenceFragmentRepairSweep\(\)/)
  assert.match(index, /referenceFragmentRepair: getReferenceFragmentRepairDiagnostics\(\)/)
})
