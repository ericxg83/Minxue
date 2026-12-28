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
  assert.match(fn, /\[STEM_TRUNCATED_REASON, 3\]/) // $2=补扫尝试上限，见耗尽口径测试
})

/** 2026-12-26 10:00 轮：health orphan 4 道中 1 道 noStudentAnswer
 * （学生答案没转录出来、非 blank 终态、未判定），待确认分布查询
 * 外层要求学生答案非空，这道题老师在页面上看不见。与
 * classifyUnjudgedCoverage 的 orphan/noStudentAnswer 同口径纳入：
 * 排除 blank 终态、题干截断等待与答案补扫池，只读聚合不改判定。 */
test('manualPending 含学生答案未转录的孤题、不含 blank/补扫池', () => {
  const s = readFileSync(new URL('../server/services/pendingReviewService.js', import.meta.url), 'utf8')
  const fn = s.slice(s.indexOf('getManualPendingSummary'))
  // 学生有作答不再是外层总闸（否则无作答孤题永远进不来）
  assert.doesNotMatch(fn, /q\.review_status IS NULL AND q\.is_correct IS NULL\s*\n\s*AND q\.student_answer IS NOT NULL/)
  // 无作答孤题子句：空/未作答 + 非 blank 终态
  assert.match(fn, /q\.answer_source IS DISTINCT FROM 'blank'/)
  assert.match(fn, /btrim\(q\.student_answer\) = '未作答'\)\s*\n\s*AND q\.answer_source IS DISTINCT FROM 'blank'/)
  // 卷批改中答案未转录是中间态，不进待办免虚高
  assert.match(fn, /t\.status NOT IN \('pending', 'processing', 'queued'\)/)
  // 补扫池（done/failed 卷缺参考）仍归自动补扫，不进老师待办
  assert.match(fn, /NOT \(t\.status IN \('done', 'failed'\)/)
  // 只读聚合
  assert.doesNotMatch(fn, /UPDATE|INSERT|DELETE/)
})

/** 2026-12-28 20:00 轮：health 实测补扫池 backfillPool=2 且
 * backlog exhausted=2——自动补扫尝试已达上限出池留人工，但待确认
 * 分布把整个补扫池排除，这 2 道在首页待确认里看不见。纳入已耗尽的
 * （attempts>=上限，与 answerBackfillSweep.MAX_BACKFILL_ATTEMPTS 同值），
 * 仍在自动重试的不进老师待办；无作答分支同口径。 */
test('manualPending 含补扫尝试耗尽题、不含仍在自动重试的', () => {
  const s = readFileSync(new URL('../server/services/pendingReviewService.js', import.meta.url), 'utf8')
  const fn = s.slice(s.indexOf('getManualPendingSummary'))
  // 尝试记账表左连接（PK 一题一行，不放大计数）
  assert.match(fn, /LEFT JOIN question_backfill_attempts ba ON ba\.question_id = q\.id/)
  // 学生有作答：耗尽才进
  assert.match(fn, /COALESCE\(ba\.attempts, 0\) >= \$2::int/)
  // 无作答：只排除仍在重试的
  assert.match(fn, /COALESCE\(ba\.attempts, 0\) < \$2::int/)
  // 上限参数与补扫上限同值（改一处须改另一处）
  assert.match(fn, /\[STEM_TRUNCATED_REASON, 3\]/)
  const sweep = readFileSync(new URL('../server/services/answerBackfillSweep.js', import.meta.url), 'utf8')
  assert.match(sweep, /export const MAX_BACKFILL_ATTEMPTS = 3/)
  // 只读聚合
  assert.doesNotMatch(fn, /UPDATE|INSERT|DELETE/)
})
