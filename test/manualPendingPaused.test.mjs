/** 2026-12-23 老师指出：首页待确认35题里混入停课学生（蔡怡希/李哲瀚）试卷。
 * 停课生尾巴不进老师待办，与铃铛/待复核计数同口径。 */
import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
test('manualPending 排除停课学生', () => {
  const s = readFileSync(new URL('../server/services/pendingReviewService.js', import.meta.url), 'utf8')
  const fn = s.slice(s.indexOf('getManualPendingSummary'))
  assert.match(fn, /COALESCE\(s\.enrollment_status, 'active'\) <> 'paused'/)
})
