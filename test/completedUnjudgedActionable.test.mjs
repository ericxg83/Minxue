/**
 * completedUnjudgedActionable.test.mjs —「已完成有待定点进去无事可做」回归（2027-01-02）
 *
 * 症状：批改中心「已完成有待定」3 份已确认重练卷（待定 1/3/22），点进去
 * 没有任何可判定事项。
 * 根因：重练卷待定数取结算快照 not_answered_count（历史成绩，题目后来被
 * 判掉也不改写），复核页却读题目现值判待处理——快照待定、现值全确认的卷
 * 挂在待办里，进去只有完成态。且已确认卷 pendingCount=0，打开不带
 * focus=todo，真有待定题也不定位。
 * 锁定：后端另给活数 actionable_unjudged_count（与复核页 needsHumanAttention
 * 同口径），批改中心筛选/打开定位只认活数，成绩快照不动。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const server = readFileSync(resolve(ROOT, 'server/index.js'), 'utf8')
const api = readFileSync(resolve(ROOT, 'src/services/apiService.js'), 'utf8')
const center = readFileSync(resolve(ROOT, 'src/workbench/views/GradeCenterWorkbench.vue'), 'utf8')

test('后端下发 actionable_unjudged_count 活数且与 needsHumanAttention 同口径', () => {
  assert.match(server, /actionable_unjudged_count/)
  assert.match(server, /q\.is_correct == null/)
  assert.match(server, /q\.confidence < 0\.5/)
  assert.match(server, /ai_answer_risk_reason/)
  // 人工已定与空题终态不计
  assert.match(server, /q\.deleted_at \|\| q\.review_status/)
})

test('apiService 透传活数', () => {
  assert.match(api, /actionable_unjudged_count: exam\.actionable_unjudged_count \?\? null/)
})

test('批改中心已完成有待定只认活数，成绩快照仍展示', () => {
  assert.match(center, /const actionableUnjudgedCount = exam\.actionable_unjudged_count != null/)
  assert.match(center, /unjudgedCount: actionableUnjudgedCount/)
  // retryStats 仍用结算快照 unjudgedCount（历史成绩不改写）
  assert.match(center, /unjudged: unjudgedCount/)
})

test('打开有待定题的卷定位到待处理页签', () => {
  assert.match(center, /Number\(task\.unjudgedCount \|\| 0\) > 0\) \? 'todo'/)
})
