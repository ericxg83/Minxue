/**
 * 2026-12-24 负责人报障：「正在同步 AI 批改任务」这一步一直很慢，优先级最高。
 * 根源：批改中心逐学生发请求（每生作业+重练卷 2 个、并发 4 生一波），
 * 十几个学生三十多个请求排队打免费后端；刷新时列表还被转圈整屏盖掉。
 * 修复锁：
 * 1) 后端一次拿全接口（每生最近 50 份口径不变、三计数同判据、单飞去重、无 TTL 旧数）；
 * 2) 重练卷统计抽一份共用且三查询并行；
 * 3) 前端 1 请求 + 本地秒开垫屏 + 刷新不整屏转圈 + 失败不清空 + 旧链路兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

test('批改中心一次拿全接口：每生50份、三计数同判据、单飞', () => {
  const server = read('server/index.js')
  assert.match(server, /app\.get\('\/api\/grade-center\/queue'/)
  // 作业与重练卷都按学生分区取最近 50，与旧逐学生接口 limit=50 同口径
  assert.equal((server.match(/ROW_NUMBER\(\) OVER \(PARTITION BY [te]\.student_id ORDER BY [te]\.created_at DESC\)/g) || []).length, 2)
  // 50份截断两处（作业+重练卷）；另两处 rn<=50 是 in_default_window 标记
  assert.equal((server.match(/rn <= 50 OR/g) || []).length, 2)
  assert.equal((server.match(/AS in_default_window/g) || []).length, 2)
  // 三计数一次预聚合，判据与旧相关子查询逐项一致
  assert.match(server, /COUNT\(\*\) FILTER \(\s*WHERE q\.is_correct IS NULL AND q\.review_status IS NULL/)
  assert.match(server, /q\.confidence < 0\.5/)
  assert.match(server, /ai_answer_risk_reason IS NOT NULL/)
  assert.match(server, /AS question_count_live/)
  // result 只摘摘要键出库，不搬完整 JSONB
  assert.match(server, /jsonb_strip_nulls\(jsonb_build_object\(/)
  // 单飞去重，不做 TTL 缓存（回列表必须立刻见新数字）
  assert.match(server, /gradeQueueInFlight/)
  // 停课默认排除、显式选中保留
  assert.match(server, /stu\.enrollment_status !== 'paused'/)
})

test('重练卷统计抽一份共用、三查询并行，单学生接口复用', () => {
  const server = read('server/index.js')
  assert.match(server, /async function attachGeneratedExamStats\(rows\)/)
  assert.match(server, /const \[sheetRows, qRows, settleRows\] = await Promise\.all\(/)
  assert.match(server, /const examsWithStats = await attachGeneratedExamStats\(rows\)/)
  assert.match(server, /const generatedExams = await attachGeneratedExamStats\(examRes\.rows\)/)
  // 没交卷不显判定统计、结算快照优先——答案准确性口径不许在提速时丢
  assert.match(server, /!hasSheet\s*\? \{ correct: 0, wrong: 0, unjudged: qIds\.length, excluded: 0 \}/)
})

test('前端1请求+秒开垫屏+刷新不整屏转圈+失败不清空+旧链路兜底', () => {
  const view = read('src/workbench/views/GradeCenterWorkbench.vue')
  assert.match(view, /payload = await getGradeCenterQueue\(studentId\.value, searchKw\)/)
  assert.match(view, /peekGradeCenterQueue\(studentId\.value\)/)
  assert.match(view, /payload = await loadQueueLegacy\(force\)/)
  // 转圈只在首次无数据；已有列表刷新保留列表、队列行提示正在刷新
  assert.match(view, /<div v-if="syncing" class="loading-state"/)
  assert.doesNotMatch(view, /<div v-if="loading" class="loading-state"/)
  assert.match(view, /正在刷新…/)
  assert.match(view, /刷新失败，列表还是上次的数据/)
  // 加载中切学生不被在途旧范围吞掉
  assert.match(view, /gradeLoadInFlightScope/)
})

test('apiService一次拿全缓存与重练卷映射共用一份', () => {
  const api = read('src/services/apiService.js')
  assert.match(api, /export const getGradeCenterQueue/)
  assert.match(api, /grade_center_queue_v1_/)
  assert.match(api, /export const peekGradeCenterQueue/)
  assert.equal((api.match(/\.map\(mapGeneratedExam\)/g) || []).length, 2)
  // 任务状态变化清秒开缓存，旧状态不垫屏复活
  assert.match(api, /startsWith\('grade_center_queue_v1_'\)/)
})

test('自检修复：选学生用全部缓存垫屏、待确认全体口径不并置单学生', () => {
  const view = read('src/workbench/views/GradeCenterWorkbench.vue')
  assert.match(view, /const allCached = peekGradeCenterQueue\(''\)/)
  assert.match(view, /stu\.enrollment_status !== 'paused'\) cached = allCached/)
  assert.match(view, /const manualPending = computed\(\(\) => studentId\.value/)
})

test('秒开垫屏只垫列表不露旧计数（2027-01-02 垫屏闪旧数）', () => {
  const view = read('src/workbench/views/GradeCenterWorkbench.vue')
  // 垫屏标记：缓存落屏置真、真数据落屏清掉
  assert.match(view, /const showingCachedQueue = ref\(false\)/)
  assert.match(view, /applyQueuePayload\(cached, scope, true\)/)
  assert.match(view, /showingCachedQueue\.value = cached/)
  // 顶部 chip 与来源 tab 计数在垫屏期间与首次同步同待遇显示「—」
  // （2027-01-02 12:00 搜索结果未回的假 0 同待遇，searchPending 并入）
  assert.match(view, /const countsSyncing = computed\(\(\) => syncing\.value \|\| showingCachedQueue\.value \|\| searchPending\.value\)/)
  assert.equal((view.match(/countsSyncing\.value \? '—'/g) || []).length, 9)
  assert.equal((view.match(/syncing\.value \? '—'/g) || []).length, 0)
  // 队列行垫屏期间只说同步中，不报旧队列数与旧待确认数
  assert.match(view, /v-if="syncing \|\| showingCachedQueue \|\| searchPending">待处理队列同步中…/)
  assert.match(view, /manualPending\.questions && !showingCachedQueue/)
  // 刷新失败列表保留上次数据时计数恢复显示（与眼前列表同源）
  assert.match(view, /showingCachedQueue\.value = false\n\s*\/\/ 已有列表/)
})
