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

/** 2026-12-24：已复核卷里参考占位、学生有作答未判定的题（orphan）
 * 不在补扫池也不在待确认分布，页面看不见。纳入分布；done/failed
 * 卷占位题仍归自动补扫，不进老师待办。 */
test('manualPending 含已复核卷占位参考孤题、不含补扫池', () => {
  const s = readFileSync(new URL('../server/services/pendingReviewService.js', import.meta.url), 'utf8')
  const fn = s.slice(s.indexOf('getManualPendingSummary'))
  assert.match(fn, /t\.status NOT IN \('done', 'failed'\)/)
  assert.match(fn, /OR \$\{placeholderReferenceSql\('q\.answer'\)\}\)/)
  // 主口径不变：真实参考 + exception 才进
  assert.match(fn, /AND NOT \$\{placeholderReferenceSql\('q\.answer'\)\}\s*\n\s*AND COALESCE\(q\.answer_exception, FALSE\) = TRUE/)
  // 只读聚合：不得顺手改判定/重开卷
  assert.doesNotMatch(fn, /UPDATE|INSERT|DELETE/)
})

/** 2026-12-24：done 卷题干截断题退出补扫池等题干清扫，自动推进不了；
 * 不进待确认分布老师找不到。按截断原因纳入（学生有作答口径不变）。 */
test('manualPending 含题干截断等待题', () => {
  const s = readFileSync(new URL('../server/services/pendingReviewService.js', import.meta.url), 'utf8')
  const fn = s.slice(s.indexOf('getManualPendingSummary'))
  assert.match(fn, /OR q\.answer_exception_reason LIKE \$1::text \|\| '%'/)
  // 2026-12-25 22:00：原图已丢/缺上一页变体以基础原因为前缀，前缀匹配才不掉出分布
  assert.match(fn, /\[STEM_TRUNCATED_REASON\]/)
})
